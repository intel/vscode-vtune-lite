/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * A synthesized result folder, a stub `vtune-lite`, and the handles for driving the LIVE
 * extension. Nothing is committed: every run goes into a fresh `mkdtemp`.
 *
 * SHAPES ARE TRANSCRIBED FROM REAL CAPTURES. The invented first version was wrong four ways
 * at once (one folder not two, a flat CSV with a Kernel column, unquoted timing names, a
 * stall CSV under a perf config), and 40 tests asserted it. Check a real `--result-dir` capture before adding
 * a shape here; layout in `docs/ARCHITECTURE.md` section 7, caveats in invariant 21.
 *
 * TWO COPIES OF EVERY MODULE (invariant 17): the extension runs `out/*.js`, a test importing
 * `../../src/x` gets `out-test/src/x.js`. Pure modules are fine to import, and a second
 * `ResultsTreeProvider` is harmless. Never construct `PerfettoPanel`, `LauncherPanel`,
 * `MetricsServer` or `StallReportPanel`: reach the live ones through commands.
 */

import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scanRun } from "../../src/runDiscovery";
// TYPE ONLY, and it has to stay that way: a runtime import of `extension.ts` would load a second
// copy of the whole extension (invariant 17). `import type` is erased at compile time.
import type { ExtensionTestApi } from "../../src/extension";
import type { ControlContext } from "../../src/execContextCore";
import { onRendered as onTestCopyRendered, WebviewKind } from "../../src/webviewAck";
import { kernelBin } from "../kernelBin";

/** The `mkdtemp` roots handed out so far, so `hooks.ts` can remove all of them. */
const roots: string[] = [];

/** Remove every temp root. Synchronous, so it is usable from a `process.on("exit")` hook. */
export function removeTempRoots(): void {
  while (roots.length) {
    const root = roots.pop();
    if (root) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // A leftover temp directory is not worth failing a run over.
      }
    }
  }
}

/**
 * A fresh folder per run, INSIDE the folder `.vscode-test.mjs` opened. A source jump only
 * opens without a dialog when the file is inside a workspace folder, and a modal nobody can
 * answer wedges the workbench (invariant 18), so the runs and their sibling sources have to
 * live in the open folder. Falls back to the temp dir if the host was launched without one.
 */
function tmpRoot(): string {
  const base = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, "vtune-lite-it-"));
  roots.push(root);
  return root;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// ---------------------------------------------------------------------------
// The two folders vtune-lite writes
// ---------------------------------------------------------------------------

/** Two sibling folders, and the pids DIFFER because vtune-lite forks the application. Kept
 *  different so nothing can come to depend on them matching. */
const CONTROL_DIR = "vtune-lite.34";
const APP_DIR = "ze_gemm.41";

/** The application, as `run_config.json` records it: an absolute path. */
const APP_PATH = "/run/ze_gemm/ze_gemm";

// ---------------------------------------------------------------------------
// The EU-stall CSV (--stall-sampling)
// ---------------------------------------------------------------------------

/**
 * The column header every block repeats: FOURTEEN columns, four fixed then `Active[Events]`
 * and the nine stall types. {@link csvRow} builds against it. Transcribed from
 * `~/experiments-new/stall_scenario1` (BMG, profiler 2.4.0 @ 15f3b1d7).
 */
const CSV_COLUMNS = [
  "Source",
  "Offset",
  "Instruction",
  "DependsOn",
  "Active[Events]",
  "PSDepStall[Events]",
  "ControlStall[Events]",
  "PipeStall[Events]",
  "SendStall[Events]",
  "DistStall[Events]",
  "SbidStall[Events]",
  "SyncStall[Events]",
  "InstrFetchStall[Events]",
  "OtherStall[Events]"
];

/** The first metric column, so {@link csvRow} knows where the counts start. */
const FIRST_METRIC_COLUMN = CSV_COLUMNS.indexOf("Active[Events]");

/** A cell as `CsvQuote` writes it: wrapped in `"`, with any `"` inside doubled. */
function csvQuote(cell: string): string {
  return `"${cell.replace(/"/g, "\"\"")}"`;
}

/** One data line. Counts are keyed by column name; the rest default to 0. */
function csvRow(
  source: string,
  offset: string,
  instruction: string,
  dependsOn: string,
  counts: Record<string, number> = {}
): string {
  const numeric = CSV_COLUMNS.slice(FIRST_METRIC_COLUMN).map((c) => String(counts[c] ?? 0));
  // Every string cell is quoted, as vtune-lite writes it; the offset and the counts are not.
  return [csvQuote(source), offset, csvQuote(instruction), csvQuote(dependsOn), ...numeric].join(",");
}

/** One kernel's block: identity header (the ONLY place the kernel is named), columns, rows. */
function csvBlock(kernel: string, pid: number, kernelId: number, rows: string[]): string {
  return ["Kernel,PID,Kernel ID", `${csvQuote(kernel)},${pid},${kernelId}`, CSV_COLUMNS.join(","), ...rows].join(
    "\n"
  );
}

/** The pid inside the CSV and the `.asm` names is the APP's, not the control folder's. */
export const APP_PID = 41;
/** A second process of the same app: its kernel ids restart at 120, so pid is part of identity. */
export const OTHER_PID = 42;
/** vtune-lite's per-process kernel command ids; a real capture's start at 120. */
export const GEMM_KERNEL_ID = 120;
export const REDUCE_KERNEL_ID = 121;

/**
 * One device's stall CSV. EVERY DEVICE GETS THE SAME OFFSETS: one kernel binary, one set of
 * instructions. That is what `KernelSummary.offsets` is a `Set` for, and what makes the count
 * discriminating, since a row count would say 4 and 2 instead of 2 and 1. Shifting them per
 * device (an earlier version did) invents a capture that cannot exist AND makes the assertion
 * agree with the bug it should catch.
 *
 * Non-zero counts throughout, or `hasStallEvents` calls the table "sampled nothing". Equal on
 * both devices, so the summed total differs from either one alone.
 *
 * Two kernels and two devices are a deliberate SUPERSET of the reference captures, which have
 * one of each: the multi-kernel and multi-device paths are worth covering. The GEMM rows are
 * scenario 1's, with the offsets its `.asm` below holds. A third block is a SECOND `GEMM`
 * from another process with the same kernel id (scenario 3 has two same-named GEMMs; a
 * multi-process capture repeats ids), so a reader keyed by name or by id alone merges it;
 * keyed by pid + kernel id, it is its own kernel, node and report.
 */
