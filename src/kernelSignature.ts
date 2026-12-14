/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// A kernel name as vtune-lite's `--no-kernel-signature` prints it, and the join of a stall
// kernel to its `device_timing.txt` row under that option.
//
// With the option, the trace and `device_timing.txt` show a kernel by its outermost qualified
// name plus "()" (`RunAndCheck::__GEMM()`), but the stall kernel info file keeps the full
// demangled name. Joining on the name alone then finds nothing and the timing silently drops
// off the tree and the stall report. The stripping below is a port of vtune-lite's
// `utils::StripKernelSignature` (`utils/kernel_signature.h`) and must stay in step with it:
// its unit test cases are transcribed in `test/kernelSignature.test.ts`.

import type { KernelTiming } from "./deviceTiming";
import { bareKernelName } from "./stallCsv";

const ANONYMOUS_NAMESPACE = "(anonymous namespace)";

// Longest first, so "<<=" is not read as "<".
const OPERATOR_SYMBOLS = [
  "<=>", "<<=", ">>=", "->*", "()", "[]", "<<", ">>", "<=", ">=", "->", "==", "!=", "&&", "||",
  "++", "--", "+=", "-=", "*=", "/=", "%=", "^=", "&=", "|=", "<", ">", "+", "-", "*",
  "/", "%", "^", "&", "|", "~", "!", "=", ","
];

function isIdentifierChar(c: string | undefined): boolean {
  return c !== undefined && /[0-9A-Za-z_$]/.test(c);
}

/** Whether "operator" starts at `pos` as a token, not inside `operator_kernel` or `my_operator`. */
function isOperatorKeywordAt(s: string, pos: number): boolean {
  return s.startsWith("operator", pos) && !isIdentifierChar(s[pos - 1]) && !isIdentifierChar(s[pos + 8]);
}

/** The operator symbol's length at `pos`, 0 if none. Its brackets are not template or call brackets. */
function operatorSymbolLength(s: string, pos: number): number {
  return OPERATOR_SYMBOLS.find((symbol) => s.startsWith(symbol, pos))?.length ?? 0;
}

/**
 * The name without its signature, as `--no-kernel-signature` prints it:
 *
 *   allreduce_small_impl(void const**, ...)::{lambda(...)#1}::operator()<8>(...)  -> allreduce_small_impl()
 *   ns::Kernel<int>                                                              -> ns::Kernel()
 *   foo(int)::Kernel                                                             -> foo::Kernel()
 *
 * Split at the top-level "::" (an operator's symbol is no bracket, a conversion operator's
 * type is not split); a component is an identifier, an anonymous namespace (kept as a scope),
 * or a lambda or operator (dropped). If the last is an identifier, all identifiers are kept,
 * else those before the first lambda or operator. No identifier: returned unchanged.
 *
 * Many-to-one: `ns::Kernel<int>` and `ns::Kernel<float>` both give `ns::Kernel()`, so the result
 * never identifies a kernel; {@link kernelTimingIndex} uses it only where it is unambiguous.
 */
