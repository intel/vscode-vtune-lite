/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MERGED_DIR_NAME,
  holdsRunOutput,
  isWithinDir,
  mergedTracePath,
  waitForRunOutput,
  parseRunConfig,
  processFolderPid,
  rankOfPath,
  scanRun,
  scopeRunToRank,
  scopeRunToRankId,
  sortMetricsCsv
} from "../src/runDiscovery";
import { writeRunName } from "../src/experimentNames";
import { asmEntriesFromNames, asmRequestForInstance, resolveAsm } from "../src/asmResolve";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-disc-"));
}

function write(file: string, content = "x\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function configJson(app: string, pid: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    "vtune-lite version": "2.4.1 (abc123)",
    app,
    vtune_lite_args: ["-c", "-q", "-g", "ComputeBasic"],
    app_args: [],
    Host: "TESTHOST",
    pid,
    ...extra
  });
}

test("scanRun finds run_config.json anywhere under the folder and hoists its fields", () => {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.6496", "run_config.json"),
    configJson("/x/build/graph", "6496", { device: { name: "Intel(R) Graphics", pci_id: "0xE221" } }));

  const exp = scanRun(root);
  assert.equal(exp.rootDir, root);
  assert.equal(exp.id, root, "id is the rootDir, so folders sharing a base name never collide");
  assert.equal(exp.label, path.basename(root));
  assert.ok(exp.files.config?.endsWith("run_config.json"));
  assert.equal(exp.config?.app, "/x/build/graph");
  assert.deepEqual(exp.profilerArgs, ["-c", "-q", "-g", "ComputeBasic"]);
  assert.equal(exp.host, "TESTHOST");
  assert.equal(exp.device?.pciId, "0xE221");
});

