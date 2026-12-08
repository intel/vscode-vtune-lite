/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * `ResultsTreeProvider`, which imports `vscode` for `TreeItem` and `ThemeIcon` alone and so
 * has never had a test. The provider here is a FRESH one: it holds no module-level state, so a
 * second instance is harmless and these assertions stay independent of the live tree.
 *
 * The shape under test is vtune-lite's real one, TWO sibling folders per run, so the tree is a
 * level deeper than one folder would make it and dirs-before-files must hold at both.
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { ResultNode, ResultsTreeProvider } from "../../src/resultsTree";
import { NAMES_FILE } from "../../src/experimentNames";
import { scanRun } from "../../src/runDiscovery";
import { APP_PID, GEMM_KERNEL_ID, OTHER_PID, REDUCE_KERNEL_ID, makeRun, metricsCsvOf, runFile, samePath } from "./fixture";

/** The group labels a past request described. The tree is a filesystem mirror and has
 *  never had them; asserted absent so a future regrouping cannot land unnoticed. Matched
 *  case-sensitively, which is load-bearing: a real run has a folder named `metrics`. */
const NEVER_GROUPED = ["Configuration", "Reports", "Traces", "Metrics"];

function labelOf(node: ResultNode): string {
  const label = node.label;
  return typeof label === "string" ? label : (label?.label ?? "");
}

/** Every label in the whole tree, expanding everything. */
function allLabels(provider: ResultsTreeProvider, roots: ResultNode[]): string[] {
  const labels: string[] = [];
  const walk = (nodes: ResultNode[]): void => {
    for (const node of nodes) {
      labels.push(labelOf(node));
      walk(provider.getChildren(node));
    }
  };
  walk(roots);
  return labels;
}

function byLabel(nodes: ResultNode[]): Map<string, ResultNode> {
  return new Map(nodes.map((n) => [labelOf(n), n]));
}