function stallCsv(): string {
  return [
    "",
    csvBlock("GEMM", APP_PID, GEMM_KERNEL_ID, [
      // A populated DependsOn: `0x<offset> (<source>): <instruction text>`, as IGA's
      // whole-kernel dependency analysis writes it, entries joined by " | ".
      csvRow(
        "gemm.cl:6:21",
        "0x00000030",
        "(W) add (1|M0) r127.2<1>:ud r127.2<0;1,0>:ud 0x20:ud {I@2}",
        "0x00000010 (gemm.cl:6:21): (W) and (1|M0) r127.2<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud",
        {
          "PipeStall[Events]": 183,
          "DistStall[Events]": 205,
          "Active[Events]": 12
        }
      ),
      // `NA` is what vtune-lite writes when an instruction reads no value from another; 38 of
      // the 1143 rows in the reference captures look like this.
      csvRow("gemm.cl:7:9", "0x00000050", "(W) mad (1|M0) r127.0<1>:ud r127.2<0;0>:ud r127.0<0;0>:uw 0x80:uw {I@1}", "NA", {
        "SbidStall[Events]": 4526
      })
    ]),
    csvBlock("REDUCE", APP_PID, REDUCE_KERNEL_ID, [
      csvRow("reduce.cl:11", "0x00000010", "add (16|M0) r12.0<1>:d r10.0<1;1,0>:d r4.4<0;1,0>:uw", "NA", {
        "SendStall[Events]": 77
      })
    ]),
    // Same name, same kernel id, other pid, same offset as the first GEMM's first row.
    csvBlock("GEMM", OTHER_PID, GEMM_KERNEL_ID, [
      csvRow("gemm.cl:6:21", "0x00000030", "(W) add (1|M0) r127.2<1>:ud r127.2<0;1,0>:ud 0x20:ud {I@2}", "NA", {
        "PipeStall[Events]": 5
      })
    ]),
    ""
  ].join("\n");
}

/**
 * GEMM's `asm/<device>.<pid>.<kernel id>.asm`: the head of scenario 1's `0.11598.120.asm`,
 * five instructions, layout as written, source names the fixture's. Every sampled offset
 * above is in it with the same text, or `buildListing` would refuse to merge. The
 * `// Assembly` section line and the "by offset in the kernel" table headers are as vtune-lite
 * 2.4.1 @ 8d737c4a writes them (`0.6338.120.asm` of a BMG capture, 2026-11-03).
 */
