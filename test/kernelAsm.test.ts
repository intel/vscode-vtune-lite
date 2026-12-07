/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the `.asm` reader and the merge that builds the report's listing. The
// fixture below is trimmed from `asm/0.11598.120.asm` of a real `vtune-lite --stall-sampling`
// capture of the gemm_stall_sampling test (scenario 1) on a BMG box, profiler 2.4.0 @
// 15f3b1d7, so the header, the `/* #id [PC] */` prefixes, the producer comments, the labels
// and the source-range table are the ones vtune-lite writes.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { SHARED_HOST_KERNEL, buildListing, isSharedHost, parseKernelAsm, sharedFunctionEvents } from "../src/kernelAsm";
import { StallRow, parseStallCsv } from "../src/stallCsv";

const ASM = `// Kernel: GEMM
// Mangled name: GEMM
// Device #0, pid 11598, kernel id 120
// ISA: 1024 bytes of section .text.GEMM

// itrs: 2
// live-in:
//   ?=>#1 {r0[0-3]}
//   ?=>#6 {r1[0-31]}
L0:
/*   #0 [0000]  */ (W)     mov (16|M0)              r127.0<1>:ud  0x0:ud                             
/*   #1 [0010]  */ (W)     and (1|M0)               r127.2<1>:ud  r0.0<0;1,0>:ud    0xFFFFFFC0:ud             
/*   #3 [0030]  */ (W)     add (1|M0)               r127.2<1>:ud  r127.2<0;1,0>:ud  0x20:ud              {I@2} //  #1{r127[8-11]}
/*   #5 [0050]  */ (W)     mad (1|M0)               r127.0<1>:ud  r127.2<0;0>:ud    r127.0<0;0>:uw    0x80:uw              {I@1} //  #3{r127[8-11]}, #1{r127[0-1]}
/*   #7 [0070]  */ (W)     send.ugm (1|M0)          r1       r127  null:0  0xFF000000            0x6229E500           {A@1,$0} //  #5{r127[0-3]}; wr:1+0, rd:2; load.ugm.d32x32t.a32.ca.cc.bti[255]
L368:
/*  #25 [0170]  */         mov (32|M0)              r14.0<1>:ud   0x0:ud                             
/*  #26 [0180]  */ (W)     jmpi                                 L688                                
L400:
/*  #61 [0320]  */ (W)     send.gtwy (1|M0)         null     r127  null:0  0x0            0x02000010           {EOT,I@1,$5} //  #60{r127}; wr:1+0, rd:0; end of thread
L816:

// Source locations, by offset into the kernel:
// 0-d0 gemm_single.cl:12
// 130-158 gemm_single.cl:NA
// 160-1a8 gemm_single.cl:16:3 [not a statement]

// Defs, by offset into the kernel:
// 30 #3 <- 10 #1{r127[8-11]}
// 50 #5 <- 30 #3{r127[8-11]}, 10 #1{r127[0-1]}
`;

/**
 * A loop: the `add` at 0x20 reads a value the `mad` at 0x30 writes on the previous iteration,
 * so one of its producers sits LATER in the kernel than it does.
 */
const LOOP_ASM = `// Kernel: LOOP
// Mangled name: LOOP
// Device #0, pid 1, kernel id 2
// ISA: 80 bytes of section .text.LOOP

/*   #0 [0000]  */ (W)     mov (16|M0)              r10.0<1>:f    0x0:f
L32:
/*   #1 [0020]  */         add (16|M0)              r11.0<1>:f    r10.0<1;1,0>:f    r12.0<1;1,0>:f   //  #0{r10}, #2{r12}
/*   #2 [0030]  */         mad (16|M0)              r12.0<1>:f    r11.0<1;1,0>:f    r13.0<0>:f       //  #1{r11}
/*   #3 [0040]  */ (W)     jmpi                                 L32                                 //  #99{f0[0]}

// Source locations, by offset into the kernel:
// 20-30 loop.cl:7:5
// 30-40 loop.cl:8:5
`;

/** A sampled row as `parseStallCsv` would hand it over. */
function row(offset: string, instruction: string, events: Record<string, number>): StallRow {
  return {
    kernel: "GEMM",
    pid: 11598,
    kernelId: 120,
    source: "gemm_single.cl:12",
    instruction,
    offset,
    events,
    dependsOn: []
  };
}

