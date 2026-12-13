/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Reader for vtune-lite's EU-stall metric CSV. The single place that knows the file's
 * layout, so an upstream column change is a one-file edit. No `vscode` dependency,
 * so it is unit-testable with plain Node.
 *
 * The CSV is self-describing: each sampled instruction carries its text and source
 * location. One block per kernel, comma-separated, string cells quoted (`""` inside). A
 * block opens with a two-line identity header and repeats the column header:
 *
 *   Kernel,Pid,KernelId
 *   "GEMM",13526,4
 *   Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],...
 *   "gemm.cl:1",0x00000080,"(W) and (1|M0) r127.0<1>:ud ...","NA",0,0,...
 *
 * The kernel is named only in the identity line; its pid and kernel id name its `.asm`
 * (see `kernelAsm.ts`) and tell two kernels of one name apart. A kernel with no samples
 * has no block.
 *
 * A split report (vtune-lite after the metrics/kernel info split) is one flat table instead, its
 * header `Pid, KernelId, Source, Offset, Instruction, ...` and every row leading with its kernel.
 * The kernel's name is then in `kernelinfo_<N>.csv` beside it (`kernelInfoCsv.ts`), joined on
 * (Pid, KernelId). {@link parseStallCsv} reads both shapes into the same blocks, with one
 * difference on purpose: a kernel listed only in the kernel info file is an empty block, since
 * that is how the callers of a shared function (sampled under its own pseudo-kernel) show up.
 */

import { splitCsvLine } from "./csvLine";
import { kernelInfoKey, unknownKernelName, type KernelNames } from "./kernelInfoCsv";

/**
 * Opens a block, compared with case and spaces folded away ({@link isBlockHeader}). vtune-lite
 * master writes `Kernel,Pid,KernelId` since its in-tool disassembly merged; the
 * pre-merge cherry-pick on `dev/swtools2` (15f3b1d7) writes `Kernel,PID,Kernel ID`, and both
 * must read. A perf CSV's is `Kernel, GlobalInstanceId`, which this never matches.
 */
const BLOCK_HEADER = "kernel,pid,kernelid";

/** Whether `line` is a block header, in either spelling vtune-lite has used. */
function isBlockHeader(line: string): boolean {
  return line.replace(/\s+/g, "").toLowerCase() === BLOCK_HEADER;
}

/** Banner before the first block in legacy (no `--result-dir`) mode; defensive only. */
const DEVICE_BANNER_RE = /^=== Device #\d+ Metrics ===$/;

/** Fixed leading columns, resolved by name (never by position). */
const COL_SOURCE = "Source";
const COL_INSTRUCTION = "Instruction";
const COL_OFFSET = "Offset";

/**
 * `Dependency` holds the instructions this one reads a value from, from IGA's whole-kernel
 * def-use analysis (vtune-lite passes `IGA_FORMATTING_OPT_PRINT_DEFS`). `dev/swtools2` names it
 * `DependsOn`, which is still looked up after it.
 */
const COL_DEPENDS_ON = ["Dependency", "DependsOn"];

/**
 * `Active[Events]` — Level Zero's "Active cycles": samples where the EU was
 * executing, not stalled. Excluded from {@link rowTotal}/{@link rowBreakdown}, being
 * the complement of the stall types rather than another one.
 */
export const COL_ACTIVE = "Active[Events]";

/** Matches a stall-type column, e.g. `SbidStall[Events]`. */
const STALL_COLUMN_RE = /^(.+)Stall\[Events\]$/;

/**
 * A stall type's display label and mark colour.
 *
 * Eight fixed slots plus a muted gray for `Other`: vtune-lite reports nine types, and
 * a categorical palette carries eight before adjacent hues stop being separable
 * under colour-vision deficiency. `Other` is vtune-lite's own catch-all, so it takes
 * the gray. A colour is bound to the type, never to a row's rank.
 */
