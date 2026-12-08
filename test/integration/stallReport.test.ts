/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * `stallAnalysis` end to end: a tree node's arguments in, a panel out. One tab per (run,
 * kernel) pair, which is what lets two kernels be compared side by side, so the tab COUNT is
 * the assertion throughout.
 *
 * Not asserted: that the report says the right thing. Its model comes from `stallCsv`, already
 * unit-tested. Only a host can show whether the command reaches the panel at all.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  APP_PID,
  GEMM_KERNEL_ID,
  OTHER_PID,
  REDUCE_KERNEL_ID,
  closeAllEditors,
  closeRun,
  makeRun,
  metricsCsvOf,
  openRun,
  STALL_VIEW,
  staysFalse,
  waitFor,
  webviewTabs
} from "./fixture";

/** The fixture's kernels, by the device + pid + kernel id a tree node or a trace link names them with. */
const GEMM = { device: 0, pid: APP_PID, kernelId: GEMM_KERNEL_ID };
const OTHER_GEMM = { device: 0, pid: OTHER_PID, kernelId: GEMM_KERNEL_ID };
const REDUCE = { device: 0, pid: APP_PID, kernelId: REDUCE_KERNEL_ID };

/**
 * The tab titles `runStallAnalysis` builds once the CSV has named the kernel. The separator is
 * an em dash, written as an escape so this file carries no literal one. The two GEMMs share a
 * name across two processes, and every kernel is sampled on both devices, so a title carries what
 * differs among its namesakes: the kernel id, the pid when another process has it, the device.
 */
const GEMM_TAB = `Stall \u2014 GEMM \u00b7 kernel id ${GEMM_KERNEL_ID} (pid ${APP_PID}, device 0)`;
const OTHER_GEMM_TAB = `Stall \u2014 GEMM \u00b7 kernel id ${GEMM_KERNEL_ID} (pid ${OTHER_PID}, device 0)`;
const GEMM_DEVICE1_TAB = `Stall \u2014 GEMM \u00b7 kernel id ${GEMM_KERNEL_ID} (pid ${APP_PID}, device 1)`;
const REDUCE_TAB = `Stall \u2014 REDUCE \u00b7 kernel id ${REDUCE_KERNEL_ID} (device 0)`;

function reportCount(): number {
  return webviewTabs(STALL_VIEW).length;
}

function labels(): string[] {
  return webviewTabs(STALL_VIEW).map((t) => t.label);
}

suite("stall report", () => {
  /** A `--stall-sampling` capture, and a `--metric-query` one that has no stalls to show. */
  let stallDir: string;
  let perfDir: string;
  let csv: string;

  suiteSetup(async () => {
    stallDir = makeRun();
    // A real perf capture: blocks under a `Kernel, GlobalInstanceId` header, no instruction
    // column, `--metric-query` in its args. Rejected by `classifyMetricsRun` and by the header
    // sniff independently.
    perfDir = makeRun({ mode: "perf" });
    csv = metricsCsvOf(stallDir)[0];
    await openRun(stallDir);
    await openRun(perfDir);
  });

  // Each test starts with no tabs, so the counts are absolute and every test runs on its own
  // from the Test Explorer. Disposal is also what frees a panel's slot in the static map.
  teardown(async () => {
    await closeAllEditors();
  });

  suiteTeardown(async () => {
    await closeRun(stallDir);
    await closeRun(perfDir);
    // Disposal is what removes a panel from StallReportPanel's static map, so this is not
    // cosmetic: without it the next file would inherit these tabs.
    await closeAllEditors();
  });

  test("a kernel opens its report, titled after the name the CSV gives it", async () => {
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => reportCount() === 1, "one stall report tab");
    // The tab opens under the ids and is renamed once the CSV has been read.
    await waitFor(() => labels()[0] === GEMM_TAB, `the tab titled ${GEMM_TAB}`);
  });

  test("the same kernel focuses its report rather than opening a second", async () => {
    const open = { runId: stallDir, ...GEMM, csv };
    // Opened here, not inherited from the test above, or a single invocation would look like
    // a pass while never reaching the reveal-instead-of-create branch.
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", open);
    await waitFor(() => reportCount() === 1, "the first stall report tab");
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", open);
    await staysFalse(() => reportCount() !== 1, "the report count leaving 1", 500);
    await waitFor(() => labels()[0] === GEMM_TAB, `the tab titled ${GEMM_TAB}`);
  });

  test("a second kernel gets its own report", async () => {
    // Keyed by (runId, pid, kernel id), so the two coexist. This is also what makes the previous
    // test's assertion mean "focused", rather than "opens nothing at all".
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => reportCount() === 1, "the first kernel's report");
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...REDUCE, csv });
    await waitFor(() => reportCount() === 2, "a second stall report tab");
    await waitFor(() => labels().includes(REDUCE_TAB), `a tab titled ${REDUCE_TAB} among ${labels().join(", ")}`);
  });

  test("the same pid and kernel id on another device gets its own report", async () => {
    // A key without the device folded both devices into one tab, which then showed the
    // assembly of more than one kernel.
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => reportCount() === 1, "the device 0 report");
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...GEMM, device: 1, csv });
    await waitFor(() => reportCount() === 2, "the device 1 report");
    await waitFor(
      () => labels().includes(GEMM_TAB) && labels().includes(GEMM_DEVICE1_TAB),
      `tabs titled ${GEMM_TAB} and ${GEMM_DEVICE1_TAB} among ${labels().join(", ")}`
    );
  });

  test("two kernels of one name get their own reports", async () => {
    // The fixture's second GEMM is another process's kernel id 120: a report keyed by name
    // would fold the two into one tab, and a title without the pid would not tell them apart.
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...GEMM, csv });
    await waitFor(() => reportCount() === 1, "the first GEMM's report");
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir, ...OTHER_GEMM, csv });
    await waitFor(() => reportCount() === 2, "the second GEMM's report");
    await waitFor(
      () => labels().includes(GEMM_TAB) && labels().includes(OTHER_GEMM_TAB),
      `tabs titled ${GEMM_TAB} and ${OTHER_GEMM_TAB} among ${labels().join(", ")}`
    );
  });

  test("a run that is not open opens nothing", async () => {
    const before = reportCount();
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: "/nonexistent/run", ...GEMM, csv });
    await staysFalse(() => reportCount() > before, "a report for an unopened run", 500);
  });

  test("no kernel opens nothing", async () => {
    const before = reportCount();
    // A tree node always carries the ids; a `command:` link in a trace need not.
    await vscode.commands.executeCommand("vtuneLite.stallAnalysis", { runId: stallDir });
    await staysFalse(() => reportCount() > before, "a report with no kernel named", 500);
  });

  test("a capture without --stall-sampling opens nothing", async () => {
    const before = reportCount();
    // NOT awaited: this path reports itself with a notification, and a notification is
    // only dismissed by the user or by clearing it.
    void vscode.commands.executeCommand("vtuneLite.stallAnalysis", {
      runId: perfDir,
      ...GEMM,
      csv: metricsCsvOf(perfDir)[0]
    });
    await staysFalse(() => reportCount() > before, "a report for a perf capture", 500);
    await vscode.commands.executeCommand("notifications.clearAll");
  });
});
