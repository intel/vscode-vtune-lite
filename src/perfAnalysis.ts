/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { RunModel, metricsCsvIndex } from "./runDiscovery";
import { classifyMetricsCsvs } from "./metricsCsv";
import { PerfCsv, PerfCsvCache, PerfDevice, PerfInstance, findInstance, isPerfMetricsHeader, loadInstanceRows, pendingBytes, readPerfCsvFile } from "./perfMetricsCsv";
import { PerfDrilldownModel, buildPerfDrilldownModel, isModelError, searchInstances, selectionRefusal } from "./perfDrilldown";
import { AsmHook, DrilldownSource, PerfDrilldownPanel, panelTitle } from "./perfDrilldownPanel";
import { asmEntriesFor, openAsmView } from "./asmAnalysis";
import { asmRequestForInstance, resolveAsm } from "./asmResolve";
import { detach } from "./util";

/** What a click, or the tree, asks to see. Everything optional but the run. */
export interface PerfDrilldownRequest {
  /** vtune-lite's GlobalInstanceId from the link. Without it, the file's first instance. */
  instance?: number;
  /** Device index from the link, choosing `metrics_<device>.csv` of a multi-device run. */
  device?: number;
  /** A CSV chosen in the tree, instead of by device. */
  csv?: string;
  /**
   * The link's process and kernel id. With the device they name the kernel's `.asm`, which
   * the CSV cannot: the chart's Assembly button uses them while it shows the link's instance.
   */
  pid?: number;
  kernelId?: number;
}

/**
 * Show the metrics drilldown for one kernel instance of a perf capture (`-k`/`-q`): read the
 * run's `metrics_<N>.csv`, find the instance, chart it. This is what a kernel's per-kernel
 * link in Perfetto used to send to `analyzeperfmetrics.py --http`; now it is a file read.
 *
 * `run` is already rank-scoped by the caller (`scopeRunToRank`), so a distributed capture's
 * link reads the clicked rank's CSVs only. Which CSV: `metrics_<device>.csv` when the link
 * names a device and that file exists, else every CSV in device order, whichever holds the
 * link's instance.
 *
 * The CSV is read once, as an index of its instances (`readPerfCsvFile`), which the panel's
 * model builder holds and {@link indexes} keeps for the next link into the same file;
 * charting another instance reads that instance's rows only.
 */
