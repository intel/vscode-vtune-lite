/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  compareVersions,
  releaseNotesFor,
  renderChangelogMarkdown,
  renderWhatsNewBody,
  shouldShowWhatsNew
} from "../src/whatsNew";

// out-test/test/ at run time, so the repo root is two levels up.
const ROOT = path.resolve(__dirname, "..", "..");

// The shape of CHANGELOG.md, transcribed from its 0.8.1 and 0.8.2 sections (shortened).
const CHANGELOG = [
  "# Change Log",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "- Something not released yet.",
  "",
  "## [0.8.2] - 2026-12-09",
  "",
  "### Changed",
  "- The README, which is also the extension's Marketplace page, shows the launcher, the embedded",
  "  timeline and the `metrics_<N>.csv` chart with a",
  "  screenshot each.",
  "- The overview deck has two more slides.",
  "",
  "## [0.8.1] - 2026-12-08",
  "",
  "### Changed",
  "- No change in behaviour: code comments and documentation only.",
  ""
].join("\r\n");

test("compareVersions orders releases, and a prerelease before its release", () => {
  assert.ok((compareVersions("0.8.3", "0.8.2") ?? 0) > 0);
  assert.ok((compareVersions("0.10.0", "0.9.9") ?? 0) > 0, "numeric, not string, order");
  assert.ok((compareVersions("0.8.2", "1.0.0") ?? 0) < 0);
  assert.equal(compareVersions("0.8.2", "0.8.2"), 0);
  assert.ok((compareVersions("0.9.0-rc.1", "0.9.0") ?? 0) < 0);
  assert.ok((compareVersions("0.9.0-rc.1", "0.8.9") ?? 0) > 0);
  assert.equal(compareVersions("not a version", "0.8.2"), undefined);
});

test("shouldShowWhatsNew: first installation and upgrades open it, nothing else does", () => {
  const base = { current: "0.8.3", enabled: true, testHost: false };
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: undefined }), true, "first installation");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: "0.8.2" }), true, "upgrade");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: "0.8.3" }), false, "restart of the same version");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: "0.9.0" }), false, "downgrade");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: 42 }), true, "a stored non-version is a leftover");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: undefined, enabled: false }), false, "setting off");
  assert.equal(shouldShowWhatsNew({ ...base, lastShown: undefined, testHost: true }), false, "test host");
  assert.equal(shouldShowWhatsNew({ ...base, current: "", lastShown: undefined }), false, "no version to record");
});

test("releaseNotesFor takes exactly the version's section, CRLF or not", () => {
  const notes = releaseNotesFor(CHANGELOG, "0.8.2");
  assert.ok(notes);
  assert.equal(notes.date, "2026-12-09");
  assert.match(notes.markdown, /^### Changed\n- The README/);
  assert.match(notes.markdown, /two more slides\.$/);
  assert.doesNotMatch(notes.markdown, /No change in behaviour|not released yet/);
  assert.equal(releaseNotesFor(CHANGELOG, "0.8.1")?.markdown, "### Changed\n- No change in behaviour: code comments and documentation only.");
  assert.equal(releaseNotesFor(CHANGELOG, "0.8.3"), undefined, "not [Unreleased] in its place");
  assert.equal(releaseNotesFor(CHANGELOG, "0.8"), undefined);
});

test("renderChangelogMarkdown joins wrapped items, renders inline markup and escapes the rest", () => {
  const html = renderChangelogMarkdown(releaseNotesFor(CHANGELOG, "0.8.2")?.markdown ?? "");
  assert.equal(
    html,
    "<h3>Changed</h3>\n<ul><li>The README, which is also the extension's Marketplace page, shows the launcher, " +
      "the embedded timeline and the <code>metrics_&lt;N&gt;.csv</code> chart with a screenshot each.</li>" +
      "<li>The overview deck has two more slides.</li></ul>"
  );
  assert.equal(
    renderChangelogMarkdown("A **Running** view <script>x</script>, see [docs](https://example.com/a?b=1&c=\"2\").\n\n" +
      "[bad](command:vtuneLite.launch) and `**not bold**`"),
    "<p>A <strong>Running</strong> view &lt;script&gt;x&lt;/script&gt;, see " +
      "<a href=\"https://example.com/a?b=1&amp;c=&quot;2&quot;\">docs</a>.</p>\n" +
      "<p>[bad](command:vtuneLite.launch) and <code>**not bold**</code></p>"
  );
});

test("renderWhatsNewBody shows the version, its notes and the tutorial link", () => {
  const links = {
    tutorial: "command:workbench.action.openWalkthrough?x",
    sideBar: "command:workbench.view.extension.vtuneLite",
    changelog: "command:vtuneLite.openChangelog",
    setting: "command:vtuneLite.openSetting?y"
  };
  const html = renderWhatsNewBody("0.8.2", releaseNotesFor(CHANGELOG, "0.8.2"), links);
  assert.match(html, /<h1>What's New in VTune Lite 0\.8\.2<\/h1>/);
  assert.match(html, /2026-12-09/);
  assert.match(html, /two more slides/);
  for (const link of Object.values(links)) {
    assert.ok(html.includes(`href="${link}"`), link);
  }
  assert.match(renderWhatsNewBody("0.8.3", undefined, links), /no entry for this version/);
  assert.doesNotMatch(renderWhatsNewBody("<b>", undefined, links), /<b>/, "the version is escaped");
});

test("the shipped CHANGELOG.md has a section for the manifest's version", () => {
  // The page reads its notes from there: a version bumped without its notes would open on an
  // empty page for every user who updates.
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version as string;
  const notes = releaseNotesFor(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), version);
  assert.ok(notes?.markdown, `CHANGELOG.md has no [${version}] section`);
});
