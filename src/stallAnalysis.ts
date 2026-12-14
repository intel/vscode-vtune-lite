/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { RunModel } from "./runDiscovery";
import { stallCsvsOf } from "./metricsCsv";
import { KernelTiming, parseDeviceTiming } from "./deviceTiming";
import { findKernelTiming } from "./kernelSignature";
import { kernelsOfDevice, readKernelInfo } from "./kernelInfoCsv";
import { StallBlock, StallKernelId, StallTable, NamedKernel, hasStallEvents, kernelIdentity, parseStallCsv, shortKernelName } from "./stallCsv";
import { hasAsmFile } from "./asmResolve";
import { KernelAsm, buildListing, isSharedHost, parseKernelAsm, sharedFunctionEvents } from "./kernelAsm";
import { MAX_ROWS, StallDeviceModel, StallReportPanel, StallSharedFunction, StallSharedInfo } from "./stallReportPanel";
import { sourceRootOf, sourceRunOf } from "./sourceRef";

/**
 * Show vtune-lite's source-level EU-stall analysis for ONE kernel of a run: a file read,
 * since the `--stall-sampling` CSV already carries each instruction's disassembly and
 * DWARF source location.
 *
 * The kernel is named by its pid and kernel id. Each kernel
 * gets its own panel, which is what allows two to be compared side by side.
 *
 * One `metrics_<N>.csv` per device, one block per kernel.
 * `device_timing.txt` supplies the call count and time share; the
 * block's `asm/*.asm` the instructions the sampler never caught.
 */
