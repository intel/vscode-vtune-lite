/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure helper for classifying a vtune-lite run's metric capture. No dependency on the
 * `vscode` API, so this is unit-testable with plain Node.
 *
 * The distinction decides which reader answers a kernel's per-kernel link: the EU-stall
 * report (`stallCsv.ts`) for a `--stall-sampling` capture, the metrics drilldown
 * (`perfMetricsCsv.ts`) for a `-q`/`-k` one.
 */

import * as fs from "fs";
import { hasOutputFlag, type FlagValues } from "./commandCompose";
import { isPerfMetricsHeader } from "./perfMetricsCsv";
import { isSupportedHeader } from "./stallCsv";

export type MetricsCsvKind = "perf" | "stall";

/**
 * Whether a launch with these flags writes a `metrics/metrics_<N>.csv`: any of the three metric
 * modes. Read at launch and kept on the run, because a stop has to know the CSV is coming: the
 * profiler process writes it (and a stall capture's `asm/`) about a second and a half after the
 * traced process has written its own reports, and a folder that already holds those reports looks
 * finished for that whole gap.
 *
 * Only in the `--result-dir` layout, which is the one with a `metrics/` folder: with `-o` the CSV is
 * `<name>.metrics.<pid>.txt` beside the reports, and with `--output-dir-path` it goes to the console,
 * so a wait for `metrics/*.csv` there would sit out its whole window. No output flag typed means the
 * launch injects `--result-dir`.
 */
export function writesMetricsCsv(flags: FlagValues): boolean {
  const resultDirLayout = !hasOutputFlag(flags) || Boolean(flags["--result-dir"]);
  return (
    resultDirLayout &&
    ["--stall-sampling", "--metric-sampling", "--metric-query"].some((flag) => Boolean(flags[flag]))
  );
}

/**
 * Classify a run's metrics from the vtune-lite args recorded in `run_config.json`.
 * `--stall-sampling` is what produced the CSV and it conflicts with
 * `--metric-query`/`--metric-sampling` in vtune-lite itself (`vtune_lite.cc`), so the
 * modes cannot overlap. Defaults to "perf" when no metric flag is recorded: that is
 * the common case, and the drilldown checks the CSV's own header.
 */
export function classifyMetricsRun(profilerArgs: string[] | undefined): MetricsCsvKind {
  for (const arg of profilerArgs ?? []) {
    if (arg === "--stall-sampling") {
      return "stall";
    }
  }
  for (const arg of profilerArgs ?? []) {
    if (arg === "--metric-query" || arg === "-q" || arg === "--metric-sampling" || arg === "-k") {
      return "perf";
    }
  }
  return "perf";
}

/**
 * What kind of metrics CSV `head` (the start of the file) opens: a perf CSV's
 * `Kernel, GlobalInstanceId` (or, split, `GlobalInstanceId, KernelInfoId`) or a stall CSV's
 * `Kernel,Pid,KernelId` block header (or, split, `Pid, KernelId, Source, ...`). Undefined for
 * neither (empty, truncated, or some other CSV). The file says what it is, so this needs no
 * run_config.json: a folder holding two captures has two configs, and the flags of one would
 * decide for the other's CSV.
 */
export function metricsCsvKindOfHead(head: string): MetricsCsvKind | undefined {
  if (isPerfMetricsHeader(head)) {
    return "perf";
  }
  return isSupportedHeader(head) ? "stall" : undefined;
}

/** Bytes read to sniff a CSV header: one line, but left-padded by the longest name. */
export const HEADER_PROBE_BYTES = 64 * 1024;

/**
 * {@link metricsCsvKindOfHead} of a file on disk, reading its first {@link HEADER_PROBE_BYTES}
 * only. Undefined when the file cannot be read. Synchronous, because the results tree asks
 * while it builds a node.
 */
export function readMetricsCsvKind(csvPath: string): MetricsCsvKind | undefined {
  let handle: number | undefined;
  try {
    handle = fs.openSync(csvPath, "r");
    const buffer = Buffer.alloc(HEADER_PROBE_BYTES);
    const read = fs.readSync(handle, buffer, 0, HEADER_PROBE_BYTES, 0);
    return metricsCsvKindOfHead(buffer.subarray(0, read).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        fs.closeSync(handle);
      } catch {
        // Nothing useful to do if the descriptor cannot be closed.
      }
    }
  }
}

/**
 * The kind of a run's metrics, for a caller that answers for the run rather than one file (a
 * kernel link in a trace). The CSVs' own headers decide when they agree; the recorded flags
 * ({@link classifyMetricsRun}) only when no CSV can be read yet, or the CSVs disagree, which
 * only a folder holding several captures can do.
 */
export function classifyMetricsCsvs(csvPaths: string[], profilerArgs: string[] | undefined): MetricsCsvKind {
  const kinds = new Set(csvPaths.map(readMetricsCsvKind).filter((k): k is MetricsCsvKind => k !== undefined));
  return kinds.size === 1 ? [...kinds][0] : classifyMetricsRun(profilerArgs);
}

/**
 * The CSVs a stall report reads: each judged by its own header, the recorded flags only for a
 * file that cannot be read yet. Per file, not per run, so it agrees with the results tree,
 * which offers a stall CSV's kernels by the same rule: a run holding a perf CSV too must not
 * refuse a kernel the tree just listed.
 */
export function stallCsvsOf(csvPaths: string[], profilerArgs: string[] | undefined): string[] {
  return csvPaths.filter((csv) => (readMetricsCsvKind(csv) ?? classifyMetricsRun(profilerArgs)) === "stall");
}
