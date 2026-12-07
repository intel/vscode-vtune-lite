/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the perf metrics CSV reader and the drilldown model built on it. Every shape
// is transcribed from a real capture, named beside it; columns are cut down, never invented.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PerfCsv,
  PerfCsvCache,
  columnIndex,
  counterColumns,
  findInstance,
  isPerfMetricsHeader,
  loadInstanceRows,
  parsePerfCsv,
  readPerfCsvFile
} from "../src/perfMetricsCsv";
import {
  MAX_CANDIDATES,
  MAX_POINTS,
  bucketEdges,
  buildPerfDrilldownModel,
  downsample,
  groupCounters,
  isBars,
  isModelError,
  isPlottedCounter,
  metricCategory,
  metricNameTokens,
  pickerCandidates,
  sampleBuckets,
  throughputGbps,
  xAxisFor
} from "../src/perfDrilldown";

// A perf_dpc_gemm capture's metrics/metrics_0.csv (profiler 2.4.0, -k):
// a block per instance, the sample clock and the non-counter tail columns at the end.
const BLOCK_CSV = `
Kernel, GlobalInstanceId
"zeCommandListAppendMemoryCopy(M2D)[4194304]", 1
GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], GPU_BUSY[%], XVE_STALL[%], GPU_MEMORY_BYTE_READ[bytes], QueryBeginTime[ns], CoreFrequencyMHz[MHz], ReportReason, ContextId
26666, 31998, 1199, 99.906242, 0.000000, 5120, 1415313640000, 1199, 1, 0
26666, 31998, 1199, 99.906242, 0.000000, 0, 1415313666666, 1199, 1, 0
26666, 31998, 1199, 1.606350, 0.000000, 0, 1415313693333, 1199, 1, 0

Kernel, GlobalInstanceId
"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4
GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], GPU_BUSY[%], XVE_STALL[%], GPU_MEMORY_BYTE_READ[bytes], QueryBeginTime[ns], CoreFrequencyMHz[MHz], ReportReason, ContextId
26666, 31998, 1199, 100.000076, 42.5, 4096, 1415320000000, 1199, 1, 0
26666, 31998, 1199, 100.000076, 40.1, 8192, 1415320026666, 1199, 1, 0
`;

// The query shape (`ze_metrics.h`, -q): a `SubDeviceId` in the label, one row per block, an
// instance spanning the sub-devices' blocks. Two devices in one file, banner-separated, as
// the legacy single-file layout writes them.
const QUERY_CSV = `
=== Device #0 Metrics ===

Kernel, GlobalInstanceId, SubDeviceId
"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4, 0
GpuTime[ns], GpuCoreClocks[cycles], GPU_BUSY[%], GPGPU_THREADGROUP_COUNT[events]
7838906, 9406073, 100.000076, 1024

Kernel, GlobalInstanceId, SubDeviceId
"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4, 1
GpuTime[ns], GpuCoreClocks[cycles], GPU_BUSY[%], GPGPU_THREADGROUP_COUNT[events]
7838000, 9406000, 99.5, 1000

=== Device #1 Metrics ===

Kernel, GlobalInstanceId, SubDeviceId
"REDUCE[SIMD16 {1; 256; 1} {256; 1; 1}]", 6, 0
GpuTime[ns], GpuCoreClocks[cycles], GPU_BUSY[%], GPGPU_THREADGROUP_COUNT[events]
301250, 361484, 99.998451, 256
`;

// A multi_device capture's metrics/metrics_0.csv (profiler 2.3.0, -k): one
// flat header, identity on every row, a blank line between instances.
const FLAT_CSV = `
Kernel, GlobalInstanceId, GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], L3_BYTE_READ[bytes]
"GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]", 1, 24320, 38854, 1597, 785920
"GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]", 1, 40960, 65536, 1600, 0

"GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]", 2, 24560, 39279, 1599, 1616896
`;

test("isPerfMetricsHeader tells a perf CSV of either shape from a stall CSV", () => {
  assert.equal(isPerfMetricsHeader(BLOCK_CSV.slice(0, 80)), true);
  assert.equal(isPerfMetricsHeader(QUERY_CSV.slice(0, 120)), true);
  assert.equal(isPerfMetricsHeader(FLAT_CSV.slice(0, 80)), true);
  assert.equal(isPerfMetricsHeader("\nKernel,PID,Kernel ID\n\"GEMM\",12211,120\n"), false);
  assert.equal(isPerfMetricsHeader(""), false);
});