export interface StallType {
  /** Column prefix as it appears in the CSV, e.g. "Sbid". */
  key: string;
  /** Human label for the legend and the per-row breakdown. */
  label: string;
  /**
   * One-line meaning, shown on hover. Taken from Level Zero's own metric list
   * (`getStallSamplingReportMetrics` in compute-runtime's `l0_gfx_core_helper_*`).
   */
  description: string;
  /** Mark color on a light background. */
  light: string;
  /** Mark color stepped for a dark background (not an automatic flip). */
  dark: string;
}

/** Muted gray shared by `Other` and any stall type vtune-lite adds later. */
const OTHER_COLOR = "#898781";

/**
 * The stall types in fixed slot order. Order is the color-safety mechanism (it
 * is what the palette validator checks adjacent pairs against), so do not
 * reorder without re-validating.
 */
export const STALL_TYPES: StallType[] = [
  {
    key: "PSDep",
    label: "PSDep",
    description: "Stall on Pixel Shader Order Dependency",
    light: "#2a78d6",
    dark: "#3987e5"
  },
  { key: "Control", label: "Control", description: "Stall on control", light: "#eb6834", dark: "#d95926" },
  { key: "Pipe", label: "Pipe", description: "Stall on pipe", light: "#1baf7a", dark: "#199e70" },
  { key: "Send", label: "Send", description: "Stall on send", light: "#eda100", dark: "#c98500" },
  { key: "Dist", label: "Dist", description: "Stall on distance", light: "#e87ba4", dark: "#d55181" },
  { key: "Sbid", label: "Sbid", description: "Stall on scoreboard", light: "#008300", dark: "#008300" },
  { key: "Sync", label: "Sync", description: "Stall on sync", light: "#4a3aa7", dark: "#9085e9" },
  {
    key: "InstrFetch",
    label: "InstrFetch",
    description: "Stall on instruction fetch",
    light: "#e34948",
    dark: "#e66767"
  },
  {
    key: "Other",
    label: "Other",
    description: "Stall on other condition",
    light: OTHER_COLOR,
    dark: OTHER_COLOR
  }
];

const STALL_TYPES_BY_KEY = new Map(STALL_TYPES.map((t) => [t.key, t]));

/**
 * The {@link StallType} for a CSV column prefix. A prefix we do not know (a type
 * added by a newer vtune-lite) is surfaced with its own label in the muted gray
 * rather than dropped, so new data is never silently hidden.
 */
export function stallTypeFor(key: string): StallType {
  return (
    STALL_TYPES_BY_KEY.get(key) ?? {
      key,
      label: key,
      description: `${key} stall (not described by this profiler build)`,
      light: OTHER_COLOR,
      dark: OTHER_COLOR
    }
  );
}

/**
 * One instruction a sampled instruction reads a value from, i.e. a *producer*.
 *
 * A stall sample names the instruction that waited, which is usually not the one
 * responsible: it is waiting on a value another instruction has yet to produce. These
 * are those producers, and so the first candidates to look at when reading a `Dist` or
 * `Sbid` stall.
 *
 * `source` and `text` come from the CSV rather than being looked up here: vtune-lite
 * stores only offsets while tracing and resolves them when it writes the report, so a
 * producer arrives fully described even when it was never itself sampled.
 */
export interface Dependency {
  /** Producer's offset within the kernel, as printed, e.g. "0x00000140". */
  offset: string;
  /** Producer's source location, when the capture carried debug info. */
  source?: string;
  /** Producer's disassembled text, absent when vtune-lite could not resolve it. */
  text?: string;
}

/** One sampled instruction: where it is, what it is, and why it stalled. */
export interface StallRow {
  /** Kernel name, unquoted and undecorated (see {@link bareKernelName}). */
  kernel: string;
  /** Pid of the profiled process, from the block's identity line. */
  pid: number;
  /** vtune-lite's kernel id, from the identity line. Unique within `pid` only. */
  kernelId: number;
  /** Raw `Source` field, e.g. "gemm.cl:7:9" or "NA". */
  source: string;
  /** Disassembled instruction text, or "unknown" when IGA could not decode it. */
  instruction: string;
  /** Byte offset within the kernel, as printed, e.g. "0x00000290". */
  offset: string;
  /** Every `*[Events]` column by name, including {@link COL_ACTIVE}. */
  events: Record<string, number>;
  /**
   * Producers of the values this instruction reads, empty when it has none or the
   * capture predates the {@link COL_DEPENDS_ON} column.
   */
  dependsOn: Dependency[];
}

