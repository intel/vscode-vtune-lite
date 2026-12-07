/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { classifyMetricsCsvs, classifyMetricsRun, metricsCsvKindOfHead, readMetricsCsvKind, stallCsvsOf, writesMetricsCsv } from "../src/metricsCsv";

test("classifyMetricsRun reads the capture mode off the recorded vtune-lite args", () => {
  assert.equal(classifyMetricsRun(["--stall-sampling", "--result-dir", "/tmp/x"]), "stall");
  assert.equal(classifyMetricsRun(["--metric-query"]), "perf");
  assert.equal(classifyMetricsRun(["-q"]), "perf");
  assert.equal(classifyMetricsRun(["--metric-sampling", "--group", "ComputeBasic"]), "perf");
  assert.equal(classifyMetricsRun(["-k"]), "perf");
  // --stall-sampling wins regardless of order: vtune-lite makes the modes conflict,
  // so this only guards against a stray token such as an app arg named -q.
  assert.equal(classifyMetricsRun(["-q", "--stall-sampling"]), "stall");
});

test("classifyMetricsRun defaults to perf when no metric flag was recorded", () => {
  assert.equal(classifyMetricsRun(["--device-timing", "--chrome-call-logging"]), "perf");
  assert.equal(classifyMetricsRun([]), "perf");
  assert.equal(classifyMetricsRun(undefined), "perf");
});

test("writesMetricsCsv is true for any of the three metric modes, and only when ticked", () => {
  assert.equal(writesMetricsCsv({ "--stall-sampling": true }), true);
  assert.equal(writesMetricsCsv({ "--metric-sampling": true, "--group": "ComputeBasic" }), true);
  assert.equal(writesMetricsCsv({ "--metric-query": true }), true);
  // An unticked box arrives as false, not as absent; a group alone asks for nothing.
  assert.equal(writesMetricsCsv({ "--stall-sampling": false, "--group": "EuStallSampling" }), false);
  assert.equal(writesMetricsCsv({ "--chrome-kernel-logging": true }), false);
  assert.equal(writesMetricsCsv({}), false);
});

test("writesMetricsCsv expects a metrics/ CSV only in the --result-dir layout", () => {
  // Real captures on a B570: `-o run.txt` wrote run.metrics.<pid>.txt beside the report, and
  // `--output-dir-path` sent the stall data to the console, so neither has a metrics/ folder.
  assert.equal(writesMetricsCsv({ "--stall-sampling": true, "--output": "run.txt" }), false);
  assert.equal(writesMetricsCsv({ "--metric-sampling": true, "--output-dir-path": "/tmp/out" }), false);
  // No output flag: the launch injects --result-dir. And a typed --result-dir is that layout.
  assert.equal(writesMetricsCsv({ "--stall-sampling": true }), true);
  assert.equal(writesMetricsCsv({ "--stall-sampling": true, "--result-dir": "/tmp/r" }), true);
});

// Heads transcribed from a real --result-dir capture (BMG, profiler 2.4.1): a `-q`
// run's metrics_0.csv opens with a blank line, then its label; a --stall-sampling run's with the
// block header. The rows are cut short; only the head is sniffed.
const PERF_HEAD = '\nKernel, GlobalInstanceId\n"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4\n';
const STALL_HEAD =
  "Kernel,Pid,KernelId\n\"GEMM\",38782,120\n" +
  "Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],ControlStall[Events]\n";

test("metricsCsvKindOfHead tells the two CSVs apart by their first line alone", () => {
  assert.equal(metricsCsvKindOfHead(PERF_HEAD), "perf");
  assert.equal(metricsCsvKindOfHead(STALL_HEAD), "stall");
  assert.equal(metricsCsvKindOfHead(""), undefined);
  assert.equal(metricsCsvKindOfHead("Name,Value\nx,1\n"), undefined);
});

function tempCsvs(heads: Record<string, string>): { dir: string; paths: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metrics-kind-"));
  const paths: Record<string, string> = {};
  for (const [name, head] of Object.entries(heads)) {
    paths[name] = path.join(dir, name);
    fs.writeFileSync(paths[name], head);
  }
  return { dir, paths };
}

test("readMetricsCsvKind reads the file's head, and is undefined for a missing file", () => {
  const { dir, paths } = tempCsvs({ "perf.csv": PERF_HEAD, "stall.csv": STALL_HEAD });
  try {
    assert.equal(readMetricsCsvKind(paths["perf.csv"]), "perf");
    assert.equal(readMetricsCsvKind(paths["stall.csv"]), "stall");
    assert.equal(readMetricsCsvKind(path.join(dir, "absent.csv")), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyMetricsCsvs trusts the CSVs over the flags, and the flags only when the CSVs cannot say", () => {
  const { dir, paths } = tempCsvs({ "perf.csv": PERF_HEAD, "stall.csv": STALL_HEAD });
  try {
    // A stall CSV under another capture's `-q` flags is still a stall CSV.
    assert.equal(classifyMetricsCsvs([paths["stall.csv"]], ["-q"]), "stall");
    assert.equal(classifyMetricsCsvs([paths["perf.csv"]], ["--stall-sampling"]), "perf");
    // No readable CSV yet (a run still writing), or CSVs that disagree: the flags decide.
    assert.equal(classifyMetricsCsvs([path.join(dir, "absent.csv")], ["--stall-sampling"]), "stall");
    assert.equal(classifyMetricsCsvs([paths["perf.csv"], paths["stall.csv"]], ["--stall-sampling"]), "stall");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stallCsvsOf keeps a two-capture run's stall CSV, whatever the folder's flags say", () => {
  const { dir, paths } = tempCsvs({ "perf.csv": PERF_HEAD, "stall.csv": STALL_HEAD });
  try {
    // Elroi's folder: a -q capture and a --stall-sampling one, flags taken from the -q run. The
    // tree offers the stall CSV's kernels, so the report must read that CSV, not refuse.
    assert.deepEqual(stallCsvsOf([paths["perf.csv"], paths["stall.csv"]], ["-q"]), [paths["stall.csv"]]);
    // No stall CSV: nothing to read, so the report still refuses.
    assert.deepEqual(stallCsvsOf([paths["perf.csv"]], ["--stall-sampling"]), []);
    // A CSV not readable yet falls back to the flags.
    const absent = path.join(dir, "absent.csv");
    assert.deepEqual(stallCsvsOf([absent], ["--stall-sampling"]), [absent]);
    assert.deepEqual(stallCsvsOf([absent], ["-q"]), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
