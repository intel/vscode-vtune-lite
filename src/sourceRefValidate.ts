/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The check on a `command:vtuneLite.openSourceRef` argument, before `sourceRef.ts`
 * turns it into an editor position, on `command:vtuneLite.chooseSourceFolder`'s, and on
 * `command:vtuneLite.openAsm`'s.
 *
 * The stall report enables that command URI on its webview, and any URI in the page
 * can then invoke it with any argument, so the argument is rebuilt here rather than
 * cast.
 *
 * No `vscode` import, so `test/sourceRefValidate.test.ts` can require it directly.
 * The type comes from `sourceRef.ts`, which does import it, but `import type` is
 * erased by the compiler.
 */

import type { SourceRefRequest } from "./sourceRef";
import type { AsmOpenRequest } from "./asmResolve";

/** What `vtuneLite.stallAnalysis` opens: one kernel of one run, `csv` scoping it to a rank. */
export interface StallOpenRequest {
  runId: string;
  device: number;
  pid: number;
  kernelId: number;
  csv?: string;
}

/** No debug-info path is 4k long; a value that big is not one, whatever else it is. */
export const MAX_SOURCE_PATH_CHARS = 4096;

/** Windows' long spelling of a local path, `\\?\C:\src\f`: two separators, but not a host. */
const WIN_LOCAL_LONG = /^\\\\\?\\[a-z]:\\/i;

/**
 * True when reading `file` would reach another machine: `\\host\share\f`, or the `//host/share/f`
 * and `\\?\UNC\host\share\f` that Windows also takes. Only Windows goes to the network for these,
 * so `//tmp/f` stays a local path elsewhere. `platform` is a parameter so the test can ask both.
 */
export function isRemotePath(file: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") {
    return false;
  }
  return /^[\\/]{2}/.test(file) && !WIN_LOCAL_LONG.test(file);
}

/** A 1-based line or column: an integer, so `new vscode.Position` cannot see a NaN. */
function isPosition(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1;
}

/**
 * Rebuild a `command:` URI argument as a {@link SourceRefRequest}, keeping only the
 * fields that type declares. Undefined when it is not one, and the command then
 * does nothing but log.
 *
 * `line` and `column` have to be positive integers, not merely numbers: the stall
 * report builds them from the DWARF text in a capture's assembly listing, and a NaN
 * or a fractional line reaches `new vscode.Position` in `openSourceRef`, which throws
 * there and surfaces as a bare "command failed" saying nothing about the cause.
 * `column` is optional, and dropped rather than refused when it will not do, since the
 * line alone still opens the right place.
 */
export function sanitizeSourceRef(arg: unknown): SourceRefRequest | undefined {
  if (typeof arg !== "object" || arg === null) {
    return undefined;
  }
  const { file, line, column, kernel, runId, device, pid, kernelId } = arg as Record<string, unknown>;
  if (typeof file !== "string" || !file || file.length > MAX_SOURCE_PATH_CHARS || !isPosition(line)) {
    return undefined;
  }
  const request: SourceRefRequest = { file, line };
  if (isPosition(column)) {
    request.column = column;
  }
  if (typeof kernel === "string") {
    request.kernel = kernel;
  }
  if (typeof runId === "string") {
    request.runId = runId;
  }
  // The kernel only picks which binary's DWARF names the file: one that will not do is dropped,
  // and the lookup goes by name as before.
  if (isId(device)) {
    request.device = device;
  }
  if (isId(pid)) {
    request.pid = pid;
  }
  if (isId(kernelId)) {
    request.kernelId = kernelId;
  }
  return request;
}

/**
 * The run id a `command:vtuneLite.chooseSourceFolder` URI names, or undefined when the
 * argument is not `{ runId: string }`. The id is only ever looked up, never used as a
 * path, so being a non-empty string is the whole rule.
 */
export function sanitizeRunIdArg(arg: unknown): string | undefined {
  if (typeof arg !== "object" || arg === null) {
    return undefined;
  }
  const { runId } = arg as Record<string, unknown>;
  return typeof runId === "string" && runId.length > 0 ? runId : undefined;
}

/** A device, pid or kernel id: a non-negative integer, as vtune-lite prints them. */
function isId(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/**
 * Rebuild a `command:vtuneLite.openAsm` argument as an {@link AsmOpenRequest}: the run id is
 * required, everything else is kept only when it has the right shape. The ids are integers
 * because they become a file name (`<device>.<pid>.<kernel id>.asm`); a string there could
 * name a path segment. `csv` is only ever matched against the run's own CSV list, never
 * opened, so being a bounded string is its whole rule.
 */
export function sanitizeAsmRef(arg: unknown): AsmOpenRequest | undefined {
  if (typeof arg !== "object" || arg === null) {
    return undefined;
  }
  const { runId, kernel, csv, device, pid, kernelId, fn } = arg as Record<string, unknown>;
  if (typeof runId !== "string" || runId.length === 0) {
    return undefined;
  }
  const request: AsmOpenRequest = { runId };
  if (typeof kernel === "string" && kernel.length > 0) {
    request.kernel = kernel;
  }
  // Only ever compared with the names the opened listing holds; bounded like `csv`.
  if (typeof fn === "string" && fn.length > 0 && fn.length <= MAX_SOURCE_PATH_CHARS) {
    request.fn = fn;
  }
  if (typeof csv === "string" && csv.length > 0 && csv.length <= MAX_SOURCE_PATH_CHARS) {
    request.csv = csv;
  }
  if (isId(device)) {
    request.device = device;
  }
  if (isId(pid)) {
    request.pid = pid;
  }
  if (isId(kernelId)) {
    request.kernelId = kernelId;
  }
  if (!request.kernel && (request.pid === undefined || request.kernelId === undefined)) {
    // Neither a name nor a triple: nothing this could open.
    return undefined;
  }
  return request;
}

/**
 * Rebuild a `command:vtuneLite.stallAnalysis` argument as a {@link StallOpenRequest}, or undefined
 * without a run id, device, pid and kernel id. The stall report links a kernel to the shared functions it
 * calls and back; like {@link sanitizeAsmRef}, `csv` is only matched against the run's own paths.
 */
export function sanitizeStallRef(arg: unknown): StallOpenRequest | undefined {
  if (typeof arg !== "object" || arg === null) {
    return undefined;
  }
  const { runId, device, pid, kernelId, csv } = arg as Record<string, unknown>;
  if (typeof runId !== "string" || runId.length === 0 || !isId(device) || !isId(pid) || !isId(kernelId)) {
    return undefined;
  }
  const request: StallOpenRequest = { runId, device, pid, kernelId };
  if (typeof csv === "string" && csv.length > 0 && csv.length <= MAX_SOURCE_PATH_CHARS) {
    request.csv = csv;
  }
  return request;
}