/** One kernel's block: the identity line and the rows under it. */
export interface StallBlock {
  /** Kernel name, unquoted and undecorated (see {@link bareKernelName}). */
  kernel: string;
  pid: number;
  kernelId: number;
  /** In file order, which is offset order. */
  rows: StallRow[];
}

/**
 * What identifies a kernel in a stall capture: its device, pid and kernel id, never its name.
 * Kernel ids restart per process and every device has its own, so any two of the three can
 * coincide between distinct kernels.
 */
export interface StallKernelId {
  /** Device index, the `N` of the `metrics_N.csv` the kernel was sampled in. */
  device: number;
  pid: number;
  kernelId: number;
}

export interface NamedKernel extends StallKernelId {
  kernel: string;
}

/** Whether two ids name the same kernel: all of (device, pid, kernel id) agree. */
export function sameKernel(a: StallKernelId, b: StallKernelId): boolean {
  return a.device === b.device && a.pid === b.pid && a.kernelId === b.kernelId;
}

/**
 * A short tag to show next to a kernel's name when other kernels share that name, so the
 * reader can tell them apart. `sameName` is every kernel with this name, `id` itself included.
 *
 *   ""                                  no other kernel is called this: nothing to add
 *   "kernel id 120"                     two GEMMs in one process and device: the kernel id tells them apart
 *   "kernel id 120 (pid 41)"            GEMMs in two processes: kernel ids restart per process
 *   "kernel id 120 (device 1)"          the same GEMM sampled on two devices
 *   "kernel id 120 (pid 41, device 1)"  both differ
 */
export function kernelIdentity(id: StallKernelId, sameName: StallKernelId[]): string {
  const others = sameName.filter((k) => !sameKernel(k, id));
  if (others.length === 0) {
    return "";
  }
  const extra: string[] = [];
  if (others.some((k) => k.pid !== id.pid)) {
    extra.push(`pid ${id.pid}`);
  }
  if (others.some((k) => k.device !== id.device)) {
    extra.push(`device ${id.device}`);
  }
  return `kernel id ${id.kernelId}${extra.length > 0 ? ` (${extra.join(", ")})` : ""}`;
}

/** A parsed stall CSV. */
export interface StallTable {
  /** Stall types present in this file, in {@link STALL_TYPES} order. */
  types: StallType[];
  /** Every block's rows, flattened in file order. */
  rows: StallRow[];
  /** The blocks in file order. Two may share a `kernel` name. */
  blocks: StallBlock[];
}

export { splitCsvLine };

/** Strip one layer of surrounding double quotes, if present. */
function unquote(s: string): string {
  const t = s.trim();
  return t.length > 1 && t.startsWith("\"") && t.endsWith("\"") ? t.slice(1, -1) : t;
}

/** Lines with CRLF, blank lines and the device banner removed. */
function contentLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.trim().length > 0 && !DEVICE_BANNER_RE.test(l.trim()));
}

/**
 * True when `head` starts with the {@link BLOCK_HEADER}. False for a perf capture's
 * `Kernel, GlobalInstanceId` blocks and for the TAB-separated table older builds wrote.
 *
 * Exported so a caller can tell whether a CSV is worth reading in full without parsing
 * it: the results tree uses it to decide whether to offer a CSV's kernels, so a file it
 * cannot render (truncated, or the wrong CSV entirely) gets no expander. Reads the head
 * of the file only, and agrees with {@link parseStallCsv} on every input.
 */
export function isSupportedHeader(head: string): boolean {
  const first = contentLines(head)[0];
  return first !== undefined && (isBlockHeader(first) || isSplitHeader(first));
}