function gemmAsm(device: number, withSources = true): string {
  return [
    "// Kernel: GEMM",
    "// Mangled name: GEMM",
    `// Device #${device}, pid ${APP_PID}, kernel id ${GEMM_KERNEL_ID}`,
    "// ISA: 1024 bytes of code in section .text.GEMM",
    "",
    "// Assembly",
    "// itrs: 2",
    "// live-in:",
    "//   ?=>#1 {r0[0-3]}",
    "L0:",
    "/*   #0 [0000]  */ (W)     mov (16|M0)              r127.0<1>:ud  0x0:ud                             ",
    "/*   #1 [0010]  */ (W)     and (1|M0)               r127.2<1>:ud  r0.0<0;1,0>:ud    0xFFFFFFC0:ud             ",
    "/*   #2 [0020]  */ (W)     and (1|M0)               r127.0<1>:uw  r0.4<0;1,0>:uw    0xFF:uw             ",
    "/*   #3 [0030]  */ (W)     add (1|M0)               r127.2<1>:ud  r127.2<0;1,0>:ud  0x20:ud              {I@2} //  #1{r127[8-11]}",
    "/*   #5 [0050]  */ (W)     mad (1|M0)               r127.0<1>:ud  r127.2<0;0>:ud    r127.0<0;0>:uw    0x80:uw              {I@1} //  #3{r127[8-11]}, #2{r127[0-1]}",
    "",
    "// Source locations, by offset in the kernel:",
    // Without -g the writer prints `// None` here (`WriteOutKernelAssembly` in vtune-lite's
    // ze_metrics.h): no capture on hand was built without -g.
    ...(withSources ? ["// 0-30 gemm.cl:6:21", "// 30-50 gemm.cl:6:21", "// 50-60 gemm.cl:7:9"] : ["// None"]),
    "",
    "// Defs, by offset in the kernel:",
    "// 30 #3 <- 10 #1{r127[8-11]}",
    ""
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The perf CSV (--metric-query)
// ---------------------------------------------------------------------------

/**
 * A `--metric-query` CSV: blocks under `Kernel, GlobalInstanceId` (with the space), no
 * instruction column, so both gates keeping it out of the stall report fire. The kernel name
 * carries the launch shape `bareKernelName` strips. Head from `~/experiments-new/perf_dpc_gemm`.
 */
const PERF_CSV = `
Kernel, GlobalInstanceId
"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 4
GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], ResultUncertainty[%], GPU_BUSY[%], GPGPU_THREADGROUP_COUNT[events]
7838906, 9406073, 1199, 0, 100.000076, 1024

Kernel, GlobalInstanceId
"REDUCE[SIMD16 {1; 256; 1} {256; 1; 1}]", 6
GpuTime[ns], GpuCoreClocks[cycles], AvgGpuCoreFrequencyMHz[MHz], ResultUncertainty[%], GPU_BUSY[%], GPGPU_THREADGROUP_COUNT[events]
301250, 361484, 1199, 0, 99.998451, 256
`;

// ---------------------------------------------------------------------------
// The text reports
// ---------------------------------------------------------------------------

/**
 * A real-shaped `device_timing.txt`, each oddity one `deviceTiming.ts` must cope with: QUOTED
 * kernel names, parentheses in a device command's name, six decimals on `Time (%)`, and a
 * trailing `=== Kernel Properties ===` section that `SECTION_RE` must stop at. GEMM is not the
 * largest row, so "the first row" would pick the barrier and look right by accident.
 */
const DEVICE_TIMING = `
=== Device Timing Summary ===

                Total Execution Time (ns):             67560886
    Total Device Time for L0 backend (ns):             56425406

== L0 Backend ==

                              Kernel,        Calls,            Time (ns),     Time (%),         Average (ns),             Min (ns),             Max (ns)
        "zeCommandListAppendBarrier",            8,             27419892,    48.594936,              3427486,               349270,              7871458
                              "GEMM",            4,             25811561,    45.744572,              6452890,              3901458,              7837083
                            "REDUCE",            2,              2407704,     4.267891,              1203852,              1105336,              1302368
"zeCommandListAppendMemoryCopy(M2D)",            8,               786249,     1.393434,                98281,                89791,               104895

=== Kernel Properties ===

                              Kernel,          SIMD,     Private Memory Size,       Spill Memory Size
                              "GEMM",            32,                       0,                       0
`;

const HOST_TIMING = `
=== API Timing Summary ===

                                    Function,        Calls,            Time (ns),     Time (%)
             "zeCommandListAppendLaunchKernel",           6,                15309,    43.365814
                        "zeCommandQueueSynchronize",       4,                 9982,    28.279183
`;

/**
 * The source the stall CSV's `Source` names (`gemm.cl:6:21`), for `appOnDisk` runs only. Line
 * 6 must exist: a jump past the end is clamped silently.
 */
const GEMM_SOURCE = `__kernel void GEMM(__global float *a, __global float *b,
                   __global float *c, int n) {
  int i = get_global_id(0);
  int j = get_global_id(1);
  float sum = 0.0f;
  for (int k = 0; k < n; ++k) {
    sum += a[i * n + k] * b[k * n + j];
  }
  c[i * n + j] = sum;
}
`;

/** `--device-timeline`, a second `*.txt` the tree shows exactly like the timing reports. */
const DEVICE_TIMELINE = `
Device Timeline

"GEMM"[4] [ns] = 1712325144000 (append) 1712325144120 (submit) 1712325151958 (start) 1712325159796 (end)
"REDUCE"[6] [ns] = 1712325160002 (append) 1712325160110 (submit) 1712325160301 (start) 1712325160602 (end)
`;

// ---------------------------------------------------------------------------
// The run folder
// ---------------------------------------------------------------------------

/**
 * Which capture mode to synthesize. An option, not a boolean, because three things move
 * together: the CSV format, where `metrics/` lands, and the report set. A boolean invited the
 * first version's stall-shaped CSV under a perf config, which vtune-lite never writes.
 */
export type RunMode = "stall" | "perf";

export interface RunOptions {
  /** Default `"stall"`. */
  mode?: RunMode;
  /**
   * Also write `oskmd.json`, making the run MERGEABLE. Opt-in because no capture on hand has
   * one: the stem and its `--chrome-kmd-logging` flag are both real, but the flag takes a
   * path, so a second trace is not a bool's free by-product.
   */
  kmdTrace?: boolean;
  /**
   * Put the application and a kernel source on disk and point `app` at it. Both shapes are
   * real: a Docker capture records an in-container path that does not exist here (the
   * default), a host-side one records one that does. Only the source jump needs the second,
   * since the lookup by name tries beside the app first.
   */
  appOnDisk?: boolean;
  /**
   * Put `gemm.cl` under `<tmp>/src/ze_gemm_scenarios/` and record that folder as the run's
   * source root: a capture whose DWARF paths name a build tree that exists nowhere here.
   */
  sourceElsewhere?: boolean;
  /**
   * Also write each `.asm`'s kernel binary, `asm/<device>.<pid>.<kernel id>.bin`, as a current
   * vtune-lite does. Laid out as `0.15255.120.bin` of a real capture (`test/kernelBin.ts`).
   * `"debug"`: its DWARF names `gemm.cl` under `buildDir(dir)`, which is written too. `"none"`:
   * no debug sections and a `// None` source table, a kernel built without -g.
   */
  kernelBin?: "debug" | "none";
  /**
   * With `kernelBin: "debug"`: put the DWARF's build folder in the temp dir, outside the open
   * workspace, as a capture taken on this machine from a tree the user did not open.
   */
  buildOutsideWorkspace?: boolean;
  /**
   * With `buildOutsideWorkspace`: write the DWARF's `gemm.cl` as a symlink to an `id_rsa` beside
   * it, the capture a hostile `.bin` would ship. Named like source, it is not source.
   */
  sourceIsKeyLink?: boolean;
  /**
   * With `kernelBin: "debug"`: the name the DWARF records for the kernel's file, relative to its
   * comp_dir (default `gemm.cl`). Only `buildDir(dir)/gemm.cl` is written, so any other name is
   * a build tree that is gone.
   */
  debugFile?: string;
  /**
   * Also write `vtune-lite-console.log`. Never a default, because vtune-lite does not write it:
   * the EXTENSION does, via its `script -q -e -c` wrapper. No hand-run capture has one.
   */
  consoleLog?: boolean;
}

/**
 * Synthesize a result folder and return the directory to open. What `--result-dir` produces,
 * for `mode: "stall"`:
 *
 *     <mkdtemp>/run/
 *       vtune-lite.34/                the CONTROL folder: vtune-lite's own pid
 *         run_config.json
 *         metrics/metrics_0.csv       one per device
 *         metrics/metrics_1.csv
 *         asm/0.41.120.asm            <device>.<app pid>.<kernel id>, one per sampled kernel
 *         asm/1.41.120.asm
 *       ze_gemm.41/                   the APP folder: the application's pid
 *         chrome_trace.json
 *         device_timing.txt
 *         host_timing.txt
 *
 * For `mode: "perf"`, `metrics/` moves into the APP folder and `device_timeline.txt` joins
 * the reports. The two modes really do disagree about where `metrics/` lives.
 *
 * Exactly ONE control folder: a second would make `hasMultipleRuns` true and raise a MODAL
 * dialog, which blocks the workbench and would wedge teardown. The app folder cannot be
 * mistaken for one, since `CONTROL_RE` matches only `[rank_N.]vtune-lite.<pid>`. Every file is
 * non-empty, or `isShownFile` drops it and an empty folder trips a buttoned `reportNoRuns`.
 */
export function makeRun(opts: RunOptions = {}): string {
  const mode = opts.mode ?? "stall";
  const root = tmpRoot();
  const dir = path.join(root, "run");
  const control = path.join(dir, CONTROL_DIR);
  const app = path.join(dir, APP_DIR);
  const stall = mode === "stall";
  if (opts.buildOutsideWorkspace) {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-it-build-"));
    roots.push(outside);
    buildDirs.set(dir, outside);
  }

  // Beside the result directory, never inside it: the tree must not gain entries, and
  // `isShownFile` would drop these anyway.
  let appPath = APP_PATH;
  if (opts.appOnDisk) {
    appPath = path.join(appDir(dir), "ze_gemm");
    write(appPath, "#!/bin/sh\n# stub application, never executed\n");
    // The file the stall CSV's `Source` column names, so a source jump can resolve it.
    write(path.join(appDir(dir), "gemm.cl"), GEMM_SOURCE);
  }

  if (opts.sourceElsewhere) {
    write(path.join(sourceDir(dir), "ze_gemm_scenarios", "gemm.cl"), GEMM_SOURCE);
    // `writeSourceRoot`'s key, written by hand: no dependency on the module under test.
    write(path.join(dir, ".vtune-lite-vscode.json"), `${JSON.stringify({ sourceRoot: sourceDir(dir) }, null, 2)}\n`);
  }

  write(
    path.join(control, "run_config.json"),
    JSON.stringify(
      {
        // The key really is "vtune-lite version", with a space (runDiscovery.parseRunConfig).
        "vtune-lite version": "2.4.1 (891f7407789c6bfdf00dcb38b6061bc392bae0b5)",
        app: appPath,
        // Long form, as vtune-lite records it: it echoes the argv it was given, and the
        // launcher composes long names. `--group EuStallSampling` rides along with
        // `--stall-sampling` because `lockStallSamplingGroup` pins it there, and every real
        // stall capture's args show it. `--result-dir` is present for the same reason: the
        // launcher injects it when no other output flag is set.
        vtune_lite_args: stall
          ? [
            "--host-timing",
            "--device-timing",
            "--chrome-kernel-logging",
            "--stall-sampling",
            "--group",
            "EuStallSampling",
            "--result-dir",
            dir
          ]
          : [
            "--device-timing",
            "--device-timeline",
            "--chrome-kernel-logging",
            "--metric-query",
            "--result-dir",
            dir
          ],
        app_args: ["1024"],
        // A capital H, and a container id in the reference capture. Kept short and
        // recognizable rather than realistic: nothing joins on it here.
        Host: "FIXTUREHOST",
        device: { name: "Intel(R) Graphics [0xe221]", pci_id: "0xE221" },
        pid: "34"
      },
      null,
      2
    )
  );

  write(path.join(app, "device_timing.txt"), DEVICE_TIMING);
  if (stall) {
    write(path.join(app, "host_timing.txt"), HOST_TIMING);
  } else {
    write(path.join(app, "device_timeline.txt"), DEVICE_TIMELINE);
  }

  // Minimal but valid Chrome-JSON: nothing in the extension parses a trace, it is handed to
  // Perfetto as a URL, so its contents are irrelevant to every assertion here.
  write(
    path.join(app, "chrome_trace.json"),
    JSON.stringify({ traceEvents: [{ name: "GEMM", ph: "X", ts: 0, dur: 10, pid: 1, tid: 1 }] })
  );
  if (opts.kmdTrace) {
    write(
      path.join(app, "oskmd.json"),
      JSON.stringify({ traceEvents: [{ name: "kmd", ph: "X", ts: 0, dur: 5, pid: 2, tid: 2 }] })
    );
  }
  if (opts.consoleLog) {
    // At the RUN ROOT, not in either folder: `prepareConsoleLog` joins it onto the opened
    // result directory, because the extension writes it before vtune-lite has made anything.
    write(path.join(dir, "vtune-lite-console.log"), "stub run, no real capture\n");
  }

  // A stall capture's CSVs live under the control folder, a perf capture's under the app
  // folder. So the EU-Stall tooltip's timing join crosses from one sibling to the other,
  // which is why `deviceTimingFor` searches the whole RunModel rather than the CSV's folder.
  const metrics = path.join(stall ? control : app, "metrics");
  if (stall) {
    // Same content on both: one kernel binary, so one set of instruction offsets. The two
    // CSVs differ only in which device they came from, which is their file name.
    write(path.join(metrics, "metrics_0.csv"), stallCsv());
    write(path.join(metrics, "metrics_1.csv"), stallCsv());
    // GEMM's disassembly per device; REDUCE has none, the other real case.
    for (const device of [0, 1]) {
      const stem = path.join(control, "asm", `${device}.${APP_PID}.${GEMM_KERNEL_ID}`);
      write(`${stem}.asm`, gemmAsm(device, opts.kernelBin !== "none"));
      if (opts.kernelBin) {
        // dir_index 0 is the comp_dir, as the capture's kernel file is.
        const debugFile = opts.debugFile ?? "gemm.cl";
        const units = opts.kernelBin === "debug" ? [{ name: debugFile, compDir: buildDir(dir), files: [{ name: debugFile, dir: 0 }] }] : [];
        fs.writeFileSync(`${stem}.bin`, kernelBin({ units }));
      }
    }
    if (opts.kernelBin === "debug" && opts.sourceIsKeyLink) {
      const key = path.join(buildDir(dir), "id_rsa");
      write(key, "-----BEGIN OPENSSH PRIVATE KEY-----\nnot a key\n");
      fs.symlinkSync(key, path.join(buildDir(dir), "gemm.cl"));
    } else if (opts.kernelBin === "debug") {
      write(path.join(buildDir(dir), "gemm.cl"), GEMM_SOURCE);
    }
  } else {
    write(path.join(metrics, "metrics_0.csv"), PERF_CSV);
  }

  return dir;
}

/** Where an `appOnDisk` run's application and its sources live: beside the result directory,
 *  so nothing lands in the tree. */
export function appDir(dir: string): string {
  return path.join(path.dirname(dir), "app");
}

/** Where a `kernelBin: "debug"` run's DWARF says `gemm.cl` was compiled: beside the result
 *  directory, inside the workspace, unless `buildOutsideWorkspace` put it in the temp dir. */
export function buildDir(dir: string): string {
  return buildDirs.get(dir) ?? path.join(path.dirname(dir), "build");
}

/** `buildOutsideWorkspace` runs' build folders, by run. */
const buildDirs = new Map<string, string>();

/** Where a `sourceElsewhere` run's sources live and what its recorded source root names. */
export function sourceDir(dir: string): string {
  return path.join(path.dirname(dir), "src");
}

/**
 * A file of a synthesized run by base name, found by search so a test need not know which of
 * the two folders it landed in. Throws on 0 or many matches: a helper that quietly returns the
 * wrong path is a test that asserts nothing.
 */
export function runFile(dir: string, base: string): string {
  const found: string[] = [];
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === base) {
        found.push(full);
      }
    }
  };
  walk(dir);
  if (found.length !== 1) {
    throw new Error(`${base}: expected exactly one match under ${dir}, found ${found.length}`);
  }
  return found[0];
}

