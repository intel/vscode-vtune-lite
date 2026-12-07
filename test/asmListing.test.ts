/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the assembly view's model. The fixture is `asm/0.6338.120.asm` of a
// `vtune-lite --stall-sampling --result-dir` capture of the gemm_stall_sampling test on a BMG
// box (2026-11-03, profiler 2.4.1 @ 8d737c4a), trimmed to a few instructions, with the
// source table of the `-g` build of the same kernel.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { buildAsmListing, initialSourceFile, isLinkedKernel, linkedFunction, MAX_ASM_ROWS, viewStateOf } from "../src/asmListing";
import { parseKernelAsm } from "../src/kernelAsm";

const ASM = `// Kernel: GEMM
// Mangled name: GEMM
// Device #0, pid 6338, kernel id 120
// ISA: 880 bytes of code in section .text.GEMM

// Assembly
// itrs: 2
// live-in:
//   ?=>#1 {r0[0-3]}
L0:
/*   #0 [0000]  */ (W)     mov (16|M0)              r127.0<1>:ud  0x0:ud
/*   #1 [0010]  */ (W)     and (1|M0)               r127.2<1>:ud  r0.0<0;1,0>:ud    0xFFFFFFC0:ud
/*   #3 [0030]  */ (W)     add (1|M0)               r127.2<1>:ud  r127.2<0;1,0>:ud  0x20:ud              {I@2} //  #1{r127[8-11]}
/*   #7 [0070]  */ (W)     send.ugm (1|M0)          r1       r127  null:0  0xFF000000            0x6229E500           {A@1,$0} //  #3{r127[0-3]}; wr:1+0, rd:2; load.ugm.d32x32t.a32.ca.cc.bti[255]
L368:
/*  #25 [0170]  */         mov (32|M0)              r14.0<1>:ud   0x0:ud

// Source locations, by offset in the kernel:
// 0-30 gemm_single.cl:12
// 30-80 gemm_single.cl:14:11
// 170-180 gemm_helper.h:3:5 [not a statement]

// Defs, by offset in the kernel:
// 30 #3 <- 10 #1{r127[8-11]}
// 70 #7 <- 30 #3{r127[0-3]}
`;

function parsed() {
  const asm = parseKernelAsm(ASM);
  assert.ok(asm);
  return asm;
}

test("buildAsmListing carries identity, every instruction, its tokens and its producers", () => {
  const listing = buildAsmListing(parsed());
  assert.equal(listing.kernel, "GEMM");
  assert.deepEqual([listing.device, listing.pid, listing.kernelId], [0, 6338, 120]);
  assert.equal(listing.instructionCount, 5);
  assert.equal(listing.truncated, false);
  assert.deepEqual(listing.rows.map((r) => r.id), [0, 1, 3, 7, 25]);
  assert.deepEqual(listing.rows.map((r) => r.offset), ["0x00000000", "0x00000010", "0x00000030", "0x00000070", "0x00000170"]);
  // Tokens round-trip to the text, and name the registers the page lights up on hover.
  for (const row of listing.rows) {
    assert.equal(row.tokens.map((t) => t.text).join(""), parsed().instructions.find((i) => i.id === row.id)?.text);
  }
  assert.deepEqual(listing.rows[2].tokens.filter((t) => t.reg).map((t) => t.reg), ["r127", "r127"]);
  assert.deepEqual(listing.rows[3].dependsOn, ["0x00000030"]);
  assert.deepEqual(listing.rows[2].dependsOn, ["0x00000010"]);
  assert.deepEqual(listing.rows[0].dependsOn, []);
  // Labels sit on the row they open.
  assert.deepEqual(listing.rows.map((r) => r.label), ["L0", undefined, undefined, undefined, "L368"]);
});

test("buildAsmListing parses each row's source and lists the files in order of first use", () => {
  const listing = buildAsmListing(parsed());
  assert.equal(listing.hasSource, true);
  assert.deepEqual(listing.files, ["gemm_single.cl", "gemm_helper.h"]);
  // Both are the application's own, so neither is tagged as a library's.
  assert.deepEqual(listing.libraries, {});
  assert.equal(listing.initialFile, "gemm_single.cl");
  assert.deepEqual(listing.rows[0].source, { file: "gemm_single.cl", line: 12, column: undefined });
  assert.deepEqual(listing.rows[2].source, { file: "gemm_single.cl", line: 14, column: 11 });
  // The "[not a statement]" marker is gone and the location kept.
  assert.deepEqual(listing.rows[4].source, { file: "gemm_helper.h", line: 3, column: 5 });
});

