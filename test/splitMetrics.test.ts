/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the split metrics report: `metrics_<N>.csv` plus `kernelinfo_<N>.csv`.
// The fixtures are transcribed from a real capture (`-q`, `-k` and `--stall-sampling` of dpc_gemm):
// rows are cut to a few and counters to the leading ones, never invented. The cases that no capture
// has (a name with a doubled quote, a name spelling a banner, banners, an id the kernel info file
// lacks) are hand-written and marked so.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { splitCsvLine } from "../src/csvLine";
import {
  isKernelInfoFile,
  kernelInfoPath,
  kernelsOfDevice,
  parseKernelInfo,
  readKernelInfo
} from "../src/kernelInfoCsv";
import { PerfCsvCache, loadInstanceRows, parsePerfCsv, readPerfCsvFile, isPerfMetricsHeader } from "../src/perfMetricsCsv";
import { isSupportedHeader, parseStallCsv } from "../src/stallCsv";
import { metricsCsvKindOfHead } from "../src/metricsCsv";
import { scanRun } from "../src/runDiscovery";

const GEMM =
  "RunAndCheck(sycl::_V1::queue, std::vector<float, std::allocator<float> > const&, std::vector<float, std::allocator<float> > const&, " +
  "std::vector<float, std::allocator<float> >&, unsigned int, float)::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::__GEMM";

// out_k/vtune-lite.*/metrics/kernelinfo_0.csv, first three rows.
const K_INFO = `KernelInfoId, Kernel
1, "zeCommandListAppendMemoryCopy(M2D)[4194304]"
2, "${GEMM}[SIMD32 {1; 1024; 1} {1024; 1; 1}]"
3, "zeCommandListAppendMemoryCopy(D2M)[4194304]"
`;

// out_k/vtune-lite.*/metrics/metrics_0.csv, first columns of rows from instances 1 and 2.
const K_METRICS = `GlobalInstanceId, KernelInfoId, GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], ResultUncertainty[%], GPU_BUSY[%]
1, 1, 26666, 75995, 2849, 0, 100.006577
1, 1, 26666, 75995, 2849, 0, 100.006577
2, 1, 15416, 43787, 2840, 0, 100.047958
2, 1, 6041, 17360, 2873, 0, 100.092163
`;

// out_q/dpc_gemm.*/metrics/: one row per instance, kernel info of a single kernel.
const Q_INFO = `KernelInfoId, Kernel
1, "${GEMM}[SIMD32 {1; 1024; 1} {1024; 1; 1}]"
`;
const Q_METRICS = `GlobalInstanceId, KernelInfoId, GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz]
4, 1, 3990363, 11371780, 2849
9, 1, 3951092, 11259779, 2849
`;

// out_stall/vtune-lite.*/metrics/, three rows of the single kernel, all 16 columns.
const S_INFO = `Pid, KernelId, Kernel
2289172, 120, "${GEMM}"
`;
const S_METRICS = `Pid, KernelId, Source, Offset, Instruction, Dependency, Active[Events], PSDepStall[Events], ControlStall[Events], PipeStall[Events], SendStall[Events], DistStall[Events], SbidStall[Events], SyncStall[Events], InstrFetchStall[Events], OtherStall[Events]
2289172, 120, "main.cc:54", 0x00000080, "(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}", "NA", 0, 0, 0, 0, 0, 0, 0, 0, 28, 0
2289172, 120, "main.cc:54", 0x000000a0, "(W) send.ugm (1|M0) r4 r127 null:0 0xFF000000 0x6219C500 {I@1,$1}", "0x00000090 (main.cc:54): (W) add (1|M0) r127.0<1>:ud r127.0<0;1,0>:ud 0x0:ud {I@1}", 1, 0, 0, 0, 0, 1, 0, 0, 0, 0
2289172, 120, "/opt/intel/oneapi/compiler/2026.1/bin/compiler/../../include/sycl/__spirv/spirv_vars.hpp:77:1", 0x000000d0, "(W) mul (1|M0) acc0.0<1>:d r3.4<0;1,0>:d r5.12<0;1,0>:uw {A@1}", "0x000000b0 (main.cc:54): (W) mov (16|M0) r5.0<1>:ud r0.0<1;1,0>:ud | 0x00000060 (main.cc:54): (W) mov (8|M0) r3.0<1>:ud r1.0<1;1,0>:ud", 2, 0, 0, 0, 0, 0, 0, 0, 0, 0
`;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-split-"));
}

