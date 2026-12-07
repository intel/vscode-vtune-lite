/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Reader for the per-kernel disassembly vtune-lite writes beside a stall capture, plus the
 * merge that turns it and the CSV's sampled rows into one listing. The stall CSV holds
 * only the instructions the sampler caught; this file holds the whole kernel, so the
 * report can show what sits between two of them.
 *
 * The layout is vtune-lite's `WriteOutKernelAssembly` (`ze_metrics.h`) around an IGA listing
 * printed with `PRINT_PC` and `PRINT_DEFS`:
 *
 *   // Kernel: GEMM
 *   // Mangled name: GEMM
 *   // Device #0, pid 11598, kernel id 120
 *   // ISA: 1024 bytes of section .text.GEMM
 *
 *   // Assembly
 *   // itrs: 2
 *   // live-in:
 *   //   ?=>#1 {r0[0-3]}
 *   L0:
 *   /*   #0 [0000]  *\/ (W)     mov (16|M0)   r127.0<1>:ud  0x0:ud
 *   /*   #3 [0030]  *\/ (W)     add (1|M0)    r127.2<1>:ud  ... {I@2} //  #1{r127[8-11]}
 *   /*   #7 [0070]  *\/ (W)     send.ugm (1|M0) r1 r127 ... //  #5{r127[0-3]}; wr:1+0, rd:2; load.ugm...
 *
 *   // Source locations, by offset in the kernel:
 *   // 0-d0 gemm_single.cl:12
 *   // 110-120 gemm_single.cl:14:11 [not a statement]
 *
 *   // Defs, by offset in the kernel:
 *   // a0 #10 <- 90 #9{r127[0-3]}
 *
 * An instruction line opens with its IGA id and PC; the `//` comment names the ids it reads
 * from (a `send` adds its descriptor after `;`). Source is the range table at the end,
 * `// None` without `-g`. A `// None` in place of the listing itself is IGA refusing the
 * platform (older builds wrote `// No disassembly`): there is nothing to show. The live-in
 * and Defs sections are skipped.
 *
 * Shared (non-inlined) functions live in a pseudo-kernel of their own, {@link SHARED_HOST_KERNEL},
 * which the CSV samples like any kernel. A kernel that calls
 * one says so after its identity, and appends each callee's instructions after its Defs, at the
 * pseudo-kernel's offsets and already joined to their source:
 *
 *   // Calls shared functions (Intel_Symbol_Table_Void_Program, kernel id 120):
 *   //   gemm_shared_dot [0x90-0x300)
 *   ...
 *   // Shared function gemm_shared_dot [0x90-0x300), offsets in Intel_Symbol_Table_Void_Program:
 *   0x00000090  (W) shr (1|M0) a0.2<1>:ud r126.7<0;1,0>:ud 0x4:ud {F@1}  // gemm_shared.cl:30:3
 *
 * The pseudo-kernel's own file indexes its functions by the kernels that call them:
 *
 *   // Shared functions, by offset (callers among the sampled kernels):
 *   //   gemm_shared_dot [0x90-0x300) called by: GEMM_Shared1 (kernel id 121), GEMM_Shared2 (kernel id 122)
 *   //   gemm_shared_unused [0x6f0-0x800) called by: no sampled kernel
 *
 * No `vscode` dependency, so it is unit-testable with plain Node: the same contract as
 * `stallCsv.ts`.
 */

import { Dependency, StallRow, StallType, bareKernelName, offsetValue, rowTotal, sortRows } from "./stallCsv";

/** One instruction of the kernel, as the `.asm` prints it. */
export interface AsmInstruction {
  /** IGA's instruction id, which producer references name. */
  id: number;
  /** Offset within the kernel, spelled as the CSV does (`0x`, 8 hex digits). */
  offset: string;
  /** Disassembled text, IGA's padding collapsed to match the CSV's cell. */
  text: string;
  /** Source location from the range table, when the capture carried debug info. */
  source?: string;
  /** Basic-block label starting at this instruction, e.g. "L368". */
  label?: string;
  /** Producers' offsets, spelled as {@link offset}. */
  dependsOn: string[];
}

/**
 * The pseudo-kernel IGC emits for functions it did not inline: every such function of a module
 * lives in it, and a kernel reaches them with `calla`. The CSV samples it as one more kernel.
 */
export const SHARED_HOST_KERNEL = "Intel_Symbol_Table_Void_Program";

/** True for the pseudo-kernel holding a module's shared functions, under any decoration. */
export function isSharedHost(kernel: string): boolean {
  return bareKernelName(kernel) === SHARED_HOST_KERNEL;
}