test("buildAsmListing without a source table reports no source and no files", () => {
  const asm = parseKernelAsm(ASM.replace(/\/\/ Source locations[\s\S]*?\n\n/, "// Source locations, by offset in the kernel:\n// None\n\n"));
  assert.ok(asm);
  const listing = buildAsmListing(asm);
  assert.equal(listing.hasSource, false);
  assert.deepEqual(listing.files, []);
  assert.ok(listing.rows.every((r) => r.source === undefined));
});

test("buildAsmListing caps the rows and says so, keeping the total", () => {
  const listing = buildAsmListing(parsed(), 2);
  assert.equal(listing.truncated, true);
  assert.equal(listing.rows.length, 2);
  assert.equal(listing.instructionCount, 5);
  // The default cap is the stall report's.
  assert.equal(MAX_ASM_ROWS, 5000);
});

test("the source pane opens on the application's own file, not on a library header", () => {
  // The paths of a SYCL kernel's source table (dpc_gemm on BMG, 2026-11-17). There the entry
  // maps to main.cc; a kernel whose first instructions map to a SYCL header would name it first.
  const sycl = "/opt/intel/oneapi/compiler/2026.0/bin/compiler/../../include/sycl/";
  const helper = sycl + "detail/kernel_launch_helper.hpp";
  const vars = sycl + "__spirv/spirv_vars.hpp";
  const libraries = { [helper]: "SYCL", [vars]: "SYCL" };
  assert.equal(initialSourceFile([helper, vars, "main.cc"], libraries), "main.cc");
  assert.equal(initialSourceFile(["main.cc", vars, helper], libraries), "main.cc");
  // Nothing of the application's own: the first file named, rather than no pane at all.
  assert.equal(initialSourceFile([helper, vars], libraries), helper);
  assert.equal(initialSourceFile([], {}), undefined);
});

// Shared functions: `asm/0.10407.121.asm` and `asm/0.10407.120.asm` of the scenario-5
// capture in test/kernelAsm.test.ts (BMG, 2026-11-23, profiler 2.4.1 @ 2ee45ac), trimmed.
const CALLER = `// Kernel: GEMM_Shared1
// Mangled name: GEMM_Shared1
// Device #0, pid 10407, kernel id 121
// ISA: 1152 bytes of code in section .text.GEMM_Shared1

// Calls shared functions (Intel_Symbol_Table_Void_Program, kernel id 120):
//   gemm_shared_dot [0x90-0x300)

// Assembly
L0:
/*   #0 [0000]  */ (W)     mov (16|M0)              r127.0<1>:ud  0x0:ud
/*   #1 [0010]  */ (W)     and (1|M0)               r127.2<1>:ud  r0.0<0;1,0>:ud    0xFFFFFFC0:ud

// Source locations, by offset in the kernel:
// 0-20 gemm_shared.cl:57

// Defs, by offset in the kernel:
// 0 #0

// Shared function gemm_shared_dot [0x90-0x300), offsets in Intel_Symbol_Table_Void_Program:
0x00000090  (W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}  // gemm_shared.cl:30:3
0x000000a0  (W) add (1|M0) r126.0<1>:ud r127.2<0;1,0>:ud 0x10000:ud  // gemm_shared.cl:30:3
0x000002f0  ret (16|M0) r127.0 {A@1}  // gemm_shared.cl:39
`;

const HOST = `// Kernel: Intel_Symbol_Table_Void_Program
// Mangled name: Intel_Symbol_Table_Void_Program
// Device #0, pid 10407, kernel id 120
// ISA: 2048 bytes of code in section .text.Intel_Symbol_Table_Void_Program

// Shared functions, by offset (callers among the sampled kernels):
//   gemm_shared_dot [0x90-0x300) called by: GEMM_Shared1 (kernel id 121), GEMM_Shared2 (kernel id 122), GEMM_Shared3 (kernel id 123)
//   gemm_shared_unused [0x6f0-0x800) called by: no sampled kernel

// Assembly
L0:
/*  #10 [0090]  */ (W)     shr (1|M0)               a0.2<1>:ud    r126.7<0;1,0>:ud  0x4:ud              {F@1}
`;

