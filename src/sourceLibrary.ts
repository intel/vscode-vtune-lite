/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Which library a source file belongs to, judged from its path as the line information
 * recorded it. Part of every kernel is not the application's own: a SYCL kernel's entry and
 * exit are attributed to SYCL's headers, so its last instructions point at a closing brace
 * in `kernel_launch_helper.hpp`. The assembly view names the library on such rows, so a
 * reader does not take the line for their own code.
 *
 * Only a path that says so is called a library. The application's folder is not known well
 * enough to call everything outside it one (its sources are often recorded relative, and
 * `run_config.json` names the binary, which a build puts elsewhere), and an unlabelled
 * library row misleads less than application code labelled as a library.
 *
 * No `vscode` dependency, so `test/sourceLibrary.test.ts` runs it under plain Node.
 */

/** What an unrecognised toolchain or system header is called. */
export const LIBRARY_CODE = "library code";

/** Libraries known by a folder in the path, most specific first. Paths are compared with `/`. */
const NAMED: [RegExp, string][] = [
  [/\/include\/sycl\//, "SYCL"],
  [/\/oneapi\/dpl\//, "oneDPL"],
  [/\/(oneapi\/)?mkl\/[^/]*\/?include\//, "oneMKL"],
  [/\/include\/(oneapi\/)?tbb\//, "oneTBB"],
  [/\/include\/kokkos\//, "Kokkos"],
  [/\/include\/(x86_64-[^/]+\/)?c\+\+\//, "C++ standard library"],
  [/\/c\+\+\/v1\//, "C++ standard library"],
  [/(^|\/)opencl-c(-base)?\.h$/, "OpenCL C"]
];

/** Places only a toolchain or the system installs headers to. */
const SYSTEM_ROOTS: RegExp[] = [
  /^\/usr\/(local\/)?(include|lib|lib64)\//,
  /^\/opt\/intel\//,
  /\/oneapi\/compiler\//,
  /^[a-z]:\/program files( \(x86\))?\//
];

/**
 * The library `file` belongs to: its name when the path identifies one, {@link LIBRARY_CODE}
 * for a header under a toolchain or system folder, undefined for anything else, which is
 * taken to be the application's.
 */
export function libraryOf(file: string): string | undefined {
  // One spelling for both separators and for Windows' case-insensitive paths.
  const path = file.replace(/\\/g, "/").toLowerCase();
  for (const [pattern, name] of NAMED) {
    if (pattern.test(path)) {
      return name;
    }
  }
  return SYSTEM_ROOTS.some((root) => root.test(path)) ? LIBRARY_CODE : undefined;
}