suite("results tree", () => {
  let dir: string;
  let provider: ResultsTreeProvider;
  let root: ResultNode;
  /** The `vtune-lite.<pid>` control folder and the `<app>.<pid>` app folder, the run's two
   *  children. Directories sort first and then case-insensitively, so `vtune-lite.34` leads. */
  let control: ResultNode;
  let app: ResultNode;

  suiteSetup(() => {
    dir = makeRun();
    // Both are written before the scan: they are what the two filters below must drop.
    fs.writeFileSync(path.join(dir, NAMES_FILE), "{}\n");
    fs.writeFileSync(path.join(dir, "truncated.txt"), "");

    provider = new ResultsTreeProvider();
    assert.equal(provider.add(dir), 1, "the fixture should have content the tree shows");
    root = provider.getChildren()[0];
    [control, app] = provider.getChildren(root);
  });

  test("the app folder is not mistaken for a second control folder", () => {
    // `CONTROL_RE` matches only `[rank_N.]vtune-lite.<pid>`, so a sibling `ze_gemm.41` is not a
    // second run. Asserted because the alternative is a MODAL dialog, which blocks the
    // workbench and would wedge teardown for every file after this one.
    assert.equal(scanRun(dir).multipleRuns, false);
  });

  test("the run root is replayable", () => {
    // run_config.json carries an `app`, so `.replayable`. NOT `.mergeable`: a capture writes
    // one timeline trace, and merging needs two of one format.
    assert.equal(root.contextValue, "vtuneLite.run.replayable");
    assert.equal(labelOf(root), path.basename(dir));
  });

  test("a second trace of one format makes the run mergeable", () => {
    // `oskmd.json` is the KMD timeline, Chrome-JSON like the main trace, so the two merge.
    // The suffixes compose unanchored, so package.json's `when` regexes match either order.
    const mergeable = new ResultsTreeProvider();
    mergeable.add(makeRun({ kmdTrace: true }));
    assert.equal(mergeable.getChildren()[0].contextValue, "vtuneLite.run.replayable.mergeable");
  });

  test("the names file and empty files are not shown", () => {
    // `.vtune-lite-vscode.json` belongs to the extension and `truncated.txt` is 0 bytes,
    // which is what an interrupted capture leaves behind. What remains is the run's two
    // real folders.
    assert.deepEqual(provider.getChildren(root).map(labelOf), ["vtune-lite.34", "ze_gemm.41"]);
  });

  test("the console log sits at the run root, not in either folder", () => {
    // The EXTENSION writes it, before vtune-lite has created anything, so `prepareConsoleLog`
    // joins it onto the opened directory itself. It is in `isShownFile`'s allowlist, so it
    // appears as an ordinary file beside the two folders rather than inside one.
    const withLog = new ResultsTreeProvider();
    withLog.add(makeRun({ consoleLog: true }));
    const root = withLog.getChildren()[0];
    assert.deepEqual(withLog.getChildren(root).map(labelOf), [
      "vtune-lite.34",
      "ze_gemm.41",
      "vtune-lite-console.log"
    ]);
  });

  test("expanding a folder gives directories before files", () => {
    // The rule holds at both levels, and the root's own children are both directories,
    // which is the shape `--result-dir` actually produces.
    const inControl = provider.getChildren(control);
    assert.deepEqual(inControl.map(labelOf), ["metrics", "run_config.json"]);
    assert.equal(inControl[0].contextValue, "vtuneLite.dir");

    assert.deepEqual(provider.getChildren(app).map(labelOf), [
      "chrome_trace.json",
      "device_timing.txt",
      "host_timing.txt"
    ]);
  });

  test("traces and plain files get different contextValues, and both open through vtuneLite.openFile", () => {
    // The trace and the reports are in the app folder; run_config.json is in the control
    // folder. Two maps, because that split is the thing being asserted.
    const inApp = byLabel(provider.getChildren(app));
    const inControl = byLabel(provider.getChildren(control));
    const trace = inApp.get("chrome_trace.json");
    // The two contextValues are what package.json uses to offer "Open in Perfetto
    // (trace_processor)" on traces alone.
    assert.equal(trace?.contextValue, "vtuneLite.traceFile");
    assert.equal(inApp.get("device_timing.txt")?.contextValue, "vtuneLite.file");
    // run_config.json is a .json that is NOT a trace, which is the whole point of
    // traceFormat.ts's stem list.
    assert.equal(inControl.get("run_config.json")?.contextValue, "vtuneLite.file");

    assert.equal(trace?.command?.command, "vtuneLite.openFile");
    const arg = trace?.command?.arguments?.[0] as vscode.Uri;
    assert.ok(arg instanceof vscode.Uri);
    // `samePath`, because a round trip through `Uri` lowercases the Windows drive letter.
    const wanted = runFile(dir, "chrome_trace.json");
    assert.ok(samePath(arg.fsPath, wanted), `${arg.fsPath} should be ${wanted}`);
  });

  test("EU Stall leads the metrics folder", () => {
    const metrics = provider.getChildren(control)[0];
    const children = provider.getChildren(metrics);
    // The analysis first, the CSVs it was read from after.
    assert.deepEqual(children.map(labelOf), ["EU Stall", "metrics_0.csv", "metrics_1.csv"]);
    assert.equal(children[0].contextValue, "vtuneLite.eustall");
  });

  test("the tree has no synthetic grouping", () => {
    const labels = allLabels(provider, provider.getChildren());
    for (const group of NEVER_GROUPED) {
      assert.ok(!labels.includes(group), `the tree should not group under "${group}"`);
    }
  });

  test("a kernel node is one device + pid + kernel id, counts its distinct instructions and carries its report's arguments", () => {
    const metrics = provider.getChildren(control)[0];
    const stall = provider.getChildren(metrics)[0];
    const kernels = provider.getChildren(stall);
    // One node per device + pid + kernel id, in CSV order (device 0's CSV, then device 1's): the
    // second GEMM (other pid, same kernel id) is its own node, not folded into the first by
    // name, and neither is a kernel sampled on both devices.
    assert.deepEqual(kernels.map(labelOf), ["GEMM", "REDUCE", "GEMM", "GEMM", "REDUCE", "GEMM"]);

    const gemm = kernels[0];
    assert.equal(gemm.contextValue, "vtuneLite.kernel");
    // TWO distinct instructions from TWO rows of device 0's CSV. The ids lead the description
    // because other GEMMs exist, from another process and on another device, which is why the
    // pid and the device join the kernel id.
    assert.equal(gemm.description, `kernel id ${GEMM_KERNEL_ID} (pid ${APP_PID}, device 0) · 2 instrs`);
    // The singular, and the device alone: the other REDUCE is the same kernel on device 1.
    assert.equal(kernels[1].description, `kernel id ${REDUCE_KERNEL_ID} (device 0) · 1 instr`);
    assert.equal(kernels[2].description, `kernel id ${GEMM_KERNEL_ID} (pid ${OTHER_PID}, device 0) · 1 instr`);
    assert.equal(kernels[3].description, `kernel id ${GEMM_KERNEL_ID} (pid ${APP_PID}, device 1) · 2 instrs`);
    assert.equal(gemm.command?.command, "vtuneLite.stallAnalysis");
    assert.deepEqual(gemm.command?.arguments, [
      { runId: dir, device: 0, pid: APP_PID, kernelId: GEMM_KERNEL_ID, csv: metricsCsvOf(dir)[0] }
    ]);
    assert.equal(provider.getChildren(gemm).length, 0);
  });

  test("a kernel node's tooltip carries its device timing and its device", () => {
    const stall = provider.getChildren(provider.getChildren(control)[0])[0];
    const tooltip = String(provider.getChildren(stall)[0].tooltip);
    assert.ok(tooltip.startsWith("GEMM"), "the full kernel name leads the tooltip");
    // Joined through bareKernelName, past the quotes vtune-lite writes, thousands-separated.
    // The CSV is under the CONTROL folder and the report under the APP folder, so this only
    // works because `deviceTimingFor` searches the whole RunModel, not the CSV's directory.
    assert.ok(tooltip.includes("Calls"), `no timing in:\n${tooltip}`);
    assert.ok(tooltip.includes("25,811,561"), `no formatted device time in:\n${tooltip}`);
    assert.ok(tooltip.includes("2 sampled instructions"), tooltip);
    // This device's samples for this kernel alone, 4,914; the other GEMM's 5 and the other
    // device's 4,914 belong to their own nodes. `Active[Events]` (12 a row) is deliberately NOT in the total, which is the
    // only place that exclusion is observable.
    assert.ok(tooltip.includes("4,914 stall events"), tooltip);
    assert.ok(tooltip.includes(`device 0, pid ${APP_PID}, kernel id ${GEMM_KERNEL_ID}`), tooltip);
    assert.ok(tooltip.includes("4 kernels share this name"), tooltip);
    // The other GEMM ran in another process, whose app folder holds no device_timing.txt:
    // the APP process's GEMM row is not its timing.
    const other = String(provider.getChildren(stall)[2].tooltip);
    assert.ok(other.includes(`pid ${OTHER_PID}`), other);
    assert.ok(!other.includes("Calls"), `another process's timing in:\n${other}`);
  });

  test("a path always yields the same node instance", () => {
    // TreeView.reveal matches by object identity, so rebuilding per getChildren would
    // make reveal silently fail (the `nodeCache` comment in `resultsTree.ts`).
    const first = provider.getChildren(control);
    const second = provider.getChildren(control);
    assert.equal(first.length, second.length);
    for (let i = 0; i < first.length; i++) {
      assert.equal(first[i], second[i]);
    }
    // By label, not by index: an index would start pointing at the `metrics` directory if
    // the child order ever changed, and findFileNode is about files.
    const config = byLabel(first).get("run_config.json");
    assert.ok(config);
    assert.equal(provider.findFileNode(config.fsPath), config);
  });

  test("add is additive and remove shrinks the tree", () => {
    const other = makeRun({ mode: "perf" });
    assert.equal(provider.getChildren().length, 1);
    provider.add(other);
    assert.equal(provider.getChildren().length, 2);
    assert.equal(provider.findRunById(other)?.rootDir, other);

    assert.equal(provider.remove(other), true);
    assert.equal(provider.getChildren().length, 1);
    assert.equal(provider.findRunById(other), undefined);
    // Removing a folder that is not shown is a no-op, not a throw.
    assert.equal(provider.remove(other), false);
    assert.equal(provider.hasRuns(), true);
  });

  test("a perf capture offers no EU Stall node, for both of its own reasons", () => {
    // Rejected twice over: `classifyMetricsRun` reads the args, the header sniff reads the
    // file. The old fixture put a stall-shaped CSV under a perf config, which vtune-lite never
    // emits, so only the first gate was ever exercised.
    const perf = new ResultsTreeProvider();
    const perfDir = makeRun({ mode: "perf" });
    perf.add(perfDir);
    const perfRoot = perf.getChildren()[0];
    const labels = allLabels(perf, [perfRoot]);
    assert.ok(!labels.includes("EU Stall"), labels.join(", "));
    // metrics/ moves to the APP folder for a perf capture, which is also real.
    assert.ok(metricsCsvOf(perfDir)[0].includes(`${path.sep}ze_gemm.41${path.sep}`));
    assert.ok(labels.includes("device_timeline.txt"), labels.join(", "));
  });
});
