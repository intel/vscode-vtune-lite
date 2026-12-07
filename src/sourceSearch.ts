/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Find the file a DWARF path names inside a folder the user chose. The recorded path is the
 * build machine's, so only its tail survives a move: candidates are scored by how many
 * trailing segments they share with it. No `vscode` dependency, so unit-testable.
 */

import * as fs from "fs";
import * as path from "path";
import { normalizeSourcePath } from "./stallCsv";
import { isWindowsPath } from "./kernelDebugInfo";

/** Folders never worth walking for kernel sources. */
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Directory entries visited before the walk gives up, so a huge folder cannot hang a click. */
export const DEFAULT_MAX_ENTRIES = 50_000;

/** Path segments on either separator, `.` and empty ones dropped. */
export function pathSegments(file: string): string[] {
  return normalizeSourcePath(file)
    .split(/[\\/]+/)
    .filter((s) => s.length > 0 && s !== ".");
}

/**
 * Trailing segments the two share: 1 is the base name alone, 0 is not this file. `ignoreCase`
 * for a path recorded on Windows, whose file names ignore case: `C:\Proj\Util.h` is
 * `proj\util.h` on that disk.
 */
export function suffixMatch(recorded: string[], candidate: string[], ignoreCase = false): number {
  const same = ignoreCase
    ? (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
    : (a: string, b: string): boolean => a === b;
  let n = 0;
  while (
    n < recorded.length &&
    n < candidate.length &&
    same(recorded[recorded.length - 1 - n], candidate[candidate.length - 1 - n])
  ) {
    n++;
  }
  return n;
}

/**
 * Files under `root` with `file`'s base name that share the most trailing segments with it.
 * Several means a tie for the caller to offer. Stops after `maxEntries`; no symlinks.
 */
export async function findInFolder(
  root: string,
  file: string,
  maxEntries = DEFAULT_MAX_ENTRIES
): Promise<string[]> {
  const recorded = pathSegments(file);
  const ignoreCase = isWindowsPath(file);
  const base = recorded[recorded.length - 1];
  if (base === undefined) {
    return [];
  }
  let best: string[] = [];
  let bestScore = 0;
  let visited = 0;
  const pending = [root];
  while (pending.length > 0 && visited < maxEntries) {
    const dir = pending.shift() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited++ >= maxEntries) {
        break;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          pending.push(full);
        }
      } else if (entry.isFile() && suffixMatch([base], [entry.name], ignoreCase) === 1) {
        // Scored on the path under `root`: where the folder sits here is irrelevant.
        const score = suffixMatch(recorded, pathSegments(path.relative(root, full)), ignoreCase);
        if (score > bestScore) {
          best = [full];
          bestScore = score;
        } else if (score === bestScore) {
          best.push(full);
        }
      }
    }
  }
  return best.sort();
}

/**
 * Of `candidates`, the ones sharing the most trailing segments with `recorded`. With the kernel's
 * DWARF naming `/build/proj/a/util.h`, a workspace holding `a/util.h` and `b/util.h` narrows to
 * the first; with a bare `util.h` both stay, a tie for the caller to offer.
 */
export function bestTailMatches(recorded: string, candidates: readonly string[]): string[] {
  const want = pathSegments(recorded);
  const ignoreCase = isWindowsPath(recorded);
  let best: string[] = [];
  let bestScore = 0;
  for (const c of candidates) {
    const score = suffixMatch(want, pathSegments(c), ignoreCase);
    if (score > bestScore) {
      best = [c];
      bestScore = score;
    } else if (score === bestScore && score > 0) {
      best.push(c);
    }
  }
  return best;
}

/**
 * Extensions of the files a GPU kernel is compiled from or includes: C, C++, OpenCL C, SYCL,
 * CUDA, ISPC and Fortran sources and headers. Lower case; compared case-insensitively.
 */
const SOURCE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cxx", ".c++", ".cp",
  ".h", ".hh", ".hpp", ".hxx", ".h++", ".inl", ".ipp", ".tcc", ".tpp", ".inc", ".def",
  ".cl", ".clh", ".sycl", ".cu", ".cuh", ".ispc", ".isph",
  ".f", ".for", ".ftn", ".f77", ".f90", ".f95", ".f03", ".f08", ".fpp"
]);

/**
 * True when `file` is named like source code. The names come from a capture, which may be
 * someone else's, so a file outside the workspace opens unasked only when this holds for the
 * name the capture gave AND the file it resolves to (a symlink named `k.cpp` can point at a
 * key). An extensionless name counts only under an `include` folder, as the C++ standard
 * headers (`.../include/c++/13/tuple`) are.
 */
export function looksLikeSource(file: string): boolean {
  const segments = pathSegments(file);
  const base = segments[segments.length - 1];
  if (base === undefined) {
    return false;
  }
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    return SOURCE_EXTENSIONS.has(base.slice(dot).toLowerCase());
  }
  return dot === -1 && segments.slice(0, -1).some((s) => s.toLowerCase() === "include");
}

/**
 * The most the assembly view's source pane reads: well past any source file, and a bound on
 * what a capture can make the pane load unasked. A larger file still opens in the editor.
 */
export const MAX_PANE_SOURCE_BYTES = 4 * 1024 * 1024;
