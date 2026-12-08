/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Which `.asm` an "open assembly" request means. vtune-lite writes one listing per kernel at
 * `asm/<device>.<pid>.<kernel id>.asm`, so a kernel is addressed by that triple and never by
 * its name alone: two kernels can share a name (Triton autotune variants, a kernel created
 * twice), and ARCHITECTURE.md invariant 12 says the name is an address for a report, not a
 * file. A request that names only a kernel is narrowed to the entries that match, and the
 * caller asks the user when more than one is left.
 *
 * No `vscode` dependency, so `test/asmResolve.test.ts` runs it under plain Node.
 */

import { bareKernelName } from "./stallCsv";

/** One `.asm` in a run, identified by its file name and, once read, by its header. */
export interface AsmEntry {
  /** Absolute path of the listing. */
  path: string;
  /** Device index, the `N` of `metrics_N.csv`. */
  device: number;
  /** Pid of the profiled process. */
  pid: number;
  /** vtune-lite's kernel id, unique within `pid`. */
  kernelId: number;
  /** Demangled name from the `// Kernel:` header line, when the header was read. */
  kernel?: string;
}

/** What a caller knows about the kernel it wants: the full triple, or a name and maybe a device. */
export interface AsmRequest {
  kernel?: string;
  device?: number;
  pid?: number;
  kernelId?: number;
}

/**
 * The `vtuneLite.openAsm` command's argument: a request plus the run it is about. `csv` is the
 * stall CSV a tree node was listed from; its `metrics_N` index supplies the device when the
 * request carries none.
 */
export interface AsmOpenRequest extends AsmRequest {
  runId: string;
  csv?: string;
  /** A shared function to scroll to and select once the listing shows. */
  fn?: string;
}

const FILE_NAME_RE = /^(\d+)\.(\d+)\.(\d+)\.asm$/;
const KERNEL_RE = /^\/\/\s*Kernel:\s*(.+?)\s*$/;
const IDENTITY_RE = /^\/\/\s*Device #(\d+), pid (\d+), kernel id (\d+)\s*$/;

/** Lines of a `.asm` the header occupies; nothing past them names the kernel. */
export const HEADER_LINES = 4;

/** The triple a listing's file name carries, or undefined for a file vtune-lite did not name. */
export function parseAsmFileName(file: string): Omit<AsmEntry, "kernel"> | undefined {
  // Both separators: a Windows capture's paths are read on whatever host opens them.
  const parts = file.split(/[\\/]/);
  const m = FILE_NAME_RE.exec(parts[parts.length - 1]);
  if (!m) {
    return undefined;
  }
  return {
    path: file,
    device: parseInt(m[1], 10),
    pid: parseInt(m[2], 10),
    kernelId: parseInt(m[3], 10)
  };
}

/**
 * The kernel name and identity from the first lines of a listing. Only the header is
 * looked at, so a caller can hand over the first {@link HEADER_LINES} lines rather than
 * the whole file.
 */
export function parseAsmHeader(text: string): Pick<AsmEntry, "kernel"> & Partial<Omit<AsmEntry, "kernel" | "path">> {
  const out: ReturnType<typeof parseAsmHeader> = {};
  for (const line of text.split(/\r?\n/, HEADER_LINES)) {
    const kernel = KERNEL_RE.exec(line);
    if (kernel && out.kernel === undefined) {
      out.kernel = kernel[1];
      continue;
    }
    const identity = IDENTITY_RE.exec(line);
    if (identity) {
      out.device = parseInt(identity[1], 10);
      out.pid = parseInt(identity[2], 10);
      out.kernelId = parseInt(identity[3], 10);
    }
  }
  return out;
}

/**
 * The entries a request can mean. A full triple is exact: zero or one entry. Otherwise the
 * name is compared bare (the trace decorates names, the `.asm` header does not), and a
 * device in the request keeps only that device's listings. Without a name or a triple
 * nothing matches: there is no "all the kernels" here.
 */
export function resolveAsm(entries: AsmEntry[], request: AsmRequest): AsmEntry[] {
  if (request.pid !== undefined && request.kernelId !== undefined) {
    return entries.filter(
      (e) =>
        e.pid === request.pid &&
        e.kernelId === request.kernelId &&
        (request.device === undefined || e.device === request.device)
    );
  }
  if (!request.kernel) {
    return [];
  }
  const wanted = bareKernelName(request.kernel);
  return entries.filter(
    (e) =>
      e.kernel !== undefined &&
      bareKernelName(e.kernel) === wanted &&
      (request.device === undefined || e.device === request.device)
  );
}

