/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the "which .asm does this request mean" rules. File names and header lines
// follow `asm/0.6338.120.asm` of a `vtune-lite --stall-sampling --result-dir` capture of the
// gemm_stall_sampling test on a BMG box (2026-11-03, profiler 2.4.1 @ 8d737c4a).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  AsmEntry,
  AsmEntryCache,
  HEADER_LINES,
  asmEntriesFromNames,
  asmRequestForInstance,
  describeAsmEntry,
  hasAsmFile,
  isExactRequest,
  parseAsmFileName,
  parseAsmHeader,
  resolveAsm
} from "../src/asmResolve";

const HEADER =
  "// Kernel: GEMM\n// Mangled name: GEMM\n// Device #0, pid 6338, kernel id 120\n" +
  "// ISA: 880 bytes of code in section .text.GEMM\n\n// Assembly\nL0:\n/*   #0 [0000]  */ nop\n";

const entries: AsmEntry[] = [
  { path: "/r/vtune-lite.1/asm/0.41.120.asm", device: 0, pid: 41, kernelId: 120, kernel: "GEMM" },
  { path: "/r/vtune-lite.1/asm/1.41.120.asm", device: 1, pid: 41, kernelId: 120, kernel: "GEMM" },
  { path: "/r/vtune-lite.1/asm/0.42.120.asm", device: 0, pid: 42, kernelId: 120, kernel: "GEMM" },
  { path: "/r/vtune-lite.1/asm/0.41.121.asm", device: 0, pid: 41, kernelId: 121, kernel: "REDUCE" },
  // Header never read: a listing the walk found but nobody opened yet.
  { path: "/r/vtune-lite.1/asm/0.41.122.asm", device: 0, pid: 41, kernelId: 122 }
];

test("parseAsmFileName reads the triple vtune-lite names a listing by", () => {
  assert.deepEqual(parseAsmFileName("/r/vtune-lite.6330/asm/0.6338.120.asm"), {
    path: "/r/vtune-lite.6330/asm/0.6338.120.asm",
    device: 0,
    pid: 6338,
    kernelId: 120
  });
  assert.deepEqual(parseAsmFileName("C:\\r\\asm\\1.2.3.asm")?.kernelId, 3);
  for (const bad of ["gemm.asm", "0.6338.asm", "0.6338.120.txt", "a.b.c.asm", "0.6338.120.asm.bak"]) {
    assert.equal(parseAsmFileName(bad), undefined, bad);
  }
});

test("parseAsmHeader takes the name and identity from the first lines only", () => {
  assert.deepEqual(parseAsmHeader(HEADER), { kernel: "GEMM", device: 0, pid: 6338, kernelId: 120 });
  // Handing over just the header lines is the same reading: that is what the caller does.
  const head = HEADER.split("\n").slice(0, HEADER_LINES).join("\n");
  assert.deepEqual(parseAsmHeader(head), parseAsmHeader(HEADER));
  // A kernel line past the header is some other comment, not the identity.
  assert.deepEqual(parseAsmHeader("// x\n// y\n// z\n// w\n// Kernel: LATE\n"), {});
  assert.deepEqual(parseAsmHeader(""), {});
});

test("resolveAsm with a full triple is exact", () => {
  assert.deepEqual(resolveAsm(entries, { pid: 41, kernelId: 120, device: 1 }), [entries[1]]);
  // Without the device, every device's copy of that kernel.
  assert.deepEqual(resolveAsm(entries, { pid: 41, kernelId: 120 }), [entries[0], entries[1]]);
  // A name alongside the triple is ignored: the triple is the identity.
  assert.deepEqual(resolveAsm(entries, { kernel: "WRONG", pid: 41, kernelId: 121 }), [entries[3]]);
  assert.deepEqual(resolveAsm(entries, { pid: 99, kernelId: 120 }), []);
});

test("resolveAsm with a name narrows but never invents one answer out of several", () => {
  // The trace decorates the name; the header does not.
  const decorated = "GEMM[SIMD32 {65536; 1; 1} {256; 1; 1}]";
  assert.deepEqual(resolveAsm(entries, { kernel: decorated }), [entries[0], entries[1], entries[2]]);
  assert.deepEqual(resolveAsm(entries, { kernel: "GEMM", device: 1 }), [entries[1]]);
  // Two processes defined GEMM on device 0: both come back, and the caller asks.
  assert.deepEqual(resolveAsm(entries, { kernel: "GEMM", device: 0 }), [entries[0], entries[2]]);
  // An entry whose header was never read cannot match by name.
  assert.deepEqual(resolveAsm(entries, { kernel: "MYSTERY" }), []);
  assert.deepEqual(resolveAsm(entries, {}), [], "nothing asked for, nothing answered");
});

test("describeAsmEntry names the triple for a pick list", () => {
  assert.equal(describeAsmEntry(entries[2]), "device 0, pid 42, kernel id 120");
});

