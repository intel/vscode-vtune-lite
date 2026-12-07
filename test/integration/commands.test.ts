/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The command handlers, driven through `executeCommand` against the LIVE extension. No
 * command returns a value, so every assertion is a side effect: a tab in `tabGroups`, or the
 * active editor. `stallAnalysis` doubles as the probe for "is this run in the live tree",
 * since it goes through `findRunById`.
 *
 * Excluded suite-wide, each awaiting a dialog that never resolves headless: `openResult`,
 * `renameExperiment`, `showRuntimeStatus`, `openLargeTrace`, and `launch`/`replayRun` before
 * the stub is in place.
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as vscode from "vscode";
import * as path from "node:path";
import { mergedTracePath, scanRun } from "../../src/runDiscovery";
import {
  APP_PID,
  GEMM_KERNEL_ID,
  activeEditorIs,
  appDir,
  buildDir,
  closeAllEditors,
  closeRun,
  hasWebview,
  makeRun,
  metricsCsvOf,
  openRun,
  PERFETTO_VIEW,
  PERF_VIEW,
  runFile,
  samePath,
  sourceDir,
  STALL_VIEW,
  staysFalse,
  waitFor,
  webviewTabs
} from "./fixture";

suite("commands", () => {
  let dir: string;
  let csv: string;

  suiteSetup(async () => {
    dir = makeRun();
    csv = metricsCsvOf(dir)[0];
    // Seeded HERE, not in the first test, so every test in this file runs on its own from
    // the Test Explorer. `openRun` is idempotent (`provider.add` overwrites its entry), so
    // the first test still asserts the seeding for real rather than relying on this.
    await openRun(dir);
  });

  // Every test starts with no tabs, so "a tab appeared" always means this test opened it.
  teardown(async () => {
    await closeAllEditors();
  });

  suiteTeardown(async () => {
    await closeRun(dir);
    await closeAllEditors();
  });

  test("openRecentResult seeds the live tree", async () => {
    // A run `suiteSetup` has NOT opened. Using `dir` would make this vacuous: the report
    // would appear off the back of the setup's seeding even if the command were a no-op.
    const fresh = makeRun();
    await openRun(fresh);
    // Only reachable if the run is in the live provider, which is the assertion.
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
      runId: fresh,
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID,
      csv: metricsCsvOf(fresh)[0]
    });
    await waitFor(() => hasWebview(STALL_VIEW), "the stall report of a seeded run");
    await closeRun(fresh);
  });

  test("openRecentResult ignores a non-string argument", async () => {
    // The palette cannot reach it (see package.json's commandPalette), but a keybinding
    // or another extension can, so the guard has to hold.
    await vscode.commands.executeCommand("vtuneLite.openRecentResult", undefined);
    await vscode.commands.executeCommand("vtuneLite.openRecentResult", 42);
    await staysFalse(() => hasWebview(STALL_VIEW), "a stall report", 300);
  });

  test("openRecentResult on a deleted folder opens nothing", async () => {
    const gone = makeRun();
    fs.rmSync(gone, { recursive: true, force: true });
    // NOT awaited: `confirmStillOnDisk` offers a "Remove from the List" button, and a
    // buttoned notification never resolves on its own in a headless host. Clearing the
    // notifications is what dismisses it.
    void vscode.commands.executeCommand("vtuneLite.openRecentResult", gone);
    await vscode.commands.executeCommand("notifications.clearAll");
    await staysFalse(() => hasWebview(STALL_VIEW), "a stall report for a deleted folder", 300);
  });

  test("openFile shows a report in a text editor", async () => {
    const report = runFile(dir, "device_timing.txt");
    await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(report));
    await waitFor(
      () => activeEditorIs(report),
      `${report} in the active editor`
    );
  });

  test("openFile shows run_config.json in a text editor, not in Perfetto", async () => {
    // A `.json` that is not a trace: the `isTraceFileName` stem list is what keeps it out
    // of the Perfetto branch (see traceFormat.ts).
    const config = runFile(dir, "run_config.json");
    await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(config));
    await waitFor(
      () => activeEditorIs(config),
      `${config} in the active editor`
    );
    assert.equal(hasWebview(PERFETTO_VIEW), false);
  });

  test("refresh re-scans without dropping the run", async () => {
    await vscode.commands.executeCommand("vtuneLite.refresh");
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
      runId: dir,
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID,
      csv
    });
    await waitFor(() => hasWebview(STALL_VIEW), "the stall report after a refresh");
  });

  test("showLog resolves", async () => {
    await vscode.commands.executeCommand("vtuneLite.showLog");
  });

  test("openSetting resolves", async () => {
    await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.path");
  });

  test("forgetRecentResult resolves", async () => {
    // The welcome page's other half. Dropping the entry does not close the run.
    await vscode.commands.executeCommand("vtuneLite.forgetRecentResult", dir);
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
      runId: dir,
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID,
      csv
    });
    await waitFor(() => hasWebview(STALL_VIEW), "the stall report of a still-open run");
  });

  test("openSourceRef opens the kernel source at the stalled line", async () => {
    // What a `command:` link in the stall report fires. The CSV's `Source` is relative
    // (`gemm.cl:6:21`) and the run has no `.bin`, so the lookup by name finds it beside the application recorded in
    // run_config.json, with no workspace search and no dialog.
    const withSource = makeRun({ appOnDisk: true });
    await openRun(withSource);
    const source = path.join(appDir(withSource), "gemm.cl");
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", {
      runId: withSource,
      file: "gemm.cl",
      line: 6,
      column: 21,
      kernel: "GEMM"
    });
    await waitFor(
      () => activeEditorIs(source),
      `${source} in the active editor`
    );
    // Debug info is 1-based and VS Code positions are 0-based, so line 6 is index 5.
    assert.equal(vscode.window.activeTextEditor?.selection.active.line, 5);
    assert.equal(vscode.window.activeTextEditor?.selection.active.character, 20);
    await closeRun(withSource);
  });

  test("openSourceRef finds the source under the run's recorded source folder", async () => {
    // The DWARF path exists nowhere here and the file is not beside the app; the recorded
    // root is searched by longest tail, so `ze_gemm_scenarios/gemm.cl` is the one hit.
    const elsewhere = makeRun({ sourceElsewhere: true });
    await openRun(elsewhere);
    const source = path.join(sourceDir(elsewhere), "ze_gemm_scenarios", "gemm.cl");
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", {
      runId: elsewhere,
      file: "/localdisk/build/tools/vtune-lite/test/cpp_test/ze_gemm_scenarios/./gemm.cl",
      line: 7,
      column: 9,
      kernel: "GEMM"
    });
    await waitFor(() => activeEditorIs(source), `${source} in the active editor`);
    assert.equal(vscode.window.activeTextEditor?.selection.active.line, 6);
    await closeRun(elsewhere);
  });

  test("openSourceRef follows the kernel's DWARF to its source", async () => {
    // The stall report's link carries the kernel's triple, so the jump reads the `.bin` beside its
    // `.asm`. A same-named decoy elsewhere in the workspace would otherwise raise a pick list,
    // which no test can answer; the DWARF path makes it the one file.
    const withBin = makeRun({ kernelBin: "debug" });
    const decoy = path.join(path.dirname(withBin), "decoy", "gemm.cl");
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.writeFileSync(decoy, "// not the kernel's source\n");
    await openRun(withBin);
    const source = path.join(buildDir(withBin), "gemm.cl");
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", {
      runId: withBin,
      file: "gemm.cl",
      line: 7,
      column: 9,
      kernel: "GEMM",
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID
    });
    await waitFor(() => activeEditorIs(source), `${source} in the active editor`);
    assert.equal(vscode.window.activeTextEditor?.selection.active.line, 6);
    await closeRun(withBin);
  });

  test("openSourceRef opens a DWARF path outside the workspace without asking", async () => {
    // A modal here would wedge the run (invariant 18), so reaching the editor is the assertion.
    const outside = makeRun({ kernelBin: "debug", buildOutsideWorkspace: true });
    await openRun(outside);
    const source = path.join(buildDir(outside), "gemm.cl");
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", {
      runId: outside,
      file: "gemm.cl",
      line: 6,
      kernel: "GEMM",
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID
    });
    await waitFor(() => activeEditorIs(source), `${source} in the active editor`);
    await closeRun(outside);
  });

  test("openSourceRef keeps a relative spelling's folders when looking beside the app", async () => {
    // The DWARF's `<build>/inc/gemm.cl` is gone; beside the app, `inc/gemm.cl` is the kernel's
    // and the bare `gemm.cl` there (`appOnDisk`) a same-named decoy.
    const run = makeRun({ appOnDisk: true, kernelBin: "debug", debugFile: "inc/gemm.cl" });
    const source = path.join(appDir(run), "inc", "gemm.cl");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, fs.readFileSync(path.join(appDir(run), "gemm.cl")));
    await openRun(run);
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", {
      runId: run,
      file: "inc/gemm.cl",
      line: 6,
      kernel: "GEMM",
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID
    });
    await waitFor(() => activeEditorIs(source), `${source} in the active editor`);
    await closeRun(run);
  });

  test("openSourceRef with a bad request is a no-op", async () => {
    // The handler guards on the shape before touching the filesystem, so a malformed link
    // cannot reach the source lookup and its dialogs.
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", undefined);
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", { file: "gemm.cl" });
    await vscode.commands.executeCommand("vtuneLite.openSourceRef", { line: 6 });
  });

  test("mergeTraces merges the run's traces and opens the result", async () => {
    // Two traces of one format, as the command's `when` requires. The merge runs in-process
    // (mergeTraceCore), so this covers the whole path: the merge, `mergedTracePath`'s
    // location, the re-scan, and the Perfetto handoff.
    const twoTraces = makeRun({ kmdTrace: true });
    await openRun(twoTraces);
    const run = scanRun(twoTraces);
    assert.equal(run.files.traces.length, 2);
    const merged = mergedTracePath(twoTraces, run.files.traces);

    // Open the run's OWN chrome_trace.json first. The merged file has the same base name, so
    // its tab has the same label and a label match could not tell the two apart; a SECOND tab
    // can, because panels are keyed by path and re-opening the same path only focuses.
    await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(run.files.traces[0]));
    await waitFor(() => webviewTabs(PERFETTO_VIEW).length === 1, "the run's own trace");

    await vscode.commands.executeCommand("vtuneLite.mergeTraces", { run });
    await waitFor(
      () => webviewTabs(PERFETTO_VIEW).length === 2,
      "a second Perfetto tab, for the merged trace at a different path"
    );
    // Both inputs' events, GEMM then kmd, in one parseable trace.
    const events = (JSON.parse(fs.readFileSync(merged, "utf8")) as { traceEvents: { name: string }[] }).traceEvents;
    assert.deepEqual(events.map((e) => e.name).sort(), ["GEMM", "kmd"]);
    // The merge output must not become a merge INPUT on the next re-scan.
    assert.equal(scanRun(twoTraces).files.traces.length, 2);
    await closeRun(twoTraces);
  });

  test("perfDrilldown charts a perf capture's CSV in its own tab", async () => {
    // What the inline icon of a perf run's `metrics_<N>.csv` fires, and what a kernel's
    // per-kernel link in Perfetto reaches through `openPerfDrilldown`: the CSV is read here,
    // no server is started, and the tab is titled after the first instance's kernel.
    const perfDir = makeRun({ mode: "perf" });
    await openRun(perfDir);
    const csv = metricsCsvOf(perfDir)[0];
    await vscode.commands.executeCommand("vtuneLite.perfDrilldown", { runId: perfDir, csv });
    await waitFor(() => hasWebview(PERF_VIEW), "the metrics drilldown of a perf capture");
    const [tab] = webviewTabs(PERF_VIEW);
    assert.match(tab.label, /^Metrics: GEMM #4$/);
    await closeRun(perfDir);
  });

  test("perfDrilldown declines a stall capture, whose links the stall report answers", async () => {
    await vscode.commands.executeCommand("vtuneLite.perfDrilldown", { runId: dir, csv: metricsCsvOf(dir)[0] });
    await staysFalse(() => hasWebview(PERF_VIEW), "a drilldown for a stall capture", 300);
  });

  test("removeExperiment closes the run's tabs and leaves another run's open", async () => {
    // Two runs with the same kernel, so their stall tabs differ by run alone.
    const gone = makeRun();
    const kept = makeRun();
    await openRun(gone);
    await openRun(kept);
    for (const run of [gone, kept]) {
      await vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
        runId: run,
        device: 0,
        pid: APP_PID,
        kernelId: GEMM_KERNEL_ID,
        csv: metricsCsvOf(run)[0]
      });
    }
    await waitFor(() => webviewTabs(STALL_VIEW).length === 2, "a stall report per run");
    await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(runFile(gone, "chrome_trace.json")));
    await waitFor(() => hasWebview(PERFETTO_VIEW), "the removed run's trace");
    const report = runFile(gone, "device_timing.txt");
    await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(report));
    await waitFor(() => activeEditorIs(report), `${report} in the active editor`);
    const reportOpen = (): boolean =>
      vscode.window.tabGroups.all.some((group) =>
        group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && samePath(tab.input.uri.fsPath, report))
      );

    await closeRun(gone);
    await waitFor(
      () => webviewTabs(STALL_VIEW).length === 1 && !hasWebview(PERFETTO_VIEW) && !reportOpen(),
      "only the kept run's stall report"
    );
    await closeRun(kept);
  });

  test("copyPath puts the clicked row's absolute path on the clipboard", async () => {
    // The menu passes the ResultNode; only its fsPath is read. A file row and the run row,
    // since the run's folder is the path the ticket asked for.
    for (const target of [runFile(dir, "device_timing.txt"), dir]) {
      await vscode.env.clipboard.writeText("");
      await vscode.commands.executeCommand("vtuneLite.copyPath", { fsPath: target });
      assert.equal(await vscode.env.clipboard.readText(), target);
    }
  });

  test("removeExperiment drops the run from the live tree", async () => {
    await vscode.commands.executeCommand("vtuneLite.removeExperiment", { run: { rootDir: dir } });
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
      runId: dir,
      device: 0,
      pid: APP_PID,
      kernelId: GEMM_KERNEL_ID,
      csv
    });
    // findRunById now misses, so the handler returns before revealing anything.
    await staysFalse(() => hasWebview(STALL_VIEW), "a stall report for a removed run");
  });
});
