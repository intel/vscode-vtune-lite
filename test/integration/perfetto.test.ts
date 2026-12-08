/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * `vtuneLite.openFile` choosing, from the file name alone, between the Perfetto panel and a
 * text editor. The fork itself (`isTraceFileName`) is unit-tested; what needs a host is that a
 * panel really opens on one side and really does not on the other.
 *
 * OFFLINE-SAFE but not fast: Perfetto loads through the local proxy from `ui.perfetto.dev`, so
 * with no network the webview never reports ready and `postTrace` pays `waitForReady`'s full
 * 5s cap. Only the tab is asserted, never the rendering.
 *
 * `openLargeTrace` excluded: needs a `trace_processor_shell` binary, and otherwise awaits a
 * buttoned error.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  activeEditorIs,
  closeAllEditors,
  closeRun,
  makeRun,
  openRun,
  PERFETTO_VIEW,
  runFile,
  staysFalse,
  waitFor,
  webviewTabs
} from "./fixture";

function traceCount(): number {
  return webviewTabs(PERFETTO_VIEW).length;
}

async function openFile(fsPath: string): Promise<void> {
  await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(fsPath));
}

suite("perfetto", () => {
  let dir: string;

  suiteSetup(async () => {
    // `kmdTrace` adds `oskmd.json` beside `chrome_trace.json`, which is what the
    // two-tabs test below needs. A capture writes one timeline trace, so the second one is
    // opt-in: `--chrome-kmd-logging` is real but takes a path.
    dir = makeRun({ kmdTrace: true });
    // Opened so `findRunByTrace` can attribute the trace. The fixture is a stall capture, so a
    // per-kernel link click would route to the stall report.
    await openRun(dir);
  });

  // Each test starts with no tabs, so every count below is absolute and every test runs on
  // its own from the Test Explorer.
  teardown(async () => {
    await closeAllEditors();
  });

  suiteTeardown(async () => {
    await closeRun(dir);
    await closeAllEditors();
  });

  test("a trace opens in a Perfetto tab", async () => {
    await openFile(runFile(dir, "chrome_trace.json"));
    await waitFor(() => traceCount() === 1, "one Perfetto tab");
    assert.equal(webviewTabs(PERFETTO_VIEW)[0].label, "Perfetto: chrome_trace.json");
  });

  test("a second trace gets its own tab", async () => {
    // Panels are keyed `wasm:<fsPath>`, so two traces of one run are two tabs and can be
    // compared side by side. Both are opened here rather than leaning on the test above.
    await openFile(runFile(dir, "chrome_trace.json"));
    await waitFor(() => traceCount() === 1, "the first Perfetto tab");
    await openFile(runFile(dir, "oskmd.json"));
    await waitFor(() => traceCount() === 2, "a second Perfetto tab");
    const labels = webviewTabs(PERFETTO_VIEW).map((t) => t.label);
    assert.ok(labels.includes("Perfetto: oskmd.json"), labels.join(", "));
  });

  test("re-opening a trace focuses its tab rather than duplicating it", async () => {
    // Both opens are here: panels are keyed by path, so the second must reveal the first
    // rather than add a tab. Asserting `!== 1` and not `> 1` also catches a disposal.
    const trace = runFile(dir, "chrome_trace.json");
    await openFile(trace);
    await waitFor(() => traceCount() === 1, "the first Perfetto tab");
    await openFile(trace);
    await staysFalse(() => traceCount() !== 1, "the Perfetto tab count leaving 1", 500);
  });

  test("a report opens in a text editor, not in Perfetto", async () => {
    const before = traceCount();
    const report = runFile(dir, "host_timing.txt");
    await openFile(report);
    await waitFor(
      () => activeEditorIs(report),
      `${report} in the active editor`
    );
    assert.equal(traceCount(), before, "a .txt report must not reach the Perfetto panel");
  });
});
