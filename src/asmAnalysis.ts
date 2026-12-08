/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The `vtuneLite.openAsm` command: find the `.asm` a request means in a run, read it, and show
 * it in an {@link AsmViewPanel}. The decisions (which file, what the page gets) are in the pure
 * `asmResolve.ts` and `asmListing.ts`; this module only does the I/O and the asking.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import {
  AsmEntry,
  AsmEntryCache,
  AsmRequest,
  HEADER_LINES,
  asmEntriesFromNames,
  describeAsmEntry,
  isExactRequest,
  parseAsmFileName,
  parseAsmHeader,
  resolveAsm
} from "./asmResolve";
import { buildAsmListing, linkedFunction } from "./asmListing";
import { AsmViewPanel, asmPanelTitle } from "./asmViewPanel";
import { parseKernelAsm } from "./kernelAsm";
import { RunModel, metricsCsvIndex } from "./runDiscovery";
import { sourceRunOf } from "./sourceRef";
import { shortKernelName } from "./stallCsv";
import { detach } from "./util";

/** What a caller knows; `csv` (a tree node's) supplies the device when the request has none. */
export interface AsmOpenArgs extends AsmRequest {
  csv?: string;
  /** A shared function to show once the listing is up; the panel keeps it only if the listing has it. */
  fn?: string;
}

/** Open the assembly view for the kernel `args` names in `run`. */
export async function openAsmView(
  context: vscode.ExtensionContext,
  run: RunModel,
  output: vscode.LogOutputChannel,
  args: AsmOpenArgs
): Promise<void> {
  const label = args.kernel ? shortKernelName(args.kernel) : `pid ${args.pid}, kernel id ${args.kernelId}`;
  if (run.files.asm.length === 0) {
    output.warn(`[asm] ${run.id} holds no asm/*.asm`);
    detach(vscode.window.showInformationMessage(
      "VTune Lite: this run holds no disassembly. The profiler writes asm/ for the kernels an EU-stall capture sampled, " +
        "or, with --capture-assembly, for the kernels of a -k or -q capture."
    ), output);
    return;
  }
  const { csv, fn, ...rest } = args;
  const request: AsmRequest = { ...rest };
  if (request.device === undefined && csv) {
    request.device = metricsCsvIndex(csv);
  }
  const entries = await asmEntriesFor(run, request, output);
  const matches = resolveAsm(entries, request);
  if (matches.length === 0) {
    output.warn(`[asm] ${run.id}: nothing matches ${JSON.stringify(request)}`);
    detach(vscode.window.showInformationMessage(`VTune Lite: no disassembly for ${label} in this run.`), output);
    return;
  }
  const entry = matches.length === 1 ? matches[0] : await pickEntry(matches, label);
  if (!entry) {
    return;
  }

  let text: string;
  try {
    text = await fs.promises.readFile(entry.path, "utf8");
  } catch (err) {
    output.warn(`[asm] cannot read ${entry.path}: ${String(err)}`);
    detach(vscode.window.showWarningMessage(`VTune Lite: cannot read ${path.basename(entry.path)}: ${String(err)}`), output);
    return;
  }
  const asm = parseKernelAsm(text);
  if (!asm) {
    // `// None` in place of the listing: IGA refused the platform, and vtune-lite said so.
    output.warn(`[asm] ${entry.path} holds no disassembly`);
    detach(vscode.window.showInformationMessage(
      `VTune Lite: the profiler wrote no disassembly for ${label} (device ${entry.device}): its IGA did not support this GPU.`
    ), output);
    return;
  }
  const listing = buildAsmListing(asm);
  const { panel } = AsmViewPanel.reveal(context, `${run.id}\u0000${entry.path}`, asmPanelTitle(listing));
  output.info(`[asm] ${path.basename(entry.path)}: ${listing.instructionCount} instructions of ${listing.kernel}`);
  panel.setResult(listing, entry.path, sourceRunOf(run), run.id, output, linkedFunction(listing, fn));
}

/** The named listings of this extension host's runs, shared by every chart and every open. */
const namedEntries = new AsmEntryCache();

/**
 * The run's listings, as far as `request` needs them. A request that carries pid and kernel
 * id is answered by the file names, so nothing is read; one that only names a kernel needs
 * every listing's header, read once per run ({@link AsmEntryCache}).
 */
export function asmEntriesFor(
  run: RunModel,
  request: AsmRequest,
  output: vscode.LogOutputChannel
): Promise<AsmEntry[]> {
  if (isExactRequest(request)) {
    return Promise.resolve(asmEntriesFromNames(run.files.asm));
  }
  return namedEntries.get(run.id, run.files.asm, (files) => listAsm(files, output));
}

/**
 * The run's listings with their kernel names. Only the header lines are read: the name is
 * what a chart opened from the tree addresses by, and a run can hold hundreds of files.
 */
async function listAsm(files: readonly string[], output: vscode.LogOutputChannel): Promise<AsmEntry[]> {
  const entries: AsmEntry[] = [];
  for (const file of files) {
    const named = parseAsmFileName(file);
    if (!named) {
      continue; // not one vtune-lite wrote
    }
    try {
      const header = parseAsmHeader(await readHead(file));
      entries.push({ ...named, kernel: header.kernel });
    } catch (err) {
      output.warn(`[asm] cannot read ${file}: ${String(err)}`);
      entries.push(named);
    }
  }
  return entries;
}

/** The first {@link HEADER_LINES} lines, give or take: a kernel name is never this long. */
async function readHead(file: string): Promise<string> {
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead).split(/\r?\n/, HEADER_LINES).join("\n");
  } finally {
    await handle.close();
  }
}

/** Several kernels answer to the name: the user says which, by the triple that tells them apart. */
async function pickEntry(matches: AsmEntry[], label: string): Promise<AsmEntry | undefined> {
  const pick = await vscode.window.showQuickPick(
    matches.map((entry) => ({
      label: describeAsmEntry(entry),
      description: entry.kernel && entry.kernel !== label ? shortKernelName(entry.kernel) : undefined,
      detail: path.basename(entry.path),
      entry
    })),
    { title: `Several kernels are named ${label}: which one?` }
  );
  return pick?.entry;
}
