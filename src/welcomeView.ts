/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The welcome view of the VTune Lite container (`vtuneLite.welcome`): three sections, laid out
 * as the left column of VS Code's own Get Started page is. Start (the two actions), Recent
 * (the results opened before, newest first) and a footer carrying whatever prerequisite still
 * needs attention, or the one word that says none does, beside this extension's version.
 *
 * It is a webview view rather than the `viewsWelcome` contribution it replaces, because that
 * contribution is static markdown in `package.json` and the recent list is only known at
 * runtime. It shows while no result is open (`when: !vtuneLite.hasResults`, published by
 * `extension.ts`), which is exactly when the tree used to show its welcome text.
 *
 * No script of ours: the page is text and links, and every link is an allowlisted `command:`
 * URI (see `enableCommandUris`), as the stall report's source links are.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { readRunName } from "./experimentNames";
import {
  PrerequisiteFix,
  PrerequisiteLevel,
  PrerequisiteRow,
  RuntimeState,
  prerequisiteRows,
  runtimeState
} from "./runtimeState";
import {
  RecentResult,
  describeAge,
  forgetRecentResult,
  parseRecentResults,
  touchRecentResult
} from "./recentResults";
import { detach, escapeAttr, getNonce } from "./util";

/** Where the recent list lives. `globalState`, so it survives a window reload. */
const RECENT_KEY = "vtuneLite.recentResults";

/** The commands the page's links may invoke, and nothing else. */
const LINK_COMMANDS = [
  "vtuneLite.openRecentResult",
  "vtuneLite.forgetRecentResult",
  "vtuneLite.openResult",
  "vtuneLite.launch",
  "vtuneLite.openSetting",
  "vtuneLite.showRuntimeStatus"
];

/** The codicon each prerequisite level reads as. */
const LEVEL_ICON: Record<PrerequisiteLevel, string> = {
  ok: "pass",
  warn: "warning"
};

export class WelcomeView implements vscode.WebviewViewProvider {
  static readonly viewType = "vtuneLite.welcome";

  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel
  ) {}

  register(): vscode.Disposable {
    return vscode.window.registerWebviewViewProvider(WelcomeView.viewType, this);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      // As every other webview here, though this page's CSP allows no script: it is text
      // and `command:` links.
      enableScripts: true,
      enableCommandUris: LINK_COMMANDS,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")]
    };
    view.onDidDispose(() => {
      this.view = undefined;
    });
    // Coming back into view is a re-render: both the recent list and the runtime state may
    // have moved on while it was hidden.
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.render();
      }
    });
    this.render();
  }

  /** Re-render, if the view is up. Cheap: the page is a few dozen lines of HTML. */
  refresh(): void {
    this.render();
  }

  /** Remember `dir` as opened now, and move it to the top of the list. */
  record(dir: string): void {
    const list = touchRecentResult(this.recent(), dir, readRunName(dir), Date.now());
    this.output.debug(`[welcome] recent: ${dir} recorded, ${list.length} entr(ies) kept`);
    this.save(list);
  }

  /** Drop `dir` from the list. Nothing on disk is touched. */
  forget(dir: string): void {
    this.save(forgetRecentResult(this.recent(), dir));
  }

  /**
   * Whether a remembered result can still be opened, reporting it and offering to drop the
   * entry when it cannot. The page greys out an entry whose folder is gone, so this only
   * meets one that was deleted since the last render.
   */
  async confirmStillOnDisk(dir: string): Promise<boolean> {
    if (fs.existsSync(dir)) {
      return true;
    }
    this.output.warn(`[welcome] recent: ${dir} no longer exists`);
    const choice = await vscode.window.showWarningMessage(
      `VTune Lite: ${dir} no longer exists.`,
      "Remove from the List"
    );
    if (choice) {
      this.forget(dir);
    } else {
      // Re-render either way: the entry is stale on the page too.
      this.refresh();
    }
    return false;
  }

  /** The remembered result folders, newest first. */
  recent(): RecentResult[] {
    return parseRecentResults(this.context.globalState.get(RECENT_KEY));
  }

  /** This extension's version, as the manifest declares it. Empty if it somehow has none. */
  private version(): string {
    const manifest = this.context.extension.packageJSON as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "";
  }

  private save(list: RecentResult[]): void {
    detach(this.context.globalState.update(RECENT_KEY, list), this.output);
    this.render();
  }

  private render(): void {
    const view = this.view;
    if (!view) {
      return;
    }
    const nonce = getNonce();
    const webview = view.webview;
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "welcome", "welcome.css")
    );
    const codiconUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "vendor", "codicon.css")
    );
    const csp = [
      "default-src 'none'",
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'nonce-${nonce}'`
    ].join("; ");
    const state = runtimeState();

    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${codiconUri}" nonce="${nonce}" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <title>VTune Lite</title>
</head>
<body>
  <h2>Start</h2>
  <ul class="rows">
    ${renderAction("vtuneLite.openResult", "folder-opened", "Open Result Folder")}
    ${renderAction("vtuneLite.launch", "run", "Launch VTune Lite", launchBlockedBy(state))}
  </ul>
  ${renderRecent(this.recent())}
  ${renderStatus(prerequisiteRows(state), this.version())}
</body>
</html>`;
  }
}