test("scopeRunToRank narrows a multi-rank run to the clicked path's rank", () => {
  const root = tmpRoot();
  write(path.join(root, "rank_0.vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(root, "rank_0.vtune-lite.100", "metrics", "metrics_0.csv"), "m\n");
  write(path.join(root, "rank_0.graph.101", "chrome_trace.json"), "{}");
  write(path.join(root, "rank_0.graph.101", "device_timing.txt"), "t\n");
  write(path.join(root, "rank_1.vtune-lite.200", "run_config.json"), configJson("/x/graph", "200"));
  write(path.join(root, "rank_1.vtune-lite.200", "metrics", "metrics_0.csv"), "m\n");
  write(path.join(root, "rank_1.graph.201", "chrome_trace.json"), "{}");
  write(path.join(root, "rank_1.graph.201", "device_timing.txt"), "t\n");
  write(path.join(root, "rank_0.vtune-lite.100", "asm", "0.101.7.asm"), "// Kernel: K\n");
  write(path.join(root, "rank_1.vtune-lite.200", "asm", "0.201.7.asm"), "// Kernel: K\n");

  const run = scanRun(root);
  // Different ranks: legal, and the folder run sees both ranks' CSVs.
  assert.equal(run.multipleRuns, false);
  assert.equal(run.files.metricsCsv.length, 2);
  assert.equal(run.files.asm.length, 2);

  assert.equal(rankOfPath(root, path.join(root, "rank_1.graph.201", "chrome_trace.json")), "1");

  const scoped = scopeRunToRank(run, path.join(root, "rank_1.graph.201", "chrome_trace.json"));
  assert.equal(scoped.id, `${root}#rank_1`, "a rank-specific id, so each rank gets its own panel");
  assert.equal(scoped.files.metricsCsv.length, 1);
  assert.ok(scoped.files.metricsCsv[0].includes(`rank_1.vtune-lite.200${path.sep}metrics`));
  assert.ok(scoped.files.reports.every((r) => r.includes("rank_1.")));
  assert.deepEqual(scoped.files.asm, [path.join(root, "rank_1.vtune-lite.200", "asm", "0.201.7.asm")]);
  // A `command:` link carries only the scoped id; it scopes the same way.
  assert.deepEqual(scopeRunToRankId(run, `${root}#rank_1`).files.asm, scoped.files.asm);
  assert.equal(scopeRunToRankId(run, root), run);
});

test("scanRun lists the kernels' disassembly, non-empty asm/*.asm only, in name order", () => {
  // Layout of a --stall-sampling --result-dir capture (BMG, 2026-11-03): the launcher folder holds
  // metrics/ and asm/ side by side, one .asm per (device, pid, kernel id).
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.6330", "run_config.json"), configJson("./gemm_stall_sampling", "6330"));
  write(path.join(root, "vtune-lite.6330", "metrics", "metrics_0.csv"), "Kernel,Pid,KernelId\n");
  write(path.join(root, "vtune-lite.6330", "asm", "1.6338.120.asm"), "// Kernel: GEMM\n");
  write(path.join(root, "vtune-lite.6330", "asm", "0.6338.120.asm"), "// Kernel: GEMM\n");
  write(path.join(root, "vtune-lite.6330", "asm", "0.6338.121.asm"), "");
  // A stray .asm outside asm/ is not a kernel's listing.
  write(path.join(root, "gemm_stall_samp.6338", "notes.asm"), "x\n");

  const run = scanRun(root);
  assert.deepEqual(
    run.files.asm.map((f) => path.basename(f)),
    ["0.6338.120.asm", "1.6338.120.asm"]
  );
  // asm/ alone is not output anyone can open: the run is still "nothing yet" without a report,
  // trace or CSV, so the wait for a flush keeps watching.
  assert.equal(run.files.reports.length, 0);
});

test("isWithinDir ignores the drive letter's case on Windows, but nothing else", () => {
  // `vscode.Uri.file("C:\\x").fsPath` returns `c:\x`, while a run opened by a finished launch
  // carries the `C:\` from `path.join(os.tmpdir(), …)`, so every in-trace link declined.
  assert.equal(isWithinDir("C:\\runs\\r1", "c:\\runs\\r1\\app.42\\chrome_trace.json", "win32"), true);
  assert.equal(isWithinDir("c:\\runs\\r1", "C:\\runs\\r1", "win32"), true);
  // A sibling whose name merely starts the same is still outside: the boundary is a separator.
  assert.equal(isWithinDir("C:\\runs\\r1", "c:\\runs\\r10\\x", "win32"), false);
  // A drive root already ends in the separator, so the second one must not be appended.
  assert.equal(isWithinDir("C:\\", "c:\\runs\\r1", "win32"), true);

  // POSIX stays case-SENSITIVE: two files differing only in case are two files there.
  assert.equal(isWithinDir("/runs/r1", "/runs/r1/app.42/chrome_trace.json", "linux"), true);
  assert.equal(isWithinDir("/runs/r1", "/Runs/r1/x", "linux"), false);
});

test("scopeRunToRank returns the run unchanged for an unranked capture", () => {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(root, "graph.101", "chrome_trace.json"), "{}");

  const run = scanRun(root);
  const scoped = scopeRunToRank(run, path.join(root, "graph.101", "chrome_trace.json"));
  assert.equal(scoped, run, "no rank_N folder, so no scoping");
  assert.equal(rankOfPath(root, path.join(root, "graph.101", "chrome_trace.json")), undefined);
});

test("scanRun collects traces, metrics and reports across nested folders", () => {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.6496", "run_config.json"), configJson("/x/graph", "6496"));
  write(path.join(root, "vtune-lite.6496", "metrics", "metrics_1.csv"), "m\n");
  write(path.join(root, "vtune-lite.6496", "metrics", "metrics_0.csv"), "m\n");
  write(path.join(root, "ze_gemm.6526", "chrome_trace.json"), "{}");
  write(path.join(root, "ze_gemm.6526", "device_timing.txt"), "t\n");
  write(path.join(root, "ze_gemm.6536", "chrome_trace.json"), "{}");

  const exp = scanRun(root);
  assert.equal(exp.files.traces.length, 2);
  assert.ok(exp.files.traces.every((t) => t.endsWith("chrome_trace.json")));
  // Metrics are sorted by their device index, numerically.
  assert.deepEqual(exp.files.metricsCsv.map((p) => path.basename(p)), ["metrics_0.csv", "metrics_1.csv"]);
  assert.ok(exp.files.reports.some((r) => r.endsWith("device_timing.txt")));
});

test("scanRun excludes the merge output and empty files from the feature scan", () => {
  const root = tmpRoot();
  write(path.join(root, "graph.10", "chrome_trace.json"), "{}");
  // A 0-byte trace/csv serves nothing, so the feature scan skips it (the tree still shows it).
  write(path.join(root, "sh.11", "chrome_trace.json"), "");
  write(path.join(root, "graph.10", "metrics", "metrics_0.csv"), "");
  // A prior merge lives under the root; it must not become a merge input again.
  write(mergedTracePath(root), "{}");

  const exp = scanRun(root);
  assert.equal(exp.files.traces.length, 1, "only the one non-empty, non-merged trace");
  assert.ok(exp.files.traces[0].endsWith(path.join("graph.10", "chrome_trace.json")));
  assert.ok(!exp.files.traces.some((t) => t.includes(MERGED_DIR_NAME)));
  assert.equal(exp.files.metricsCsv.length, 0, "the empty metrics csv is skipped");
});


test("scanRun on an empty folder yields empty file lists but still names the experiment", () => {
  const root = tmpRoot();
  const exp = scanRun(root);
  assert.equal(exp.label, path.basename(root));
  assert.equal(exp.id, root);
  assert.equal(exp.config, undefined);
  assert.deepEqual(exp.files.traces, []);
  assert.deepEqual(exp.files.metricsCsv, []);
  assert.deepEqual(exp.files.reports, []);
});

test("scanRun picks up the user's display name", async () => {
  const root = tmpRoot();
  write(path.join(root, "graph.10", "chrome_trace.json"), "{}");
  assert.equal(scanRun(root).displayName, undefined);

  await writeRunName(root, "baseline");
  assert.equal(scanRun(root).displayName, "baseline");

  await writeRunName(root, undefined);
  assert.equal(scanRun(root).displayName, undefined);
});

test("scanRun reads a real vtune-lite run_config.json", () => {
  // From a stall_with_protobuf capture's vtune-lite.17494/run_config.json (vtune-lite 2.4.1).
  const root = tmpRoot();
  write(
    path.join(root, "vtune-lite.17494", "run_config.json"),
    JSON.stringify({
      "vtune-lite version": "2.4.1 (d19f1892a679911f6196ae85624af8f1a983bd20)",
      app: "/x/build/ze_gemm/ze_gemm",
      vtune_lite_args: ["--chrome-kernel-logging", "--stall-sampling", "--group", "EuStallSampling"],
      app_args: [],
      Host: "gpu-host-01",
      pid: "17494"
    })
  );
  const exp = scanRun(root);
  assert.equal(exp.config?.version, "2.4.1 (d19f1892a679911f6196ae85624af8f1a983bd20)");
  assert.deepEqual(exp.profilerArgs, ["--chrome-kernel-logging", "--stall-sampling", "--group", "EuStallSampling"]);
  write(path.join(root, "vtune-lite.17600", "run_config.json"), configJson("/x/graph", "17600"));
  assert.equal(scanRun(root).multipleRuns, true);
});

test("multipleRuns flags more than one control folder on the same rank", () => {
  // One control folder: legal.
  const one = tmpRoot();
  write(path.join(one, "vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(one, "graph.100", "chrome_trace.json"), "{}");
  assert.equal(scanRun(one).multipleRuns, false);

  // Two unranked control folders: illegal (both share the "" rank bucket).
  const two = tmpRoot();
  write(path.join(two, "vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(two, "vtune-lite.200", "run_config.json"), configJson("/x/solver", "200"));
  assert.equal(scanRun(two).multipleRuns, true);

  // Two control folders on DIFFERENT ranks: legal (a distributed run).
  const ranks = tmpRoot();
  write(path.join(ranks, "rank_0.vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(ranks, "rank_1.vtune-lite.200", "run_config.json"), configJson("/x/graph", "200"));
  assert.equal(scanRun(ranks).multipleRuns, false);

  // Two control folders on the SAME rank: illegal.
  const sameRank = tmpRoot();
  write(path.join(sameRank, "rank_0.vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  write(path.join(sameRank, "rank_0.vtune-lite.200", "run_config.json"), configJson("/x/graph", "200"));
  assert.equal(scanRun(sameRank).multipleRuns, true);

  // A vtune-lite.<pid> folder without run_config.json is not a control folder.
  const noConfig = tmpRoot();
  write(path.join(noConfig, "vtune-lite.100", "run_config.json"), configJson("/x/graph", "100"));
  fs.mkdirSync(path.join(noConfig, "vtune-lite.200"), { recursive: true });
  assert.equal(scanRun(noConfig).multipleRuns, false);
});

/**
 * A 2-rank MPI capture, transcribed from a real one: `mpirun -np 2` (Open MPI 4.1.6)
 * of `vtune-lite 2.4.1 (d81dbb6) --result-dir <dir> --chrome-kernel-logging -d -h ./ze_gemm` on an
 * Arc B570. Every folder carries the `.<host>` suffix, the control and app folders of a rank share
 * one pid (they differ only with --stall-sampling), and the trace is protobuf.
 */
function mpiRun(root: string, ranks: Array<{ rank: number; pid: string; app: boolean }>): void {
  const host = "gpunode01";
  for (const { rank, pid, app } of ranks) {
    write(path.join(root, `rank_${rank}.vtune-lite.${pid}.${host}`, "run_config.json"), JSON.stringify({
      "vtune-lite version": "2.4.1 (d81dbb6966dc7019ed6b7b337cf79336287e3219)",
      app: "./ze_gemm",
      vtune_lite_args: ["--result-dir", "/home/me/res/new-basic", "--chrome-kernel-logging", "-d", "-h"],
      app_args: [],
      Host: host,
      device: { name: "Intel(R) Arc(TM) B570 Graphics", pci_id: "0xE20C" },
      pid
    }));
    if (app) {
      const dir = path.join(root, `rank_${rank}.ze_gemm.${pid}.${host}`);
      write(path.join(dir, "chrome_trace.pftrace"), "pb");
      write(path.join(dir, "device_timing.txt"), "\n=== Device Timing Summary ===\n");
      write(path.join(dir, "host_timing.txt"), "h\n");
    }
  }
}

test("a real 2-rank MPI capture is one run whose clicks scope to their rank", () => {
  const root = tmpRoot();
  mpiRun(root, [{ rank: 0, pid: "6621", app: true }, { rank: 1, pid: "6622", app: true }]);

  const run = scanRun(root);
  assert.equal(run.multipleRuns, false, "one control folder per rank is a distributed run");
  assert.equal(run.files.traces.length, 2);
  assert.equal(run.files.reports.length, 4);
  assert.equal(run.host, "gpunode01");
  assert.equal(run.device?.pciId, "0xE20C");

  const trace = run.files.traces.find((t) => t.includes("rank_1."))!;
  assert.equal(rankOfPath(root, trace), "1");
  const scoped = scopeRunToRank(run, trace);
  assert.equal(scoped.id, `${root}#rank_1`);
  assert.equal(scoped.files.reports.length, 2);
  assert.ok(scoped.files.reports.every((r) => r.includes(`rank_1.ze_gemm.6622.gpunode01${path.sep}`)));
});

test("--ranks-to-sample leaves the unsampled rank a control folder and nothing else", () => {
  // Real: `--ranks-to-sample 1` with 2 ranks wrote rank_0.vtune-lite.6732.<host>/run_config.json
  // and no rank_0 app folder.
  const root = tmpRoot();
  mpiRun(root, [{ rank: 0, pid: "6732", app: false }, { rank: 1, pid: "6733", app: true }]);

  const run = scanRun(root);
  assert.equal(run.multipleRuns, false);
  assert.equal(run.files.traces.length, 1);
  assert.equal(scopeRunToRank(run, run.files.traces[0]).files.reports.length, 2);
});

test("multipleRuns sees control folders that carry the host suffix", () => {
  // The pattern once ended at the pid, so every current capture read as one run here.
  const root = tmpRoot();
  mpiRun(root, [{ rank: 0, pid: "6621", app: true }, { rank: 0, pid: "6700", app: true }]);
  assert.equal(scanRun(root).multipleRuns, true);

  const fqdn = tmpRoot();
  write(path.join(fqdn, "vtune-lite.100.node1.cluster.example", "run_config.json"), configJson("/x/a", "100"));
  write(path.join(fqdn, "vtune-lite.200.node1.cluster.example", "run_config.json"), configJson("/x/a", "200"));
  assert.equal(scanRun(fqdn).multipleRuns, true, "a dotted host is still one suffix");
});

test("processFolderPid reads the pid with or without the host suffix", () => {
  assert.equal(processFolderPid("rank_0.ze_gemm.6621.gpunode01", "gpunode01"), "6621");
  assert.equal(processFolderPid("rank_0.ze_gemm.6621.gpunode01"), "6621", "host unknown: fallback");
  assert.equal(processFolderPid("ze_gemm.17502"), "17502", "pre-hostname capture");
  assert.equal(processFolderPid("python3.11.4242.node1.lab", "node1.lab"), "4242", "dots on both ends");
  assert.equal(processFolderPid("app.7.my_host", "my host"), "7", "host sanitized as vtune-lite does");
  assert.equal(processFolderPid("metrics"), undefined);
});

test("a real 2-rank --stall-sampling capture keeps each rank's CSV and asm with that rank", () => {
  // Transcribed from a real capture: `mpirun -np 2` of vtune-lite 2.4.1 (d81dbb6)
  // `--result-dir <dir> --chrome-kernel-logging -d -h --stall-sampling ./ze_gemm` on an Arc Pro
  // B65 (0xE222), xe CI kernel 7.0. metrics/ and asm/ sit in each rank's CONTROL folder, the
  // control and app pids differ, and the CSV and the asm file name both carry the APP pid.
  const root = tmpRoot();
  const host = "gpunode02";
  const ranks = [{ rank: 0, ctl: "7374", app: "7389" }, { rank: 1, ctl: "7375", app: "7392" }];
  const header = "Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],ControlStall[Events]," +
    "PipeStall[Events],SendStall[Events],DistStall[Events],SbidStall[Events],SyncStall[Events]," +
    "InstrFetchStall[Events],OtherStall[Events]";
  for (const r of ranks) {
    const ctl = path.join(root, `rank_${r.rank}.vtune-lite.${r.ctl}.${host}`);
    write(path.join(ctl, "run_config.json"), configJson("./ze_gemm", r.ctl, {
      Host: host, device: { name: "Intel(R) Arc(TM) Pro B65 Graphics", pci_id: "0xE222" }
    }));
    write(path.join(ctl, "metrics", "metrics_0.csv"),
      `\nKernel,Pid,KernelId\n"GEMM",${r.app},120\n${header}\n"gemm.cl:1",0x00000080,"unknown","NA",1,0,0,0,0,0,0,0,0,0\n`);
    write(path.join(ctl, "asm", `0.${r.app}.120.asm`), `// Kernel: GEMM\n// Device #0, pid ${r.app}, kernel id 120\n`);
    const app = path.join(root, `rank_${r.rank}.ze_gemm.${r.app}.${host}`);
    write(path.join(app, "chrome_trace.pftrace"), "pb");
    write(path.join(app, "device_timing.txt"), "t\n");
  }

  const run = scanRun(root);
  assert.equal(run.multipleRuns, false);
  assert.equal(run.files.metricsCsv.length, 2);
  assert.equal(run.device?.pciId, "0xE222");

  for (const r of ranks) {
    const trace = run.files.traces.find((t) => t.includes(`rank_${r.rank}.`))!;
    const scoped = scopeRunToRank(run, trace);
    assert.equal(scoped.files.metricsCsv.length, 1, "a click scopes to its own rank's stall CSV");
    assert.ok(scoped.files.metricsCsv[0].includes(`rank_${r.rank}.vtune-lite.${r.ctl}.${host}${path.sep}metrics`));
    assert.ok(fs.existsSync(path.join(path.dirname(scoped.files.metricsCsv[0]), "..", "asm", `0.${r.app}.120.asm`)),
      "the asm sits beside metrics/ in the same control folder, named by the APP pid");
    const timing = scoped.files.reports.find((f) => f.endsWith("device_timing.txt"))!;
    assert.equal(processFolderPid(path.basename(path.dirname(timing)), run.hosts), r.app,
      "the app folder's pid is the CSV's Pid, so the stall tree's timing join finds it");
  }
});

test("a real 2-rank --metric-query capture keeps each rank's CSV in its APP folder", () => {
  // Transcribed from a real capture: `mpirun -np 2` of vtune-lite 2.4.1 (d81dbb6)
  // `--result-dir <dir> --chrome-kernel-logging -d -h --metric-query ./ze_gemm` on an Arc B580
  // (0xE20B), xe CI kernel 7.0 + metrics-discovery + metrics-library. metrics/ lands in the APP
  // folder here (not the control one, as under --stall-sampling), control and app pids match,
  // and rank 1 aborted ("Failed to create metric query pool", both ranks on one GPU), leaving a
  // 0-byte trace and no CSV: a rank with no metrics must scope to none, not to rank 0's.
  const root = tmpRoot();
  const host = "gpunode03";
  for (const [rank, pid] of [[0, "6455"], [1, "6456"]] as const) {
    write(path.join(root, `rank_${rank}.vtune-lite.${pid}.${host}`, "run_config.json"), configJson("./ze_gemm", pid, {
      Host: host, device: { name: "Intel(R) Arc(TM) B580 Graphics", pci_id: "0xE20B" }
    }));
  }
  const app0 = path.join(root, `rank_0.ze_gemm.6455.${host}`);
  write(path.join(app0, "metrics", "metrics_0.csv"),
    "Kernel, GlobalInstanceId\n\"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]\", 4\n" +
    "GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], XVE_ACTIVE[%]\n1, 2, 3, 4\n");
  write(path.join(app0, "chrome_trace.pftrace"), "pb");
  write(path.join(app0, "device_timing.txt"), "t\n");
  write(path.join(root, `rank_1.ze_gemm.6456.${host}`, "chrome_trace.pftrace"), "");

  const run = scanRun(root);
  assert.equal(run.multipleRuns, false);
  assert.equal(run.files.traces.length, 1, "the aborted rank's 0-byte trace is not a trace");
  assert.equal(run.files.metricsCsv.length, 1);
  assert.equal(rankOfPath(root, run.files.metricsCsv[0]), "0");
  const scoped = scopeRunToRank(run, run.files.traces[0]);
  assert.deepEqual(scoped.files.metricsCsv, run.files.metricsCsv, "rank 0's CSV, from its app folder");
  const rank1 = scopeRunToRank(run, path.join(root, `rank_1.ze_gemm.6456.${host}`, "chrome_trace.pftrace"));
  assert.equal(rank1.files.metricsCsv.length, 0, "rank 1 recorded nothing, and must not borrow rank 0's CSV");
});

test("a real 2-rank x 2-GPU stall capture scopes each rank to its own per-device CSVs", () => {
  // Transcribed from a real capture: `mpirun -np 2` of vtune-lite 2.4.1 (d81dbb6)
  // `--chrome-kernel-logging -d -h --stall-sampling ./ze_gemm_mgpu` on a machine with two Arc
  // B570; the app runs the same GEMM on every GPU, so each rank drives both.
  // Each rank's control folder holds one CSV and one asm per device: metrics_<dev>.csv and
  // <dev>.<app pid>.<kernel id>.asm, device 0 with kernel 120 and device 1 with kernel 122.
  const root = tmpRoot();
  const host = "gpunode04";
  const ranks = [{ rank: 0, ctl: "6613", app: "6643" }, { rank: 1, ctl: "6614", app: "6644" }];
  const devices = [{ dev: 0, kernel: "120" }, { dev: 1, kernel: "122" }];
  for (const r of ranks) {
    const ctl = path.join(root, `rank_${r.rank}.vtune-lite.${r.ctl}.${host}`);
    write(path.join(ctl, "run_config.json"), configJson("./ze_gemm_mgpu", r.ctl, { Host: host }));
    for (const d of devices) {
      write(path.join(ctl, "metrics", `metrics_${d.dev}.csv`), `\nKernel,Pid,KernelId\n"GEMM",${r.app},${d.kernel}\n`);
      write(path.join(ctl, "asm", `${d.dev}.${r.app}.${d.kernel}.asm`), `// Device #${d.dev}, pid ${r.app}, kernel id ${d.kernel}\n`);
    }
    const app = path.join(root, `rank_${r.rank}.ze_gemm_mgpu.${r.app}.${host}`);
    write(path.join(app, "chrome_trace.pftrace"), "pb");
    write(path.join(app, "device_timing.txt"), "t\n");
  }

  const run = scanRun(root);
  assert.equal(run.multipleRuns, false, "one control folder per rank, whatever the device count");
  assert.equal(run.files.metricsCsv.length, 4);
  for (const r of ranks) {
    const trace = run.files.traces.find((t) => t.includes(`rank_${r.rank}.`))!;
    const csvs = scopeRunToRank(run, trace).files.metricsCsv;
    assert.deepEqual(csvs.map((c) => path.basename(c)), ["metrics_0.csv", "metrics_1.csv"],
      "both devices of this rank, in device order");
    assert.ok(csvs.every((c) => c.includes(`rank_${r.rank}.vtune-lite.${r.ctl}.${host}`)), "and only this rank's");
  }
});

test("a rank's own host wins when one host name ends in another", () => {
  // Hosts `4242.node-b` (rank 0) and `node-b` (rank 1). Trying every host longest
  // first would strip `.4242.node-b` from rank 1's `python3.11.4242.node-b` and read pid 11.
  const root = tmpRoot();
  write(path.join(root, "rank_0.vtune-lite.100.4242.node-b", "run_config.json"), configJson("./python3.11", "100", { Host: "4242.node-b" }));
  write(path.join(root, "rank_1.vtune-lite.200.node-b", "run_config.json"), configJson("./python3.11", "200", { Host: "node-b" }));
  const run = scanRun(root);
  assert.deepEqual(run.hostsByRank, { "0": "4242.node-b", "1": "node-b" });
  assert.equal(processFolderPid("rank_1.python3.11.4242.node-b", run.hostsByRank?.["1"]), "4242");
  assert.equal(processFolderPid("rank_0.python3.11.7.4242.node-b", run.hostsByRank?.["0"]), "7");
  assert.equal(processFolderPid("rank_1.python3.11.4242.node-b", run.hosts), "11",
    "why the rank's own host is needed: the longest-first list alone picks the wrong one");
});

test("a multi-node run reads each folder's pid against its own node's host", () => {
  // Shape from the real 2-rank capture (mpiRun), with the ranks placed on two nodes and a dotted
  // app name: the case PR review found misread as pid 11 when only the first config's host was
  // known. The control and app pids differ here on purpose, as under --stall-sampling.
  const root = tmpRoot();
  const nodes = [{ rank: 0, ctl: "7399", app: "7413", host: "node-a" }, { rank: 1, ctl: "7400", app: "4242", host: "node-b" }];
  for (const n of nodes) {
    write(path.join(root, `rank_${n.rank}.vtune-lite.${n.ctl}.${n.host}`, "run_config.json"),
      configJson("./python3.11", n.ctl, { Host: n.host }));
    write(path.join(root, `rank_${n.rank}.python3.11.${n.app}.${n.host}`, "device_timing.txt"), "t\n");
  }

  const run = scanRun(root);
  assert.deepEqual([...(run.hosts ?? [])].sort(), ["node-a", "node-b"]);
  const pids = run.files.reports.map((r) => processFolderPid(path.basename(path.dirname(r)), run.hosts));
  assert.deepEqual(pids, ["7413", "4242"]);
  assert.equal(processFolderPid("rank_1.python3.11.4242.node-b", "node-a"), "4242",
    "an unknown host: the fallback takes the last all-digit segment, not the first");
  assert.equal(processFolderPid("python3.11.4242.node-b"), "4242");
  assert.equal(processFolderPid("app.5.node1.lab", ["lab", "node1.lab"]), "5", "longest host first");
});

test("mergedTracePath is deterministic and routes by trace format", () => {
  const root = tmpRoot();
  assert.equal(mergedTracePath(root), path.join(root, MERGED_DIR_NAME, "chrome_trace.json"));
  assert.equal(
    mergedTracePath(root, ["/x/a.json", "/x/b.json"]),
    path.join(root, MERGED_DIR_NAME, "chrome_trace.json")
  );
  assert.equal(
    mergedTracePath(root, ["/x/a.pftrace", "/x/b.pftrace"]),
    path.join(root, MERGED_DIR_NAME, "chrome_trace.pftrace")
  );
});

test("parseRunConfig reads the space-separated version key defensively", () => {
  const root = tmpRoot();
  const cfg = path.join(root, "run_config.json");
  write(cfg, configJson("/x/graph", "700"));
  const parsed = parseRunConfig(cfg);
  assert.ok(parsed);
  assert.equal(parsed.version, "2.4.1 (abc123)");
  assert.equal(parsed.app, "/x/graph");
  assert.deepEqual(parsed.appArgs, []);
  assert.equal(parsed.device, undefined);

  // Malformed JSON returns undefined rather than throwing.
  write(cfg, "{ not json");
  assert.equal(parseRunConfig(cfg), undefined);
});

test("parseRunConfig reads the device block", () => {
  const root = tmpRoot();
  const cfg = path.join(root, "run_config.json");
  write(cfg, configJson("/x/graph", "701", {
    device: { name: "Intel(R) Graphics [0xe221]", pci_id: "0xE221" }
  }));
  assert.deepEqual(parseRunConfig(cfg)?.device, { name: "Intel(R) Graphics [0xe221]", pciId: "0xE221" });

  // A device with neither field is treated as absent.
  write(cfg, configJson("/x/graph", "702", { device: {} }));
  assert.equal(parseRunConfig(cfg)?.device, undefined);
});

test("sortMetricsCsv orders by device index numerically, not lexicographically", () => {
  const sorted = sortMetricsCsv(["/x/metrics_10.csv", "/x/metrics_2.csv", "/x/metrics_1.csv"]);
  assert.deepEqual(
    sorted.map((p) => path.basename(p)),
    ["metrics_1.csv", "metrics_2.csv", "metrics_10.csv"]
  );
  // Non-matching names fall back to a stable string compare.
  assert.deepEqual(sortMetricsCsv(["/x/b.csv", "/x/a.csv"]).map((p) => path.basename(p)), [
    "a.csv",
    "b.csv"
  ]);
});

// One upstream fact: vtune-lite on Windows writes this file with raw path separators, so it is not
// valid JSON. Transcribed from a 2.4.0 capture made through the extension, keys and folder in the
// current spelling.
const RAW_WINDOWS_CONFIG = "{ \"vtune-lite version\": \"2.4.0 (8a7f98e6cb767c96f6400e2bd7e6d120e221db77)\",\n  \"app\": \"C:\\Users\\ygevim1\\app\\ze_gemm.exe\",\n  \"vtune_lite_args\": [\"--result-dir\", \"C:\\Users\\ygevim1\\AppData\\Local\\Temp\\vtune-lite\\20260909-143133-393\"],\n  \"app_args\": [],\n  \"Host\": \"SOC-PF4WA8J5\",\n  \"device\": { \"name\": \"Intel(R) Graphics\", \"pci_id\": \"0x7D45\" },\n  \"pid\": \"38600\"\n}\n";

test("parseRunConfig recovers a config whose Windows paths were written unescaped", () => {
  const root = tmpRoot();
  const file = path.join(root, "vtune-lite.38600", "run_config.json");
  write(file, RAW_WINDOWS_CONFIG);
  // Invalid JSON as it stands: `\\U` is not an escape, so a strict parse throws.
  assert.throws(() => JSON.parse(RAW_WINDOWS_CONFIG) as unknown);

  const config = parseRunConfig(file);
  assert.equal(config?.app, "C:\\Users\\ygevim1\\app\\ze_gemm.exe");
  assert.deepEqual(config?.profilerArgs, [
    "--result-dir",
    "C:\\Users\\ygevim1\\AppData\\Local\\Temp\\vtune-lite\\20260909-143133-393"
  ]);
  assert.equal(config?.host, "SOC-PF4WA8J5");
  assert.equal(config?.device?.pciId, "0x7D45");
  assert.equal(config?.pid, "38600");
});

test("parseRunConfig repairs a raw config that parses but is wrong", () => {
  // The silent half: every backslash sequence here is a LEGAL escape (\\t, \\b, \\r), so the strict
  // parse succeeds and yields control characters where three separators belong.
  const root = tmpRoot();
  const file = path.join(root, "vtune-lite.1", "run_config.json");
  const raw = "{ \"app\": \"C:\\temp\\bin\\run.exe\", \"pid\": \"1\" }";
  write(file, raw);
  const strict = JSON.parse(raw) as { app: string };
  assert.deepEqual(
    [...strict.app].map((c) => c.charCodeAt(0)).filter((code) => code < 0x20),
    [9, 8, 13],
    "sanity: the three separators came back as TAB, BACKSPACE and CR"
  );

  assert.equal(parseRunConfig(file)?.app, "C:\\temp\\bin\\run.exe");
});

test("parseRunConfig leaves an escape the tool meant alone", () => {
  // Only a control character in a PATH-shaped value means the file was written raw. An escaped
  // tab in an argument is the tool's own, and rewriting the file over it would corrupt it.
  const root = tmpRoot();
  const file = path.join(root, "vtune-lite.5", "run_config.json");
  const tab = String.fromCharCode(9);
  write(file, JSON.stringify({ app: "/opt/app", app_args: [`--sep=${tab}`] }));
  assert.deepEqual(parseRunConfig(file)?.appArgs, [`--sep=${tab}`]);
});

test("parseRunConfig leaves a correctly escaped config alone", () => {
  // Doubling a deliberate escape would corrupt what vtune-lite got right: every POSIX capture, and
  // Windows ones once it escapes its own output.
  const root = tmpRoot();
  const file = path.join(root, "vtune-lite.2", "run_config.json");
  write(file, JSON.stringify({ app: "C:\\temp\\bin\\run.exe", pid: "2" }));
  assert.equal(parseRunConfig(file)?.app, "C:\\temp\\bin\\run.exe");

  // And a POSIX one, which has no backslashes to argue about.
  const posix = path.join(root, "vtune-lite.3", "run_config.json");
  write(posix, JSON.stringify({ app: "/opt/app/ze_gemm", pid: "3" }));
  assert.equal(parseRunConfig(posix)?.app, "/opt/app/ze_gemm");
});

test("parseRunConfig still gives up on a file that is not JSON at all", () => {
  const root = tmpRoot();
  const file = path.join(root, "vtune-lite.4", "run_config.json");
  write(file, "not json, not even close" + String.fromCharCode(10));
  assert.equal(parseRunConfig(file), undefined);
});

test("holdsRunOutput is false for a capture that has begun but written nothing", () => {
  const root = tmpRoot();
  const control = path.join(root, "vtune-lite.34");

  // Nothing at all: not even a launch.
  assert.equal(holdsRunOutput(scanRun(root)), false);

  // run_config.json alone. vtune-lite writes it in main() BEFORE the application starts, so this is
  // exactly the state a capture is in while it is still collecting -- or still flushing after a
  // stop, which is the case Kill has to be careful about.
  write(path.join(control, "run_config.json"), configJson("/run/app", "34"));
  assert.equal(holdsRunOutput(scanRun(root)), false, "a config alone is not output");

  // The console log is the EXTENSION's file, not vtune-lite's, and is not in RunFiles at all. A
  // folder holding only it must still read as empty, or Kill would think a flush had landed.
  write(path.join(root, "vtune-lite-console.log"), "Script started\n");
  assert.equal(holdsRunOutput(scanRun(root)), false, "our own log is not vtune-lite output");

  // A trace file that exists at 0 bytes is a capture mid-write; `isEmptyFile` drops it.
  const trace = path.join(root, "app.41", "chrome_trace.json");
  write(trace, "");
  assert.equal(holdsRunOutput(scanRun(root)), false, "an empty trace is not yet output");

  // Once it holds something, it counts.
  write(trace, "{}\n");
  assert.equal(holdsRunOutput(scanRun(root)), true);
});

test("holdsRunOutput counts any of the three kinds vtune-lite writes", () => {
  for (const file of ["app.41/device_timing.txt", "app.41/chrome_trace.json", "vtune-lite.34/metrics/metrics_0.csv"]) {
    const root = tmpRoot();
    write(path.join(root, file), "data\n");
    assert.equal(holdsRunOutput(scanRun(root)), true, file);
  }
});

test("waitForRunOutput settles once the output stops changing", async () => {
  const root = tmpRoot();
  write(path.join(root, "app.41", "device_timing.txt"), "timing\n");
  const started = Date.now();
  // One settle interval, not none: existence is where this started and was not enough, since a
  // capture that has been writing a metrics CSV all along looks finished the instant it is stopped.
  assert.equal(await waitForRunOutput(root, 5_000, 60), "settled");
  // 50, not 60: `setTimeout(60)` can fire with `Date.now()` only 59 ms on, and did in CI.
  // A no-wait answer returns in about a millisecond, so 50 still tells the two apart.
  assert.ok(Date.now() - started >= 50, "took a second reading before answering");
});

test("waitForRunOutput calls output that is still growing changing, not settled", async () => {
  const root = tmpRoot();
  const trace = path.join(root, "app.41", "chrome_trace.json");
  write(trace, "{}\n");
  // A flush in progress: the file is there and gains bytes between readings. THE case the review
  // found, because `holdsRunOutput` is already true here and the first version returned at once.
  const growing = setInterval(() => fs.appendFileSync(trace, "more\n"), 20);
  try {
    assert.equal(await waitForRunOutput(root, 300, 60), "changing");
  } finally {
    clearInterval(growing);
  }
  // And once the writer stops, the same folder settles.
  assert.equal(await waitForRunOutput(root, 5_000, 60), "settled");
});

test("waitForRunOutput gives up on a folder that stays empty", async () => {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.34", "run_config.json"), configJson("/run/app", "34"));
  const started = Date.now();
  assert.equal(await waitForRunOutput(root, 400), "empty");
  const spent = Date.now() - started;
  // Bounded: it must not run past its window, and must not return before trying more than once.
  assert.ok(spent >= 250 && spent < 2_000, `waited ${spent}ms`);
});

test("waitForRunOutput notices output that lands while it waits", async () => {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.34", "run_config.json"), configJson("/run/app", "34"));
  // What a flush looks like from here: the trace appears a moment after the stop returned.
  const late = setTimeout(() => write(path.join(root, "app.41", "chrome_trace.json"), "{}\n"), 300);
  try {
    assert.equal(await waitForRunOutput(root, 5_000, 60), "settled");
  } finally {
    clearTimeout(late);
  }
});

test("waitForRunOutput waits for a metric capture's CSV, which lands after the reports", async () => {
  // A real `--stall-sampling` stop on a B570: the traced process wrote device_timing.txt at
  // 29.233, the stop opened the folder at 30.223 after it had sat still, and the profiler process
  // wrote metrics/metrics_0.csv and asm/ at 30.754, so the tree was built without the stall report.
  const root = tmpRoot();
  write(path.join(root, "longrun.49470", "device_timing.txt"), "timing\n");
  const late = setTimeout(
    () => write(path.join(root, "vtune-lite.49462", "metrics", "metrics_0.csv"), "\nKernel,Pid,KernelId\n"),
    300
  );
  try {
    const started = Date.now();
    assert.equal(await waitForRunOutput(root, 5_000, 60, true), "settled");
    assert.ok(Date.now() - started >= 300, "did not settle on the reports alone");
  } finally {
    clearTimeout(late);
  }
  // Without the expectation the same reports settle straight away, which is the old behaviour and
  // still right for a capture that writes no CSV.
  const plain = tmpRoot();
  write(path.join(plain, "app.41", "device_timing.txt"), "timing\n");
  assert.equal(await waitForRunOutput(plain, 5_000, 60, false), "settled");
});

test("waitForRunOutput calls reports without the expected CSV changing, never settled", async () => {
  const root = tmpRoot();
  write(path.join(root, "app.41", "device_timing.txt"), "timing\n");
  // Not "empty" either: there is output, it is just not all there, so Kill still asks.
  assert.equal(await waitForRunOutput(root, 400, 60, true), "changing");
});

test("waitForRunOutput takes an empty metrics CSV as the answer, not as not-yet", async () => {
  // A real `--start-paused --stall-sampling` run stopped before it collected anything: the profiler
  // creates metrics/metrics_0.csv after the stop and leaves it at 0 bytes. Waiting for it to fill
  // would sit out the whole window and make Kill ask for no reason.
  const root = tmpRoot();
  write(path.join(root, "longrun.65403", "device_timing.txt"), "timing\n");
  write(path.join(root, "vtune-lite.65394", "metrics", "metrics_0.csv"), "");
  const started = Date.now();
  assert.equal(await waitForRunOutput(root, 5_000, 60, true), "settled");
  assert.ok(Date.now() - started < 2_000, "settled without waiting out the window");
});

test("waitForRunOutput counts asm/ as moving while the CSV is still empty", async () => {
  // The profiler writes each kernel's .asm before flushing the CSV, so a CSV that exists at 0 bytes
  // with .asm files still appearing is a writer mid-flush, not a capture that sampled nothing.
  const root = tmpRoot();
  write(path.join(root, "longrun.1", "device_timing.txt"), "timing\n");
  write(path.join(root, "vtune-lite.2", "metrics", "metrics_0.csv"), "");
  let n = 0;
  const writing = setInterval(() => write(path.join(root, "vtune-lite.2", "asm", `0.1.${n++}.asm`), "// asm\n"), 20);
  try {
    assert.equal(await waitForRunOutput(root, 300, 60, true), "changing");
  } finally {
    clearInterval(writing);
  }
  assert.equal(await waitForRunOutput(root, 5_000, 60, true), "settled");
});

test("a growing file is what changes the reading, not its name", async () => {
  // The fingerprint is a count AND a total size, so a trace being appended to reads as changing
  // even though nothing appears or disappears. A count alone would have called this settled.
  const root = tmpRoot();
  const trace = path.join(root, "app.41", "chrome_trace.json");
  write(trace, "{}\n");
  assert.equal(await waitForRunOutput(root, 5_000, 40), "settled");
  fs.appendFileSync(trace, "x".repeat(100));
  const growing = setInterval(() => fs.appendFileSync(trace, "x".repeat(100)), 15);
  try {
    assert.equal(await waitForRunOutput(root, 200, 40), "changing");
  } finally {
    clearInterval(growing);
  }
});

test("a real -q and -k --capture-assembly capture answers every kernel's chart link with its asm", () => {
  // Transcribed from two real captures of vtune-lite 3.0.0 (774e361) on a BMG G31 (0xE221), xe:
  // `-q --capture-assembly --result-dir <dir> temporal` and the same with `-k`, the four-kernel
  // `test/cpp_test/temporal`. asm/ is always in the CONTROL folder, metrics/ moves to
  // the APP folder for -q only, the files carry the APP pid, and the kernel ids step by 2.
  const host = "gpunode05";
  const kernelIds = [120, 122, 124, 126];
  for (const mode of [{ flag: "-q", ctl: "28295", app: "28305" }, { flag: "-k", ctl: "28336", app: "28345" }]) {
    const root = tmpRoot();
    const ctl = path.join(root, `vtune-lite.${mode.ctl}.${host}`);
    const app = path.join(root, `temporal.${mode.app}.${host}`);
    write(path.join(ctl, "run_config.json"), configJson("/home/me/src/build/test/temporal/temporal", mode.ctl, {
      "vtune-lite version": "3.0.0 (774e36166cbe5a1fdaf7067bd647d6eec05d2186)",
      vtune_lite_args: [mode.flag, "--capture-assembly", "--result-dir", root],
      Host: host,
      device: { name: "Intel(R) Graphics [0xe221]", pci_id: "0xE221" }
    }));
    write(path.join(mode.flag === "-q" ? app : ctl, "metrics", "metrics_0.csv"),
      "\nKernel, GlobalInstanceId\n\"main::{lambda(auto:1)#1}[SIMD32 {512; 1; 1} {64; 1; 1}]\", 1\n");
    for (const id of kernelIds) {
      write(path.join(ctl, "asm", `0.${mode.app}.${id}.asm`), `// Kernel: main::{lambda(auto:1)#1}\n// Device #0, pid ${mode.app}, kernel id ${id}\n`);
      write(path.join(ctl, "asm", `0.${mode.app}.${id}.bin`), "\x7fELF");
    }
    write(path.join(app, "device_timing.txt"), "t\n");

    const run = scanRun(root);
    assert.equal(run.multipleRuns, false, mode.flag);
    assert.equal(run.files.metricsCsv.length, 1, mode.flag);
    const entries = asmEntriesFromNames(run.files.asm);
    for (const id of kernelIds) {
      // What `perfAnalysis.asmHook` asks for a chart opened from a trace link: exact by triple.
      const request = asmRequestForInstance({ device: 0, pid: Number(mode.app), kernelId: id, instance: 1 }, {
        globalInstanceId: 1,
        kernel: "main::{lambda(auto:1)#1}",
        device: 0
      });
      assert.deepEqual(resolveAsm(entries, request).map((e) => e.kernelId), [id], `${mode.flag} kernel ${id}`);
    }
  }
});