function parsedFrom(text: string) {
  const asm = parseKernelAsm(text);
  assert.ok(asm);
  return asm;
}

test("buildAsmListing puts the shared functions a kernel calls after its own rows", () => {
  const listing = buildAsmListing(parsedFrom(CALLER));
  assert.equal(listing.sharedHost, false);
  assert.deepEqual(listing.rows.map((r) => r.offset), ["0x00000000", "0x00000010"]);
  assert.equal(listing.instructionCount, 2);
  assert.ok(listing.shared);
  assert.deepEqual(listing.shared.host, { kernel: "Intel_Symbol_Table_Void_Program", kernelId: 120 });
  assert.equal(listing.shared.instructionCount, 3);
  const [dot] = listing.shared.functions;
  assert.deepEqual([dot.name, dot.start, dot.end], ["gemm_shared_dot", 0x90, 0x300]);
  assert.deepEqual(dot.rows[0], {
    id: -1,
    offset: "0x00000090",
    tokens: dot.rows[0].tokens,
    source: { file: "gemm_shared.cl", line: 30, column: 3 },
    dependsOn: []
  });
  assert.equal(dot.rows[0].tokens.map((t) => t.text).join(""), "(W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}");
  assert.equal(listing.truncated, false);
});

test("buildAsmListing spends the row cap on the kernel first, then on its shared functions", () => {
  const listing = buildAsmListing(parsedFrom(CALLER), 3);
  assert.equal(listing.rows.length, 2);
  assert.equal(listing.shared?.functions[0].rows.length, 1);
  assert.equal(listing.shared?.instructionCount, 3);
  assert.equal(listing.truncated, true);
});

test("the pseudo-kernel's listing is marked as such and carries its callers", () => {
  const listing = buildAsmListing(parsedFrom(HOST));
  assert.equal(listing.sharedHost, true);
  assert.equal(listing.shared, undefined);
  assert.deepEqual(listing.sharedIndex?.map((f) => f.callers.map((c) => c.kernelId)), [[121, 122, 123], []]);
});

test("isLinkedKernel lets the page open only kernels its listing links to", () => {
  const caller = buildAsmListing(parsedFrom(CALLER));
  const host = buildAsmListing(parsedFrom(HOST));
  assert.ok(isLinkedKernel(caller, 120));
  assert.ok(isLinkedKernel(host, 122));
  for (const id of [121, 999, "120", undefined, null]) {
    assert.ok(!isLinkedKernel(caller, id), String(id));
  }
  // The ordinary kernel links nowhere.
  assert.ok(!isLinkedKernel(buildAsmListing(parsed()), 120));
});

test("linkedFunction passes on only a shared function the listing knows", () => {
  const caller = buildAsmListing(parsedFrom(CALLER));
  const host = buildAsmListing(parsedFrom(HOST));
  // A caller knows the functions it calls; the pseudo-kernel, every function of its index.
  assert.equal(linkedFunction(caller, "gemm_shared_dot"), "gemm_shared_dot");
  assert.equal(linkedFunction(host, "gemm_shared_unused"), "gemm_shared_unused");
  for (const fn of ["gemm_shared_unused", "GEMM_Shared1", "", 7, undefined]) {
    assert.equal(linkedFunction(caller, fn), undefined, String(fn));
  }
  assert.equal(linkedFunction(buildAsmListing(parsed()), "gemm_shared_dot"), undefined);
});

test("viewStateOf keeps only a row key, a listed file and finite scroll positions", () => {
  const caller = buildAsmListing(parsedFrom(CALLER));
  const file = caller.files[0];
  assert.deepEqual(viewStateOf(caller, { row: "s0|0x00000090", file, listingTop: 120, sourceTop: 40 }), {
    row: "s0|0x00000090",
    file,
    listingTop: 120,
    sourceTop: 40
  });
  assert.deepEqual(viewStateOf(caller, { row: "|0x10" }), { row: "|0x10", listingTop: 0, sourceTop: 0 });
  // Anything else the page could post is dropped field by field, the positions to the top.
  assert.deepEqual(
    viewStateOf(caller, { row: "x|<b>", file: "/etc/passwd", listingTop: Infinity, sourceTop: "9" }),
    { listingTop: 0, sourceTop: 0 }
  );
  for (const bad of [undefined, null, "state", 3]) {
    assert.equal(viewStateOf(caller, bad), undefined, String(bad));
  }
});
