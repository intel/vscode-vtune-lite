/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Which files the walkthrough's "Open Trace" and "Metrics" buttons offer, and how they are named.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { metricsPicks, multiCaptureRuns, tracePicks } from "../src/resultPicks";
import type { RunModel } from "../src/runDiscovery";

function run(rootDir: string, args: string[], traces: string[], csvs: string[], displayName?: string): RunModel {
  return {
    rootDir,
    id: rootDir,
    label: path.basename(rootDir),
    displayName,
    profilerArgs: args,
    files: { reports: [], traces, metricsCsv: csvs, asm: [] },
    multipleRuns: false
  };
}

const perf = run("/r/perf", ["-k"], ["/r/perf/app.41/chrome_trace.json"], ["/r/perf/app.41/metrics/metrics_0.csv"]);
const stall = run("/r/stall", ["--stall-sampling"], ["/r/stall/chrome_trace.pftrace"], ["/r/stall/metrics/metrics_0.csv"], "My stall run");

test("every trace of every run is offered, named by file and run", () => {
  assert.deepEqual(tracePicks([perf, stall]), [
    { label: "chrome_trace.json", description: "perf · app.41", runId: "/r/perf", fsPath: "/r/perf/app.41/chrome_trace.json" },
    { label: "chrome_trace.pftrace", description: "My stall run", runId: "/r/stall", fsPath: "/r/stall/chrome_trace.pftrace" }
  ]);
});

test("only a perf capture's CSVs are offered for the metrics chart", () => {
  // A stall capture's CSVs belong to the EU-stall report, which the drilldown declines.
  assert.deepEqual(metricsPicks([perf, stall]).map((p) => p.fsPath), ["/r/perf/app.41/metrics/metrics_0.csv"]);
});

test("nothing open offers nothing", () => {
  assert.deepEqual(tracePicks([]), []);
  assert.deepEqual(metricsPicks([run("/r/plain", ["--device-timing"], [], [])]), []);
});

test("a folder with several captures offers no metrics, and is named as the reason", () => {
  // Its flags come from one capture's run_config.json, so another capture's CSV would be
  // charted as the wrong kind (a stall CSV read as a metric query's).
  const mixed = { ...perf, multipleRuns: true };
  assert.deepEqual(metricsPicks([mixed]), []);
  assert.deepEqual(multiCaptureRuns([mixed, stall]), [mixed]);
});

// Heads transcribed from a real --result-dir capture (BMG, profiler 2.4.1), as in
// metricsCsv.test.ts: a `-q` run's metrics_0.csv and a --stall-sampling run's, cut short.
const PERF_HEAD = '\nKernel, GlobalInstanceId\n"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4\n';
const STALL_HEAD = "Kernel,Pid,KernelId\n\"GEMM\",38782,120\nSource,Offset,Instruction,Dependency\n";

test("a CSV on disk is offered by its own header, whatever the run's flags say", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "result-picks-"));
  try {
    const perfCsv = path.join(dir, "perf.csv");
    const stallCsv = path.join(dir, "stall.csv");
    fs.writeFileSync(perfCsv, PERF_HEAD);
    fs.writeFileSync(stallCsv, STALL_HEAD);
    // Flags opposing each header: the header wins both times.
    assert.deepEqual(metricsPicks([run(dir, ["--stall-sampling"], [], [perfCsv])]).map((p) => p.fsPath), [perfCsv]);
    assert.deepEqual(metricsPicks([run(dir, ["-q"], [], [stallCsv])]), []);
    // Both kinds in one run: only the perf CSV is offered.
    assert.deepEqual(metricsPicks([run(dir, ["-q"], [], [perfCsv, stallCsv])]).map((p) => p.fsPath), [perfCsv]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two perf CSVs from two separate captures are both offered", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "result-picks-"));
  try {
    // The second head is a real --metric-sampling (-k) capture's (profiler 2.4.1):
    // the same label as a -q CSV, a different first kernel.
    const queryCsv = path.join(dir, "ze_gemm.38355", "metrics_0.csv");
    const samplingCsv = path.join(dir, "vtune-lite.10921", "metrics_0.csv");
    fs.mkdirSync(path.dirname(queryCsv), { recursive: true });
    fs.mkdirSync(path.dirname(samplingCsv), { recursive: true });
    fs.writeFileSync(queryCsv, PERF_HEAD);
    fs.writeFileSync(samplingCsv, '\nKernel, GlobalInstanceId\n"zeCommandListAppendMemoryCopy(M2D)[4194304]", 1\n');
    // Flags from one capture's run_config.json (here -q): neither CSV is dropped for it.
    assert.deepEqual(
      metricsPicks([run(dir, ["-q"], [], [queryCsv, samplingCsv])]).map((p) => p.fsPath),
      [queryCsv, samplingCsv]
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