test("asmRequestForInstance uses the link's ids only for the link's own instance", () => {
  // The link of a kernel slice: http://localhost:8000/<host>/0/41/120/7. In a
  // `-q --capture-assembly` capture of dpc_gemm (BMG, 2026-11-17, vtune-lite @ 5843f49)
  // a kernel launch's link carries the kernel id its `asm/0.<pid>.120.asm` is named by.
  const link = { instance: 7, device: 0, pid: 41, kernelId: 120 };
  const shown = { globalInstanceId: 7, kernel: "GEMM[SIMD32 {8; 8; 1} {4; 4; 1}]", device: 0 };
  const exact = asmRequestForInstance(link, shown);
  assert.deepEqual(exact, { kernel: shown.kernel, device: 0, pid: 41, kernelId: 120 });
  assert.deepEqual(resolveAsm(entries, exact), [entries[0]], "the triple opens one file, never a pick");
  // Another instance picked on the page may be another kernel of that name: back to the name.
  const other = asmRequestForInstance(link, { ...shown, globalInstanceId: 9 });
  assert.deepEqual(other, { kernel: shown.kernel, device: 0 });
  assert.deepEqual(resolveAsm(entries, other), [entries[0], entries[2]]);
  // A chart opened from the tree has no link at all, and a link without ids is no better.
  assert.deepEqual(asmRequestForInstance(undefined, shown), { kernel: shown.kernel, device: 0 });
  assert.deepEqual(asmRequestForInstance({ instance: 7, device: 0 }, shown), { kernel: shown.kernel, device: 0 });
  // A device command has no kernel behind it, so nothing in asm/ answers to it: not by its
  // name, and not by its link, whose kernel id (10 in that capture) names no listing.
  const copy = { globalInstanceId: 3, kernel: "zeCommandListAppendMemoryCopy(M2D)[4194304]", device: 0 };
  assert.deepEqual(resolveAsm(entries, asmRequestForInstance(undefined, copy)), []);
  assert.deepEqual(resolveAsm(entries, asmRequestForInstance({ instance: 3, device: 0, pid: 41, kernelId: 10 }, copy)), []);
});

test("a request with pid and kernel id is answered by the file names alone", () => {
  const files = entries.map((e) => e.path).concat("/r/vtune-lite.1/asm/notes.asm");
  const named = asmEntriesFromNames(files);
  // No kernel name anywhere, since no file was read, and the stray file is not a listing.
  assert.equal(named.length, entries.length);
  assert.ok(named.every((e) => e.kernel === undefined));
  assert.equal(isExactRequest({ pid: 41, kernelId: 120 }), true);
  assert.equal(isExactRequest({ kernel: "GEMM", device: 0 }), false);
  assert.equal(isExactRequest({ kernel: "GEMM", pid: 41 }), false);
  assert.deepEqual(
    resolveAsm(named, { kernel: "GEMM", device: 0, pid: 41, kernelId: 120 }).map((e) => e.path),
    [entries[0].path]
  );
});

test("hasAsmFile is about the file, whatever a report merged from it", () => {
  const files = entries.map((e) => e.path);
  assert.equal(hasAsmFile(files, 0, 41, 120), true);
  assert.equal(hasAsmFile(files, 1, 41, 120), true);
  // Sampled, but vtune-lite wrote no listing for that device, pid or kernel.
  assert.equal(hasAsmFile(files, 1, 42, 120), false);
  assert.equal(hasAsmFile(files, 0, 41, 999), false);
  assert.equal(hasAsmFile([], 0, 41, 120), false);
});

test("AsmEntryCache reads a run's headers once, and again when its files change", async () => {
  const cache = new AsmEntryCache(2);
  let loads = 0;
  const load = async (files: readonly string[]): Promise<AsmEntry[]> => {
    loads++;
    return asmEntriesFromNames(files);
  };
  const files = entries.map((e) => e.path);
  const first = await cache.get("/r", files, load);
  assert.equal(await cache.get("/r", files, load), first, "the same list: the same answer, no read");
  assert.equal(loads, 1);
  // A rescan found another listing: the run is read again.
  await cache.get("/r", files.concat("/r/vtune-lite.1/asm/0.41.123.asm"), load);
  assert.equal(loads, 2);
  // A rank of the same folder is its own run.
  await cache.get("/r#rank_1", files, load);
  assert.equal(loads, 3);
  // Two runs fit; a third pushes out the one asked longest ago.
  await cache.get("/other", files, load);
  await cache.get("/r#rank_1", files, load);
  assert.equal(loads, 4);
  await cache.get("/r", files.concat("/r/vtune-lite.1/asm/0.41.123.asm"), load);
  assert.equal(loads, 5);
});

test("AsmEntryCache does not keep a load that failed", async () => {
  const cache = new AsmEntryCache();
  let loads = 0;
  const failing = async (): Promise<AsmEntry[]> => {
    loads++;
    throw new Error("share went away");
  };
  await assert.rejects(cache.get("/r", ["/r/asm/0.1.2.asm"], failing));
  await assert.rejects(cache.get("/r", ["/r/asm/0.1.2.asm"], failing));
  assert.equal(loads, 2);
});