export async function runStallAnalysis(
  context: vscode.ExtensionContext,
  run: RunModel,
  output: vscode.LogOutputChannel,
  id: StallKernelId
): Promise<void> {
  const all = run.files.metricsCsv;
  if (!all || all.length === 0) {
    output.warn(`[stall] ${run.id} has no metric CSV to analyze`);
    await vscode.window.showInformationMessage("This run has no metric CSV to analyze.");
    return;
  }
  // Only the stall CSVs are read, each judged by its own header as the tree judges it: a run
  // that also holds a perf CSV must still open the kernel the tree offered.
  const csvs = stallCsvsOf(all, run.profilerArgs);
  if (csvs.length === 0) {
    output.warn(`[stall] ${run.id} is not a --stall-sampling capture: ${(run.profilerArgs ?? []).join(" ")}`);
    await vscode.window.showInformationMessage(
      "Stall analysis needs an EU-stall CSV. Capture the run with the profiler's --stall-sampling option."
    );
    return;
  }

  // The name is not known until the CSV is read, so the tab opens under the ids.
  const label = `kernel ${id.kernelId} of pid ${id.pid}, device ${id.device}`;
  const { panel, rendered } = StallReportPanel.reveal(context, run.id, id, label, `Stall — ${label}`);
  // Already showing this kernel: the tab is now focused, and re-rendering would only
  // reset the reader's scroll position and open expanders. Panels are invalidated when
  // the capture may have changed on disk (see StallReportPanel.invalidateAll).
  if (rendered) {
    return;
  }
  panel.setRunning();

  const devices: StallDeviceModel[] = [];
  /** CSVs whose header this reader does not recognise (see the message below). */
  let unreadable = 0;
  let kernelName: string | undefined;
  /** Every kernel of every CSV, to see whether another shares the name. */
  const kernels: NamedKernel[] = [];
  /** Shared functions this kernel calls, or, for the pseudo-kernel, holds: by name, for this kernel's device. */
  let shared: StallSharedInfo | undefined;
  for (const csv of csvs) {
    let text: string;
    try {
      text = await fs.promises.readFile(csv, "utf8");
    } catch (err) {
      output.error(`[stall] cannot read ${csv}: ${String(err)}`);
      continue;
    }
    const index = deviceIndex(csv) ?? 0;
    // A split report's kernel names are in the file beside it; a pre-split CSV has none and names its own.
    const table = parseStallCsv(text, kernelsOfDevice(await readKernelInfo(csv), index));
    if (table.blocks.length === 0) {
      // A shape this reader does not understand, not a capture without samples. Tracked
      // so the message below can say which of the two it is.
      unreadable++;
      continue;
    }
    kernels.push(...table.blocks.map((b) => ({ kernel: b.kernel, device: index, pid: b.pid, kernelId: b.kernelId })));
    // Only this kernel's blocks travel to the panel: it renders one kernel, and a large
    // capture's other kernels would otherwise be parsed into the model and dropped.
    // Another device's CSV holds another kernel, whatever its pid and kernel id say.
    if (index !== id.device) {
      continue;
    }
    for (const block of table.blocks.filter((b) => b.pid === id.pid && b.kernelId === id.kernelId)) {
      if (kernelName === undefined) {
        kernelName = block.kernel;
      }

      // Before the empty-block check: a kernel whose samples all landed in its shared functions
      // is exactly the one whose report most needs the link to them.
      const asm = await readKernelAsm(csv, index, block, MAX_ROWS, output);
      shared = collectShared(shared, asm, block, table, csv);
      if (block.rows.length === 0) {
        continue; // every row dropped as short: a truncated capture
      }
      const listing = buildListing(block.rows, asm, MAX_ROWS);
      if (asm && asm.instructions.length <= MAX_ROWS && !listing.aligned) {
        output.warn(
          `[stall] ${block.kernel}'s disassembly does not match its sampled instructions, so the ` +
            "listing holds those alone"
        );
      }
      devices.push({ // all entries have the same kernel and pid, but may come from different CSVs
        index,
        types: table.types,
        rows: block.rows,
        listing: listing.rows,
        hasAsm: hasAsmFile(run.files.asm, index, block.pid, block.kernelId)
      });
      output.info(
        `[stall] ${path.basename(csv)}: ${block.rows.length} sampled instruction(s) for ${block.kernel} ` +
          `(kernel id ${block.kernelId})` +
          (listing.aligned ? `, ${listing.rows.length} in the kernel` : "")
      );
    }
  }

  if (kernelName !== undefined) {
    const identity = kernelIdentity(id, kernels.filter((k) => k.kernel === kernelName));
    // The pseudo-kernel is named by what it holds, as the tree names it.
    const title = isSharedHost(kernelName) ? "Shared functions" : shortKernelName(kernelName);
    panel.rename(kernelName, `Stall — ${title}${identity ? ` · ${identity}` : ""}`);
  }
  const name = kernelName ?? label;

  if (devices.length === 0) {
    // Two very different causes, and guessing wrong sends the reader somewhere useless:
    // a CSV this reader cannot parse needs a newer vtune-lite, not a longer workload.
    // Reachable for an unparseable CSV only via a trace's per-kernel link: the tree
    // does not offer kernels for one (see `isStallCsv`).
    if (unreadable === csvs.length) {
      output.warn(`[stall] none of ${run.id}'s ${csvs.length} CSV(s) start with a kernel block header`);
      panel.setMessage(
        "This run's metric CSV is not in a form this extension can read: it is not laid out " +
          "as per-kernel blocks, so there is nothing to attribute to source or assembly.\n\n" +
          "Capturing with a profiler that writes one block per kernel into metrics_<N>.csv " +
          "(each opened by a Kernel,Pid,KernelId header), or one flat table with a kernelinfo_<N>.csv beside it produces a CSV this report can use.",
        "unsupported CSV format"
      );
      return;
    }
    output.warn(`[stall] no sampled instructions for ${name} in any of ${run.id}'s CSVs`);
    panel.setMessage(
      sharedSampled(shared)
        ? `No sampled instructions were recorded in ${name}'s own code. Its samples are in the ` +
            "shared functions it calls, below."
        : `No sampled instructions were recorded for ${name}.\n\n` +
            "Stall sampling only catches EUs that were stalled at a sampling tick, so a kernel that " +
            "ran briefly can legitimately record none. A barrier or a memory copy carries the same " +
            "link as a kernel, with no instructions to sample.",
      "no samples for this kernel",
      shared
    );
    return;
  }

  // Rows with all-zero counts are not "stall events": a kernel too short to be
  // caught at a sampling tick parses to a full table of zeros.
  const hasEvents = devices.some((d) => hasStallEvents({ types: d.types, rows: d.rows }));
  if (!hasEvents) {
    output.warn(`[stall] ${name} was sampled but every stall count is zero`);
    panel.setMessage(
      sharedSampled(shared)
        ? "No stall events were recorded in this kernel's own code. Its stall events are in the " +
            "shared functions it calls, below."
        : "No stall events were recorded for this kernel, so there is nothing to " +
            "attribute to source or assembly.\n\n" +
            "Stall sampling only catches EUs that were stalled at a sampling tick, so a very " +
            "short kernel can legitimately record none. Check that the workload ran long enough, " +
            "that the GPU supports stall sampling (Data Center GPU Max or later), and on Linux " +
            "that it was permitted (sudo sysctl dev.i915.perf_stream_paranoid=0).",
      "no stall events",
      shared
    );
    return;
  }

  panel.setResult({
    runId: run.id,
    kernel: name,
    devices,
    // The timing row adds up every kernel of this name in the process: left off when another has it.
    timing: new Set(kernels.filter((k) => k.kernel === name && k.pid === id.pid).map((k) => k.kernelId)).size === 1
      ? kernelTiming(run, name, id.pid, kernels.filter((k) => k.pid === id.pid).map((k) => k.kernel))
      : undefined,
    sourceRoot: sourceRootOf(sourceRunOf(run)),
    shared
  });
}