test("splitCsvLine: blanks before an opening quote belong to the separator, \"\" is a quote", () => {
  assert.deepEqual(splitCsvLine("1, \"a, b\", 3"), ["1", "a, b", "3"]);
  assert.deepEqual(splitCsvLine("1, \"say \"\"hi\"\"\""), ["1", "say \"hi\""]);
  // Blanks inside the quotes are the value's.
  assert.deepEqual(splitCsvLine("\" x \", y"), [" x ", "y"]);
});

test("kernelInfoPath and isKernelInfoFile", () => {
  assert.equal(kernelInfoPath("/r/metrics/metrics_0.csv"), path.join("/r/metrics", "kernelinfo_0.csv"));
  assert.equal(kernelInfoPath("/r/metrics/metrics.csv"), path.join("/r/metrics", "kernelinfo.csv"));
  assert.equal(kernelInfoPath("/r/other.csv"), undefined);
  // Always a sibling of the metrics file, whatever the name holds.
  // Redundant separators in the opened path are not a reason to drop the kernel names.
  assert.equal(kernelInfoPath("/r/m//metrics_0.csv"), path.join("/r/m", "kernelinfo_0.csv"));
  assert.equal(kernelInfoPath("/r/m/./metrics.csv"), path.join("/r/m", "kernelinfo.csv"));
  for (const m of ["/r/metrics/metrics_0.csv", "/r/m/a..metrics..csv", "/r/m/..metrics", "metrics.csv", "/metrics"]) {
    const info = kernelInfoPath(m);
    assert.ok(info !== undefined && path.resolve(path.dirname(info)) === path.resolve(path.dirname(m)), m);
  }
  assert.ok(isKernelInfoFile("/r/metrics/kernelinfo_12.csv"));
  assert.ok(!isKernelInfoFile("/r/metrics/metrics_0.csv"));
});

test("parseKernelInfo: -k table keyed by KernelInfoId, stall table by pid and kernel id", () => {
  const k = kernelsOfDevice(parseKernelInfo(K_INFO), 0);
  assert.equal(k?.size, 3);
  assert.equal(k?.get("1"), "zeCommandListAppendMemoryCopy(M2D)[4194304]");
  const s = kernelsOfDevice(parseKernelInfo(S_INFO), 0);
  assert.equal(s?.get("2289172,120"), GEMM);
});

test("parseKernelInfo: a doubled quote in a name is read back as one (hand-written, RFC 4180 quoting)", () => {
  const k = kernelsOfDevice(parseKernelInfo("KernelInfoId, Kernel\n7, \"op<\"\"x\"\">(int)\"\r\n"), 0);
  assert.equal(k?.get("7"), "op<\"x\">(int)");
});

test("parseKernelInfo: banner sections per device, and banner text in a name is no banner (hand-written)", () => {
  const text = [
    "=== Device #0 Metrics ===",
    "KernelInfoId, Kernel",
    "1, \"=== Device #1 Metrics ===\"",
    "=== Device #1 Metrics ===",
    "KernelInfoId, Kernel",
    "1, \"other\""
  ].join("\n");
  const table = parseKernelInfo(text);
  assert.equal(kernelsOfDevice(table, 0)?.get("1"), "=== Device #1 Metrics ===");
  assert.equal(kernelsOfDevice(table, 1)?.get("1"), "other");
  assert.equal(kernelsOfDevice(table, 2)?.size, 0);
  assert.equal(kernelsOfDevice(undefined, 0), undefined);
});

test("split perf header is recognised, and is not a stall header", () => {
  assert.ok(isPerfMetricsHeader(K_METRICS));
  assert.equal(metricsCsvKindOfHead(K_METRICS), "perf");
  assert.equal(metricsCsvKindOfHead(S_METRICS), "stall");
  assert.ok(isSupportedHeader(S_METRICS));
  assert.ok(!isSupportedHeader(K_METRICS));
});

test("parsePerfCsv: -k split report joins names on KernelInfoId and groups rows by instance", () => {
  const csv = parsePerfCsv(K_METRICS, parseKernelInfo(K_INFO));
  assert.equal(csv.devices.length, 1);
  const [dev] = csv.devices;
  assert.deepEqual(dev.columns.slice(0, 2), ["GpuTime[ns]", "GpuCoreClocks[cycles]"]);
  assert.equal(dev.columns.length, 5);
  assert.deepEqual(dev.instances.map((i) => [i.globalInstanceId, i.samples, i.kernel]), [
    [1, 2, "zeCommandListAppendMemoryCopy(M2D)[4194304]"],
    [2, 2, "zeCommandListAppendMemoryCopy(M2D)[4194304]"]
  ]);
  assert.deepEqual(dev.instances[1].rows[0], [15416, 43787, 2840, 0, 100.047958]);
});