test("parseKernelAsm reads the header, the instructions and their producers", () => {
  const asm = parseKernelAsm(ASM);
  assert.ok(asm);
  assert.equal(asm.kernel, "GEMM");
  assert.equal(asm.device, 0);
  assert.equal(asm.pid, 11598);
  assert.equal(asm.kernelId, 120);
  assert.equal(asm.instructions.length, 8);

  const first = asm.instructions[0];
  assert.equal(first.id, 0);
  // The PC is re-spelled the CSV's way: `0x`, eight digits, lower case.
  assert.equal(first.offset, "0x00000000");
  // IGA's column padding collapses to single spaces, which is how the CSV prints it.
  assert.equal(first.text, "(W) mov (16|M0) r127.0<1>:ud 0x0:ud");
  assert.equal(first.source, "gemm_single.cl:12");
  assert.equal(first.label, "L0");
  assert.deepEqual(first.dependsOn, []);

  // Producer ids resolve to offsets, in the order the comment lists them.
  const mad = asm.instructions[3];
  assert.equal(mad.text, "(W) mad (1|M0) r127.0<1>:ud r127.2<0;0>:ud r127.0<0;0>:uw 0x80:uw {I@1}");
  assert.deepEqual(mad.dependsOn, ["0x00000030", "0x00000010"]);

  // A send's descriptor follows the producers after a `;`, and is not part of the text.
  const send = asm.instructions[4];
  assert.equal(send.text, "(W) send.ugm (1|M0) r1 r127 null:0 0xFF000000 0x6229E500 {A@1,$0}");
  assert.deepEqual(send.dependsOn, ["0x00000050"]);

  // A label describes the instruction below it, and only that one.
  assert.equal(asm.instructions[5].label, "L368");
  assert.equal(asm.instructions[6].label, undefined);
  assert.equal(asm.instructions[7].label, "L400");
  // A jump's operand keeps its place after the padding goes.
  assert.equal(asm.instructions[6].text, "(W) jmpi L688");
});

test("parseKernelAsm attributes source from the range table", () => {
  const asm = parseKernelAsm(ASM);
  assert.ok(asm);
  const source = new Map(asm.instructions.map((i) => [i.offset, i.source]));
  // Half-open ranges: 0x70 is inside 0-d0, 0x320 is in no range at all.
  assert.equal(source.get("0x00000070"), "gemm_single.cl:12");
  assert.equal(source.get("0x00000320"), undefined);
  // `[not a statement]` is a DWARF flag, not part of the location.
  assert.equal(source.get("0x00000170"), "gemm_single.cl:16:3");
  assert.equal(source.get("0x00000180"), "gemm_single.cl:16:3");
  // `<file>:NA` is the table's "no line", spelled as the CSV spells it; the writer can still
  // append a column after it.
  const more = parseKernelAsm(ASM.replace("/*  #25 [0170]  */", "/*  #25 [0140]  */"));
  assert.ok(more);
  assert.equal(more.instructions[5].source, "NA");
  const withColumn = parseKernelAsm(
    ASM.replace("/*  #25 [0170]  */", "/*  #25 [0140]  */").replace("130-158 gemm_single.cl:NA", "130-158 gemm_single.cl:NA:11")
  );
  assert.equal(withColumn?.instructions[5].source, "NA");
});

test("parseKernelAsm rejects text that is not one of these files", () => {
  assert.equal(parseKernelAsm(""), undefined);
  assert.equal(parseKernelAsm("Kernel,PID,Kernel ID\n\"GEMM\",1,2\n"), undefined);
  // A header with no instructions is not a listing to show.
  assert.equal(parseKernelAsm("// Kernel: GEMM\n// Device #0, pid 1, kernel id 2\n"), undefined);
  // IGA refused the platform: vtune-lite says so in place of the listing.
  assert.equal(
    parseKernelAsm("// Kernel: GEMM\n// Device #0, pid 1, kernel id 2\n\n// No disassembly\n"),
    undefined
  );
  // The same refusal as `WriteOutKernelAssembly` writes it today: an `// Assembly` header
  // whose body is `// None` (seen in a BMG capture of 2026-11-03, profiler 2.4.1 @ 8d737c4a).
  assert.equal(
    parseKernelAsm(
      "// Kernel: GEMM\n// Mangled name: GEMM\n// Device #0, pid 1, kernel id 2\n" +
        "// ISA: 880 bytes of code in section .text.GEMM\n\n// Assembly\n// None\n\n" +
        "// Source locations, by offset in the kernel:\n// None\n"
    ),
    undefined
  );
  // The old `;`-commented layout is not read any more.
  assert.equal(parseKernelAsm("; Disassembly of kernel: GEMM\n; Instructions: 1\n\n  0x00000000: nop\n"), undefined);
});

