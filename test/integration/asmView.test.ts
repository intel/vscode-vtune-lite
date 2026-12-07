/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * `vtuneLite.openAsm` end to end: a kernel node's arguments (or the stall report's triple) in, an
 * assembly view tab out. One tab per (run, `.asm`), so the tab COUNT is the assertion, as in
 * `stallReport.test.ts`.
 *
 * Not asserted: what the listing or the source pane shows. The model is `asmListing`'s, the
 * resolution `asmResolve`'s, both unit-tested; a webview's DOM is not reachable from here. The
 * pane asks for `gemm.cl` on its own when the tab opens, and that lookup must never show a
 * dialog (invariant 18), which these runs exercise: the fixture's app does not exist on disk,
 * so the file is searched for in the workspace, where other files' runs may have left copies.
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  APP_PID,
  ASM_VIEW,
  GEMM_KERNEL_ID,
  closeAllEditors,
  closeRun,
  delay,
  makeRun,
  metricsCsvOf,
  openRun,
  staysFalse,
  waitFor,
  watchRendered,
  webviewTabs
} from "./fixture";

/** The tab title `asmPanelTitle` builds. */
const GEMM_TAB = "Assembly: GEMM";
/** The kernel as a tree node names it (`vtuneLite.stallAnalysis` takes the same pair). */
const GEMM = { pid: APP_PID, kernelId: GEMM_KERNEL_ID };

function viewCount(): number {
  return webviewTabs(ASM_VIEW).length;
}

/** A second `gemm.cl` beside the run, so the workspace holds two and a lookup by name is a tie. */
function writeDecoy(dir: string): void {
  const decoy = path.join(path.dirname(dir), "decoy", "gemm.cl");
  fs.mkdirSync(path.dirname(decoy), { recursive: true });
  fs.writeFileSync(decoy, "// not the kernel's source\n");
}

/**
 * Open GEMM's assembly in a run of its own and report which source-pane messages the webview
 * handled. The pane asks for `gemm.cl` on its own, so the acks say what the lookup concluded:
 * `source` (shown), `sourceUnavailable` (not), `noDebugInfo` (the warning).
 */
async function paneOutcome(opts: Parameters<typeof makeRun>[0]): Promise<(of: string) => boolean> {
  const dir = makeRun(opts);
  writeDecoy(dir);
  await openRun(dir);
  const rendered = await watchRendered();
  try {
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: dir, ...GEMM, csv: metricsCsvOf(dir)[0] });
    await waitFor(() => rendered.saw("asmView", "listing"), "the listing", 15000);
    await waitFor(
      () => ["source", "sourceUnavailable", "noDebugInfo"].some((of) => rendered.saw("asmView", of)),
      "the source pane's outcome",
      15000
    );
    // A late `source` after a `noDebugInfo` would be the bug; give it the time to arrive.
    await delay(500);
    return (of) => rendered.saw("asmView", of);
  } finally {
    rendered.dispose();
    await closeAllEditors();
    await closeRun(dir);
  }
}

