/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the Gen-assembly tokenizer. Every instruction below is copied from
// a real `vtune-lite --stall-sampling` capture of the ze_gemm test on a BMG box, so the
// operand shapes — regions, types, predicates, send descriptors and their trailing
// comments — are the ones the stall report actually has to tokenize.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { AsmToken, registerClass, tokenizeInstruction } from "../src/genAsm";

/** Every register operand named by an instruction, in the order it appears. */
function regs(text: string): string[] {
  return tokenizeInstruction(text)
    .filter((t) => t.reg !== undefined)
    .map((t) => t.reg as string);
}

/** The tokenizer's core contract: no character of the input is lost or altered. */
function assertRoundTrip(text: string): AsmToken[] {
  const tokens = tokenizeInstruction(text);
  assert.equal(tokens.map((t) => t.text).join(""), text);
  // A register token carries exactly its own name, so the caller can wrap it.
  for (const token of tokens) {
    if (token.reg !== undefined) {
      assert.equal(token.text, token.reg);
    }
  }
  return tokens;
}

/** The whole `Instruction` column of the capture, one entry per distinct line. */
const CAPTURE = [
  "(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud",
  "(W) add (1|M0) r127.0<1>:ud r127.0<0;1,0>:ud 0x0:ud",
  "(W) mov (16|M0) r5.0<1>:ud r0.0<1;1,0>:ud",
  "(W) or (1|M0) cr0.0<1>:ud cr0.0<0;1,0>:ud 0x400004C0:ud",
  "(W) mul (1|M0) acc0.0<1>:d r3.3<0;1,0>:d r5.2<0;1,0>:uw",
  "(W) mul (1|M0) acc0.0<1>:d r3.4<0;1,0>:d r5.12<0;1,0>:uw",
  "(W) macl (1|M0) r7.0<1>:d r3.4<0;1,0>:d r5.6<0;1,0>:d",
  "(W) cmp (32|M0) (gt)f0.0 null<1>:d r4.4<0;1,0>:d 0:w",
  "add3 (32|M0) r10.0<1>:d r7.0<0;0>:d r2.0<1;0>:uw r3.1<0>:d",
  "add (32|M0) r8.0<1>:d r6.0<0;1,0>:d r1.0<1;1,0>:uw",
  "(W) mul (16|M0) acc0.0<1>:d r10.0<1;1,0>:d r4.8<0;1,0>:uw",
  "macl (16|M0) r12.0<1>:d r10.0<1;1,0>:d r4.4<0;1,0>:d",
  "(W) mul (16|M16) acc0.0<1>:d r11.0<1;1,0>:d r4.8<0;1,0>:uw",
  "macl (16|M16) r13.0<1>:d r11.0<1;1,0>:d r4.4<0;1,0>:d",
  "(W&f0.0) jmpi L0x190",
  "(W) mov (1|M0) r3.8<1>:d 0:w",
  "(W) mul (1|M0) acc0.0<1>:d r3.8<0;1,0>:d r4.8<0;1,0>:uw",
  "(W) macl (1|M0) r22.0<1>:d r3.8<0;1,0>:d r4.4<0;1,0>:d",
  "add (32|M0) r16.0<1>:d r12.0<1;1,0>:d r3.8<0;1,0>:d",
  "add3 (32|M0) r25.0<1>:d r22.0<0;0>:d r8.0<1;0>:d r3.0<0>:d",
  "mov (16|M0) r40.0<2>:ud r16.0<1;1,0>:ud",
  "mov (16|M16) r42.0<2>:ud r17.0<1;1,0>:ud",
  "mov (16|M0) r44.0<2>:ud r25.0<1;1,0>:ud",
  "mov (16|M16) r46.0<2>:ud r26.0<1;1,0>:ud",
  "shl (16|M0) r52.0<1>:q r40.0<2;1,0>:d 2:w",
  "shl (16|M16) r54.0<1>:q r42.0<2;1,0>:d 2:w",
  "shl (16|M0) r56.0<1>:q r44.0<2;1,0>:d 2:w",
  "shl (16|M16) r58.0<1>:q r46.0<2;1,0>:d 2:w",
  "add (16|M0) r18.0<1>:q r52.0<1;1,0>:q r3.3<0;1,0>:q",
  "add (16|M16) r20.0<1>:q r54.0<1;1,0>:q r3.3<0;1,0>:q",
  "add (16|M0) r27.0<1>:q r56.0<1;1,0>:q r4.0<0;1,0>:q",
  "add (16|M16) r29.0<1>:q r58.0<1;1,0>:q r4.0<0;1,0>:q",
  "send.ugm (32|M0) r23 r18 null:0 0x0 0x08200580 // wr:4+0, rd:2; load.ugm.d32.a64",
  "send.ugm (32|M0) r32 r27 null:0 0x0 0x08200580 // wr:4+0, rd:2; load.ugm.d32.a64",
  "(W) add (1|M0) r3.8<1>:d r3.8<0;1,0>:d 1:w",
  "(W) cmp (32|M0) (lt)f1.0 null<1>:d r3.8<0;1,0>:d r4.4<0;1,0>:d",
  "mad (32|M0) r14.0<1>:f r14.0<1;0>:f r23.0<1;0>:f r32.0<1>:f",
  "(W&f1.0) jmpi L0x1a8",
  "add3 (32|M0) r34.0<1>:d r12.0<1;0>:d r8.0<1;0>:d r3.0<0>:d",
  "mov (16|M0) r48.0<2>:ud r34.0<1;1,0>:ud",
  "shl (16|M16) r62.0<1>:q r50.0<2;1,0>:d 2:w",
  "add (16|M0) r36.0<1>:q r60.0<1;1,0>:q r4.1<0;1,0>:q",
  "add (16|M16) r38.0<1>:q r62.0<1;1,0>:q r4.1<0;1,0>:q",
  "send.ugm (32|M0) null r36 r14:2 0x0 0x08000584 // wr:4+2, rd:0; store.ugm.d32.a64",
  "(W) send.gtwy (1|M0) null r127 null:0 0x0 0x02000010 // wr:1+0, rd:0; end of thread",
  "(W) mov (16|M0) null<1>:ud 0x3D42AF89:ud",
  "sync.nop null",
  "unknown",
  ""
];