test("parseKernelAsm reads a listing with the `// Assembly` header and an empty source table", () => {
  // Built without `-g`: the table is declared and holds `// None`. Every instruction is then
  // without a source, and the empty Defs table after it changes nothing.
  const asm = parseKernelAsm(
    "// Kernel: GEMM\n// Mangled name: GEMM\n// Device #0, pid 1, kernel id 2\n" +
      "// ISA: 32 bytes of code in section .text.GEMM\n\n// Assembly\nL0:\n" +
      "/*   #0 [0000]  */ (W)     mov (16|M0)              r127.0<1>:ud  0x0:ud\n" +
      "/*   #1 [0010]  */ (W)     add (1|M0)               r127.2<1>:ud  r127.0<0;1,0>:ud  0x20:ud {I@1} //  #0{r127[0-3]}\n\n" +
      "// Source locations, by offset in the kernel:\n// None\n\n// Defs, by offset in the kernel:\n// None\n"
  );
  assert.ok(asm);
  assert.equal(asm.instructions.length, 2);
  assert.deepEqual(asm.instructions.map((i) => i.source), [undefined, undefined]);
  assert.deepEqual(asm.instructions[1].dependsOn, ["0x00000000"]);
  assert.equal(asm.instructions[0].label, "L0");
});

test("parseKernelAsm ignores sections and header lines it does not know", () => {
  // The live-in and Defs sections are comments; a field added upstream must parse the same.
  const asm = parseKernelAsm(
    "// Kernel: K\n// Something New: 42\n// Device #1, pid 3, kernel id 4\n\n" +
      "// live-in:\n//   ?=>#0 {r0}\n/*   #0 [0000]  */ nop\n\n// Defs, by offset into the kernel:\n// 0 #0\n"
  );
  assert.ok(asm);
  assert.equal(asm.kernel, "K");
  assert.equal(asm.device, 1);
  assert.equal(asm.instructions.length, 1);
  assert.equal(asm.instructions[0].text, "nop");
});

test("parseKernelAsm drops a producer id the listing does not hold", () => {
  // A reference IGA made to an instruction outside the printed range has no offset to show.
  const asm = parseKernelAsm(LOOP_ASM);
  assert.ok(asm);
  assert.deepEqual(asm.instructions[3].dependsOn, []);
  assert.deepEqual(asm.instructions[2].dependsOn, ["0x00000020"]);
});

test("buildListing puts the sampled rows into the kernel's instructions", () => {
  const asm = parseKernelAsm(ASM);
  const rows = [
    row("0x00000030", "(W) add (1|M0) r127.2<1>:ud r127.2<0;1,0>:ud 0x20:ud {I@2}", { "SbidStall[Events]": 4 }),
    row("0x00000000", "(W) mov (16|M0) r127.0<1>:ud 0x0:ud", { "Active[Events]": 2 })
  ];
  const { rows: listing, aligned } = buildListing(rows, asm);

  assert.ok(aligned);
  assert.equal(listing.length, 8);
  // Offset order, whatever order the CSV held.
  assert.deepEqual(
    listing.map((l) => l.row.offset),
    ["0x00000000", "0x00000010", "0x00000030", "0x00000050", "0x00000070", "0x00000170", "0x00000180", "0x00000320"]
  );
  assert.deepEqual(
    listing.map((l) => l.sampled),
    [true, false, true, false, false, false, false, false]
  );
  // A sampled row arrives as it was parsed: same object, so same counts.
  assert.equal(listing[2].row, rows[0]);
  // An unsampled one carries no events at all, so every count and share reads zero.
  assert.deepEqual(listing[1].row.events, {});
  assert.equal(listing[1].row.instruction, asm?.instructions[1].text);
  assert.equal(listing[1].row.kernel, "GEMM");
  assert.equal(listing[1].row.pid, 11598);
  assert.equal(listing[1].row.kernelId, 120);
  assert.equal(listing[5].label, "L368");
});