test("parsePerfCsv: without a kernel info file the kernel is named by its id, KernelInfoId 0 by no kernel", () => {
  const text = "GlobalInstanceId, KernelInfoId, GpuTime[ns]\n1, 5, 10\n2, 0, 20\n";
  const names = parsePerfCsv(text).devices[0].instances.map((i) => i.kernel);
  assert.deepEqual(names, ["<kernel id 5>", "<no kernel>"]);
});

test("readPerfCsvFile: reads kernelinfo_<N>.csv beside metrics_<N>.csv, and loads the rows lazily (-q)", async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, "metrics_0.csv"), Q_METRICS);
    fs.writeFileSync(path.join(dir, "kernelinfo_0.csv"), Q_INFO);
    const csv = await readPerfCsvFile(path.join(dir, "metrics_0.csv"));
    const [dev] = csv.devices;
    assert.deepEqual(dev.instances.map((i) => i.globalInstanceId), [4, 9]);
    assert.ok(dev.instances[0].kernel.endsWith("__GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]"));
    assert.equal(dev.instances[0].rows.length, 0);
    await loadInstanceRows(path.join(dir, "metrics_0.csv"), dev, dev.instances[1]);
    assert.deepEqual(dev.instances[1].rows, [[3951092, 11259779, 2849]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("split -q of a device with two sub-devices: SubDeviceId is a key, not a counter (hand-written, header shape from ze_metrics.h)", async () => {
  const text = "GlobalInstanceId, KernelInfoId, SubDeviceId, GpuTime[ns], GpuCoreClocks[cycles]\n4, 1, 0, 100, 7\n4, 1, 1, 120, 8\n9, 1, 0, 90, 6\n";
  const eager = parsePerfCsv(text, parseKernelInfo(Q_INFO)).devices[0];
  assert.deepEqual(eager.columns, ["GpuTime[ns]", "GpuCoreClocks[cycles]"]);
  assert.deepEqual(eager.instances[0].rows, [[100, 7], [120, 8]]);
  assert.deepEqual(eager.instances[0].subDevices, [0, 1]);
  const dir = tmpDir();
  try {
    const metrics = path.join(dir, "metrics_0.csv");
    fs.writeFileSync(metrics, text);
    fs.writeFileSync(path.join(dir, "kernelinfo_0.csv"), Q_INFO);
    const [dev] = (await readPerfCsvFile(metrics)).devices;
    assert.deepEqual(dev.columns, ["GpuTime[ns]", "GpuCoreClocks[cycles]"]);
    await loadInstanceRows(metrics, dev, dev.instances[0]);
    assert.deepEqual(dev.instances[0].rows, [[100, 7], [120, 8]]);
    assert.deepEqual(dev.instances[0].subDevices, [0, 1]);
    assert.deepEqual([dev.instances[1].globalInstanceId, dev.instances[1].samples], [9, 1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readPerfCsvFile: the second device's metrics use the second device's kernel info banner (hand-written)", async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, "metrics.csv"),
      "=== Device #0 Metrics ===\nGlobalInstanceId, KernelInfoId, GpuTime[ns]\n1, 1, 5\n=== Device #1 Metrics ===\nGlobalInstanceId, KernelInfoId, GpuTime[ns]\n1, 1, 6\n"
    );
    fs.writeFileSync(
      path.join(dir, "kernelinfo.csv"),
      "=== Device #0 Metrics ===\nKernelInfoId, Kernel\n1, \"a\"\n=== Device #1 Metrics ===\nKernelInfoId, Kernel\n1, \"b\"\n"
    );
    const csv = await readPerfCsvFile(path.join(dir, "metrics.csv"));
    assert.deepEqual(csv.devices.map((d) => [d.device, d.instances[0].kernel]), [[0, "a"], [1, "b"]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PerfCsvCache: a kernel info file copied in after the metrics were opened is read again", async () => {
  const dir = tmpDir();
  try {
    const metrics = path.join(dir, "metrics_0.csv");
    fs.writeFileSync(metrics, Q_METRICS);
    const cache = new PerfCsvCache();
    const first = await cache.get(metrics, (p) => readPerfCsvFile(p));
    assert.ok(first.devices[0].instances[0].kernel.startsWith("<kernel id"));
    fs.writeFileSync(path.join(dir, "kernelinfo_0.csv"), Q_INFO);
    const second = await cache.get(metrics, (p) => readPerfCsvFile(p));
    assert.ok(second.devices[0].instances[0].kernel.endsWith("__GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readKernelInfo: undefined when there is no file", async () => {
  assert.equal(await readKernelInfo(path.join(os.tmpdir(), "no-such-dir", "metrics_0.csv")), undefined);
});

test("parseStallCsv: split report becomes one named block per (pid, kernel id)", () => {
  const table = parseStallCsv(S_METRICS, kernelsOfDevice(parseKernelInfo(S_INFO), 0));
  assert.equal(table.blocks.length, 1);
  const [block] = table.blocks;
  assert.equal(block.kernel, GEMM);
  assert.deepEqual([block.pid, block.kernelId, block.rows.length], [2289172, 120, 3]);
  assert.equal(table.types.length, 9);
  const second = block.rows[1];
  assert.equal(second.offset, "0x000000a0");
  assert.equal(second.source, "main.cc:54");
  assert.equal(second.instruction, "(W) send.ugm (1|M0) r4 r127 null:0 0xFF000000 0x6219C500 {I@1,$1}");
  assert.equal(second.events["Active[Events]"], 1);
  assert.equal(second.dependsOn.length, 1);
  assert.equal(block.rows[0].events["InstrFetchStall[Events]"], 28);
});

test("parseStallCsv: a kernel the info file lacks keeps its samples under an id name", () => {
  const table = parseStallCsv(S_METRICS);
  assert.equal(table.blocks[0].kernel, "<kernel id 120>");
  assert.equal(table.rows.length, 3);
});

test("parseStallCsv: two kernels of one split table are two blocks (hand-written second kernel)", () => {
  const header = S_METRICS.split("\n")[0];
  const row = (pid: number, id: number): string => `${pid}, ${id}, "a.cc:1", 0x00000000, "nop", "NA", 1, 0, 0, 0, 0, 0, 0, 0, 0, 0`;
  const table = parseStallCsv([header, row(1, 1), row(1, 2), row(1, 1)].join("\n"));
  assert.deepEqual(table.blocks.map((b) => [b.pid, b.kernelId, b.rows.length]), [[1, 1, 2], [1, 2, 1]]);
});

test("parseStallCsv: a kernel listed only in the kernel info file is an empty block (hand-written caller of a shared function)", () => {
  const header = S_METRICS.split("\n")[0];
  const sample = `1, 120, "a.cc:1", 0x00000000, "nop", "NA", 1, 0, 0, 0, 0, 0, 0, 0, 0, 0`;
  const kernels = new Map([["1,120", "Intel_Symbol_Table_Void_Program"], ["1,7", "caller"]]);
  const table = parseStallCsv([header, sample].join("\n"), kernels);
  assert.deepEqual(table.blocks.map((b) => [b.kernel, b.pid, b.kernelId, b.rows.length]), [
    ["Intel_Symbol_Table_Void_Program", 1, 120, 1],
    ["caller", 1, 7, 0]
  ]);
});

// Regression: the formats before the split keep reading.

test("old formats: flat perf CSV, block perf CSV and block stall CSV are unchanged (a kernel info file is not consulted)", () => {
  // From the vtune-lite 2.3 `multi_device` capture.
  const flat = parsePerfCsv("Kernel, GlobalInstanceId, GpuTime[ns], GpuCoreClocks[cycles]\n\"GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]\", 1, 24320, 38854\n");
  assert.equal(flat.devices[0].instances[0].kernel, "GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]");
  assert.deepEqual(flat.devices[0].instances[0].rows, [[24320, 38854]]);
  const block = parsePerfCsv(
    "Kernel, GlobalInstanceId\n\"zeCommandListAppendMemoryCopy(M2D)[4194304]\", 1\nGpuTime[ns], GpuCoreClocks[cycles]\n26666, 31998\n"
  );
  assert.equal(block.devices[0].instances[0].kernel, "zeCommandListAppendMemoryCopy(M2D)[4194304]");
  const stall = parseStallCsv(
    "Kernel,Pid,KernelId\n\"GEMM\",13526,4\nSource,Offset,Instruction,Dependency,Active[Events],SbidStall[Events]\n\"gemm.cl:1\",0x00000080,\"(W) and (1|M0) r127\",\"NA\",3,4\n"
  );
  assert.deepEqual([stall.blocks[0].kernel, stall.blocks[0].pid, stall.blocks[0].kernelId], ["GEMM", 13526, 4]);
  assert.equal(stall.rows[0].events["SbidStall[Events]"], 4);
});

test("scanRun: kernelinfo_<N>.csv is not a metrics file", () => {
  const root = tmpDir();
  try {
    const metrics = path.join(root, "metrics");
    fs.mkdirSync(metrics);
    fs.writeFileSync(path.join(metrics, "metrics_0.csv"), K_METRICS);
    fs.writeFileSync(path.join(metrics, "kernelinfo_0.csv"), K_INFO);
    const run = scanRun(root);
    assert.deepEqual(run.files.metricsCsv, [path.join(metrics, "metrics_0.csv")]);
    assert.equal(kernelInfoPath(run.files.metricsCsv[0]), path.join(metrics, "kernelinfo_0.csv"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