/**
 * The run's `metrics_<N>.csv` paths in device order. Derived through `scanRun` rather than
 * built by hand, so this helper cannot disagree with the module the tests are checking.
 */
export function metricsCsvOf(dir: string): string[] {
  return scanRun(dir).files.metricsCsv;
}

// ---------------------------------------------------------------------------
// The stub vtune-lite
// ---------------------------------------------------------------------------

/**
 * The argv forms the extension introspects: `--print-options-schema` for the runtime probe
 * and the launcher, `--device-list` and `--metric-list` for the two listing panels, and
 * `--version` only inside a real capture.
 *
 * Trimmed from a real 2.4.0 dump (55 flags, 7 groups, 4 hidden) to the flags these tests
 * touch, keeping the group ids and the one field that drives behaviour: `--group`'s
 * `choicesFrom: "metric-groups"`. That marker is what makes `fillDynamicChoices` fill its
 * choices and `lockStallSamplingGroup` pin it to `EuStallSampling`, which every real stall
 * capture's args show and the earlier hand-written stub could never reach.
 */
const STUB_SCHEMA = {
  schemaVersion: 1,
  vtuneLiteVersion: "0.0.0-test",
  groups: [
    { id: "core", label: "Core" },
    { id: "chrome", label: "Chrome Tracing" },
    { id: "metrics", label: "Metrics" },
    { id: "filter", label: "Filtering" },
    { id: "output", label: "Output" },
    { id: "session", label: "Session & Control" },
    { id: "misc", label: "Miscellaneous" }
  ],
  flags: [
    {
      name: "--device-timing",
      alias: "-d",
      type: "bool",
      group: "core",
      help: "Report device kernel timing."
    },
    { name: "--host-timing", alias: "-h", type: "bool", group: "core", help: "Report host API timing." },
    { name: "--device-timeline", type: "bool", group: "core", help: "Report device timeline." },
    {
      name: "--chrome-kernel-logging",
      type: "bool",
      group: "chrome",
      help: "Emit kernel slices into the timeline."
    },
    {
      name: "--chrome-kmd-logging",
      type: "path",
      group: "chrome",
      valueHint: "file",
      help: "Emit the KMD timeline into oskmd.json."
    },
    {
      name: "--stall-sampling",
      type: "bool",
      group: "metrics",
      help: "Sample EU stalls into metrics_<N>.csv."
    },
    { name: "--metric-query", alias: "-q", type: "bool", group: "metrics", help: "Query metrics per kernel." },
    { name: "--metric-sampling", alias: "-k", type: "bool", group: "metrics", help: "Sample metrics over time." },
    {
      name: "--group",
      alias: "-g",
      type: "enum",
      group: "metrics",
      // No static `choices`: the groups are hardware-specific and live in the install's
      // config dirs, so vtune-lite leaves them to the extension to resolve.
      choicesFrom: "metric-groups",
      requires: ["--metric-query", "--metric-sampling", "--stall-sampling"],
      help: "Metric group to collect."
    },
    {
      name: "--devices-to-sample",
      type: "string",
      group: "metrics",
      valueHint: "devices",
      // vtune-lite's own wording, which is what points a reader at the listing for the ids.
      help: "Devices ID to sample. The argument <devices> is a list of comma separated devices as reported by --device-list"
    },
    { name: "--device-list", type: "action", group: "metrics", help: "List the devices." },
    {
      name: "--metric-list",
      type: "action",
      group: "metrics",
      help: "Print available metric groups and metrics"
    },
    {
      name: "--output-format",
      type: "enum",
      group: "output",
      choices: ["json", "protobuf"],
      default: "json",
      help: "Timeline trace format."
    },
    {
      name: "--result-dir",
      type: "path",
      pathKind: "directory",
      group: "output",
      valueHint: "dir",
      help: "Where to write the results."
    },
    // Both transcribed from the 2.4.0 dump exactly as it prints them, `valueHint` included: the
    // `session` group above had no flags in it until these, so nothing here could reach
    // `sessionControlPossible`, which reads the schema for `--session` and nothing else.
    {
      name: "--session",
      type: "string",
      group: "session",
      valueHint: "session",
      help: "Name this session for dynamic control. The argument <session> is an alphanumeric string"
    },
    {
      name: "--start-paused",
      type: "bool",
      group: "session",
      default: "false",
      help: "Start the tool with tracing and profiling paused"
    },
    { name: "--internal-debug", type: "bool", group: "misc", hidden: true }
  ]
};