/** Whether a calling kernel's shared functions took any stall events (summed over every caller). */
function sharedSampled(shared: StallSharedInfo | undefined): boolean {
  return shared?.role === "caller" && shared.functions.some((f) => f.events > 0);
}

/**
 * Fold one device's block into the report's shared-function summary. A calling kernel's `.asm`
 * lists what it calls, and the pseudo-kernel's block in the same CSV holds those functions'
 * samples; the pseudo-kernel's own `.asm` lists its functions with their callers. Without a
 * `.asm` the pseudo-kernel is still titled as such, with no functions to list.
 */
function collectShared(
  shared: StallSharedInfo | undefined,
  asm: KernelAsm | undefined,
  block: StallBlock,
  table: Pick<StallTable, "blocks" | "types">,
  csv: string
): StallSharedInfo | undefined {
  if (isSharedHost(block.kernel)) {
    const info: StallSharedInfo = shared ?? {
      role: "host",
      host: { kernel: block.kernel, kernelId: block.kernelId },
      csv,
      functions: []
    };
    for (const f of asm?.sharedIndex ?? []) {
      addEvents(info.functions, f, sharedFunctionEvents(block.rows, table.types, f), f.callers);
    }
    return info;
  }
  if (!asm?.sharedHost || !asm.calls) {
    return shared;
  }
  const hostId = asm.sharedHost.kernelId;
  const host = table.blocks.find((b) => b.pid === block.pid && b.kernelId === hostId);
  const info: StallSharedInfo = shared ?? { role: "caller", host: asm.sharedHost, csv: host ? csv : undefined, functions: [] };
  if (info.csv === undefined && host) {
    info.csv = csv;
  }
  for (const call of asm.calls) {
    addEvents(info.functions, call, host ? sharedFunctionEvents(host.rows, table.types, call) : 0);
  }
  return info;
}

/**
 * Add `events` to the function of `range`'s name and range, listing it the first time. Another
 * device's index may name other sampled callers of the same function, so its callers are
 * merged in too, once per kernel id (the report is one device's, so in practice there is one).
 */