test("parsePerfCsv reads the block format: one device, an instance per block, numeric rows", () => {
  const csv = parsePerfCsv(BLOCK_CSV);
  assert.equal(csv.devices.length, 1);
  const [dev] = csv.devices;
  assert.equal(dev.device, 0);
  assert.equal(dev.columns.length, 10);
  assert.equal(dev.columns[6], "QueryBeginTime[ns]");
  assert.deepEqual(
    dev.instances.map((i) => [i.kernel, i.globalInstanceId, i.rows.length]),
    [
      ["zeCommandListAppendMemoryCopy(M2D)[4194304]", 1, 3],
      ["GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4, 2]
    ]
  );
  assert.deepEqual(dev.instances[1].rows[0].slice(0, 6), [26666, 31998, 1199, 100.000076, 42.5, 4096]);
  assert.equal(dev.instances[0].subDevices, undefined);
});

test("parsePerfCsv reads the query shape: devices by banner, an instance across its sub-device blocks", () => {
  const csv = parsePerfCsv(QUERY_CSV);
  assert.deepEqual(csv.devices.map((d) => d.device), [0, 1]);
  const gemm = csv.devices[0].instances[0];
  assert.equal(csv.devices[0].instances.length, 1, "two blocks, one instance");
  assert.equal(gemm.rows.length, 2);
  assert.deepEqual(gemm.subDevices, [0, 1]);
  assert.deepEqual(gemm.rows[1], [7838000, 9406000, 99.5, 1000]);
  assert.equal(csv.devices[1].instances[0].globalInstanceId, 6);
  assert.deepEqual(findInstance(csv, 6)?.device.device, 1);
});

test("parsePerfCsv reads the 2.3.0 flat format, grouping rows by instance", () => {
  const csv = parsePerfCsv(FLAT_CSV);
  const [dev] = csv.devices;
  assert.deepEqual(dev.columns, ["GpuTime[ns]", "GpuCoreClocks[cycles]", "AvgGpuCoreFrequencyMHz[MHz]", "L3_BYTE_READ[bytes]"]);
  assert.deepEqual(
    dev.instances.map((i) => [i.globalInstanceId, i.rows.length]),
    [
      [1, 2],
      [2, 1]
    ]
  );
  assert.deepEqual(dev.instances[0].rows[1], [40960, 65536, 1600, 0]);
});

test("parsePerfCsv skips a row of the wrong width and a truncated tail", () => {
  const cut = BLOCK_CSV.trimEnd().slice(0, -12); // mid-way through the last row
  const csv = parsePerfCsv(cut + "\n26666, 31998\n");
  assert.equal(csv.devices[0].instances[1].rows.length, 1);
  assert.deepEqual(parsePerfCsv("").devices, []);
});

test("counterColumns keeps the [unit] columns, drops the bookkeeping ones, sorts by unit then name", () => {
  const { columns } = parsePerfCsv(BLOCK_CSV).devices[0];
  const counters = counterColumns(columns);
  // GpuTime[ns] is what throughput divides by, not a counter; QueryBeginTime and
  // CoreFrequencyMHz are the sample's clock; ReportReason and ContextId have no unit.
  assert.deepEqual(
    counters.map((c) => c.name),
    ["GPU_BUSY[%]", "XVE_STALL[%]", "GPU_MEMORY_BYTE_READ[bytes]", "GpuCoreClocks[cycles]", "AvgGpuCoreFrequencyMHz[MHz]"]
  );
  assert.deepEqual(counters.map((c) => c.unit), ["%", "%", "bytes", "cycles", "MHz"]);
  // Indices point back into the header, so a series is read by column, not by name lookup.
  assert.equal(columns[counters[0].column], "GPU_BUSY[%]");
  assert.equal(columnIndex(columns, "querybegintime[NS]"), 6);
});

test("buildPerfDrilldownModel charts one instance on the sample clock relative to its first sample", () => {
  const model = buildPerfDrilldownModel(parsePerfCsv(BLOCK_CSV), { instance: 4 });
  assert.ok(!isModelError(model));
  assert.equal(model.xAxis.kind, "time");
  assert.equal(model.bars, false);
  assert.deepEqual(model.primary.x, [0, 26666]);
  assert.equal(model.primary.kernel, "GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]");
  assert.deepEqual(
    model.counters.map((c) => c.name),
    model.primary.series.map((s) => s.name),
    "series follow the picker's order"
  );
  // GpuCoreClocks[cycles] is the collector's, not a hardware metric: read for nothing, not plotted.
  assert.ok(!model.counters.some((c) => c.name === "GpuCoreClocks[cycles]"));
  const stall = model.primary.series.find((s) => s.name === "XVE_STALL[%]");
  assert.deepEqual(stall?.values, [42.5, 40.1]);
  // The host derives throughput for the byte counters, so the chart draws what is tested here.
  const bytes = model.primary.series.find((s) => s.name === "GPU_MEMORY_BYTE_READ[bytes]");
  assert.deepEqual(bytes?.throughputGbps, [4096 / 26666, 8192 / 26666]);
  assert.equal(stall?.throughputGbps, undefined, "only [bytes] counters carry a throughput");
  // One chart per (category, unit), in category order, titled as upstream labels its Y axis.
  assert.deepEqual(
    model.groups,
    [
      { title: "XVE Compute (%)", unit: "%", counters: ["GPU_BUSY[%]", "XVE_STALL[%]"] },
      { title: "Cache and Memory (bytes)", unit: "bytes", counters: ["GPU_MEMORY_BYTE_READ[bytes]"] },
      { title: "Frequency (MHz)", unit: "MHz", counters: ["AvgGpuCoreFrequencyMHz[MHz]"] }
    ]
  );
  assert.deepEqual(
    model.candidates.map((c) => [c.globalInstanceId, c.samples]),
    [
      [1, 3],
      [4, 2]
    ]
  );
  assert.equal(model.compare, undefined);
});

test("buildPerfDrilldownModel overlays a compare instance and ignores a bad or identical one", () => {
  const csv = parsePerfCsv(BLOCK_CSV);
  const model = buildPerfDrilldownModel(csv, { instance: 4, compare: 1 });
  assert.ok(!isModelError(model));
  assert.equal(model.compare?.globalInstanceId, 1);
  assert.deepEqual(model.compare?.x, [0, 26666, 53333]);
  assert.equal(model.compare?.series.length, model.counters.length);

  const same = buildPerfDrilldownModel(csv, { instance: 4, compare: 4 });
  assert.ok(!isModelError(same) && same.compare === undefined);
  const missing = buildPerfDrilldownModel(csv, { instance: 4, compare: 99 });
  assert.ok(!isModelError(missing) && missing.compare === undefined);
});

test("buildPerfDrilldownModel: a query instance draws bars per sub-device", () => {
  const model = buildPerfDrilldownModel(parsePerfCsv(QUERY_CSV), { instance: 4 });
  assert.ok(!isModelError(model));
  assert.equal(model.bars, true);
  assert.equal(model.xAxis.kind, "subDevice");
  assert.deepEqual(model.primary.x, [0, 1]);
  assert.equal(model.primary.device, 0);
  // Cross-device compare by counter name.
  const compared = buildPerfDrilldownModel(parsePerfCsv(QUERY_CSV), { instance: 4, compare: 6 });
  assert.ok(!isModelError(compared));
  assert.equal(compared.compare?.device, 1);
  assert.deepEqual(compared.compare?.series.find((s) => s.name === "GPU_BUSY[%]")?.values, [99.998451]);
});

test("buildPerfDrilldownModel refuses an unknown instance with a reason", () => {
  const model = buildPerfDrilldownModel(parsePerfCsv(BLOCK_CSV), { instance: 7 });
  assert.ok(isModelError(model));
  assert.match(model.error, /instance 7/);
});

test("xAxisFor and isBars fall back through ReportId, sub-device and sample number", () => {
  const flat = parsePerfCsv(FLAT_CSV).devices[0];
  assert.equal(xAxisFor(flat.columns, flat.instances[0]).kind, "sample");
  assert.equal(isBars(flat.instances[0]), false, "two samples draw a line");
  assert.equal(isBars(flat.instances[1]), true, "one sample draws a bar");
  assert.equal(xAxisFor(["ReportId", "X[%]"], flat.instances[0]).kind, "reportId");
  const model = buildPerfDrilldownModel(parsePerfCsv(FLAT_CSV), { instance: 1 });
  assert.ok(!isModelError(model));
  assert.deepEqual(model.primary.x, [1, 2]);
});

test("a ReportId axis starts each instance at 0, as time does", () => {
  // No capture seen so far has a ReportId column (the 2.4.1 -k capture on an Arc Pro B65 has
  // ReportReason, not ReportId), so like the xAxisFor check above this is a bare column list,
  // not a transcribed shape. What matters is the arithmetic: the panes' linked hover matches
  // X values across instances, and absolute ids of two instances never coincide.
  const instance = (id: number, reportIds: number[]) => ({
    kernel: "k", globalInstanceId: id, samples: reportIds.length, rows: reportIds.map((r) => [r, 1])
  });
  const csv = { devices: [{ device: 0, columns: ["ReportId", "X[%]"], instances: [instance(1, [1000, 1001, 1002]), instance(2, [5000, NaN, 5002])] }] };
  const model = buildPerfDrilldownModel(csv, { instance: 1, compare: 2 });
  assert.ok(!isModelError(model));
  assert.equal(model.xAxis.kind, "reportId");
  assert.deepEqual(model.primary.x, [0, 1, 2]);
  // A row without an id falls back to its sample number, as a time axis does.
  assert.deepEqual(model.compare?.x, [0, 2, 2]);
});

test("throughputGbps divides bytes by GpuTime and leaves a hole where it cannot", () => {
  assert.deepEqual(throughputGbps([5120, 0, 4096], [26666, 26666, 0]), [5120 / 26666, 0, NaN]);
  assert.deepEqual(throughputGbps([1], undefined), [NaN]);
});

test("metricNameTokens splits both naming styles the way upstream does", () => {
  assert.deepEqual(metricNameTokens("XVE_INST_EXECUTED_ALU0_ALL[events]"), ["xve", "inst", "executed", "alu0", "all"]);
  assert.deepEqual(metricNameTokens("AvgGpuCoreFrequencyMHz[MHz]"), ["avg", "gpu", "core", "frequency", "m", "hz"]);
  assert.deepEqual(metricNameTokens("L3_HIT[events]"), ["l3", "hit"]);
});

test("metricCategory: the first category with a word of the name wins", () => {
  assert.equal(metricCategory("XVE_INST_EXECUTED_ALU0_ALL_UTILIZATION[%]"), "XVE Utilizations");
  assert.equal(metricCategory("XVE_INST_EXECUTED_ALU0_ALL[events]"), "XVE Instructions");
  assert.equal(metricCategory("XVE_PIPE_ALU0_AND_ALU1_ACTIVE[%]"), "XVE Pipe");
  assert.equal(metricCategory("XVE_ACTIVE[%]"), "XVE Compute");
  assert.equal(metricCategory("XVE_COMPUTE_THREAD_COUNT[threads]"), "XVE Compute");
  assert.equal(metricCategory("GPU_MEMORY_BYTE_READ[bytes]"), "Cache and Memory");
  assert.equal(metricCategory("AvgGpuCoreFrequencyMHz[MHz]"), "Frequency");
  assert.equal(metricCategory("IA_VERTEX[events]"), "Other Metrics");
});

test("isPlottedCounter: hardware metrics in capitals and the frequencies, nothing else", () => {
  assert.equal(isPlottedCounter("XVE_STALL[%]"), true);
  assert.equal(isPlottedCounter("AvgGpuCoreFrequencyMHz[MHz]"), true);
  assert.equal(isPlottedCounter("GpuCoreClocks[cycles]"), false);
  assert.equal(isPlottedCounter("ResultUncertainty[%]"), false);
});

test("groupCounters charts a real counter set by category and unit, split by name to six, as upstream does", () => {
  // Cut down from the 62-counter header of ~/experiments-new/perf_dpc_gemm (BMG): a category
  // with more than six of a unit (Cache and Memory [events]), the utilization/instruction
  // split of one prefix, a non-hardware column that is not plotted, and leftovers.
  const names = [
    "GpuTime[ns]", "GpuCoreClocks[cycles]", "AvgGpuCoreFrequencyMHz[MHz]", "ResultUncertainty[%]",
    "GPU_BUSY[%]", "TLB_MISS[events]",
    "ICACHE_HIT[events]", "ICACHE_MISS[events]",
    "XVE_ACTIVE[%]", "XVE_STALL[%]", "XVE_THREADS_OCCUPANCY_ALL[%]",
    "XVE_INST_EXECUTED_ALU0_ALL[events]", "XVE_INST_EXECUTED_ALU1_ALL[events]", "XVE_INST_EXECUTED_SEND_ALL[events]",
    "XVE_INST_ISSUED_ALL[events]",
    "XVE_INST_EXECUTED_ALU0_ALL_UTILIZATION[%]", "XVE_INST_EXECUTED_ALU1_ALL_UTILIZATION[%]",
    "XVE_PIPE_ALU0_AND_ALU1_ACTIVE[%]", "XVE_PIPE_ALU0_AND_ALU2_ACTIVE[%]",
    "L3_HIT[events]", "L3_MISS[events]", "L3_READ[events]", "L3_WRITE[events]", "L3_STALL[%]",
    "GPU_MEMORY_BYTE_READ[bytes]", "GPU_MEMORY_BYTE_WRITE[bytes]",
    "GPU_MEMORY_L3_READ[events]", "GPU_MEMORY_L3_WRITE[events]"
  ];
  const groups = groupCounters(counterColumns(names));
  const bare = (g: { title: string; counters: string[] }): [string, string[]] => [g.title, g.counters.map((c) => c.replace(/\[.*$/, ""))];
  assert.deepEqual(groups.map(bare), [
    ["XVE Utilizations (%)", ["XVE_INST_EXECUTED_ALU0_ALL_UTILIZATION", "XVE_INST_EXECUTED_ALU1_ALL_UTILIZATION"]],
    ["XVE Pipe (%)", ["XVE_PIPE_ALU0_AND_ALU1_ACTIVE", "XVE_PIPE_ALU0_AND_ALU2_ACTIVE"]],
    ["XVE Instructions (events)", ["XVE_INST_EXECUTED_ALU0_ALL", "XVE_INST_EXECUTED_ALU1_ALL", "XVE_INST_EXECUTED_SEND_ALL", "XVE_INST_ISSUED_ALL"]],
    // GPU_BUSY and L3_STALL are "compute" by their words (busy, stall), as upstream files them.
    ["XVE Compute (%)", ["GPU_BUSY", "XVE_ACTIVE", "XVE_STALL", "XVE_THREADS_OCCUPANCY_ALL", "L3_STALL"]],
    // Eight [events] split by first word (tlb / icache / l3 / gpu), then neighbours merged to six.
    ["Cache and Memory (events)", ["TLB_MISS", "ICACHE_HIT", "ICACHE_MISS"]],
    ["Cache and Memory (events)", ["L3_HIT", "L3_MISS", "L3_READ", "L3_WRITE", "GPU_MEMORY_L3_READ", "GPU_MEMORY_L3_WRITE"]],
    ["Cache and Memory (bytes)", ["GPU_MEMORY_BYTE_READ", "GPU_MEMORY_BYTE_WRITE"]],
    ["Frequency (MHz)", ["AvgGpuCoreFrequencyMHz"]]
  ]);
  // Never more than the cap, never two units on one chart, every plotted counter exactly once.
  assert.ok(groups.every((g) => g.counters.length <= 6));
  const plotted = names.filter((n) => counterColumns([n]).length === 1 && isPlottedCounter(n)).sort();
  assert.deepEqual(groups.flatMap((g) => g.counters).sort(), plotted);
});

// The file reader: a capture too big for one string is indexed, and an instance's
// rows read from disk when it is charted. Its rules are the text parser's, so the text tests
// above pin it, provided the two agree; these tests check that they do.

function tempCsv(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-perfcsv-"));
  const file = path.join(dir, "metrics_0.csv");
  fs.writeFileSync(file, text);
  return file;
}

async function loadAll(file: string, csv: PerfCsv): Promise<void> {
  for (const device of csv.devices) {
    for (const instance of device.instances) {
      await loadInstanceRows(file, device, instance);
    }
  }
}

/** The GEMM block of BLOCK_CSV under another instance id: a long -k capture is this, repeated. */
function gemmBlock(id: number, kernel = "GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]"): string {
  const lines = BLOCK_CSV.trim().split("\n");
  return ["Kernel, GlobalInstanceId", `"${kernel}", ${id}`, lines[2], ...lines.slice(9, 11)].join("\n") + "\n\n";
}

test("readPerfCsvFile indexes what parsePerfCsv parses, and loadInstanceRows reads the same rows", async () => {
  for (const text of [BLOCK_CSV, QUERY_CSV, FLAT_CSV]) {
    const file = tempCsv(text);
    const eager = parsePerfCsv(text);
    const lazy = await readPerfCsvFile(file);
    const instances = lazy.devices.flatMap((d) => d.instances);
    // Nothing read yet, but every count known: the pickers need no row.
    assert.ok(instances.every((i) => i.rows.length === 0 && i.pending !== undefined));
    assert.deepEqual(
      instances.map((i) => i.samples),
      eager.devices.flatMap((d) => d.instances.map((i) => i.rows.length))
    );
    await loadAll(file, lazy);
    assert.deepEqual(lazy, eager);
  }
});

test("readPerfCsvFile reads a file across many read chunks, one row span per instance", async () => {
  const count = 4000; // over 1 MiB, the reader's chunk
  const text = Array.from({ length: count }, (_, i) => gemmBlock(i + 1)).join("");
  assert.ok(text.length > 1024 * 1024);
  const file = tempCsv(text);
  const lazy = await readPerfCsvFile(file);
  const instances = lazy.devices[0].instances;
  assert.equal(instances.length, count);
  assert.ok(instances.every((i) => i.samples === 2 && i.pending?.length === 1));
  const eager = parsePerfCsv(text);
  for (const id of [1, 2, 1337, 2048, 3999, count]) {
    const hit = findInstance(lazy, id);
    assert.ok(hit);
    await loadInstanceRows(file, hit.device, hit.instance);
    assert.deepEqual(hit.instance.rows, findInstance(eager, id)?.instance.rows, `instance ${id}`);
  }
});

test("buildPerfDrilldownModel refuses rows not read yet, and counts the picker's samples without them", async () => {
  const file = tempCsv(BLOCK_CSV);
  const csv = await readPerfCsvFile(file);
  const refused = buildPerfDrilldownModel(csv, { instance: 4 });
  assert.ok(isModelError(refused));
  const gemm = findInstance(csv, 4);
  assert.ok(gemm);
  await loadInstanceRows(file, gemm.device, gemm.instance);
  // The compare instance's rows are still on disk: dropped, as a missing compare is.
  const model = buildPerfDrilldownModel(csv, { instance: 4, compare: 1 });
  assert.ok(!isModelError(model));
  assert.equal(model.compare, undefined);
  assert.deepEqual(model.candidates.map((c) => [c.globalInstanceId, c.samples]), [[1, 3], [4, 2]]);
  assert.equal(model.candidateTotal, 2);
});

test("loadInstanceRows throws when the file changed since it was indexed", async () => {
  const file = tempCsv(BLOCK_CSV);
  const csv = await readPerfCsvFile(file);
  fs.writeFileSync(file, BLOCK_CSV.slice(0, BLOCK_CSV.indexOf("26666, 31998, 1199, 100.000076")));
  const gemm = findInstance(csv, 4);
  assert.ok(gemm);
  await assert.rejects(loadInstanceRows(file, gemm.device, gemm.instance), /changed since it was read/);
  assert.ok(gemm.instance.pending, "still unread, so a retry reads again");
});

test("pickerCandidates lists every instance up to the cap, past it the kernel's own nearest the primary", () => {
  // Alternating GEMM and a second kernel, so each has more instances than the cap.
  const count = 2 * MAX_CANDIDATES + 600;
  const other = "zeCommandListAppendMemoryCopy(M2D)[4194304]";
  const csv = parsePerfCsv(Array.from({ length: count }, (_, i) => gemmBlock(i + 1, i % 2 === 0 ? undefined : other)).join(""));
  const instance = (id: number): NonNullable<ReturnType<typeof findInstance>>["instance"] => {
    const hit = findInstance(csv, id);
    assert.ok(hit);
    return hit.instance;
  };

  const small = parsePerfCsv(BLOCK_CSV);
  assert.equal(pickerCandidates(small, instance(1), undefined).candidates.length, 2);

  // The first GEMM: the window starts at the list's start.
  const first = pickerCandidates(csv, instance(1), undefined);
  assert.equal(first.candidateTotal, count);
  assert.equal(first.candidates.length, MAX_CANDIDATES);
  assert.ok(first.candidates.every((c) => c.kernel.startsWith("GEMM")));
  assert.equal(first.candidates[0].globalInstanceId, 1);

  // A GEMM in the middle sits mid-window; another kernel's compare instance is kept, in file order.
  const mid = pickerCandidates(csv, instance(1301), 2);
  const ids = mid.candidates.map((c) => c.globalInstanceId);
  assert.equal(ids.length, MAX_CANDIDATES + 1);
  assert.ok(ids.includes(1301) && ids.includes(2));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.ok(Math.abs(ids.indexOf(1301) - MAX_CANDIDATES / 2) <= 1);

  // The last GEMM: the window slides back to end at it.
  const last = pickerCandidates(csv, instance(count - 1), undefined);
  assert.equal(last.candidates.length, MAX_CANDIDATES);
  assert.equal(last.candidates[MAX_CANDIDATES - 1].globalInstanceId, count - 1);
});

test("PerfCsvCache reuses an unchanged file's index, and scans a rewritten one again", async () => {
  const file = tempCsv(BLOCK_CSV);
  const cache = new PerfCsvCache();
  let scans = 0;
  const scan = (p: string): Promise<PerfCsv> => {
    scans++;
    return readPerfCsvFile(p);
  };
  const first = await cache.get(file, scan);
  assert.equal(await cache.get(file, scan), first, "the same index, not a copy");
  assert.equal(scans, 1);
  // Another size, and so another file to the cache, whatever the mtime's resolution.
  fs.writeFileSync(file, BLOCK_CSV + gemmBlock(9));
  const second = await cache.get(file, scan);
  assert.equal(scans, 2);
  assert.ok(findInstance(second, 9) && !findInstance(first, 9));
});

test("PerfCsvCache shares one scan between overlapping opens, and keeps no failed one", async () => {
  const file = tempCsv(BLOCK_CSV);
  const cache = new PerfCsvCache();
  let scans = 0;
  const [a, b] = await Promise.all([
    cache.get(file, (p) => (scans++, readPerfCsvFile(p))),
    cache.get(file, (p) => (scans++, readPerfCsvFile(p)))
  ]);
  assert.equal(scans, 1);
  assert.equal(a, b);

  const failing = tempCsv(FLAT_CSV);
  await assert.rejects(cache.get(failing, () => Promise.reject(new Error("disk"))), /disk/);
  assert.ok(!cache.keys().includes(failing));
  await cache.get(failing, readPerfCsvFile);
  assert.ok(cache.keys().includes(failing));
});

test("PerfCsvCache evicts the least recently used past its entries or its bytes, never the newest", async () => {
  const files = [BLOCK_CSV, QUERY_CSV, FLAT_CSV].map(tempCsv);
  const byCount = new PerfCsvCache(2);
  await byCount.get(files[0], readPerfCsvFile);
  await byCount.get(files[1], readPerfCsvFile);
  await byCount.get(files[0], readPerfCsvFile); // now the most recent
  await byCount.get(files[2], readPerfCsvFile);
  assert.deepEqual(byCount.keys(), [files[0], files[2]]);

  // A byte budget smaller than any one file still keeps the file just opened.
  const byBytes = new PerfCsvCache(8, 1);
  await byBytes.get(files[0], readPerfCsvFile);
  await byBytes.get(files[1], readPerfCsvFile);
  assert.deepEqual(byBytes.keys(), [files[1]]);
});

// Downsampling: past MAX_POINTS samples an instance's series are min/max decimated.

test("sampleBuckets leaves a short series whole and splits a long one into contiguous buckets", () => {
  assert.equal(sampleBuckets(MAX_POINTS), undefined);
  for (const samples of [MAX_POINTS + 1, 25_001, 1_000_003]) {
    const buckets = sampleBuckets(samples);
    assert.ok(buckets);
    assert.equal(buckets.length * 2, MAX_POINTS);
    assert.equal(buckets[0][0], 0);
    assert.equal(buckets[buckets.length - 1][1], samples);
    assert.ok(buckets.every(([s, e], i) => e > s && (i === 0 || s === buckets[i - 1][1])), `${samples}`);
  }
});

test("downsample keeps each bucket's low and high in order, and a bucket of no number as a hole", () => {
  const buckets: [number, number][] = [[0, 4], [4, 8], [8, 10]];
  assert.deepEqual(downsample([5, 9, 1, 5, /**/ 2, 2, 7, 3, /**/ NaN, NaN], buckets), [9, 1, 2, 7, NaN, NaN]);
  // One finite value, or a flat run: the same value twice, so the line stays level.
  assert.deepEqual(downsample([NaN, 4, NaN, NaN], [[0, 4]]), [4, 4]);
  assert.deepEqual(bucketEdges([10, 11, 12, 13, 14, 15, 16, 17, 18, 19], buckets), [10, 13, 14, 17, 18, 19]);
});

test("buildPerfDrilldownModel thins a long instance, keeping its spike, its count and its throughput", () => {
  // BLOCK_CSV's GEMM header and its two real rows, repeated at its 26666 ns sample period:
  // what a kernel running long under -k writes. One spike, in GPU_BUSY and in the bytes.
  const lines = BLOCK_CSV.trim().split("\n");
  const [a, b] = [lines[9], lines[10]].map((l) => l.split(", "));
  const samples = 25_000;
  const spikeAt = 12_345;
  const rows = Array.from({ length: samples }, (_, i) => {
    const row = [...(i % 2 === 0 ? a : b)];
    row[6] = String(1415320000000 + i * 26666);
    if (i === spikeAt) {
      row[3] = "777";
      row[5] = "999999";
    }
    return row.join(", ");
  });
  const csv = parsePerfCsv(["Kernel, GlobalInstanceId", lines[8], lines[2], ...rows].join("\n"));
  const model = buildPerfDrilldownModel(csv, { instance: 4 });
  assert.ok(!isModelError(model));
  assert.equal(model.primary.samples, samples);
  assert.equal(model.primary.x.length, MAX_POINTS);
  assert.equal(model.primary.x[0], 0);
  assert.equal(model.primary.x[MAX_POINTS - 1], (samples - 1) * 26666);
  const busy = model.primary.series.find((s) => s.name === "GPU_BUSY[%]");
  assert.ok(busy && busy.values.length === MAX_POINTS);
  assert.equal(Math.max(...busy.values), 777);
  // Throughput from the full-resolution samples: the spike's own bytes over its own GpuTime.
  const read = model.primary.series.find((s) => s.name === "GPU_MEMORY_BYTE_READ[bytes]");
  assert.ok(read?.throughputGbps && read.throughputGbps.length === MAX_POINTS);
  assert.equal(Math.max(...read.throughputGbps), 999999 / 26666);
  // A short instance is untouched: its count and its points agree.
  const short = buildPerfDrilldownModel(parsePerfCsv(BLOCK_CSV), { instance: 4 });
  assert.ok(!isModelError(short));
  assert.equal(short.primary.samples, short.primary.x.length);
});

test("a sample row's values: blank is missing, zero is zero, and a quoted thousands separator is tolerated", () => {
  // BLOCK_CSV's header and its first row, three values edited: the fast path must not change them.
  const lines = BLOCK_CSV.trim().split("\n");
  const row = lines[3].split(", ");
  row[3] = " ";
  row[4] = "0.000000";
  row[5] = "\"5,120\"";
  const csv = parsePerfCsv([lines[0], lines[1], lines[2], row.join(", ")].join("\n"));
  const values = csv.devices[0].instances[0].rows[0];
  assert.ok(Number.isNaN(values[3]));
  assert.equal(values[4], 0);
  assert.equal(values[5], 5120);
  assert.equal(values[0], 26666);
});
