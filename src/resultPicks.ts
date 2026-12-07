/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) core of the "open what is in my results" commands the Get Started
 * walkthrough's buttons run: which traces and which metrics CSVs of the opened runs can be
 * opened, labelled for a QuickPick. Split out of `extension.ts` so the choice of files is
 * unit-tested with plain Node.
 */

import * as path from "path";
import { classifyMetricsRun, readMetricsCsvKind } from "./metricsCsv";
import type { RunModel } from "./runDiscovery";

/** One file a pick list offers: its own name, and where it comes from. */
export interface ResultPick {
  label: string;
  /** The run's name, and the folder inside it when the file is not at its top. */
  description: string;
  runId: string;
  fsPath: string;
}

function runName(run: RunModel): string {
  return run.displayName ?? run.label;
}

function pick(run: RunModel, fsPath: string): ResultPick {
  const rel = path.relative(run.rootDir, path.dirname(fsPath));
  return {
    label: path.basename(fsPath),
    description: rel && !rel.startsWith("..") ? `${runName(run)} · ${rel}` : runName(run),
    runId: run.id,
    fsPath
  };
}

/** Every trace of every opened run, in run order then file order. */
export function tracePicks(runs: RunModel[]): ResultPick[] {
  return runs.flatMap((run) => run.files.traces.map((t) => pick(run, t)));
}

/**
 * The metrics CSVs the drilldown can chart: perf CSVs (`-k` / `-q`) only. A stall CSV is
 * answered by the EU-stall report instead, which declines it here. Each CSV's own header decides;
 * the run's flags only for a file that cannot be read yet. A folder holding several captures is
 * skipped, as everywhere else.
 */
export function metricsPicks(runs: RunModel[]): ResultPick[] {
  return runs
    .filter((run) => !run.multipleRuns)
    .flatMap((run) =>
      run.files.metricsCsv
        .filter((csv) => (readMetricsCsvKind(csv) ?? classifyMetricsRun(run.profilerArgs)) === "perf")
        .map((csv) => pick(run, csv))
    );
}

/** The runs whose folder holds several captures, which charts and stall reports cannot tell apart. */
export function multiCaptureRuns(runs: RunModel[]): RunModel[] {
  return runs.filter((run) => run.multipleRuns);
}