test("buildListing resolves an unsampled instruction's producers from the disassembly", () => {
  const mad = buildListing([], parseKernelAsm(ASM)).rows[3];
  assert.deepEqual(mad.row.dependsOn, [
    {
      offset: "0x00000030",
      source: "gemm_single.cl:12",
      text: "(W) add (1|M0) r127.2<1>:ud r127.2<0;1,0>:ud 0x20:ud {I@2}"
    },
    {
      offset: "0x00000010",
      source: "gemm_single.cl:12",
      text: "(W) and (1|M0) r127.2<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud"
    }
  ]);
});

test("buildListing keeps an instruction with no source location renderable", () => {
  // "NA" is what the CSV writes, and what the report already renders as plain text.
  assert.equal(buildListing([], parseKernelAsm(ASM)).rows[7].row.source, "NA");
  // An identity for the rows comes from the header when no sampled row supplies one.
  assert.equal(buildListing([], parseKernelAsm(ASM)).rows[7].row.pid, 11598);
});

test("buildListing leaves a kernel longer than the caller's cap unmerged", () => {
  const asm = parseKernelAsm(ASM);
  const rows = [row("0x00000000", "(W) mov (16|M0) r127.0<1>:ud 0x0:ud", {})];
  // 8 instructions, a cap of 7: the renderer would drop every unsampled row, so none is built.
  const capped = buildListing(rows, asm, 7);
  assert.equal(capped.aligned, false);
  assert.equal(capped.rows.length, 1);
  // At the cap it still merges.
  assert.equal(buildListing(rows, asm, 8).aligned, true);
});

test("buildListing keeps the disassembly's order rather than re-sorting it", () => {
  const { rows: listing } = buildListing([], parseKernelAsm(ASM));
  const offsets = listing.map((l) => l.row.offset);
  assert.deepEqual(offsets, [...offsets].sort());
  // The labels stay with the instruction they introduce.
  assert.equal(listing[0].label, "L0");
  assert.equal(listing[5].label, "L368");
});

test("buildListing falls back to the sampled rows when there is no disassembly", () => {
  const rows = [
    row("0x00000030", "add", {}),
    row("0x00000000", "mov", {})
  ];
  const { rows: listing, aligned } = buildListing(rows, undefined);
  // Nothing to align against, so the report keeps the wording it had before these files.
  assert.equal(aligned, false);
  assert.deepEqual(
    listing.map((l) => l.row.offset),
    ["0x00000000", "0x00000030"]
  );
  assert.ok(listing.every((l) => l.sampled));
});

test("buildListing falls back when the disassembly is of other code", () => {
  const asm = parseKernelAsm(ASM);
  // An offset the CSV holds and the .asm does not: aligning them would attribute these
  // counts to whichever instruction happened to sit nearby.
  const rows = [row("0x00000ff0", "mov", { "SbidStall[Events]": 9 })];
  const { rows: listing, aligned } = buildListing(rows, asm);
  assert.equal(aligned, false);
  assert.equal(listing.length, 1);
  assert.equal(listing[0].row.offset, "0x00000ff0");
  assert.ok(listing[0].sampled);
});

test("buildListing falls back when the disassembly disagrees on a sampled instruction", () => {
  const asm = parseKernelAsm(ASM);
  // The same offset disassembling differently means another build of the kernel: its counts would
  // land on the wrong instruction, surrounded by that build's code.
  const rows = [row("0x00000000", "add (8|M0) r99.0<1>:d r98.0<1;1,0>:d", { "SbidStall[Events]": 3 })];
  const { rows: listing, aligned } = buildListing(rows, asm);
  assert.equal(aligned, false);
  assert.equal(listing.length, 1);
  // Whitespace alone is not a disagreement: the CSV and the `.asm` pad differently.
  const padded = [row("0x00000000", "  (W)  mov (16|M0)  r127.0<1>:ud 0x0:ud  ", {})];
  assert.equal(buildListing(padded, asm).aligned, true);
});