/**
 * Why a run cannot be launched, or undefined when it can. The launcher needs a vtune-lite that
 * prints the option schema, which is the first thing the footer reports missing.
 *
 * Two lengths of the same answer: `note` is rendered beside the greyed action, so the reason is
 * on the page rather than in a tooltip nobody reaching it by keyboard can open, and `hover`
 * spells it out for a reader who does point at it.
 */
function launchBlockedBy(state: RuntimeState): { note: string; hover: string } | undefined {
  if (state.binary === "ok") {
    return undefined;
  }
  const old = state.binary === "old";
  return {
    // Short enough to sit beside the label without either of them truncating.
    note: old ? "profiler too old" : "needs the profiler",
    hover:
      `A run cannot be launched: ${
        old ? "the profiler that was found is too old to support the launcher" : "the profiler was not found"
      }. See the bottom of this view.`
  };
}

/**
 * A "Start" row: an icon and a link, the same icon the command wears in the view title. An
 * action that cannot be taken is greyed out and inert instead, with the short reason printed
 * beside it, because an action that silently disappears leaves the reader wondering whether it
 * ever existed, and one whose reason lives only in a `title` says nothing to a screen reader.
 */
function renderAction(
  command: string,
  icon: string,
  label: string,
  blocked?: { note: string; hover: string }
): string {
  const inner = `<span class="codicon codicon-${icon}"></span>${escapeAttr(label)}`;
  return blocked
    ? `<li class="blocked" title="${escapeAttr(blocked.hover)}">${inner}` +
      `<span class="detail">${escapeAttr(blocked.note)}</span></li>`
    : `<li><a href="command:${command}">${inner}</a></li>`;
}

/**
 * The prerequisites and this extension's version, as a footer pinned to the bottom of the view
 * (see the stylesheet), so the one place they are reported does not move with the length of the
 * list above them. The version is here because it is the first thing a support request needs and
 * the page is where a reader already is; it is this extension's, in its own container, so it
 * needs no label.
 *
 * Only what needs doing is listed: a row per prerequisite that is not satisfied, each saying
 * what is wrong and opening the setting that fixes it. Nothing at all needs doing most of the
 * time, and then the footer is the single word that says so, because a checklist of green ticks
 * every session is noise; the QuickPick behind that word still lists all of them.
 */
function renderStatus(rows: PrerequisiteRow[], version: string): string {
  const issues = rows.filter((row) => row.level !== "ok");
  const stamp = version ? `v${escapeAttr(version)}` : "";
  if (issues.length === 0) {
    // Nothing to fix, so the footer is the one word that says so, with the version beside it.
    return (
      "<section class=\"status\"><ul class=\"rows\"><li class=\"summary check ok\">" +
      "<a href=\"command:vtuneLite.showRuntimeStatus\" title=\"Every prerequisite is in place. " +
      "Click for the list.\">" +
      "<span class=\"codicon codicon-pass\"></span><span class=\"verdict\">Ready</span></a>" +
      (stamp ? `<span class="version">${stamp}</span>` : "") +
      "</li></ul></section>"
    );
  }
  return (
    `<section class="status"><ul class="rows checks">${issues.map(renderCheck).join("")}</ul>` +
    (stamp ? `<div class="version">${stamp}</div>` : "") +
    "</section>"
  );
}