/**
 * What the stub answers `--device-list` with. The first line is copied from a real capture
 * (profiler 2.4.0 8a7f98e6, Windows, one `Intel(R) Graphics` iGPU) and was its whole output; the
 * second repeats that shape at index 1, one GPU being unable to produce the multi-device case
 * `--devices-to-sample 0,1` exists for. Supersets its reference capture and says so, as the run
 * layout does (invariant 21).
 */
const STUB_DEVICE_LIST = [
  "Device #0: [0:0:2.0] Intel(R) Graphics",
  "Device #1: [0:3b:0.0] Intel(R) Graphics",
  ""
];

/**
 * What the stub answers `--metric-list` with: the first two groups of that same capture (160 groups
 * and 2812 metrics in full), trimmed to the nine metric lines whose shapes matter and otherwise
 * byte for byte. The TAB indent, the glued `[units]`, the `%`, the nested `(with 2x2 accuracy)` and
 * the comma in a description are all real, and are why this is printed from a file rather than
 * echoed: cmd.exe expands `%` and mangles `(`, `)` and `|`.
 */
const STUB_METRIC_LIST = [
  "Group 0: RenderBasic (Render Metrics Basic)",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, RenderBasic]",
  "\tMetric 9: GpuBusy[%] (The percentage of time in which the GPU has been processing GPU commands.) [FLOAT32, DURATION, RenderBasic]",
  "\tMetric 24: PixelsFailingPostPsTests[pixels] (The total number of pixels dropped on post-PS alpha, stencil, or depth tests.) [UINT64, EVENT, RenderBasic]",
  "\tMetric 27: SamplerTexels[texels] (The total number of texels seen on input (with 2x2 accuracy) in all sampler units.) [UINT64, EVENT, RenderBasic]",
  "\tMetric 42: ContextIdValid (When set indicates render context is valid) [BOOL8, FLAG, RenderBasic]",
  "Group 1: ComputeBasic (Compute Metrics Basic)",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, ComputeBasic]",
  "\tMetric 1: GpuCoreClocks[cycles] (The total number of GPU core clocks elapsed during the measurement.) [UINT64, EVENT, ComputeBasic]",
  "\tMetric 9: GpuBusy[%] (The percentage of time in which the GPU has been processing GPU commands.) [FLOAT32, DURATION, ComputeBasic]",
  ""
];