/** A kernel by its name and id within the process, as the `.asm` cross-references name one. */
export interface KernelRef {
  kernel: string;
  kernelId: number;
}

/** A shared function's place in the pseudo-kernel: `[start, end)`, offsets in the pseudo-kernel. */
export interface SharedRange {
  name: string;
  start: number;
  end: number;
}

/**
 * One instruction of a shared function as a caller's `.asm` prints it: no IGA id and no
 * producers (the Defs are the caller's alone), its source already joined.
 */
export interface SharedInstruction {
  /** Offset within the pseudo-kernel, spelled as the CSV does. */
  offset: string;
  text: string;
  source?: string;
}

/** A shared function's instructions, copied into the `.asm` of a kernel that calls it. */
export interface SharedFunction extends SharedRange {
  instructions: SharedInstruction[];
}

/** One entry of the pseudo-kernel's index: a shared function and the sampled kernels calling it. */
export interface SharedIndexEntry extends SharedRange {
  /** Empty when no sampled kernel calls it ("called by: no sampled kernel"). */
  callers: KernelRef[];
}

/** One kernel's disassembly. */
export interface KernelAsm {
  /** Kernel name from the header, as vtune-lite wrote it. */
  kernel: string;
  /** Device index, pid and kernel id: the file's name, repeated inside. */
  device?: number;
  pid?: number;
  kernelId?: number;
  instructions: AsmInstruction[];
  /** The pseudo-kernel holding the shared functions this kernel calls, when it calls any. */
  sharedHost?: KernelRef;
  /** The shared functions this kernel calls, from its "Calls shared functions" list. */
  calls?: SharedRange[];
  /** Those functions' instructions, as appended after the kernel's own. */
  sharedFunctions?: SharedFunction[];
  /** In the pseudo-kernel's own file: its functions and who calls them. */
  sharedIndex?: SharedIndexEntry[];
}

/**
 * Line split. CRLF because a capture made on Windows has it: vtune-lite writes these files with
 * a text-mode `std::ofstream`, and `.` in the instruction pattern below does not match a `\r`,
 * so a line left carrying one parses as no instruction at all.
 */
const LINE_RE = /\r?\n/;

const KERNEL_RE = /^\/\/\s*Kernel:\s*(.+?)\s*$/;
const IDENTITY_RE = /^\/\/\s*Device #(\d+), pid (\d+), kernel id (\d+)\s*$/;
const NO_DISASSEMBLY_RE = /^\/\/\s*No disassembly\b/;
/** What a section holds when it holds nothing: the listing when IGA refused, the source table without `-g`. */
const NONE_RE = /^\/\/\s*None\s*$/;
/** `L368:` at column 0; instructions open with a comment. */
const LABEL_RE = /^(\S+):\s*$/;
/** `/*   #10 [00A0]  *\/ <text>`: id, PC (hex, no `0x`), text. */
const INSTRUCTION_RE = /^\/\*\s*#(\d+)\s+\[([0-9A-Fa-f]+)\]\s*\*\/\s?(.*)$/;
const SOURCE_SECTION_RE = /^\/\/\s*Source locations\b/;
/** `// 110-120 gemm.cl:14:11 [not a statement]`: half-open hex range, location. */
const SOURCE_RANGE_RE = /^\/\/\s*([0-9a-fA-F]+)-([0-9a-fA-F]+)\s+(.+?)\s*$/;
const NOT_A_STATEMENT = " [not a statement]";
/** A producer reference in the trailing comment: `#9{r127[0-3]}`. */
const PRODUCER_RE = /#(\d+)\{/g;
/** `// Calls shared functions (Intel_Symbol_Table_Void_Program, kernel id 120):` */
const CALLS_RE = /^\/\/\s*Calls shared functions \((.+), kernel id (\d+)\):\s*$/;
/** `// Shared functions, by offset (callers among the sampled kernels):`, the pseudo-kernel's index. */
const INDEX_RE = /^\/\/\s*Shared functions, by offset\b/;
/** `//   gemm_shared_dot [0x90-0x300)`, then, in the index, ` called by: ...`. */
const RANGE_ENTRY_RE = /^\/\/\s+(.+?) \[0x([0-9a-fA-F]+)-0x([0-9a-fA-F]+)\)(?: called by: (.*?))?\s*$/;
/** `GEMM_Shared1 (kernel id 121)`, one caller of the index's comma-separated list. */
const CALLER_RE = /(.+?) \(kernel id (\d+)\)(?:, |$)/g;
/** `// Shared function gemm_shared_dot [0x90-0x300), offsets in Intel_Symbol_Table_Void_Program:` */
const SHARED_SECTION_RE = /^\/\/\s*Shared function (.+?) \[0x([0-9a-fA-F]+)-0x([0-9a-fA-F]+)\), offsets in .+:\s*$/;
/** `0x00000090  <text>  // gemm_shared.cl:30:3`: a shared function's instruction, source optional. */
const SHARED_INSTRUCTION_RE = /^0x([0-9a-fA-F]+)\s+(.*?)\s*$/;
/** Where a shared instruction's source starts; IGA's text has no `//` of its own. */
const SHARED_SOURCE_SEP = "  // ";