export async function openPerfDrilldown(
  context: vscode.ExtensionContext,
  run: RunModel,
  output: vscode.LogOutputChannel,
  request: PerfDrilldownRequest
): Promise<void> {
  const csvs = run.files.metricsCsv;
  if (csvs.length === 0) {
    output.warn(`[metrics] ${run.id} has no metric CSV`);
    await vscode.window.showInformationMessage("This run has no metric CSV, so there are no metrics to show.");
    return;
  }
  // A CSV chosen in the tree is judged by its own header in the loop below, which names it
  // when it is not a perf CSV; only a link, which names no file, asks the run.
  if (!request.csv && classifyMetricsCsvs(csvs, run.profilerArgs) !== "perf") {
    output.warn(`[metrics] ${run.id} is a stall capture: the stall report answers its links`);
    return;
  }

  // The link's device index picks `metrics_<device>.csv` when such a file exists; it is a
  // preference, not a gate. A Windows query capture writes `metrics.csv` with no index, a
  // legacy single-file capture holds every device behind banners in one file, and a link can
  // name a device this rank's subset lacks: in each case every CSV is searched instead.
  const byDevice = request.device === undefined ? [] : csvs.filter((c) => metricsCsvIndex(c) === request.device);
  const candidates = request.csv ? [request.csv] : byDevice.length > 0 ? byDevice : csvs;

  // Every candidate is indexed, the sniff deciding whether at all: the link's instance may sit
  // in any of them when its device named no file.
  const parsed: { csvPath: string; csv: PerfCsv }[] = [];
  const unreadable: string[] = [];
  // A CSV whose header is not a perf one (an EU-stall CSV, say) has no instances to chart:
  // naming it beats claiming "no metric data", which reads as a broken capture.
  const notPerf: string[] = [];
  for (const csvPath of candidates) {
    const sniffed = await sniffPerfHeader(csvPath);
    if (sniffed === "unreadable") {
      output.warn(`[metrics] cannot read the header of ${csvPath}`);
      unreadable.push(path.basename(csvPath));
      continue;
    }
    if (sniffed === "other") {
      output.warn(`[metrics] ${csvPath} is not a perf metrics CSV`);
      notPerf.push(path.basename(csvPath));
      continue;
    }
    try {
      parsed.push({ csvPath, csv: await indexes.get(csvPath, readWithProgress) });
    } catch (err) {
      output.warn(`[metrics] cannot read ${csvPath}: ${String(err)}`);
      unreadable.push(path.basename(csvPath));
    }
  }
  let found: { csvPath: string; csv: PerfCsv; instance: number } | undefined;
  if (request.instance !== undefined) {
    const exact = parsed.find((p) => findInstance(p.csv, request.instance as number));
    if (exact) {
      found = { ...exact, instance: request.instance };
    }
  } else {
    // A CSV opened from the tree, with no kernel in mind: its first instance.
    for (const p of parsed) {
      const instance = p.csv.devices[0]?.instances[0]?.globalInstanceId;
      if (instance !== undefined) {
        found = { ...p, instance };
        break;
      }
    }
  }
  if (!found) {
    const what =
      request.instance !== undefined
        ? `kernel instance ${request.instance}`
        : "any kernel instance";
    output.warn(`[metrics] ${run.id}: no metric data for ${what} in ${candidates.map((c) => path.basename(c)).join(", ")}`);
    // A file that could not be read may well hold the instance: say so, rather than claim
    // the capture has no data for it. Not awaited: a notification resolves only once
    // dismissed, and nothing here waits on the answer (a tree click on a stall CSV ends here).
    detach(vscode.window.showInformationMessage(
      unreadable.length > 0
        ? `VTune Lite: cannot read ${unreadable.join(", ")}; see the VTune Lite output for why.`
        : parsed.length === 0 && notPerf.length > 0
          ? `VTune Lite: ${notPerf.join(", ")} ${notPerf.length > 1 ? "are not metric-query CSVs" : "is not a metric-query CSV"} (written by -k or -q), so there is no metrics chart for it.`
          : `VTune Lite: no metric data for ${what} in this run's metrics CSV${candidates.length > 1 ? "s" : ""}.`
    ), output);
    return;
  }

  const { csvPath, csv, instance } = found;
  // Rows are read on demand, so a build first reads the two instances it charts.
  const build = async (primary: number, compare: number | undefined): Promise<PerfDrilldownModel | { error: string }> => {
    try {
      for (const id of compare === undefined ? [primary] : [primary, compare]) {
        const hit = findInstance(csv, id);
        if (hit) {
          await loadWithProgress(csvPath, hit.device, hit.instance);
        }
      }
    } catch (err) {
      output.warn(`[metrics] cannot read ${csvPath}: ${String(err)}`);
      return { error: `Cannot read ${path.basename(csvPath)}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return buildPerfDrilldownModel(csv, { instance: primary, compare });
  };
  const model = await build(instance, undefined);
  if (isModelError(model)) {
    output.warn(`[metrics] ${csvPath}: ${model.error}`);
    await vscode.window.showInformationMessage(`VTune Lite: ${model.error}`);
    return;
  }
  const { panel } = PerfDrilldownPanel.reveal(
    context,
    `${run.id}\u0000${csvPath}\u0000${instance}`,
    panelTitle(model),
    output
  );
  output.info(`[metrics] ${path.basename(csvPath)}: instance ${instance} of ${model.primary.kernel}`);
  // A trace link names its instance and the tree never does. A linked chart keeps that
  // instance: only its compare box is a picker.
  const pinned = request.instance !== undefined;
  const source: DrilldownSource = {
    build,
    search: (query, around, othersOnly) => searchInstances(csv, query, around, othersOnly),
    refusal: (primary, compare) => selectionRefusal(csv, primary, compare, path.basename(csvPath))
  };
  panel.setResult(model, source, csvPath, pinned, asmHook(context, run, output, request));
}

/**
 * The chart's way to a kernel's disassembly, or undefined for a run that wrote none (a `-k` or
 * `-q` capture without `--capture-assembly`), so the page shows no button. A chart opened from
 * a trace link asks by the link's (device, pid, kernel id), which the file names answer with
 * no read; only a chart that knows its kernel by name alone needs the `.asm` headers, and
 * those are read once per run (`asmAnalysis.asmEntriesFor`).
 */
function asmHook(
  context: vscode.ExtensionContext,
  run: RunModel,
  output: vscode.LogOutputChannel,
  link: PerfDrilldownRequest
): AsmHook | undefined {
  if (run.files.asm.length === 0) {
    return undefined;
  }
  return {
    available: async (shown) => {
      const request = asmRequestForInstance(link, shown);
      return resolveAsm(await asmEntriesFor(run, request, output), request).length > 0;
    },
    open: (shown) => openAsmView(context, run, output, asmRequestForInstance(link, shown))
  };
}

/**
 * The CSV indexes of this extension host, shared by every drilldown. State with no `vscode`
 * in it, so it lives here rather than being passed in; its rules are tested in
 * `perfMetricsCsv.test.ts`.
 */
const indexes = new PerfCsvCache();

/** Files above this size are read under a progress notification: the scan runs at about 70 MB/s. */
const PROGRESS_FROM_BYTES = 64 * 1024 * 1024;

/** `readPerfCsvFile`, telling the user what is taking the time when the file is large. */
async function readWithProgress(csvPath: string, size: number): Promise<PerfCsv> {
  if (size < PROGRESS_FROM_BYTES) {
    return readPerfCsvFile(csvPath);
  }
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `VTune Lite: reading ${path.basename(csvPath)} (${Math.round(size / (1024 * 1024))} MB)`
    },
    () => readPerfCsvFile(csvPath)
  );
}

/**
 * `loadInstanceRows`, under a progress notification when the instance itself is large: a kernel
 * sampled for seconds has rows of hundreds of MB, which take seconds more to parse than to scan.
 */
async function loadWithProgress(csvPath: string, device: PerfDevice, instance: PerfInstance): Promise<void> {
  const bytes = pendingBytes(instance);
  if (bytes < PROGRESS_FROM_BYTES) {
    return loadInstanceRows(csvPath, device, instance);
  }
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `VTune Lite: reading the ${instance.samples.toLocaleString("en-US")} samples of instance #${instance.globalInstanceId}`
    },
    () => loadInstanceRows(csvPath, device, instance)
  );
}

/** Bytes read to tell a perf CSV from a stall one: one header line, however long its names. */
const HEADER_PROBE_BYTES = 64 * 1024;

/**
 * Whether the file opens with a perf metrics header, read from its first 64 KB only: a perf
 * CSV of a long run is tens of MB, and a run without recorded args classifies as perf, so its
 * stall CSVs would otherwise be read whole to be discarded. A file that cannot be opened or
 * read is "unreadable", not "other": a CSV deleted since discovery, or without read
 * permission, says nothing about its format.
 */
async function sniffPerfHeader(csvPath: string): Promise<"perf" | "other" | "unreadable"> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(csvPath, "r");
    const buffer = Buffer.alloc(HEADER_PROBE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_PROBE_BYTES, 0);
    return isPerfMetricsHeader(buffer.subarray(0, bytesRead).toString("utf8")) ? "perf" : "other";
  } catch {
    return "unreadable";
  } finally {
    await handle?.close();
  }
}