/**
 * One prerequisite row: what it is, and in a word what is wrong with it, since the icon's colour
 * alone cannot say which of the two ways a prerequisite can fail this one is. A satisfied row has
 * nothing to add and says nothing.
 *
 * An unsatisfied row *is* the link to the setting that fixes it, rather than carrying one beside
 * itself: the words that link would need ("Set the path") do not fit a narrow side bar next to
 * the label and the verdict, and the whole row is a bigger target than they would be anyway. Its
 * hover is the same sentence the QuickPick shows, which names that setting.
 */
function renderCheck(row: PrerequisiteRow): string {
  const inner =
    `<span class="codicon codicon-${LEVEL_ICON[row.level]}"></span>` +
    `<span class="what">${escapeAttr(row.label)}</span>` +
    (row.verdict ? `<span class="verdict">${escapeAttr(row.verdict)}</span>` : "");
  const body = row.fix
    ? `<a href="${escapeAttr(fixUri(row.fix))}">${inner}</a>`
    : inner;
  return `<li class="check ${row.level}" title="${escapeAttr(row.detail)}">${body}</li>`;
}

/**
 * The "Recent" section, or nothing at all when nothing has been opened yet: a heading over
 * an empty list would only take height away from the two sections around it.
 */
function renderRecent(list: RecentResult[]): string {
  if (list.length === 0) {
    return "";
  }
  const now = Date.now();
  return `<h2>Recent</h2>\n  <ul class="rows recent">${list
    .map((entry) => renderEntry(entry, now))
    .join("")}</ul>`;
}

/**
 * One remembered result: the experiment icon and its name as the link, then how long ago it
 * was opened, dimmed. An entry whose folder is gone is greyed out and not a link, since there
 * is nothing to open; all it offers is the button that forgets it.
 */
function renderEntry(entry: RecentResult, now: number): string {
  const exists = fs.existsSync(entry.dir);
  // A folder that is still here answers for itself, so clearing its name shows the folder name
  // again rather than the one recorded when it was opened; that recorded name is only what a
  // deleted folder is left with.
  const label = exists
    ? readRunName(entry.dir) ?? path.basename(entry.dir)
    : entry.name ?? path.basename(entry.dir);
  const title = exists ? entry.dir : `${entry.dir}\nThis folder no longer exists.`;
  // `pulse` is the icon the tree gives a run root, so a recent entry reads as the same thing.
  const inner =
    `<span class="codicon codicon-${exists ? "pulse" : "warning"}"></span>` +
    `<span class="name">${escapeAttr(label)}</span>`;
  const name = exists
    ? `<a class="open" href="command:vtuneLite.openRecentResult?${args(entry.dir)}" ` +
      `title="${escapeAttr(title)}">${inner}</a>`
    : `<span class="open" title="${escapeAttr(title)}">${inner}</span>`;
  return (
    `<li class="entry${exists ? "" : " missing"}">${name}` +
    `<span class="detail">${exists ? describeAge(entry.openedAt, now) : "folder is gone"}</span>` +
    // The button is an icon, so it carries its own name for a screen reader.
    `<a class="forget" href="command:vtuneLite.forgetRecentResult?${args(entry.dir)}" ` +
    "title=\"Remove from this list\" aria-label=\"Remove from this list\">" +
    "<span class=\"codicon codicon-close\"></span></a></li>"
  );
}

/** One string argument, encoded for a `command:` URI's query. */
function args(value: string): string {
  return encodeURIComponent(JSON.stringify([value]));
}

/** The `command:` URI a prerequisite's fix runs, argument and all. */
function fixUri(fix: PrerequisiteFix): string {
  return `command:${fix.command}${fix.arg === undefined ? "" : `?${args(fix.arg)}`}`;
}
