/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The binaries come from `kernelBin.ts`, whose layout is transcribed from a real capture's
// `asm/0.15255.120.bin` (see there). The names are that capture's: a SYCL GEMM built under
// `local_build/dpc_gemm` with oneAPI 2025.2, whose `.asm` source table reads `main.cc:54` and
// `/opt/.../bin/compiler/../../include/sycl/__spirv/spirv_vars.hpp:99:10`.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { binPathOf, debugPathOf, loadKernelDebugInfo, readDebugInfo } from "../src/kernelDebugInfo";
import { kernelBin, BinUnit } from "./kernelBin";

const SYCL = "/opt/intel/oneapi/compiler/2025.2/bin/compiler/../../include/sycl";
const gemm: BinUnit = {
  name: "main.cc",
  compDir: "/home/u/dpc_gemm",
  includeDirs: [SYCL, `${SYCL}/__spirv`],
  files: [
    { name: "main.cc", dir: 0 },
    { name: "handler.hpp", dir: 1 },
    { name: "spirv_vars.hpp", dir: 2 }
  ]
};

test("the DWARF names each file's full path, through the relocations the capture leaves", () => {
  for (const version of [4, 5] as const) {
    const info = readDebugInfo(kernelBin({ units: [gemm], version }));
    assert.deepEqual(info?.files, [
      { spelled: "main.cc", path: "/home/u/dpc_gemm/main.cc" },
      {
        spelled: `${SYCL}/handler.hpp`,
        path: "/opt/intel/oneapi/compiler/2025.2/include/sycl/handler.hpp"
      },
      {
        spelled: `${SYCL}/__spirv/spirv_vars.hpp`,
        path: "/opt/intel/oneapi/compiler/2025.2/include/sycl/__spirv/spirv_vars.hpp"
      }
    ], `DWARF ${version}`);
  }
});

test("a name the .asm spells is found by spelling, full path or a unique tail", () => {
  const info = readDebugInfo(kernelBin({ units: [gemm] }));
  assert.ok(info);
  assert.equal(debugPathOf(info, "main.cc"), "/home/u/dpc_gemm/main.cc");
  assert.equal(
    debugPathOf(info, `${SYCL}/__spirv/spirv_vars.hpp`),
    "/opt/intel/oneapi/compiler/2025.2/include/sycl/__spirv/spirv_vars.hpp"
  );
  assert.equal(debugPathOf(info, "sycl/handler.hpp"), "/opt/intel/oneapi/compiler/2025.2/include/sycl/handler.hpp");
  assert.equal(debugPathOf(info, "kernel.cl"), undefined);
});

test("several compile units: each joins against its own comp_dir, and an ambiguous tail is none", () => {
  // One module's binary holds a unit per source file; two `util.h` in different directories is
  // the case the lookup exists for, so a bare tail matching both must not pick one.
  const info = readDebugInfo(kernelBin({
    units: [
      { name: "a.cl", compDir: "/w/a", files: [{ name: "a.cl", dir: 0 }, { name: "inc/util.h", dir: 0 }] },
      { name: "b.cl", compDir: "/w/b", files: [{ name: "b.cl", dir: 0 }, { name: "inc/util.h", dir: 0 }] }
    ]
  }));
  assert.ok(info);
  assert.equal(debugPathOf(info, "b.cl"), "/w/b/b.cl");
  assert.equal(debugPathOf(info, "util.h"), undefined);
  assert.equal(debugPathOf(info, "inc/util.h"), undefined);
  assert.equal(debugPathOf(info, "/w/a/inc/util.h"), "/w/a/inc/util.h");
});

test("a capture made on Windows keeps its drive-letter paths", () => {
  const info = readDebugInfo(kernelBin({
    units: [{ name: "k.cl", compDir: "C:\\src\\proj", includeDirs: ["..\\inc"], files: [
      { name: "k.cl", dir: 0 },
      { name: "u.h", dir: 1 }
    ] }]
  }));
  assert.ok(info);
  assert.equal(debugPathOf(info, "k.cl"), "C:\\src\\proj\\k.cl");
  assert.equal(debugPathOf(info, "..\\inc/u.h"), "C:\\src\\inc\\u.h");
});

test("a kernel built without -g has no files; something that is not an ELF has no info at all", () => {
  assert.deepEqual(readDebugInfo(kernelBin({ units: [] })), { files: [], incomplete: false });
  assert.equal(readDebugInfo(Buffer.from("not an elf at all, just some bytes padding it out to length")), undefined);
  // Cut short anywhere, it degrades to no files rather than throwing.
  const whole = kernelBin({ units: [gemm] });
  for (let n = 0; n < whole.length; n += 7) {
    const info = readDebugInfo(whole.subarray(0, n));
    assert.ok(info === undefined || Array.isArray(info.files));
  }
});