test("buildListing keeps a sample IGA could not decode, in offset order", () => {
  // Real case (scenario 3, GEMM_Call): a sample at 0x400 in the padding after `ret`, written
  // as `unknown`. Still a sampled row with counts, so it is placed rather than dropped.
  const asm = parseKernelAsm(ASM);
  const rows = [
    row("0x00000030", "(W) add (1|M0) r127.2<1>:ud r127.2<0;1,0>:ud 0x20:ud {I@2}", { "SbidStall[Events]": 4 }),
    row("0x00000400", "unknown", { "ControlStall[Events]": 5 }),
    row("0x00000100", "unknown", { "ControlStall[Events]": 1 })
  ];
  const { rows: listing, aligned } = buildListing(rows, asm);
  assert.ok(aligned);
  assert.deepEqual(
    listing.map((l) => `${l.row.offset}${l.sampled ? "*" : ""}`),
    ["0x00000000", "0x00000010", "0x00000030*", "0x00000050", "0x00000070", "0x00000100*", "0x00000170", "0x00000180", "0x00000320", "0x00000400*"]
  );
  // A decoded instruction the `.asm` lacks is still another build.
  assert.equal(buildListing([row("0x00000400", "nop", {})], asm).aligned, false);
});

test("buildListing falls back on an offset it cannot place", () => {
  const asm = parseKernelAsm(ASM);
  // Not hex: it cannot be matched, and treating it as 0 would hand its counts to the
  // kernel's first instruction.
  assert.deepEqual(buildListing([row("unknown", "mov", {})], asm), {
    rows: [{ row: row("unknown", "mov", {}), sampled: true }],
    aligned: false
  });
  // Two rows at one offset: only one of them could keep its counts.
  const twice = [row("0x00000000", "mov", {}), row("0x00000000", "mov", {})];
  assert.equal(buildListing(twice, asm).rows.length, 2);
  assert.equal(buildListing(twice, asm).aligned, false);
});

test("parseKernelAsm reads a capture written on Windows", () => {
  // A text-mode std::ofstream writes CRLF, and `.` matches no `\r`, so a line left carrying one
  // would parse as no instruction at all and lose the whole listing.
  const crlf = ASM.replace(/\n/g, "\r\n");
  const asm = parseKernelAsm(crlf);
  assert.ok(asm);
  assert.equal(asm.kernel, "GEMM");
  assert.equal(asm.instructions.length, 8);
  assert.equal(asm.instructions[0].text, "(W) mov (16|M0) r127.0<1>:ud 0x0:ud");
  assert.equal(asm.instructions[0].label, "L0");
  assert.equal(asm.instructions[0].source, "gemm_single.cl:12");
  assert.deepEqual(asm.instructions[3].dependsOn, ["0x00000030", "0x00000010"]);
});

test("parseKernelAsm reads a single producer", () => {
  const asm = parseKernelAsm(LOOP_ASM);
  assert.ok(asm);
  assert.deepEqual(asm.instructions[2].dependsOn, ["0x00000020"]);
});

test("buildListing resolves a producer that sits later in the kernel", () => {
  // A loop-carried dependency: the value comes from an instruction the listing has not reached
  // yet, so the lookup cannot be built as the listing is walked.
  const { rows: listing } = buildListing([], parseKernelAsm(LOOP_ASM));
  const add = listing[1];
  assert.equal(add.row.offset, "0x00000020");
  assert.deepEqual(add.row.dependsOn, [
    { offset: "0x00000000", source: undefined, text: "(W) mov (16|M0) r10.0<1>:f 0x0:f" },
    {
      offset: "0x00000030",
      source: "loop.cl:8:5",
      text: "mad (16|M0) r12.0<1>:f r11.0<1;1,0>:f r13.0<0>:f"
    }
  ]);
});