test("every register operand is found, in order", () => {
  assert.deepEqual(regs("(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud"), [
    "r127",
    "r0"
  ]);
  assert.deepEqual(
    regs("mad (32|M0) r14.0<1>:f r14.0<1;0>:f r23.0<1;0>:f r32.0<1>:f"),
    ["r14", "r14", "r23", "r32"]
  );
  // A register named twice by one instruction is reported twice: each occurrence is
  // its own token, so each gets its own highlight span.
  assert.deepEqual(regs("(W) add (1|M0) r127.0<1>:ud r127.0<0;1,0>:ud 0x0:ud"), [
    "r127",
    "r127"
  ]);
});

test("sub-register and region suffixes do not change the register name", () => {
  // r5.2 and r5.12 are both r5 — sub-register granularity is out of scope.
  assert.deepEqual(
    regs("(W) mul (1|M0) acc0.0<1>:d r3.3<0;1,0>:d r5.2<0;1,0>:uw"),
    ["acc0", "r3", "r5"]
  );
  assert.deepEqual(
    regs("(W) mul (1|M0) acc0.0<1>:d r3.4<0;1,0>:d r5.12<0;1,0>:uw"),
    ["acc0", "r3", "r5"]
  );
});

test("flag and architecture registers are not registers", () => {
  // cr0's `r0` must not read as the GRF r0, and neither operand is a register.
  assert.deepEqual(regs("(W) or (1|M0) cr0.0<1>:ud cr0.0<0;1,0>:ud 0x400004C0:ud"), []);
  // The flag destination contributes nothing; only the GRF source is a register.
  assert.deepEqual(regs("(W) cmp (32|M0) (gt)f0.0 null<1>:d r4.4<0;1,0>:d 0:w"), ["r4"]);
  // An address register in an indirect operand is not a GRF.
  assert.deepEqual(regs("mov (8|M0) r[a0.0]<1>:ud r12.0<1;1,0>:ud"), ["r12"]);
});

test("null is the absence of an operand, not a register", () => {
  assert.deepEqual(
    regs("(W) send.gtwy (1|M0) null r127 null:0 0x0 0x02000010 // wr:1+0, rd:0; end of thread"),
    ["r127"]
  );
  assert.deepEqual(regs("sync.nop null"), []);
  assert.deepEqual(regs("(W) mov (16|M0) null<1>:ud 0x3D42AF89:ud"), []);
});

test("a send's descriptor comment contributes no registers", () => {
  assert.deepEqual(
    regs("send.ugm (32|M0) r23 r18 null:0 0x0 0x08200580 // wr:4+0, rd:2; load.ugm.d32.a64"),
    ["r23", "r18"]
  );
  // `wr:4+2` and `rd:0` sit after the `//` and must not be mistaken for registers.
  assert.deepEqual(
    regs("send.ugm (32|M0) null r36 r14:2 0x0 0x08000584 // wr:4+2, rd:0; store.ugm.d32.a64"),
    ["r36", "r14"]
  );
});

test("branch targets and hex literals never look like registers", () => {
  assert.deepEqual(regs("(W&f0.0) jmpi L0x190"), []);
  assert.deepEqual(regs("(W&f1.0) jmpi L0x1a8"), []);
  assert.deepEqual(regs("(W) mov (1|M0) r3.8<1>:d 0:w"), ["r3"]);
  // A hex constant whose digits spell a register name.
  assert.deepEqual(regs("(W) mov (1|M0) r3.0<1>:ud 0xACC0:ud"), ["r3"]);
});

test("undecodable and empty instructions tokenize to plain text", () => {
  assert.deepEqual(tokenizeInstruction("unknown"), [{ text: "unknown" }]);
  assert.deepEqual(tokenizeInstruction(""), []);
});

test("every line of the capture round-trips through the tokenizer", () => {
  for (const line of CAPTURE) {
    assertRoundTrip(line);
  }
});

test("register classes are scoped per kernel and safe as selectors", () => {
  assert.equal(registerClass("k3", "r5"), "k3-r5");
  assert.notEqual(registerClass("k3", "r5"), registerClass("k4", "r5"));
  // A kernel scope is an index in practice, but nothing hostile can survive into
  // the selector regardless.
  assert.equal(registerClass("k0 .x{}", "r5"), "k0x-r5");
});