/** The kernel instance a per-kernel link names; `MetricsLink` in `perfettoLinkGuard.ts`. */
export interface LinkedInstance {
  /** vtune-lite's GlobalInstanceId. */
  instance?: number;
  device?: number;
  pid?: number;
  kernelId?: number;
}

/**
 * The request for the kernel a metrics chart shows. The perf CSV knows an instance by its
 * kernel's name and device only, so the triple can come only from the link the chart was
 * opened by, and holds only while the chart still shows that link's instance: another
 * instance picked on the page can be another kernel of the same name. Then, and for a chart
 * opened from the tree, the request is the name and the device, which the caller may have
 * to ask about.
 */
export function asmRequestForInstance(
  link: LinkedInstance | undefined,
  shown: { globalInstanceId: number; kernel: string; device: number }
): AsmRequest {
  if (link && link.instance === shown.globalInstanceId && link.pid !== undefined && link.kernelId !== undefined) {
    return { kernel: shown.kernel, device: link.device ?? shown.device, pid: link.pid, kernelId: link.kernelId };
  }
  return { kernel: shown.kernel, device: shown.device };
}

/**
 * The run's listings as their file names alone give them, with no file read and so no kernel
 * name. Enough for a request that carries pid and kernel id ({@link isExactRequest}), which is
 * every request from a stall report or a trace link.
 */
export function asmEntriesFromNames(files: readonly string[]): AsmEntry[] {
  const entries: AsmEntry[] = [];
  for (const file of files) {
    const named = parseAsmFileName(file);
    if (named) {
      entries.push(named);
    }
  }
  return entries;
}

/** Whether `request` names its kernel by pid and kernel id, so file names answer it. */
export function isExactRequest(request: AsmRequest): boolean {
  return request.pid !== undefined && request.kernelId !== undefined;
}

/**
 * Whether the run holds the listing of (device, pid, kernel id). The question the EU-stall
 * report's "Assembly" link asks: it is about the file, not about what the report managed to
 * merge from it (a kernel past the report's row cap, or one sampled at every instruction,
 * has a `.asm` the report shows no sign of).
 */
export function hasAsmFile(files: readonly string[], device: number, pid: number, kernelId: number): boolean {
  return resolveAsm(asmEntriesFromNames(files), { device, pid, kernelId }).length > 0;
}

/**
 * The run's listings with their kernel names, kept per run. Naming them costs one read per
 * `.asm`, and a `-k` capture taken with `--capture-assembly` can hold hundreds, on a network
 * share as likely as not, so the headers are read once per run and not once per chart.
 *
 * Kept while the run's list of `.asm` paths is the same: a rescan that finds another file
 * reads again. The names inside a file do not change under one path, which carries the pid
 * and the kernel id. A load that fails is not kept.
 */
export class AsmEntryCache {
  private readonly runs = new Map<string, { key: string; entries: Promise<AsmEntry[]> }>();

  /** `maxRuns` bounds the memory: the least recently asked run goes first. */
  constructor(private readonly maxRuns = 8) {}

  get(
    runId: string,
    files: readonly string[],
    load: (files: readonly string[]) => Promise<AsmEntry[]>
  ): Promise<AsmEntry[]> {
    const key = files.join("\0");
    const hit = this.runs.get(runId);
    this.runs.delete(runId);
    if (hit && hit.key === key) {
      this.runs.set(runId, hit); // back in, as the most recent
      return hit.entries;
    }
    const made = { key, entries: load(files) };
    this.runs.set(runId, made);
    made.entries.catch(() => {
      if (this.runs.get(runId) === made) {
        this.runs.delete(runId);
      }
    });
    while (this.runs.size > this.maxRuns) {
      this.runs.delete(this.runs.keys().next().value as string);
    }
    return made.entries;
  }
}

/** A one-line label for an entry, for the pick list when several match. */
export function describeAsmEntry(entry: AsmEntry): string {
  return `device ${entry.device}, pid ${entry.pid}, kernel id ${entry.kernelId}`;
}