test("buildListing keeps a label on a sampled row", () => {
  // The label rides the listing row, not the CSV row, so it has to survive a sampled row
  // taking the place of the disassembly's own.
  const rows = [row("0x00000020", "add (16|M0) r11.0<1>:f r10.0<1;1,0>:f r12.0<1;1,0>:f", { "SbidStall[Events]": 3 })];
  const { rows: listing, aligned } = buildListing(rows, parseKernelAsm(LOOP_ASM));
  assert.ok(aligned);
  assert.equal(listing[1].sampled, true);
  assert.equal(listing[1].label, "L32");
  assert.equal(listing[1].row.events["SbidStall[Events]"], 3);
});

// Shared (non-inlined) functions. Trimmed from `asm/0.10407.122.asm` and
// `asm/0.10407.120.asm` of a `vtune-lite --stall-sampling --capture-source` capture of the
// gemm_stall_sampling test (scenario 5: three kernels calling shared functions) on a BMG box
// (2026-11-23, profiler 2.4.1 @ 2ee45ac).
const SHARED_CALLER_ASM = `// Kernel: GEMM_Shared2
// Mangled name: GEMM_Shared2
// Device #0, pid 10407, kernel id 122
// ISA: 1360 bytes of code in section .text.GEMM_Shared2

// Calls shared functions (Intel_Symbol_Table_Void_Program, kernel id 120):
//   gemm_shared_dot [0x90-0x300)
//   gemm_shared_scale [0x300-0x420)

// Assembly
// itrs: 2
// live-in:
//   ?=>#1 {r0[0-3]}
L0:
/*  #59 [0380]  */         sync.allwr                           null                            
/*  #60 [0390]  */         calla (16|M0)            r127.0        r127.0                           {A@1} //  #55{r127[24-31]}, #47{r127[0-3]}, #37{r127[16-23]}, #19{r127[8-11]}, #17{r127[12-15]}, #0{r127[4-7,32-63]}

// Source locations, by offset in the kernel:
// 0-1f0 gemm_shared.cl:62
// 290-2a0 gemm_shared.cl:64:13 [not a statement]

// Defs, by offset in the kernel:
// 0 #0
// 10 #1

// Shared function gemm_shared_dot [0x90-0x300), offsets in Intel_Symbol_Table_Void_Program:
0x00000090  (W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}  // gemm_shared.cl:30:3
0x00000170  (f0.0) goto (16|M0) L408 L408  // gemm_shared.cl:31:12
0x000002f0  ret (16|M0) r127.0 {A@1}  // gemm_shared.cl:39

// Shared function gemm_shared_scale [0x300-0x420), offsets in Intel_Symbol_Table_Void_Program:
0x00000300  (W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}  // gemm_shared.cl:39
0x00000410  ret (16|M0) r127.0 {A@1}  // gemm_shared.cl:46:28
`;

const SHARED_HOST_ASM = `// Kernel: Intel_Symbol_Table_Void_Program
// Mangled name: Intel_Symbol_Table_Void_Program
// Device #0, pid 10407, kernel id 120
// ISA: 2048 bytes of code in section .text.Intel_Symbol_Table_Void_Program

// Shared functions, by offset (callers among the sampled kernels):
//   gemm_shared_dot [0x90-0x300) called by: GEMM_Shared1 (kernel id 121), GEMM_Shared2 (kernel id 122), GEMM_Shared3 (kernel id 123)
//   gemm_shared_scale [0x300-0x420) called by: GEMM_Shared2 (kernel id 122), GEMM_Shared3 (kernel id 123)
//   gemm_shared_unused [0x6f0-0x800) called by: no sampled kernel

// Assembly
// itrs: 2
// live-in:
//   ?=>#0 {r0[0-3]}
L0:
/*   #0 [0000]  */ (W)     and (1|M0)               r127.0<1>:ud  r0.0<0;1,0>:ud    0xFFFFFFC0:ud             
/*  #10 [0090]  */ (W)     shr (1|M0)               a0.2<1>:ud    r126.7<0;1,0>:ud  0x4:ud              {F@1}

// Source locations, by offset in the kernel:
// 0-30 gemm_shared.cl:27
// 90-140 gemm_shared.cl:30:3 [not a statement]

// Defs, by offset in the kernel:
// 90 #10
`;