test("loadKernelDebugInfo tells a missing .bin from one without debug info", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-kdi-"));
  try {
    const asm = path.join(dir, "0.100.7.asm");
    assert.equal(binPathOf(asm), path.join(dir, "0.100.7.bin"));
    assert.deepEqual(await loadKernelDebugInfo(asm), { state: "missing" });

    fs.writeFileSync(binPathOf(asm), kernelBin({ units: [] }));
    assert.equal((await loadKernelDebugInfo(asm)).state, "none");

    // Rewritten in place, as a re-run into the same folder would: the cache must not hold on.
    fs.writeFileSync(binPathOf(asm), kernelBin({ units: [gemm] }));
    fs.utimesSync(binPathOf(asm), new Date(), new Date(Date.now() + 5000));
    const load = await loadKernelDebugInfo(asm);
    assert.equal(load.state, "ok");
    assert.equal(load.state === "ok" && debugPathOf(load.info, "main.cc"), "/home/u/dpc_gemm/main.cc");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const gemmFiles = [
  "/home/u/dpc_gemm/main.cc",
  "/opt/intel/oneapi/compiler/2025.2/include/sycl/handler.hpp",
  "/opt/intel/oneapi/compiler/2025.2/include/sycl/__spirv/spirv_vars.hpp"
];

test("compressed debug sections still take their relocations, against the inflated bytes", () => {
  // The relocations hold the real abbrev_offset and stmt_list; without them the unit reads the
  // decoy abbrev table and line table 0, and the kernel would look built without -g.
  const info = readDebugInfo(kernelBin({ units: [gemm], compress: true }));
  assert.deepEqual(info?.files.map((f) => f.path), gemmFiles);
});

test("a unit with a form no DWARF defines is skipped, not every unit after it", () => {
  const info = readDebugInfo(kernelBin({
    units: [{ name: "odd.cl", files: [], unsupportedForm: true }, gemm]
  }));
  assert.deepEqual(info?.files.map((f) => f.path), gemmFiles);
  assert.equal(info?.incomplete, true);
});

test("a unit of length 0 is skipped, not every unit after it", () => {
  const info = readDebugInfo(kernelBin({ units: [{ name: "", files: [], empty: true }, gemm] }));
  assert.deepEqual(info?.files.map((f) => f.path), gemmFiles);
});

test("a .bin that cannot be read is unreadable, not built without -g", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-kdi-"));
  try {
    // Debug sections whose only unit does not parse: nothing says -g was missing.
    const odd = path.join(dir, "0.100.7.asm");
    fs.writeFileSync(binPathOf(odd), kernelBin({ units: [{ name: "odd.cl", files: [], unsupportedForm: true }] }));
    assert.equal((await loadKernelDebugInfo(odd)).state, "unreadable");
    const junk = path.join(dir, "0.100.8.asm");
    fs.writeFileSync(binPathOf(junk), "not an elf at all, just some bytes padding it out to length");
    assert.equal((await loadKernelDebugInfo(junk)).state, "unreadable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a .bin whose read failed is read again next time, not cached as unreadable", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root reads a mode-000 file");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-kdi-"));
  try {
    const asm = path.join(dir, "0.100.9.asm");
    fs.writeFileSync(binPathOf(asm), kernelBin({ units: [gemm] }));
    // chmod leaves mtime and size alone, so the cache key is the same before and after.
    fs.chmodSync(binPathOf(asm), 0o000);
    assert.equal((await loadKernelDebugInfo(asm)).state, "unreadable");
    fs.chmodSync(binPathOf(asm), 0o644);
    assert.equal((await loadKernelDebugInfo(asm)).state, "ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A DWARF 5 line table header up to its directory list, which `entries` gives verbatim. */
function v5Line(entries: number[]): number[] {
  const body = [1, 1, 1, 0xfb, 14, 1, ...entries];
  const afterLength = [5, 0, 8, 0, ...[body.length, 0, 0, 0], ...body];
  return [afterLength.length, 0, 0, 0, ...afterLength];
}

test("DWARF 5 entry lists that consume no input are rejected, not allocated", () => {
  // No entry format and a count of 2^40: nothing bounds the loop but the count.
  const noFormat = v5Line([0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x20]);
  // One format whose only form (flag_present) has no bytes: the count fits, the entries do not.
  const zeroWidth = v5Line([1, 1, 0x19, 4]);
  const started = Date.now();
  const info = readDebugInfo(kernelBin({
    units: [
      { name: "a.cl", files: [], rawLine: noFormat },
      { name: "b.cl", files: [], rawLine: zeroWidth },
      gemm
    ]
  }));
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(info?.files.map((f) => f.path), gemmFiles);
});

test("hard-linked .bin files are parsed once, each load naming its own path", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-kdi-"));
  try {
    const first = path.join(dir, "0.100.7.asm");
    const second = path.join(dir, "0.100.8.asm");
    fs.writeFileSync(binPathOf(first), kernelBin({ units: [gemm] }));
    fs.linkSync(binPathOf(first), binPathOf(second));
    const reads = t.mock.method(fs.promises, "readFile");
    const a = await loadKernelDebugInfo(first);
    const b = await loadKernelDebugInfo(second);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(a.state === "ok" && a.binPath, binPathOf(first));
    assert.equal(b.state === "ok" && b.binPath, binPathOf(second));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