/**
 * Whether `line` is a split report's header: `Pid, KernelId, Source, ...`. The two identity
 * columns lead and the fixed columns follow by name, so it matches neither a block header
 * (`Kernel,Pid,KernelId`) nor a perf CSV's.
 */
function isSplitHeader(line: string): boolean {
  const fields = splitCsvLine(line).map((f) => f.replace(/\s+/g, "").toLowerCase());
  return fields.length > 2 && fields[0] === "pid" && fields[1] === "kernelid" && fields.includes("source");
}

/**
 * Parse a stall CSV, or an empty table when it does not start with a block header. Columns
 * are located by name within each block, so an upstream reorder cannot shift the parse.
 * Short rows are skipped, so a partial capture still renders.
 */
export function parseStallCsv(text: string, kernels?: KernelNames): StallTable {
  const empty: StallTable = { types: [], rows: [], blocks: [] };
  if (!isSupportedHeader(text)) {
    return empty;
  }
  const lines = contentLines(text);
  if (isSplitHeader(lines[0])) {
    return parseSplitStall(lines, kernels);
  }
  const blocks: StallBlock[] = [];
  const typeKeys = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    if (!isBlockHeader(lines[i])) {
      // A row outside any block (truncated identity header): nothing to attribute it to.
      i++;
      continue;
    }
    const identity = i + 1 < lines.length ? splitCsvLine(lines[i + 1]) : [];
    const pid = Number(identity[1]);
    const kernelId = Number(identity[2]);
    if (identity.length < 3 || !Number.isInteger(pid) || !Number.isInteger(kernelId)) {
      i++;
      continue;
    }
    const block: StallBlock = { kernel: bareKernelName(identity[0]), pid, kernelId, rows: [] };
    if (i + 2 >= lines.length) {
      break;
    }
    // A block cut off before its column header: the next block's header must not be read
    // as this one's columns, nor a header without the fixed columns produce blank rows.
    if (isBlockHeader(lines[i + 2])) {
      i += 2;
      continue;
    }
    const header = splitCsvLine(lines[i + 2]);
    const columns = resolveColumns(header);
    if (columns.source < 0 || columns.offset < 0 || columns.instruction < 0) {
      i += 3;
      while (i < lines.length && !isBlockHeader(lines[i])) {
        i++;
      }
      continue;
    }
    for (const key of columns.typeKeys) {
      typeKeys.add(key);
    }
    i += 3;
    while (i < lines.length && !isBlockHeader(lines[i])) {
      const row = parseRow(splitCsvLine(lines[i]), header.length, columns, block);
      if (row) {
        block.rows.push(row);
      }
      i++;
    }
    blocks.push(block);
  }

  return tableOf(blocks, typeKeys);
}

/** Types in the canonical slot order, then any unknown ones, so the legend and per-row breakdown are stable across runs. */
function tableOf(blocks: StallBlock[], typeKeys: Set<string>): StallTable {
  const types = [
    ...STALL_TYPES.filter((t) => typeKeys.has(t.key)),
    ...[...typeKeys].filter((k) => !STALL_TYPES_BY_KEY.has(k)).map(stallTypeFor)
  ];
  return { types, rows: blocks.flatMap((b) => b.rows), blocks };
}

/**
 * A split report: one header, every row `Pid, KernelId, ...`. Rows are grouped into one block per
 * (pid, kernel id) in order of first appearance, which is the block the old shape wrote, and the
 * name comes from `kernels` (the kernel info file's rows, keyed by {@link kernelInfoKey}). A
 * kernel the file does not list is named by its id, so a missing or short kernel info file loses
 * a name, never the samples.
 */