function addEvents(
  functions: StallSharedFunction[],
  range: { name: string; start: number; end: number },
  events: number,
  callers?: StallSharedFunction["callers"]
): void {
  const known = functions.find((f) => f.name === range.name && f.start === range.start && f.end === range.end);
  if (known) {
    known.events += events;
    for (const caller of callers ?? []) {
      if (!known.callers) {
        known.callers = [];
      }
      if (!known.callers.some((c) => c.kernelId === caller.kernelId)) {
        known.callers.push(caller);
      }
    }
  } else {
    functions.push({ name: range.name, start: range.start, end: range.end, events, callers: callers && [...callers] });
  }
}

/**
 * This kernel's `device_timing.txt` row, or undefined when the run has no such report
 * (vtune-lite writes it only for a capture that asked for `-d`/`--device-timing`) or the
 * kernel is absent from it. The report is the one of the kernel's own process, in its app
 * folder `<app>.<pid>` (e.g. `ze_gemm.17502`). The join is {@link findKernelTiming}'s, which also
 * finds the stripped name a `--no-kernel-signature` capture prints.
 */
function kernelTiming(run: RunModel, kernel: string, pid: number, namesakes: string[]): KernelTiming | undefined {
  const report = run.files.reports.find(
    (f) => path.basename(f) === "device_timing.txt" && path.basename(path.dirname(f)).endsWith(`.${pid}`)
  );
  if (!report) {
    return undefined;
  }
  try {
    return findKernelTiming(parseDeviceTiming(fs.readFileSync(report, "utf8")), kernel, namesakes);
  } catch {
    // Timing is decoration on the report; a missing or unreadable one is not an error.
    return undefined;
  }
}

/** Device index from a `metrics_<N>.csv` path, else undefined. */
function deviceIndex(csvPath: string): number | undefined {
  const m = /metrics_(\d+)\.csv$/.exec(path.basename(csvPath));
  return m ? parseInt(m[1], 10) : undefined;
}

/**
 * This block's disassembly, or undefined when none was written or it cannot be read. Named
 * after the block's identity line (pid included: a kernel id is unique only within a
 * process). A kernel past `limit` instructions is still returned, for the shared functions it
 * names, but `buildListing` does not merge it; the report would drop it anyway.
 */
async function readKernelAsm(
  csv: string,
  device: number | undefined,
  block: StallBlock,
  limit: number,
  output: vscode.LogOutputChannel
): Promise<KernelAsm | undefined> {
  const file = path.join(asmDir(csv), `${device ?? 0}.${block.pid}.${block.kernelId}.asm`);
  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      output.error(`[stall] cannot read ${file}: ${String(err)}`);
    }
    // No file is normal: a vtune-lite that wrote no disassembly.
    return undefined;
  }
  const asm = parseKernelAsm(text);
  if (!asm) {
    output.warn(`[stall] ${path.basename(file)} holds no instructions this can read`);
    return undefined;
  }
  // The identity line exists to confirm the addressing; a stale or renamed file must not merge.
  if (asm.device !== (device ?? 0) || asm.pid !== block.pid || asm.kernelId !== block.kernelId) {
    output.warn(
      `[stall] ${path.basename(file)} is device ${asm.device} pid ${asm.pid} kernel id ${asm.kernelId}, ` +
        `not ${device ?? 0}/${block.pid}/${block.kernelId}; ignoring it`
    );
    return undefined;
  }
  if (asm.instructions.length > limit) {
    output.debug(
      `[stall] not merging ${path.basename(file)}: ${asm.instructions.length} instructions is ` +
        `past the report's ${limit}-row listing`
    );
    return asm;
  }
  output.debug(`[stall] ${block.kernel}: ${asm.instructions.length} instruction(s) from ${file}`);
  return asm;
}

/**
 * The disassembly directory of the run a CSV belongs to. Always `<run>/asm`: the report is
 * only ever opened for a capture written with `--result-dir` (`runStallAnalysis` needs the
 * `--stall-sampling` in `run_config.json`, which the flat layout has none of), so vtune-lite's
 * legacy `asm.<app-id>` directories cannot reach this.
 */
function asmDir(csv: string): string {
  return path.join(path.dirname(path.dirname(csv)), "asm");
}
