/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The "What's New" page's logic, apart from its tab (`whatsNewPanel.ts`): whether a start is
 * the first one of a new version, which part of `CHANGELOG.md` is that version's, and the page's
 * HTML. No `vscode` import, so all of it has unit tests (ARCHITECTURE.md section 5).
 *
 * The notes are read from the `CHANGELOG.md` the VSIX ships rather than written a second time,
 * so the page cannot say something the change log does not.
 */

import { escapeAttr, escapeHtml } from "./util";

/** The globalState key holding the last version the page was opened for on its own. */
export const WHATS_NEW_SHOWN_KEY = "vtuneLite.whatsNewVersion";

/** A `major.minor.patch[-prerelease]` version, enough of semver to order this extension's. */
interface Version {
  parts: [number, number, number];
  pre?: string;
}

function parseVersion(text: string): Version | undefined {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(text);
  return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : undefined;
}

/**
 * Order two versions: negative when `a` is older, 0 when equal, positive when newer, undefined
 * when either does not parse. A prerelease sorts before its release, as in semver; two
 * prereleases of one release compare as strings, which is all this extension's tags need.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) {
    return undefined;
  }
  for (let i = 0; i < 3; i++) {
    if (va.parts[i] !== vb.parts[i]) {
      return va.parts[i] - vb.parts[i];
    }
  }
  if (va.pre === vb.pre) {
    return 0;
  }
  if (va.pre === undefined) {
    return 1;
  }
  if (vb.pre === undefined) {
    return -1;
  }
  return va.pre < vb.pre ? -1 : 1;
}

/**
 * Whether this activation opens the page on its own: the first start after a first installation
 * (nothing stored) or after an upgrade (the running version is newer than the stored one). Not a
 * downgrade, not a restart of the same version, not with the setting off, and never in the
 * integration-test host, where an unasked tab would land in the middle of every other test.
 * A stored value that is not a version is treated as nothing stored: it can only be a leftover.
 */
export function shouldShowWhatsNew(state: {
  lastShown: unknown;
  current: string;
  enabled: boolean;
  testHost: boolean;
}): boolean {
  if (!state.enabled || state.testHost || !parseVersion(state.current)) {
    return false;
  }
  if (typeof state.lastShown !== "string" || !parseVersion(state.lastShown)) {
    return true;
  }
  return (compareVersions(state.current, state.lastShown) ?? 0) > 0;
}

/** One version's section of the change log. */
export interface ReleaseNotes {
  version: string;
  /** What follows the version in its heading (`## [0.8.2] - 2026-12-09`), when anything does. */
  date?: string;
  /** The section's markdown, its heading excluded. */
  markdown: string;
}

/** A version heading as Keep a Changelog writes it: `## [0.8.2] - 2026-12-09`. */
const VERSION_HEADING = /^##\s+\[([^\]]+)\](?:\s*-\s*(.*?))?\s*$/;

/**
 * The section of `changelog` for `version`, or undefined when it has none (a build whose
 * version was bumped before its notes were moved out of `[Unreleased]`). Not the
 * `[Unreleased]` section in its place: that one describes a different build.
 */
export function releaseNotesFor(changelog: string, version: string): ReleaseNotes | undefined {
  const lines = changelog.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => VERSION_HEADING.exec(line)?.[1] === version);
  if (start < 0) {
    return undefined;
  }
  let end = start + 1;
  while (end < lines.length && !/^##\s/.test(lines[end])) {
    end++;
  }
  const date = VERSION_HEADING.exec(lines[start])?.[2];
  return {
    version,
    date: date ? date : undefined,
    markdown: lines.slice(start + 1, end).join("\n").trim()
  };
}

/**
 * Inline markdown to HTML: `code`, **bold** and `[text](https://...)` links, everything else
 * escaped. Code spans are cut out first so that nothing inside one is read as markup.
 */
function renderInline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) {
        return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      }
      return escapeHtml(part)
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        // Only web links: a `command:` or `file:` target in a change log would be a surprise.
        // The text and URL were escaped above; the quote is not, so escape the URL for its attribute.
        .replace(
          /\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g,
          (_m, label: string, url: string) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`
        );
    })
    .join("");
}

/**
 * The block markdown `CHANGELOG.md` uses, as HTML: `###` headings, `- ` items whose text wraps
 * onto indented lines, and paragraphs. Every character of the source is escaped; nothing in it
 * reaches the page as markup except what {@link renderInline} builds.
 */
export function renderChangelogMarkdown(markdown: string): string {
  const out: string[] = [];
  let list: string[] | undefined;
  let item: string[] | undefined;
  let para: string[] | undefined;

  const closeItem = (): void => {
    if (item && list) {
      list.push(`<li>${renderInline(item.join(" "))}</li>`);
    }
    item = undefined;
  };
  const closeList = (): void => {
    closeItem();
    if (list) {
      out.push(`<ul>${list.join("")}</ul>`);
    }
    list = undefined;
  };
  const closePara = (): void => {
    if (para) {
      out.push(`<p>${renderInline(para.join(" "))}</p>`);
    }
    para = undefined;
  };

  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      closeItem();
      closePara();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      closePara();
      // The page's own title is the h1 and the release the h2, so a section starts at h3.
      const level = Math.min(6, Math.max(3, heading[1].length));
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      closePara();
      closeItem();
      list ??= [];
      item = [bullet[1]];
      continue;
    }
    if (item) {
      item.push(line.trim());
      continue;
    }
    closeList();
    para ??= [];
    para.push(line.trim());
  }
  closeList();
  closePara();
  return out.join("\n");
}

/** The `command:` links the page carries, built by the panel, which knows the extension's id. */
export interface WhatsNewLinks {
  /** Opens the Get Started walkthrough. */
  tutorial: string;
  /** Opens the VTune Lite side bar. */
  sideBar: string;
  /** Opens the whole `CHANGELOG.md`. */
  changelog: string;
  /** Opens the setting that turns the automatic opening off. */
  setting: string;
}

/**
 * The page's `<body>`: the version, how to start, that version's notes, and the way to the full
 * change log and to the setting. `notes` is undefined when the change log has no section for the
 * running version, which the page says rather than showing an empty list.
 */
export function renderWhatsNewBody(version: string, notes: ReleaseNotes | undefined, links: WhatsNewLinks): string {
  const date = notes?.date ? ` <span class="date">${escapeHtml(notes.date)}</span>` : "";
  const body = notes && notes.markdown
    ? renderChangelogMarkdown(notes.markdown)
    : "<p class=\"none\">The change log has no entry for this version.</p>";
  return `<h1>What's New in VTune Lite ${escapeHtml(version)}</h1>
<section class="start">
  <h2>Getting started</h2>
  <ul>
    <li><a href="${escapeAttr(links.tutorial)}">Open the Get Started tutorial</a>: set up the profiler, launch a run and explore its results, step by step.</li>
    <li><a href="${escapeAttr(links.sideBar)}">Open the VTune Lite side bar</a> to launch a run or open a result folder.</li>
  </ul>
</section>
<section class="notes">
  <h2>In this release${date}</h2>
  ${body}
</section>
<footer>
  <a href="${escapeAttr(links.changelog)}">Full change log</a>
  <span class="sep">·</span>
  <a href="${escapeAttr(links.setting)}">Do not open this page after an update</a>
  <span class="hint">It stays available as VTune Lite: Show What's New.</span>
</footer>`;
}