function parseSplitStall(lines: string[], kernels: KernelNames | undefined): StallTable {
  const header = splitCsvLine(lines[0]);
  const columns = resolveColumns(header);
  if (columns.source < 0 || columns.offset < 0 || columns.instruction < 0) {
    return { types: [], rows: [], blocks: [] };
  }
  const byKernel = new Map<string, StallBlock>();
  for (const line of lines.slice(1)) {
    const fields = splitCsvLine(line);
    const pid = Number(fields[0]);
    const kernelId = Number(fields[1]);
    if (fields.length < header.length || !Number.isInteger(pid) || !Number.isInteger(kernelId)) {
      continue; // a truncated last line, or the header repeated
    }
    const key = kernelInfoKey(pid, kernelId);
    let block = byKernel.get(key);
    if (!block) {
      block = { kernel: bareKernelName(kernels?.get(key) ?? unknownKernelName(key)), pid, kernelId, rows: [] };
      byKernel.set(key, block);
    }
    const row = parseRow(fields, header.length, columns, block);
    if (row) {
      block.rows.push(row);
    }
  }
  // A kernel the kernel info file lists but no row samples still gets an empty block, as the
  // old shape wrote one: a caller whose samples all land in the shared-function pseudo-kernel
  // has none of its own, and runStallAnalysis finds those shared samples through this block.
  for (const [key, name] of kernels ?? []) {
    const [pid, kernelId] = key.split(",").map(Number);
    if (!byKernel.has(key) && Number.isInteger(pid) && Number.isInteger(kernelId)) {
      byKernel.set(key, { kernel: bareKernelName(name), pid, kernelId, rows: [] });
    }
  }
  return tableOf([...byKernel.values()], new Set(columns.typeKeys));
}

/** Where a block's column header put each field the reader wants. */
interface Columns {
  source: number;
  instruction: number;
  offset: number;
  dependsOn: number;
  /** Every `*[Events]` column, by name and index. */
  events: { name: string; index: number }[];
  /** The `<Type>` of every `<Type>Stall[Events]` column. */
  typeKeys: string[];
}

/** Index of the first of `names` that `header` holds, or -1. */
function firstIndexOf(header: string[], names: readonly string[]): number {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) {
      return index;
    }
  }
  return -1;
}

function resolveColumns(header: string[]): Columns {
  const events: { name: string; index: number }[] = [];
  const typeKeys: string[] = [];
  for (let i = 0; i < header.length; i++) {
    const name = header[i];
    if (!name.endsWith("[Events]")) {
      continue;
    }
    events.push({ name, index: i });
    const m = STALL_COLUMN_RE.exec(name);
    if (m) {
      typeKeys.push(m[1]);
    }
  }
  return {
    source: header.indexOf(COL_SOURCE),
    instruction: header.indexOf(COL_INSTRUCTION),
    offset: header.indexOf(COL_OFFSET),
    dependsOn: firstIndexOf(header, COL_DEPENDS_ON),
    events,
    typeKeys
  };
}

/** One data row, or undefined for a truncated one. */
function parseRow(fields: string[], width: number, at: Columns, block: StallBlock): StallRow | undefined {
  if (fields.length < width) {
    return undefined;
  }
  const events: Record<string, number> = {};
  for (const col of at.events) {
    const n = Number(fields[col.index]);
    events[col.name] = Number.isFinite(n) ? n : 0;
  }
  const field = (index: number): string => (index >= 0 ? fields[index] : "");
  return {
    kernel: block.kernel,
    pid: block.pid,
    kernelId: block.kernelId,
    source: field(at.source),
    instruction: field(at.instruction),
    offset: field(at.offset),
    events,
    dependsOn: at.dependsOn >= 0 ? parseDependsOn(fields[at.dependsOn]) : []
  };
}

/**
 * The bare kernel name that joins a trace slice to its stall rows. Both come from
 * `utils::Demangle`, but the trace decorates it with the launch shape:
 *
 *   trace:  "GEMM[SIMD32 {4; 4; 1} {16; 16; 1}]"
 *   CSV:    "GEMM"
 *
 * Strips the quotes, then one trailing `[SIMD…]`/`[<bytes>]`. The match is anchored
 * at the end because C++ names legitimately contain brackets (`k(int[4])`).
 * Idempotent.
 */
export function bareKernelName(name: string): string {
  return unquote(name)
    .replace(/\[(?:SIMD(?:_ANY|\d+)?\b[^[\]]*|\d+)\]$/, "")
    .trim();
}