export function stripKernelSignature(fullName: string): string {
  const components: string[] = [];
  let current = "";
  let depth = 0;
  for (let i = 0; i < fullName.length; i++) {
    const c = fullName[i];
    if (isOperatorKeywordAt(fullName, i)) {
      let symbol = i + 8;
      while (fullName[symbol] === " ") {
        symbol++;
      }
      const length = operatorSymbolLength(fullName, symbol);
      if (length !== 0) {
        symbol += length;
      } else {
        // A conversion operator, `operator new[]` or `operator delete`: the type, with its "::"
        // and template arguments, runs to the "(" of the parameter list.
        let typeDepth = 0;
        while (symbol < fullName.length) {
          const t = fullName[symbol];
          if (t === "(" && typeDepth === 0) {
            break;
          }
          if (t === "<" || t === "[" || t === "{") {
            typeDepth++;
          } else if ((t === ">" || t === "]" || t === "}") && typeDepth > 0) {
            typeDepth--;
          }
          symbol++;
        }
      }
      current += fullName.slice(i, symbol);
      i = symbol - 1;
      continue;
    }
    if (c === "(" || c === "<" || c === "{" || c === "[") {
      depth++;
    } else if ((c === ")" || c === ">" || c === "}" || c === "]") && depth > 0) {
      depth--;
    }
    if (depth === 0 && c === ":" && fullName[i + 1] === ":") {
      components.push(current);
      current = "";
      i++;
      continue;
    }
    current += c;
  }
  components.push(current);

  // Per component: its identifier, or "" for a lambda, an operator or nothing.
  const names = components.map((comp) => {
    const begin = comp.search(/[^ ]/);
    if (begin < 0) {
      return "";
    }
    if (comp.startsWith(ANONYMOUS_NAMESPACE, begin)) {
      return ANONYMOUS_NAMESPACE;
    }
    if (comp[begin] === "{" || comp[begin] === "(" || isOperatorKeywordAt(comp, begin)) {
      return "";
    }
    const end = comp.slice(begin).search(/[(<{]/);
    return (end < 0 ? comp.slice(begin) : comp.slice(begin, begin + end)).replace(/ +$/, "");
  });

  let count = 0;
  if (names.length > 0 && names[names.length - 1] !== "") {
    count = names.length;
  } else {
    while (count < names.length && names[count] !== "") {
      count++;
    }
  }
  const kept = names.slice(0, count).filter((n) => n !== "");
  if (!kept.some((n) => n !== ANONYMOUS_NAMESPACE)) {
    return fullName;
  }
  return `${kept.join("::")}()`;
}

/**
 * The timing join for one process, built once: `kernel`'s row among the process's
 * `device_timing.txt` rows. By its bare name first; failing that, by the stripped name a
 * `--no-kernel-signature` capture prints, but only when that is unambiguous both ways: exactly
 * one row has it, and no other kernel of `kernels` (every stall kernel of the process, sampled
 * or not) strips to it. vtune-lite still aggregates by the full name, so two kernels that strip
 * alike are two rows of one name, and guessing would show the wrong time.
 *
 * Indexed rather than searched per kernel: the tree asks once per kernel node, and a Triton
 * capture can hold thousands, so each lookup is a few map reads, not a scan of rows and names.
 */
export function kernelTimingIndex(
  rows: readonly KernelTiming[],
  kernels: Iterable<string>
): (kernel: string) => KernelTiming | undefined {
  const exact = new Map<string, KernelTiming>();
  // Every row of a name: under the option, kernels that strip alike are rows of one name.
  const rowsByName = new Map<string, KernelTiming[]>();
  for (const row of rows) {
    const name = bareKernelName(row.name);
    if (!exact.has(name)) {
      exact.set(name, row); // the first row of a name wins, as vtune-lite prints one per name
    }
    const same = rowsByName.get(name);
    if (same) {
      same.push(row);
    } else {
      rowsByName.set(name, [row]);
    }
  }
  // How many distinct kernels strip to each name.
  const strippedKernels = new Map<string, number>();
  for (const kernel of new Set(kernels)) {
    const name = stripKernelSignature(kernel);
    strippedKernels.set(name, (strippedKernels.get(name) ?? 0) + 1);
  }
  return (kernel) => {
    const hit = exact.get(kernel);
    if (hit) {
      return hit;
    }
    const name = stripKernelSignature(kernel);
    // A kernel missing from `kernels` is the only one of its stripped name as far as is known.
    const alike = strippedKernels.get(name) ?? 1;
    const matches = rowsByName.get(name);
    return name !== kernel && alike === 1 && matches?.length === 1 ? matches[0] : undefined;
  };
}

/** {@link kernelTimingIndex} for a single lookup. */
export function findKernelTiming(
  rows: readonly KernelTiming[],
  kernel: string,
  namesakes: readonly string[] = []
): KernelTiming | undefined {
  return kernelTimingIndex(rows, [kernel, ...namesakes])(kernel);
}