/**
 * The same two groups with the domain suffix a coming vtune-lite adds, which is what makes `-g` take a
 * list. **Not transcribed from a capture** but the agreed upstream format, since no shipped build
 * prints it (invariant 21). The two differ in domain, a pair sharing one proving nothing.
 */
const STUB_METRIC_LIST_DOMAINS = [
  "Group 0: RenderBasic (Render Metrics Basic) [Domain 0]",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, RenderBasic]",
  "Group 1: ComputeBasic (Compute Metrics Basic) [Domain 3]",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, ComputeBasic]",
  ""
];

/** The devices {@link STUB_DEVICE_LIST} lists, as `--devices-to-sample` names them. */
export const STUB_LISTED_DEVICES = ["0", "1"];

/**
 * The groups {@link STUB_METRIC_LIST} lists, in the tool's own order, which the dropdown keeps.
 * Two groups, so the multi-select has something to grey out.
 */
export const STUB_LISTED_GROUPS = ["RenderBasic", "ComputeBasic"];

/** A listing written the way vtune-lite's `std::endl` writes it on the platform in hand. */
function listingFile(lines: string[]): string {
  return lines.join(process.platform === "win32" ? "\r\n" : "\n");
}

/**
 * Write a stub `vtune-lite` and return its path.
 *
 * Point `vtuneLite.path` at the result. Do NOT use `PATH`: the probe runs through `bash -lc`
 * (POSIX) or cmd.exe (Windows), and login files or `PATHEXT` may rewrite what a bare name
 * resolves to.
 *
 * The POSIX stub answers the three session-control invocations too, because those are real child
 * processes: `activeRuns.control` spawns `vtune-lite --pause <session>` through the same setting.
 * Their argv is appended to {@link stubControlCalls}'s log, and what they print is transcribed
 * from vtune-lite (see the PAUSED/STOPPED strings in `test/sessionControlCore.test.ts`) even though
 * nothing reads it: `classifyControlOutcome` keys on the exit status alone, and the extension only
 * logs the words. A session name containing `silent` or `boom` selects vtune-lite's other two real
 * replies, a clean exit that prints nothing and a non-zero exit, since the name is the only input
 * a stub gets.
 *
 * Not in the cmd.exe stub: session control is offered on Linux and in Docker mode only
 * (`sessionControlPossible`), and a control command runs through `bash -lc`, so there is nothing
 * on Windows for those arms to serve -- `running.test.ts` skips itself there for the same reason.
 */