test("parseKernelAsm reads the shared functions a kernel calls, apart from its own instructions", () => {
  const asm = parseKernelAsm(SHARED_CALLER_ASM);
  assert.ok(asm);
  // The shared sections reuse the pseudo-kernel's offsets: none may land among the kernel's own.
  assert.deepEqual(asm.instructions.map((i) => i.offset), ["0x00000380", "0x00000390"]);
  assert.equal(asm.instructions[1].source, undefined);
  assert.deepEqual(asm.sharedHost, { kernel: SHARED_HOST_KERNEL, kernelId: 120 });
  assert.deepEqual(asm.calls, [
    { name: "gemm_shared_dot", start: 0x90, end: 0x300 },
    { name: "gemm_shared_scale", start: 0x300, end: 0x420 }
  ]);
  assert.deepEqual(
    asm.sharedFunctions?.map((f) => [f.name, f.start, f.end, f.instructions.length]),
    [["gemm_shared_dot", 0x90, 0x300, 3], ["gemm_shared_scale", 0x300, 0x420, 2]]
  );
  // Spelled as the CSV spells the pseudo-kernel's rows, so the two join.
  assert.deepEqual(asm.sharedFunctions?.[0].instructions[1], {
    offset: "0x00000170",
    text: "(f0.0) goto (16|M0) L408 L408",
    source: "gemm_shared.cl:31:12"
  });
  assert.equal(asm.sharedIndex, undefined);
});

test("parseKernelAsm reads the pseudo-kernel's index of shared functions and their callers", () => {
  const asm = parseKernelAsm(SHARED_HOST_ASM);
  assert.ok(asm);
  assert.ok(isSharedHost(asm.kernel));
  assert.equal(asm.instructions.length, 2);
  assert.equal(asm.calls, undefined);
  assert.deepEqual(asm.sharedIndex, [
    {
      name: "gemm_shared_dot",
      start: 0x90,
      end: 0x300,
      callers: [
        { kernel: "GEMM_Shared1", kernelId: 121 },
        { kernel: "GEMM_Shared2", kernelId: 122 },
        { kernel: "GEMM_Shared3", kernelId: 123 }
      ]
    },
    {
      name: "gemm_shared_scale",
      start: 0x300,
      end: 0x420,
      callers: [
        { kernel: "GEMM_Shared2", kernelId: 122 },
        { kernel: "GEMM_Shared3", kernelId: 123 }
      ]
    },
    { name: "gemm_shared_unused", start: 0x6f0, end: 0x800, callers: [] }
  ]);
});

test("a kernel that calls nothing keeps the shape it always had", () => {
  const asm = parseKernelAsm(ASM);
  assert.ok(asm);
  for (const key of ["sharedHost", "calls", "sharedFunctions", "sharedIndex"]) {
    assert.ok(!(key in asm), key);
  }
});

test("sharedFunctionEvents sums the pseudo-kernel's samples inside one function's range", () => {
  // The pseudo-kernel's block of `metrics/metrics_0.csv` from the same capture, three rows of it.
  const csv = `Kernel,Pid,KernelId
"Intel_Symbol_Table_Void_Program",10407,120
Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],ControlStall[Events],PipeStall[Events],SendStall[Events],DistStall[Events],SbidStall[Events],SyncStall[Events],InstrFetchStall[Events],OtherStall[Events]
"gemm_shared.cl:30:3",0x00000090,"(W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}","NA",2,0,0,1,0,0,0,0,0,0
"gemm_shared.cl:39",0x00000270,"sync.nop null {Compacted,$3.dst}","NA",0,0,0,0,0,0,7661,0,0,0
"gemm_shared.cl:39",0x00000300,"(W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}","NA",1,0,1,0,0,0,0,0,1,0
`;
  const table = parseStallCsv(csv);
  const [block] = table.blocks;
  assert.ok(isSharedHost(block.kernel));
  // Half-open: 0x300 is the next function's first instruction. Active is occupancy, not a stall.
  assert.equal(sharedFunctionEvents(block.rows, table.types, { name: "dot", start: 0x90, end: 0x300 }), 7662);
  assert.equal(sharedFunctionEvents(block.rows, table.types, { name: "scale", start: 0x300, end: 0x420 }), 2);
  assert.equal(sharedFunctionEvents(block.rows, table.types, { name: "unused", start: 0x6f0, end: 0x800 }), 0);
});