/** The CSV's spelling of an offset, the join key between the two files. */
function formatOffset(value: number): string {
  return `0x${value.toString(16).padStart(8, "0")}`;
}

/**
 * Parse a `.asm`, or undefined without a kernel header or instructions (a `// None` or
 * `// No disassembly` listing included). Unknown comment lines are ignored.
 */
export function parseKernelAsm(text: string): KernelAsm | undefined {
  let kernel: string | undefined;
  let device: number | undefined;
  let pid: number | undefined;
  let kernelId: number | undefined;
  const instructions: AsmInstruction[] = [];
  /** Producer ids per instruction; resolved to offsets once every id is known. */
  const producers: number[][] = [];
  /** Label seen since the last instruction; it describes the next one. */
  let label: string | undefined;
  const ranges: { start: number; end: number; source: string }[] = [];
  let inSourceTable = false;
  let sharedHost: KernelRef | undefined;
  const calls: SharedRange[] = [];
  const sharedIndex: SharedIndexEntry[] = [];
  let sawIndex = false;
  const sharedFunctions: SharedFunction[] = [];
  /** Which `//   name [start-end)` list the lines being read belong to. */
  let list: "calls" | "index" | undefined;
  /** The shared function whose `0x...` lines are being read. */
  let shared: SharedFunction | undefined;

  for (const line of text.split(LINE_RE)) {
    if (shared) {
      const m = SHARED_INSTRUCTION_RE.exec(line);
      if (m) {
        const rest = m[2];
        const at = rest.lastIndexOf(SHARED_SOURCE_SEP);
        const source = at < 0 ? undefined : rest.slice(at + SHARED_SOURCE_SEP.length).trim();
        shared.instructions.push({
          offset: formatOffset(parseInt(m[1], 16)),
          text: (at < 0 ? rest : rest.slice(0, at)).replace(/\s+/g, " ").trim(),
          source: source ? noLineAsNa(source) : undefined
        });
        continue;
      }
    }
    if (list && !line.startsWith("//")) {
      list = undefined; // a blank line closes either list
    }
    const instruction = INSTRUCTION_RE.exec(line);
    if (instruction) {
      inSourceTable = false;
      const rest = instruction[3];
      const at = rest.indexOf("//");
      const body = at < 0 ? rest : rest.slice(0, at);
      // Producers end at the first `;`; a send's descriptor follows.
      const comment = at < 0 ? "" : rest.slice(at + 2).split(";")[0];
      instructions.push({
        id: parseInt(instruction[1], 10),
        offset: formatOffset(parseInt(instruction[2], 16)),
        text: body.replace(/\s+/g, " ").trim(),
        label,
        dependsOn: []
      });
      producers.push([...comment.matchAll(PRODUCER_RE)].map((m) => parseInt(m[1], 10)));
      label = undefined;
      continue;
    }
    if (line.startsWith("//")) {
      shared = undefined;
      if (list) {
        const entry = RANGE_ENTRY_RE.exec(line);
        if (entry) {
          const range = { name: entry[1], start: parseInt(entry[2], 16), end: parseInt(entry[3], 16) };
          if (list === "calls") {
            calls.push(range);
          } else {
            sharedIndex.push({ ...range, callers: parseCallers(entry[4] ?? "") });
          }
          continue;
        }
        list = undefined;
      }
      if (inSourceTable) {
        if (NONE_RE.test(line)) {
          // No line tables in the binary: the table is declared and empty.
          inSourceTable = false;
          continue;
        }
        const range = SOURCE_RANGE_RE.exec(line);
        if (range) {
          let source = range[3];
          if (source.endsWith(NOT_A_STATEMENT)) {
            source = source.slice(0, -NOT_A_STATEMENT.length);
          }
          ranges.push({ start: parseInt(range[1], 16), end: parseInt(range[2], 16), source });
          continue;
        }
        inSourceTable = false;
      }
      const callsHeader = CALLS_RE.exec(line);
      const section = SHARED_SECTION_RE.exec(line);
      if (SOURCE_SECTION_RE.test(line)) {
        inSourceTable = true;
      } else if (callsHeader) {
        sharedHost = { kernel: callsHeader[1], kernelId: parseInt(callsHeader[2], 10) };
        list = "calls";
      } else if (INDEX_RE.test(line)) {
        sawIndex = true;
        list = "index";
      } else if (section) {
        shared = { name: section[1], start: parseInt(section[2], 16), end: parseInt(section[3], 16), instructions: [] };
        sharedFunctions.push(shared);
      } else if (NO_DISASSEMBLY_RE.test(line) || (NONE_RE.test(line) && instructions.length === 0)) {
        // Before any instruction, `// None` is the listing itself: IGA refused the platform.
        // After them it is an empty Defs table, which carries nothing this reads anyway.
        return undefined;
      } else if (kernel === undefined && KERNEL_RE.test(line)) {
        kernel = (KERNEL_RE.exec(line) as RegExpExecArray)[1];
      } else if (IDENTITY_RE.test(line)) {
        const m = IDENTITY_RE.exec(line) as RegExpExecArray;
        [device, pid, kernelId] = [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
      }
      continue;
    }
    const labelled = LABEL_RE.exec(line);
    if (labelled) {
      label = labelled[1];
    }
  }

  if (kernel === undefined || instructions.length === 0) {
    return undefined;
  }

  const offsetOf = new Map(instructions.map((i) => [i.id, i.offset]));
  instructions.forEach((instruction, i) => {
    // An id the listing does not hold has no offset to show.
    instruction.dependsOn = producers[i].flatMap((id) => {
      const offset = offsetOf.get(id);
      return offset === undefined ? [] : [offset];
    });
    const at = offsetValue(instruction.offset) as number;
    const range = ranges.find((r) => at >= r.start && at < r.end);
    // `<file>:NA[:<column>]` is the table's "no line"; the CSV spells it `NA`.
    if (range) {
      instruction.source = noLineAsNa(range.source);
    }
  });
  const asm: KernelAsm = { kernel, device, pid, kernelId, instructions };
  // Only what the file said: a kernel without calls keeps the shape it always had.
  if (sharedHost && calls.length > 0) {
    asm.sharedHost = sharedHost;
    asm.calls = calls;
    asm.sharedFunctions = sharedFunctions;
  }
  if (sawIndex) {
    asm.sharedIndex = sharedIndex;
  }
  return asm;
}

/**
 * The stall events of `rows` (the pseudo-kernel's CSV block) that fall in a shared function's
 * `[start, end)`. Every caller's samples in it together: the CSV cannot tell them apart.
 */
export function sharedFunctionEvents(rows: StallRow[], types: StallType[], range: SharedRange): number {
  let events = 0;
  for (const row of rows) {
    const at = offsetValue(row.offset);
    if (at !== undefined && at >= range.start && at < range.end) {
      events += rowTotal(row, types);
    }
  }
  return events;
}

/** `<file>:NA[:<column>]` is the table's "no line"; the CSV spells it `NA`. */
function noLineAsNa(source: string): string {
  return /:NA(?::\d+)?$/.test(source) ? "NA" : source;
}

/** The index's `called by:` list; "no sampled kernel" (or anything unrecognised) is none. */
function parseCallers(text: string): KernelRef[] {
  return [...text.matchAll(CALLER_RE)].map((m) => ({ kernel: m[1], kernelId: parseInt(m[2], 10) }));
}

/** One line of the report's listing: an instruction, and its counts when it was sampled. */
export interface ListingRow {
  row: StallRow;
  /** False when the sampler never caught it: it came from the `.asm`, with no counts. */
  sampled: boolean;
  /** Basic-block label starting here, from the `.asm`. */
  label?: string;
}

/** What {@link buildListing} decided, so a caller reads the outcome instead of deducing it. */
export interface Listing {
  rows: ListingRow[];
  /**
   * True when the `.asm` was aligned with the CSV and {@link rows} holds the whole kernel.
   * False when there was none to read, or it could not be aligned.
   */
  aligned: boolean;
}

/**
 * The listing to render: the whole kernel with the `.asm` as its spine, each sampled row
 * contributing its counts to the instruction at its offset. The two agree on the text,
 * source and dependencies of every shared offset, so nothing is chosen between.
 *
 * `limit` is the caller's row cap. A kernel longer than it will have its unsampled rows
 * dropped by the renderer anyway, so the listing is not built at all: for a big kernel that is
 * the difference between tens of thousands of rows built and discarded, and none.
 *
 * Falls back to the sampled rows alone (the listing before these files existed) whenever the two
 * cannot be aligned with certainty: an offset the CSV holds and the `.asm` does not, or one whose
 * instruction they disagree on, means they are different builds of the kernel. Interleaving those
 * would attribute counts to the wrong instruction and surround them with another build's code.
 * Exception: a row IGA could not decode (`unknown`, a sample in the padding after `ret`) is
 * real and in no listing, so it is kept in offset order.
 */
export function buildListing(rows: StallRow[], asm?: KernelAsm, limit = Infinity): Listing {
  const sampledOnly = (): Listing => ({
    rows: sortRows(rows).map((row) => ({ row, sampled: true })),
    aligned: false
  });
  if (!asm || asm.instructions.length > limit) {
    return sampledOnly();
  }

  const byOffset = new Map<number, StallRow>();
  for (const row of rows) {
    const at = offsetValue(row.offset);
    // An unreadable offset cannot be placed, and two rows at one offset cannot both keep
    // their counts.
    if (at === undefined || byOffset.has(at)) {
      return sampledOnly();
    }
    byOffset.set(at, row);
  }

  // Offsets to instructions, for the producer lookup below: a producer can sit later in the
  // kernel (a loop's back edge), so this cannot be filled as the listing is walked.
  const instructions = new Map<number, AsmInstruction>();
  for (const instruction of asm.instructions) {
    const at = offsetValue(instruction.offset);
    if (at !== undefined) {
      instructions.set(at, instruction);
    }
  }

  // The CSV's identity, not the header's: its spelling is what the report uses.
  const identity: Identity = rows[0] ?? {
    kernel: bareKernelName(asm.kernel),
    pid: asm.pid ?? 0,
    kernelId: asm.kernelId ?? 0
  };
  // No sort: vtune-lite sorts the instructions before writing them, so the file is already in
  // offset order and the report can rely on it (`sortRows` is only the fallback's business).
  const listing: ListingRow[] = [];
  let matched = 0;
  for (const instruction of asm.instructions) {
    const at = offsetValue(instruction.offset);
    const sampled = at !== undefined ? byOffset.get(at) : undefined;
    if (sampled) {
      // Both texts come from one disassembly pass, so disagreeing here means another build.
      if (sampled.instruction.replace(/\s+/g, " ").trim() !== instruction.text) {
        return sampledOnly();
      }
      matched++;
    }
    listing.push({
      row: sampled ?? unsampledRow(instruction, identity, instructions),
      sampled: sampled !== undefined,
      label: instruction.label
    });
  }
  for (const row of rows) {
    const at = offsetValue(row.offset) as number;
    if (instructions.has(at)) {
      continue;
    }
    // An offset the `.asm` lacks: another build of the kernel, its counts placed nowhere.
    if (row.instruction !== "unknown") {
      return sampledOnly();
    }
    const after = listing.findIndex((l) => (offsetValue(l.row.offset) ?? -1) > at);
    listing.splice(after < 0 ? listing.length : after, 0, { row, sampled: true });
    matched++;
  }
  if (matched !== rows.length) {
    return sampledOnly();
  }
  return { rows: listing, aligned: true };
}

/** What every row of one listing shares. */
type Identity = Pick<StallRow, "kernel" | "pid" | "kernelId">;

/**
 * A row for an instruction the sampler never caught: no events, so every count reads zero and
 * its mix bar is empty. Its producers are resolved from the `.asm`, which describes them too.
 */
function unsampledRow(
  instruction: AsmInstruction,
  identity: Identity,
  instructions: Map<number, AsmInstruction>
): StallRow {
  const dependsOn: Dependency[] = instruction.dependsOn.map((offset) => {
    const at = offsetValue(offset);
    const producer = at !== undefined ? instructions.get(at) : undefined;
    return { offset, source: producer?.source, text: producer?.text };
  });
  return {
    kernel: identity.kernel,
    pid: identity.pid,
    kernelId: identity.kernelId,
    // "NA" is the CSV's own no-source value, which the report renders as plain text.
    source: instruction.source ?? "NA",
    instruction: instruction.text,
    offset: instruction.offset,
    events: {},
    dependsOn
  };
}