export function makeStubTool(
  requireEnv?: { name: string; value: string },
  opts: { domains?: boolean } = {}
): string {
  // `domains` answers `--metric-list` in the format a coming vtune-lite will print; the default stays
  // the transcribed capture, so every other test sees what a shipped build says.
  const tool = path.join(tmpRoot(), opts.domains ? "tool-domains" : "tool");
  const win = process.platform === "win32";
  // With `requireEnv` the stub answers nothing unless that variable reached it, which is what
  // makes the environment injection itself testable rather than assumed.
  const guardCmd = requireEnv
    ? `if not "%${requireEnv.name}%"=="${requireEnv.value}" exit /b 3\r\n`
    : "";
  const guardSh = requireEnv
    ? `[ "$${requireEnv.name}" = "${requireEnv.value}" ] || exit 3\n`
    : "";
  // `.cmd`, because `spawn(…, { shell: true })` runs cmd.exe on Windows and a shell script
  // with a shebang is not executable there. `resolveProfilerBinary` already accepts the
  // suffix.
  const bin = path.join(tool, "bin", win ? "vtune-lite.cmd" : "vtune-lite");
  // Every multi-line answer goes in a sibling file the stub prints: `echo`ing it would need one
  // escape per cmd metacharacter, and both the schema JSON and the metric listing are full of them
  // (`GpuBusy[%]` alone).
  write(path.join(tool, "bin", "schema.json"), `${JSON.stringify(STUB_SCHEMA)}\n`);
  write(path.join(tool, "bin", "device-list.txt"), listingFile(STUB_DEVICE_LIST));
  write(
    path.join(tool, "bin", "metric-list.txt"),
    listingFile(opts.domains ? STUB_METRIC_LIST_DOMAINS : STUB_METRIC_LIST)
  );
  // The POSIX stub also records the control commands it was given, in a log beside the bin
  // directory rather than inside it, where a stray file would be noise.
  if (win) {
    // CRLF, and `goto` rather than parenthesised blocks: cmd parses a whole block before
    // running it, so a stray metacharacter in one branch breaks the others too.
    write(
      bin,
      [
        "@echo off",
        guardCmd.trimEnd(),
        "rem Stub vtune-lite for the integration suite. Only the argv forms the extension",
        "rem introspects are answered; anything else exits 2, as an unknown option would.",
        "if \"%~1\"==\"--print-options-schema\" goto schema",
        "if \"%~1\"==\"--device-list\" goto devices",
        "if \"%~1\"==\"--metric-list\" goto metrics",
        "if \"%~1\"==\"--version\" goto version",
        "echo stub vtune-lite: unsupported arguments: %* 1>&2",
        "exit /b 2",
        ":schema",
        "type \"%~dp0schema.json\"",
        "exit /b 0",
        ":devices",
        "type \"%~dp0device-list.txt\"",
        "exit /b 0",
        ":metrics",
        "type \"%~dp0metric-list.txt\"",
        "exit /b 0",
        ":version",
        "echo vtune-lite 0.0.0-test",
        "exit /b 0",
        ""
      ].join("\r\n")
    );
  } else {
    // Built line by line rather than as one template literal: a heredoc's `${1:-}` would
    // otherwise be read as a TypeScript interpolation.
    const script = [
      "#!/usr/bin/env bash",
      "# Stub vtune-lite for the integration suite. Only the argv forms the extension introspects",
      "# or controls a session with are answered; anything else exits 2, as an unknown option",
      "# would. A session acknowledgement goes to STDERR, where vtune-lite prints it.",
      "set -u",
      guardSh.trimEnd(),
      "here=\"$(dirname \"$0\")\"",
      "CALLS=\"$here/../calls.log\"",
      "case \"${1:-}\" in",
      "  --print-options-schema)",
      "    cat <<'VTUNE_LITE_STUB_SCHEMA'",
      JSON.stringify(STUB_SCHEMA),
      "VTUNE_LITE_STUB_SCHEMA",
      "    ;;",
      // The listings come from the same two files the cmd branch prints, so neither shell can
      // answer with bytes the other does not: a tab that became spaces in one of them would
      // otherwise be a parser bug only one platform sees.
      "  --device-list)",
      "    cat \"$here/device-list.txt\"",
      "    ;;",
      "  --metric-list)",
      "    cat \"$here/metric-list.txt\"",
      "    ;;",
      "  --version)",
      "    echo 'vtune-lite 0.0.0-test'",
      "    ;;",
      "  --pause|--resume|--stop)",
      "    printf '%s\\n' \"$*\" >> \"$CALLS\"",
      "    case \"$1\" in",
      "      --pause) WHAT='is paused' ;;",
      "      --resume) WHAT='is resumed' ;;",
      "      --stop) WHAT='is stopped and can no longer be paused or resumed' ;;",
      "    esac",
      "    case \"${2:-}\" in",
      "      *silent*) ;;",
      "      *boom*)",
      "        echo '[ERROR] Failed to map shared memory (stub)' >&2",
      "        exit 3",
      "        ;;",
      "      *) echo \"[INFO] Session ${2:-} $WHAT\" >&2 ;;",
      "    esac",
      "    ;;",
      "  *)",
      "    echo \"stub vtune-lite: unsupported arguments: $*\" >&2",
      "    exit 2",
      "    ;;",
      "esac",
      ""
    ].join("\n");
    write(bin, script);
    fs.chmodSync(bin, 0o755);
  }
  return bin;
}

/**
 * A setup command that sets exactly one variable, and the variable it sets. Windows gets a `.cmd`,
 * whose environment has to be captured (`src/setupEnv.ts`); POSIX a sourceable script. Nothing
 * real is invoked either way, so this stays hermetic (invariant 20).
 */
export function makeStubSetup(): { command: string; variable: string; value: string } {
  const variable = "VTUNE_LITE_IT_SETUP";
  const value = "captured";
  const dir = tmpRoot();
  if (process.platform === "win32") {
    const file = path.join(dir, "setup.cmd");
    write(file, ["@echo off", `set ${variable}=${value}`, "exit /b 0", ""].join("\r\n"));
    return { command: `"${file}"`, variable, value };
  }
  const file = path.join(dir, "setup.sh");
  write(file, `export ${variable}=${value}\n`);
  return { command: `. "${file}"`, variable, value };
}

/**
 * The session-control invocations {@link makeStubTool}'s stub has received, `"--pause s1"` per
 * line, oldest first. Empty until the first one, since the stub creates the log lazily.
 *
 * Worth asserting rather than inferring from a row's state: a control command is a real child
 * process, and the state would also move if the extension had classified an outcome it never
 * asked for.
 */
export function stubControlCalls(stub: string): string[] {
  const log = path.join(path.dirname(stub), "..", "calls.log");
  if (!fs.existsSync(log)) {
    return [];
  }
  return fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
}

// ---------------------------------------------------------------------------
// Driving and observing the live extension
// ---------------------------------------------------------------------------

export const EXTENSION_ID = "intel-corporation.vtune-lite";

/**
 * The LIVE registry and `Running` view, which `activate` returns only in `ExtensionMode.Test`.
 *
 * The one exception to "never touch the live objects": there is no other way to put a row in the
 * view the user sees, and a second `RunningView` cannot be registered for the same viewType. The
 * type comes in through `import type`, which TypeScript erases, so `out-test`'s copy of
 * `extension.ts` is never loaded: importing it for real would activate a second extension.
 *
 * Whatever a test registers here it must unregister, since this is the live extension's state and
 * outlives the file.
 */
export async function liveApi(): Promise<ExtensionTestApi> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  if (!ext) {
    throw new Error(`${EXTENSION_ID} is not present in this host`);
  }
  // Already activated by `hooks.ts`, so this resolves with the cached exports.
  const api = (await ext.activate()) as ExtensionTestApi | undefined;
  if (!api) {
    throw new Error(
      "activate() returned no test API: the host is not in ExtensionMode.Test, or activation failed"
    );
  }
  return api;
}

/**
 * What the webviews have acknowledged since this was called (`webviewAck.ts`): each view's script
 * posts `rendered` after handling a host message, so "seen" means the message got past the
 * origin check and was handled in a real webview, which nothing else on the host side can tell.
 *
 * Listens to BOTH module copies (invariant 17). The live panels, which every command opens, report
 * through the extension's own `onWebviewRendered`; a panel a test constructs itself (`showProfilerInfo`
 * is the one that is safe to) reports through this test copy.
 */