suite("assembly view", () => {
  let stallDir: string;
  let csv: string;

  suiteSetup(async () => {
    stallDir = makeRun();
    csv = metricsCsvOf(stallDir)[0];
    await openRun(stallDir);
  });

  teardown(async () => {
    await closeAllEditors();
  });

  suiteTeardown(async () => {
    await closeRun(stallDir);
    // Disposal is what removes a panel from AsmViewPanel's static map (invariant 19).
    await closeAllEditors();
  });

  test("a kernel node opens its assembly", async () => {
    // The node's arguments: pid and kernel id, and the CSV, whose index names the device, so of
    // the two devices' listings exactly one matches.
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => viewCount() === 1, "one assembly view tab");
    assert.equal(webviewTabs(ASM_VIEW)[0].label, GEMM_TAB);
  });

  test("a kernel named by name alone opens the same view", async () => {
    // What a future chart-page or trace request carries: the name narrows to the device's one
    // GEMM listing (the second GEMM block, another pid, has no .asm), so no pick list appears.
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, kernel: "GEMM", csv });
    await waitFor(() => viewCount() === 1, "one assembly view tab");
    assert.equal(webviewTabs(ASM_VIEW)[0].label, GEMM_TAB);
  });

  test("the same kernel focuses its view rather than opening a second", async () => {
    const open = { runId: stallDir, ...GEMM, csv };
    await vscode.commands.executeCommand("vtuneLite.openAsm", open);
    await waitFor(() => viewCount() === 1, "the first assembly view tab");
    await vscode.commands.executeCommand("vtuneLite.openAsm", open);
    await staysFalse(() => viewCount() !== 1, "the view count leaving 1", 500);
  });

  test("the stall report's triple opens the same view", async () => {
    // The report's header link carries (device, pid, kernel id) rather than a CSV; it must land
    // on the kernel node's tab, not beside it.
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => viewCount() === 1, "the kernel node's tab");
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, kernel: "GEMM", device: 0, ...GEMM });
    await staysFalse(() => viewCount() !== 1, "a second tab for the same listing", 500);
    assert.equal(webviewTabs(ASM_VIEW)[0].label, GEMM_TAB);
  });

  test("the other device's listing is its own tab", async () => {
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => viewCount() === 1, "device 0's tab");
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, ...GEMM, device: 1 });
    await waitFor(() => viewCount() === 2, "device 1's tab");
  });

  test("a kernel without a listing opens nothing", async () => {
    const before = viewCount();
    // REDUCE was sampled but vtune-lite wrote no .asm for it. NOT awaited: the path reports itself
    // with a notification, which only the user or `notifications.clearAll` dismisses.
    void vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir, kernel: "REDUCE", csv });
    await staysFalse(() => viewCount() > before, "a view for a kernel with no .asm", 500);
    await vscode.commands.executeCommand("notifications.clearAll");
  });

  test("a run that is not open opens nothing", async () => {
    const before = viewCount();
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: "/nonexistent/run", kernel: "GEMM", csv });
    await staysFalse(() => viewCount() > before, "a view for an unopened run", 500);
  });

  test("without a .bin, two same-named sources leave the pane empty", async () => {
    // The control for the next test: an older capture, the lookup by name, and a tie it must not
    // break by guessing (nor by a pick list, which the pane never shows).
    const saw = await paneOutcome({});
    assert.ok(saw("sourceUnavailable"), "the pane reports no source");
    assert.ok(!saw("source"), "and shows none");
  });

  test("the kernel's DWARF names its source among same-named files", async () => {
    const saw = await paneOutcome({ kernelBin: "debug" });
    assert.ok(saw("source"), "the pane shows the file the .bin names");
    assert.ok(!saw("noDebugInfo"), "with no warning");
  });

  test("a source outside the workspace is shown without asking", async () => {
    // The DWARF path exists on this machine but outside the open folder: the pane shows it (with
    // its label), rather than waiting on the user.
    const saw = await paneOutcome({ kernelBin: "debug", buildOutsideWorkspace: true });
    assert.ok(saw("source"), "the pane shows the file outside the workspace");
    assert.ok(!saw("sourceUnavailable"), "and does not refuse it");
  });

  test("a file outside the workspace that is not source is not shown unasked", async () => {
    // The path comes from the capture: a `gemm.cl` that links to a key must wait for "Show anyway".
    const saw = await paneOutcome({ kernelBin: "debug", buildOutsideWorkspace: true, sourceIsKeyLink: true });
    assert.ok(saw("sourceUnavailable"), "the pane holds the file back");
    assert.ok(!saw("source"), "and shows none of it");
  });

  test("a kernel built without -g warns and shows no source", async () => {
    const saw = await paneOutcome({ kernelBin: "none" });
    assert.ok(saw("noDebugInfo"), "the no-debug-info warning");
    assert.ok(!saw("source"), "and no source");
  });

  test("a malformed argument opens nothing", async () => {
    const before = viewCount();
    // Neither a name nor a triple: the validator refuses it before any run is looked up.
    await vscode.commands.executeCommand("vtuneLite.openAsm", { runId: stallDir });
    await vscode.commands.executeCommand("vtuneLite.openAsm", "GEMM");
    await staysFalse(() => viewCount() > before, "a view for a malformed request", 500);
  });
});
