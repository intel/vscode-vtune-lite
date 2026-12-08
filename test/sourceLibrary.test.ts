/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Which library a recorded source path belongs to. The SYCL and application paths are the
// ones in the `.asm` source tables of two `vtune-lite --stall-sampling --capture-source`
// captures on BMG boxes (dpc_gemm, 2026-11-17, and a four-kernel SYCL sample, 2026-11-18,
// both with the oneAPI 2026.0 compiler).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { LIBRARY_CODE, libraryOf } from "../src/sourceLibrary";

test("a SYCL header is named, with the compiler's `..` still in its path", () => {
  const sycl = "/opt/intel/oneapi/compiler/2026.0/bin/compiler/../../include/sycl/";
  assert.equal(libraryOf(sycl + "detail/kernel_launch_helper.hpp"), "SYCL");
  assert.equal(libraryOf(sycl + "__spirv/spirv_vars.hpp"), "SYCL");
  // A Windows capture read on any host: separators and case do not matter.
  assert.equal(libraryOf("C:\\Program Files (x86)\\Intel\\oneAPI\\compiler\\latest\\include\\sycl\\handler.hpp"), "SYCL");
});

test("the application's own files are not a library", () => {
  // Recorded relative, absolute with a `./`, and a bare OpenCL source.
  assert.equal(libraryOf("main.cc"), undefined);
  assert.equal(libraryOf("/home/me/multi_kernel/./kernels.hpp"), undefined);
  assert.equal(libraryOf("gemm_single.cl"), undefined);
  // A project that merely has an include/ folder, or lives under /opt, is still the user's.
  assert.equal(libraryOf("/home/me/proj/include/tile.h"), undefined);
  assert.equal(libraryOf("/opt/work/proj/kernel.cpp"), undefined);
});

test("other libraries are named when the path says so, else called library code", () => {
  assert.equal(libraryOf("/usr/include/c++/13/bits/stl_algobase.h"), "C++ standard library");
  assert.equal(libraryOf("/usr/lib/llvm-18/include/c++/v1/algorithm"), "C++ standard library");
  assert.equal(libraryOf("/opt/intel/oneapi/dpl/2022.8/include/oneapi/dpl/pstl/algorithm_impl.h"), "oneDPL");
  assert.equal(libraryOf("opencl-c-base.h"), "OpenCL C");
  // A toolchain or system header of no library this knows by name.
  assert.equal(libraryOf("/usr/include/x86_64-linux-gnu/bits/mathcalls.h"), LIBRARY_CODE);
  assert.equal(libraryOf("/opt/intel/oneapi/compiler/2026.0/opt/compiler/include/omp.h"), LIBRARY_CODE);
});
