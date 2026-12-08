/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Tokenizer for the Gen/Xe assembly that vtune-lite's stall CSV carries in its
 * `Instruction` column, splitting a line into plain text and the register operands
 * the stall report makes interactive. No `vscode` dependency, so it is unit-testable
 * with plain Node — the same contract as `stallCsv.ts`.
 *
 * The text is IGA's, e.g.
 *
 *   (W) add (1|M0) r127.0<1>:ud r127.0<0;1,0>:ud 0x0:ud
 *   send.ugm (32|M0) r23 r18 null:0 0x0 0x08200580 // wr:4+0, rd:2; load.ugm.d32.a64
 *
 * so a register has to be found INSIDE a word: the region and type suffixes
 * (`r0.0<0;1,0>:ud`) are not separable by whitespace. Hence tokens rather than
 * fields, and hence the round-trip invariant below — the caller escapes and wraps
 * each token, so anything this function drops would vanish from the report.
 *
 * Scope is deliberately "which registers does this line name", NOT what it does with
 * them: no operand-order analysis, no read/write classification. Telling a read from
 * a write means modelling IGA's operand grammar (exec-size groups, conditional
 * modifiers, indirect addressing, per-opcode operand counts), which is a lot of
 * syntax knowledge to carry — and to keep correct as the ISA moves — for a marker on
 * a highlight. Highlighting every occurrence equally needs none of it.
 */

/**
 * One piece of an instruction. `reg` is set only on register operands; every other
 * piece is plain text to be escaped as-is.
 */
export interface AsmToken {
  /** Exact slice of the input — see the round-trip invariant on {@link tokenizeInstruction}. */
  text: string;
  /** Register named here, without sub-register or region, e.g. "r5". */
  reg?: string;
}

/**
 * The registers v1 makes interactive: general-purpose (`r12`) and accumulators
 * (`acc0`). Not `null`, which is the absence of an operand rather than a register,
 * and not the flag/architecture registers (`f0.0`, `cr0`, `sr0`, `a0`).
 *
 * The lookbehind is load-bearing: it is what stops the `r0` of `cr0.0`, the `wr:`
 * and `rd:` of a send comment, and the `acc0` of a hypothetical `0xacc0` from
 * reading as registers. Case-sensitive for the same reason — IGA emits register
 * names in lower case, so `0xACC0` is a literal.
 */
const REGISTER_RE = /(?<![A-Za-z0-9_.])(?:r|acc)\d+/g;

/**
 * Split an instruction into plain and register tokens.
 *
 * Invariant: `tokenizeInstruction(s).map((t) => t.text).join("") === s`, for every
 * input including `""`, `"unknown"` and text this function understands nothing of.
 */
export function tokenizeInstruction(text: string): AsmToken[] {
  if (text.length === 0) {
    return [];
  }
  // Stop scanning at the trailing `// wr:4+0, rd:2; load.ugm…`: it is prose about
  // the send descriptor, and the tail token below re-attaches it unchanged, so it can
  // never contribute a register.
  const commentAt = text.indexOf("//");
  const code = commentAt < 0 ? text : text.slice(0, commentAt);

  const tokens: AsmToken[] = [];
  let at = 0;
  for (const match of code.matchAll(REGISTER_RE)) {
    const start = match.index as number;
    if (start > at) {
      tokens.push({ text: text.slice(at, start) });
    }
    tokens.push({ text: match[0], reg: match[0] });
    at = start + match[0].length;
  }
  // Everything after the last register: the remaining operands and the comment.
  if (at < text.length) {
    tokens.push({ text: text.slice(at) });
  }
  return tokens;
}

/**
 * CSS class naming one register within a caller-chosen scope, e.g. `d0-r5`. The scope is
 * what keeps one listing's `r5` from lighting another's; both parts are stripped to
 * identifier characters so nothing in either can escape the selector (same reasoning as
 * the stall report's `colorClass`).
 */
export function registerClass(scope: string, reg: string): string {
  return `${cssSafe(scope)}-${cssSafe(reg)}`;
}

function cssSafe(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "");
}