export async function watchRendered(): Promise<{ saw: (kind: WebviewKind, of: string) => boolean; dispose: () => void }> {
  const api = await liveApi();
  const seen = new Set<string>();
  const record = (kind: WebviewKind, of: string): void => {
    seen.add(`${kind}:${of}`);
  };
  const stops = [api.onWebviewRendered(record), onTestCopyRendered(record)];
  return {
    saw: (kind, of) => seen.has(`${kind}:${of}`),
    dispose: () => stops.forEach((stop) => stop())
  };
}

/** Activate the extension under development, and return its manifest. */
export async function activateExtension(): Promise<Record<string, unknown>> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  if (!ext) {
    throw new Error(`${EXTENSION_ID} is not present in this host`);
  }
  // `activate` returns void, so the resolved value says nothing; `isActive` does.
  await ext.activate();
  return ext.packageJSON as Record<string, unknown>;
}

/** The editor-tab webviews this suite watches. Declared in code, not the manifest: a
 *  `createWebviewPanel` viewType is not contributed (docs/ARCHITECTURE.md section 11). */
export const STALL_VIEW = "vtuneLite.stallReport";
export const ASM_VIEW = "vtuneLite.asmView";
export const PERF_VIEW = "vtuneLite.perfDrilldown";
export const PERFETTO_VIEW = "vtuneLite.perfetto";
export const LAUNCHER_VIEW = "vtuneLite.launcher";
export const INFO_VIEW = "vtuneLite.info";

/**
 * The open webview tabs of one of our viewTypes, in tab order. Matched with `endsWith`, not
 * `===`: VS Code prefixes the id a `createWebviewPanel` was given
 * (`mainThreadWebview-vtuneLite.perfetto`).
 */
export function webviewTabs(viewType: string): vscode.Tab[] {
  const tabs: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(viewType)) {
        tabs.push(tab);
      }
    }
  }
  return tabs;
}

export function hasWebview(viewType: string): boolean {
  return webviewTabs(viewType).length > 0;
}

/**
 * Seed the LIVE tree. The only dialog-free route: `vtuneLite.openResult` awaits
 * `showOpenDialog`. `confirmStillOnDisk` returns true at once for a folder that exists.
 */
export async function openRun(dir: string): Promise<void> {
  await vscode.commands.executeCommand("vtuneLite.openRecentResult", dir);
}

/**
 * Drop `dir` from the LIVE tree, closing its tabs. `removeExperiment` reads only `node?.run?.rootDir` with no
 * `instanceof` check, which makes it the only reachable handle for shrinking the tree and so
 * the backbone of this suite's isolation. `forgetRecentResult` keeps the temp path out of
 * `globalState`, which persists between runs.
 */
export async function closeRun(dir: string): Promise<void> {
  await vscode.commands.executeCommand("vtuneLite.removeExperiment", { run: { rootDir: dir } });
  await vscode.commands.executeCommand("vtuneLite.forgetRecentResult", dir);
}

/** Close every editor tab, which is what disposes the panels behind them. */
export async function closeAllEditors(): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
}

/**
 * Compare a path VS Code handed back with one this fixture built. On Windows they differ in the
 * drive letter alone: `vscode.Uri.file("C:\\x").fsPath` returns `c:\x` while `path.join` keeps the
 * `C:`. POSIX stays exact, two paths differing in case being two files.
 */
export function samePath(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) {
    return false;
  }
  return process.platform === "win32"
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected;
}

/** {@link samePath} against the active text editor's document, the usual assertion here. */
export function activeEditorIs(file: string): boolean {
  return samePath(vscode.window.activeTextEditor?.document.uri.fsPath, file);
}

const POLL_MS = 50;

/**
 * Wait until `predicate` holds. Tabs and the active editor arrive over the extension-host
 * protocol, not with the command that caused them, so these assertions poll.
 */
export async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 10000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await delay(POLL_MS);
  }
}

/** Assert `predicate` stays false for `ms`, for "this opened nothing" assertions. */
export async function staysFalse(predicate: () => boolean, what: string, ms = 1500): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) {
      throw new Error(`${what} became true, and should not have`);
    }
    await delay(POLL_MS);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Set (or with `undefined`, clear) a `vtuneLite.*` setting and re-run the runtime probe.
 *  `Global` because the host opens no folder, so there is no workspace target; the
 *  user-data directory is `.vscode-test/user-data`, which is gitignored. */
export async function setExtensionSetting(
  key: string,
  value: string | boolean | undefined
): Promise<void> {
  await vscode.workspace
    .getConfiguration("vtuneLite")
    .update(key, value, vscode.ConfigurationTarget.Global);
  // The configuration listener re-probes fire-and-forget (the `onDidChangeConfiguration` listener), so
  // await one explicitly rather than racing it.
  await vscode.commands.executeCommand("vtuneLite.refreshRuntime");
}

// ---------------------------------------------------------------------------
// Fakes for the live-capture rows
// ---------------------------------------------------------------------------

/**
 * The exec context a run launched locally against {@link makeStubTool}'s stub would record: what
 * its buttons will use for the rest of its life, whatever `vtuneLite.path` says later.
 */
export function stubControlContext(stub: string): ControlContext {
  return { docker: false, container: "", profilerPath: stub, setup: "" };
}

/** A recording stand-in for a run's terminal, and what was asked of it. */
export interface FakeTerminal {
  terminal: vscode.Terminal;
  /** Calls to `show()`: what clicking a row's name does. */
  shown: () => number;
  /** Calls to `dispose()`: what the Kill button does. */
  disposed: () => number;
}

/**
 * A fake `vscode.Terminal` for an `ActiveRun`. A real one would need a real launch, and a run
 * needs a terminal to exist at all (`activeRuns.ActiveRun.terminal`).
 *
 * Safe because only three members are ever touched, none of them through an `instanceof`:
 * `.name` in the row's tooltip, `.show()` from the row's name and `.dispose()` from Kill. The
 * one thing it cannot do is fire `onDidCloseTerminal`, which is what removes a row in the live
 * extension, so a disposal here is observed as a call and not as a vanished row.
 */
export function fakeTerminal(name: string): FakeTerminal {
  let shown = 0;
  let disposed = 0;
  const terminal = {
    name,
    show: () => {
      shown++;
    },
    dispose: () => {
      disposed++;
    }
  } as unknown as vscode.Terminal;
  return { terminal, shown: () => shown, disposed: () => disposed };
}
