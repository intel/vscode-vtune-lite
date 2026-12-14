/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The kernel info file a split metrics report is joined to. No `vscode` dependency, so it is
 * unit-testable with plain Node.
 *
 * vtune-lite writes each device's metrics as two files in the same `metrics/` folder instead of
 * repeating a kernel's name in every row. Both shapes below are transcribed from a real capture:
 *
 *     -q, -k          metrics_0.csv     GlobalInstanceId, KernelInfoId, GpuTime[ns], <counters>
 *                     kernelinfo_0.csv  KernelInfoId, Kernel
 *                                       1, "zeCommandListAppendMemoryCopy(M2D)[4194304]"
 *     --stall-sampling  metrics_0.csv   Pid, KernelId, Source, Offset, Instruction, ...
 *                     kernelinfo_0.csv  Pid, KernelId, Kernel
 *                                       2289172, 120, "RunAndCheck(...)::__GEMM"
 *
 * A name containing a quote is written RFC 4180 style, the quote doubled (`""`), which
 * {@link splitCsvLine} undoes. KernelInfoId 0 means a row with no kernel. The two shapes are told
 * apart by their field count (2 or 3, the quoted name being one field), so the reader needs no
 * hint from the metrics file.
 *
 * The file is named after its metrics file, the last "metrics" of the name replaced
 * ({@link kernelInfoPath}). A legacy single-file capture puts one `=== Device #N Metrics ===`
 * banner section per device in both; ids are per device.
 */

import * as fs from "fs";
import * as path from "path";
import { splitCsvLine } from "./csvLine";

/** Kernel names by key: the id for a `-q`/`-k` table, `<pid>,<kernel id>` ({@link kernelInfoKey}) for a stall one. */
export type KernelNames = Map<string, string>;

/**
 * A parsed kernel info file: per device banner, the names by key. `undefined` holds the rows
 * before any banner, which is the whole of a one-device file.
 */
export type KernelInfoTable = Map<number | undefined, KernelNames>;

/** KernelInfoId 0: the row names no kernel (the collector had none to attribute it to). */
export const NO_KERNEL_ID = "0";
export const NO_KERNEL_NAME = "<no kernel>";

/**
 * Anchored to the whole line, so a kernel name that spells a banner out is no banner: such a
 * name is a quoted field and its line starts with an id.
 */
const DEVICE_BANNER_RE = /^=== Device #(\d+) Metrics ===$/;

/**
 * The kernel info file beside `metricsPath`, or undefined when its name has no "metrics" to
 * replace. The last occurrence is replaced, so a `<log>.metrics.<pid>.csv` keeps a "metrics"
 * earlier in its log name.
 *
 * The result is confined to the metrics file's own directory: it is a plain file name joined to
 * that directory, so it can never point anywhere the user did not already open a file from
 * (Coverity PATH_MANIPULATION, CID 6991802).
 */
export function kernelInfoPath(metricsPath: string): string | undefined {
  const base = path.basename(metricsPath);
  const at = base.lastIndexOf("metrics");
  if (at < 0) {
    return undefined;
  }
  const name = base.slice(0, at) + "kernelinfo" + base.slice(at + "metrics".length);
  // `base` has no separator, but check the rebuilt name, not the assumption.
  if (name !== path.basename(name) || name === "." || name === "..") {
    return undefined;
  }
  const dir = path.dirname(metricsPath);
  const info = path.join(dir, name);
  return path.resolve(path.dirname(info)) === path.resolve(dir) ? info : undefined;
}

/**
 * Whether `p` is a kernel info file, which the tree and the readers must not take for metrics.
 * Narrower than {@link kernelInfoPath} on purpose: only files in `metrics/` are listed, and
 * those are `kernelinfo[_N].csv`; the `-o` layout's `<log>.kernelinfo.<pid>.csv` never reaches here.
 */
export function isKernelInfoFile(p: string): boolean {
  return /^kernelinfo(?:_\d+)?\.csv$/i.test(path.basename(p));
}

/** The key a stall table's kernel info row and metrics rows share. */
export function kernelInfoKey(pid: number | string, kernelId: number | string): string {
  return `${String(pid).trim()},${String(kernelId).trim()}`;
}

/** Parse a kernel info file of either shape. Rows that do not fit (the header too) are skipped, never thrown. */
export function parseKernelInfo(text: string): KernelInfoTable {
  const table: KernelInfoTable = new Map([[undefined, new Map()]]);
  let section = table.get(undefined) as KernelNames;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (line.length === 0) {
      continue;
    }
    const banner = DEVICE_BANNER_RE.exec(line);
    if (banner) {
      section = new Map();
      table.set(Number(banner[1]), section);
      continue;
    }
    const fields = splitCsvLine(line);
    if (fields.length === 2 && /^\d+$/.test(fields[0])) {
      section.set(fields[0], fields[1]);
    } else if (fields.length === 3 && /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1])) {
      section.set(kernelInfoKey(fields[0], fields[1]), fields[2]);
    }
  }
  return table;
}

/**
 * The kernels of `device`: its banner section, or the one section of a file with no banner,
 * which holds one device's kernels whichever the metrics file says it is. Undefined when there
 * is no table, so a missing kernel info file names every kernel by id rather than failing the read.
 */
export function kernelsOfDevice(table: KernelInfoTable | undefined, device: number | undefined): KernelNames | undefined {
  if (!table) {
    return undefined;
  }
  if (table.size === 1) {
    return table.get(undefined);
  }
  return table.get(device) ?? new Map();
}

/** The name given a kernel the kernel info file does not list (missing, or cut short). */
export function unknownKernelName(key: number | string): string {
  const id = String(key).trim();
  return id === NO_KERNEL_ID ? NO_KERNEL_NAME : `<kernel id ${id.includes(",") ? id.split(",")[1] : id}>`;
}

/**
 * Read the kernel info file beside `metricsPath`, or undefined when there is none, which is what
 * every capture before the split looks like.
 */
export async function readKernelInfo(metricsPath: string): Promise<KernelInfoTable | undefined> {
  const infoPath = kernelInfoPath(metricsPath);
  if (!infoPath) {
    return undefined;
  }
  try {
    return parseKernelInfo(await fs.promises.readFile(infoPath, "utf8"));
  } catch {
    return undefined;
  }
}

/** {@link readKernelInfo}, synchronously, for the tree's expansion. */
export function readKernelInfoSync(metricsPath: string): KernelInfoTable | undefined {
  const infoPath = kernelInfoPath(metricsPath);
  if (!infoPath) {
    return undefined;
  }
  try {
    return parseKernelInfo(fs.readFileSync(infoPath, "utf8"));
  } catch {
    return undefined;
  }
}