/**
 * A kernel name shortened for a tree label or an editor tab. Mangled SYCL names run to
 * hundreds of characters and differ only near the end, so for the lambda shapes the
 * ordinal — the part that actually distinguishes them — is what is kept. Any other long
 * name falls back to a leading truncation, which CAN collapse two names that share a
 * prefix; the full name is in the tree tooltip and the panel header either way.
 *
 *   main::{lambda(auto:1)#4}                       -> main() #4
 *   run1(sycl::queue&, …)::{lambda(handler&)#2}…   -> run1() #2
 *   GEMM                                           -> GEMM
 *
 * The full name is always available elsewhere (the tree tooltip, the panel header).
 */
export function shortKernelName(kernel: string, maxLength = 40): string {
  const lambda = /^([A-Za-z_][A-Za-z0-9_]*)(?:\(|::).*\{lambda\([^)]*\)#(\d+)\}/.exec(kernel);
  if (lambda) {
    return `${lambda[1]}() #${lambda[2]}`;
  }
  return kernel.length > maxLength ? `${kernel.slice(0, maxLength - 1)}…` : kernel;
}

/** A source location parsed out of the CSV's `Source` field. */
export interface SourceRef {
  file: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column, when the debug info carried one. */
  column?: number;
}

/** Marker an older vtune-lite appended to a `Source` taken from the function's entry. Tolerated. */
const ENTRY_MARKER = " [entry]";

/**
 * A DWARF path with its `/./` segments removed: one report can spell one file
 * `/build/src/./gemm_helper.h` and `gemm_helper.h`. Both separators, for Windows captures.
 */
export function normalizeSourcePath(file: string): string {
  return file.replace(/([\\/])\.(?=[\\/])/g, "").replace(/^\.[\\/](?=.)/, "");
}

/** The last path segment, which two spellings of one file share. */
export function sourceBaseName(file: string): string {
  const parts = normalizeSourcePath(file).split(/[\\/]/);
  return parts[parts.length - 1] ?? file;
}

/**
 * Parse a `Source` field of the form `file:line[:column]`. Undefined when there is
 * no usable location: `NA` (no debug info), `unknown` (no instruction decoded), or
 * line `0`, which in DWARF means "no statement here" rather than the first line.
 */
export function parseSourceRef(source: string): SourceRef | undefined {
  let s = source.trim();
  if (s.endsWith(ENTRY_MARKER)) {
    s = s.slice(0, -ENTRY_MARKER.length).trimEnd();
  }
  if (s.length === 0 || s === "NA" || s === "unknown") {
    return undefined;
  }
  // Match the trailing 1-2 numeric parts from the end: a path may contain colons (`C:`).
  const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(s);
  if (!m) {
    return undefined;
  }
  const line = parseInt(m[2], 10);
  if (!m[1] || line <= 0) {
    return undefined;
  }
  const column = m[3] !== undefined ? parseInt(m[3], 10) : undefined;
  return { file: normalizeSourcePath(m[1]), line, column: column && column > 0 ? column : undefined };
}

/**
 * One `DependsOn` entry: `0x<offset>[ (<source>)][: <text>]`; `<source>` is `NA` without a line.
 *
 * The source group is deliberately lazy. The instruction text that follows contains
 * parentheses of its own (every one starts with an execution size, as in
 * `add (16|M0) …`), so a greedy group runs past the real closing paren and swallows
 * the whole entry.
 */
const DEPENDENCY_RE = /^(0x[0-9a-fA-F]+)(?: \((.+?)\))?(?:: (.*))?$/;

/**
 * Separator between entries. IGA writes pipes unspaced (`(16|M0)`), so instruction text never
 * contains this sequence (checked across 2147 real entries); if it ever does,
 * {@link parseDependsOn} drops what does not start with `0x` rather than misreading the row.
 */
const DEPENDENCY_SEPARATOR = " | ";

/**
 * Parse a `DependsOn` field into the producers it names, empty when it holds none.
 *
 * `NA` is vtune-lite's "no producers", which is also what an absent column yields, so
 * both reach the report as an empty list. An entry that does not parse is dropped
 * rather than throwing: a column shape a newer vtune-lite changes should cost the reader
 * that one producer, not the whole report.
 */
export function parseDependsOn(field: string): Dependency[] {
  const s = field.trim();
  if (s.length === 0 || s === "NA" || s === "unknown") {
    return [];
  }
  const deps: Dependency[] = [];
  for (const entry of s.split(DEPENDENCY_SEPARATOR)) {
    const m = DEPENDENCY_RE.exec(entry.trim());
    if (!m) {
      continue;
    }
    const source = m[2]?.trim();
    const text = m[3]?.trim();
    deps.push({
      offset: m[1],
      source: source && source !== "NA" ? source : undefined,
      text: text && text !== "unknown" ? text : undefined
    });
  }
  return deps;
}

/** Total stall events for a row, excluding {@link COL_ACTIVE} (occupancy). */
export function rowTotal(row: StallRow, types: StallType[]): number {
  let total = 0;
  for (const type of types) {
    total += row.events[`${type.key}Stall[Events]`] ?? 0;
  }
  return total;
}

/** A row's non-zero stall types, largest first — what the expander lists. */
export function rowBreakdown(
  row: StallRow,
  types: StallType[]
): { type: StallType; count: number }[] {
  return types
    .map((type) => ({ type, count: row.events[`${type.key}Stall[Events]`] ?? 0 }))
    .filter((e) => e.count > 0)
    .sort((a, b) => b.count - a.count);
}

/** How many instructions the stall report's hotspot chart ranks. */
export const TOP_STALLED = 20;

/**
 * The `n` most stalled instructions, most stalled first: what to optimize first. Ties keep
 * offset order, so the chart reads the same on every render. Rows with no stall at all are
 * left out, since a bar of zero length ranks nothing.
 */
export function topStalledRows(rows: StallRow[], types: StallType[], n = TOP_STALLED): StallRow[] {
  return rows
    .map((row) => ({ row, total: rowTotal(row, types) }))
    .filter((e) => e.total > 0)
    .sort((a, b) => b.total - a.total || parseOffset(a.row.offset) - parseOffset(b.row.offset))
    .slice(0, Math.max(n, 0))
    .map((e) => e.row);
}

/**
 * Rows by kernel name, then pid and kernel id, then numeric offset (`0x100` after `0x90`,
 * which a string sort gets wrong). Offsets are kernel-relative, so two kernels of one name
 * must not interleave.
 */
export function sortRows(rows: StallRow[]): StallRow[] {
  return [...rows].sort(
    (a, b) =>
      a.kernel.localeCompare(b.kernel) ||
      a.pid - b.pid ||
      a.kernelId - b.kernelId ||
      parseOffset(a.offset) - parseOffset(b.offset)
  );
}

/** Numeric value of an `Offset` field ("0x00000290" -> 656); 0 if unparseable. */
export function parseOffset(offset: string): number {
  const n = parseInt(offset.trim().replace(/^0x/i, ""), 16);
  return Number.isFinite(n) ? n : 0;
}

/**
 * An `Offset` field's value, or undefined when it is not hex at all. {@link parseOffset}
 * answers 0 for both "0x00000000" and a field it cannot read, which is fine where a
 * producer's offset is being compared (they are always written `0x…`) but not where one
 * identifies an instruction: every unreadable row would answer to the same offset as the
 * kernel's first.
 */
export function offsetValue(offset: string): number | undefined {
  const digits = offset.trim().replace(/^0x/i, "");
  return /^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : undefined;
}

/**
 * True when a parsed table actually has stall events to show — at least one
 * sampled instruction with a non-zero count in some stall type. A stall CSV can
 * legitimately parse to zero events (a kernel too short to be caught at a
 * sampling tick), and there is nothing to attribute in that case.
 */
export function hasStallEvents(table: Pick<StallTable, "types" | "rows">): boolean {
  return table.rows.some((row) => rowTotal(row, table.types) > 0);
}
