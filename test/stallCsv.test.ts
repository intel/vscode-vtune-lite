/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the EU-stall CSV reader. The fixtures below are trimmed from real
// `vtune-lite --stall-sampling` captures on a BMG box (the `gemm_stall_sampling` scenarios
// in the vtune-lite tree, profiler 2.4.0 @ 15f3b1d7), so the block layout, quoting and
// value shapes are the ones the extension actually has to parse.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  COL_ACTIVE,
  STALL_TYPES,
  bareKernelName,
  hasStallEvents,
  kernelIdentity,
  sameKernel,
  isSupportedHeader,
  offsetValue,
  parseDependsOn,
  parseOffset,
  parseSourceRef,
  parseStallCsv,
  rowBreakdown,
  normalizeSourcePath,
  sourceBaseName,
  splitCsvLine,
  rowTotal,
  topStalledRows,
  sortRows,
  stallTypeFor
} from "../src/stallCsv";
/** The column header every block repeats: 4 fixed columns then the 10 event columns. */
const COLUMNS =
  "Source,Offset,Instruction,DependsOn,Active[Events],PSDepStall[Events]," +
  "ControlStall[Events],PipeStall[Events],SendStall[Events],DistStall[Events]," +
  "SbidStall[Events],SyncStall[Events],InstrFetchStall[Events],OtherStall[Events]";

const EVENT_COLUMNS = [
  COL_ACTIVE,
  "PSDepStall[Events]",
  "ControlStall[Events]",
  "PipeStall[Events]",
  "SendStall[Events]",
  "DistStall[Events]",
  "SbidStall[Events]",
  "SyncStall[Events]",
  "InstrFetchStall[Events]",
  "OtherStall[Events]"
];

/** Quote a cell the way `CsvQuote` does: wrapped, with `"` doubled. */
function q(cell: string): string {
  return `"${cell.replace(/"/g, "\"\"")}"`;
}

/** Build a data line: counts are keyed by column name for readability. */
function row(
  source: string,
  offset: string,
  instruction: string,
  dependsOn: string,
  counts: Record<string, number> = {}
): string {
  const cols = EVENT_COLUMNS.map((c) => String(counts[c] ?? 0));
  return [q(source), offset, q(instruction), q(dependsOn), ...cols].join(",");
}

/** A block: identity header, identity line, column header, rows. */
function block(kernel: string, pid: number, kernelId: number, rows: string[], columns = COLUMNS): string {
  return ["Kernel,PID,Kernel ID", `${q(kernel)},${pid},${kernelId}`, columns, ...rows].join("\n");
}

// Real rows from ~/experiments-new/stall_scenario1 (gemm_stall_sampling --scenario 1, BMG,
// profiler 2.4.0 @ 15f3b1d7): one block, kernel GEMM, pid 11598, kernel id 120.
const SEND_PRODUCER =
  "0x000000a0 (gemm_single.cl:12): (W) send.ugm (1|M0) r4 r127 null:0 0xFF000000 0x6219C500 {I@1,$1}";
const SCENARIO1 = [
  "",
  block("GEMM", 11598, 120, [
    row(
      "gemm_single.cl:17:34",
      "0x000001a8",
      "(W) mul (1|M0) acc0.0<1>:d r3.8<0;1,0>:d r4.8<0;1,0>:uw {I@1}",
      `${SEND_PRODUCER} | 0x00000198 (gemm_single.cl:16:3): (W) mov (1|M0) r3.8<1>:d 0:w | ` +
        "0x00000270 (gemm_single.cl:16:29): (W) add (1|M0) r3.8<1>:d r3.8<0;1,0>:d 1:w",
      { [COL_ACTIVE]: 2, "PipeStall[Events]": 2, "InstrFetchStall[Events]": 2 }
    ),
    row(
      "gemm_single.cl:17:23",
      "0x000001c0",
      "add (32|M0) r16.0<1>:d r12.0<1;1,0>:d r3.8<0;1,0>:d {Compacted}",
      "0x00000158 (gemm_single.cl:16:21): macl (16|M16) r13.0<1>:d r11.0<1;1,0>:d r4.4<0;1,0>:d {Compacted} | " +
        "0x00000140 (NA): macl (16|M0) r12.0<1>:d r10.0<1;1,0>:d r4.4<0;1,0>:d {Compacted}",
      { [COL_ACTIVE]: 3, "PipeStall[Events]": 2 }
    ),
    row("gemm_single.cl:17:9", "0x00000290", "sync.nop null {Compacted,$3.dst}", "NA", {
      "SbidStall[Events]": 35
    }),
    row(
      "gemm_single.cl:16:3",
      "0x000002a0",
      "(W&f1.0) jmpi L424",
      "0x00000280 (gemm_single.cl:16:21): (W) cmp (32|M0) (lt)f1.0 null<1>:d r3.8<0;1,0>:d r4.4<0;1,0>:d {I@1}",
      { [COL_ACTIVE]: 3 }
    )
  ]),
  ""
].join("\n");

test("parseStallCsv reads the real scenario 1 block", () => {
  const table = parseStallCsv(SCENARIO1);
  assert.equal(table.blocks.length, 1);
  assert.equal(table.rows.length, 4);
  // Types are reported in canonical slot order, not header order.
  assert.deepEqual(
    table.types.map((t) => t.key),
    ["PSDep", "Control", "Pipe", "Send", "Dist", "Sbid", "Sync", "InstrFetch", "Other"]
  );
  const b = table.blocks[0];
  assert.equal(b.kernel, "GEMM"); // quotes stripped
  assert.equal(b.pid, 11598);
  assert.equal(b.kernelId, 120);
  assert.equal(b.rows.length, 4);

  const top = table.rows[2];
  assert.equal(top.kernel, "GEMM");
  assert.equal(top.pid, 11598);
  assert.equal(top.kernelId, 120);
  assert.equal(top.source, "gemm_single.cl:17:9");
  assert.equal(top.instruction, "sync.nop null {Compacted,$3.dst}");
  assert.equal(top.offset, "0x00000290");
  assert.deepEqual(top.dependsOn, []);
  assert.equal(rowTotal(top, table.types), 35);

  // Commas inside the quoted instruction and DependsOn cells must not split them.
  const first = table.rows[0];
  assert.equal(first.instruction, "(W) mul (1|M0) acc0.0<1>:d r3.8<0;1,0>:d r4.8<0;1,0>:uw {I@1}");
  assert.equal(first.dependsOn.length, 3);
  assert.deepEqual(first.dependsOn[0], {
    offset: "0x000000a0",
    source: "gemm_single.cl:12",
    text: "(W) send.ugm (1|M0) r4 r127 null:0 0xFF000000 0x6219C500 {I@1,$1}"
  });
  assert.equal(first.events[COL_ACTIVE], 2);
  assert.equal(first.events["InstrFetchStall[Events]"], 2);
  assert.equal(rowTotal(first, table.types), 4);

  // A producer with no source line: `(NA)` reads as no source, not a file called NA.
  const second = table.rows[1];
  assert.equal(second.dependsOn[1].offset, "0x00000140");
  assert.equal(second.dependsOn[1].source, undefined);
  assert.equal(second.dependsOn[1].text, "macl (16|M0) r12.0<1>:d r10.0<1;1,0>:d r4.4<0;1,0>:d {Compacted}");
});

// Real lines from a vtune-lite master capture (e9a69d2f, after its in-tool disassembly merged): longrun on a B570,
// `--stall-sampling --group EuStallSampling`, the first two rows of the Compute block and the first
// of the fill block. Master spells the block header `Kernel,Pid,KernelId` and the producers column
// `Dependency`; the file opens with an empty line. No `-g`, so every source is `NA`.
const MASTER = [
  "",
  "Kernel,Pid,KernelId",
  "\"(anonymous namespace)::Compute(sycl::_V1::queue&, float*, float const*, unsigned long, int)::{lambda(sycl::_V1::id<1>)#1}\",17358,122",
  "Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],ControlStall[Events],PipeStall[Events],SendStall[Events],DistStall[Events],SbidStall[Events],SyncStall[Events],InstrFetchStall[Events],OtherStall[Events]",
  "\"NA\",0x00000080,\"(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}\",\"NA\",178,0,0,18,0,0,0,0,254,25",
  "\"NA\",0x00000090,\"(W) add (1|M0) r127.0<1>:ud r127.0<0;1,0>:ud 0x0:ud {I@1}\",\"0x00000080 (NA): (W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}\",175,0,0,38,0,216,0,0,0,4",
  "",
  "Kernel,Pid,KernelId",
  "\"sycl::_V1::handler::fill<float>(void*, float const&, unsigned long)::{lambda(sycl::_V1::id<1>)#1}\",17358,120",
  "Source,Offset,Instruction,Dependency,Active[Events],PSDepStall[Events],ControlStall[Events],PipeStall[Events],SendStall[Events],DistStall[Events],SbidStall[Events],SyncStall[Events],InstrFetchStall[Events],OtherStall[Events]",
  "\"NA\",0x00000080,\"(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}\",\"NA\",2,0,0,0,0,0,0,0,6,0",
  ""
].join("\n");

test("parseStallCsv reads a vtune-lite master capture, whose header and column are renamed", () => {
  assert.equal(isSupportedHeader(MASTER), true);
  const table = parseStallCsv(MASTER);
  assert.deepEqual(
    table.blocks.map((b) => [b.pid, b.kernelId, b.rows.length]),
    [[17358, 122, 2], [17358, 120, 1]]
  );
  assert.equal(
    table.blocks[0].kernel,
    "(anonymous namespace)::Compute(sycl::_V1::queue&, float*, float const*, unsigned long, int)::{lambda(sycl::_V1::id<1>)#1}"
  );
  // `Dependency` is read as the producers column, `(NA)` and all.
  const second = table.blocks[0].rows[1];
  assert.equal(second.offset, "0x00000090");
  assert.deepEqual(second.dependsOn, [
    { offset: "0x00000080", source: undefined, text: "(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}" }
  ]);
  assert.equal(second.events["DistStall[Events]"], 216);
});

test("parseStallCsv locates columns by name, not position", () => {
  // A metric column inserted before the stall columns must not shift anything, and the
  // fixed columns may come in any order.
  const reordered = block(
    "K",
    7,
    3,
    ["0x40,\"mov (1|M0) r1\",\"f.cpp:3:7\",\"NA\",99,5,2"],
    "Offset,Instruction,Source,DependsOn,NewMetric[Events],SbidStall[Events],PipeStall[Events]"
  );
  const table = parseStallCsv(reordered);
  assert.equal(table.rows.length, 1);
  const r = table.rows[0];
  assert.equal(r.kernel, "K");
  assert.equal(r.offset, "0x40");
  assert.equal(r.source, "f.cpp:3:7");
  assert.equal(r.instruction, "mov (1|M0) r1");
  assert.equal(r.events["NewMetric[Events]"], 99);
  // Only *Stall[Events] columns become types; NewMetric is data, not a type.
  assert.deepEqual(table.types.map((t) => t.key), ["Pipe", "Sbid"]);
  assert.equal(rowTotal(r, table.types), 7);
});

test("parseStallCsv tolerates CRLF, blank lines and no trailing newline", () => {
  const messy =
    "Kernel,PID,Kernel ID\r\n\"K\",1,2\r\n" +
    COLUMNS +
    "\r\n" +
    row("f.cpp:1", "0x10", "mov (1|M0) r1", "NA", { "PipeStall[Events]": 3 }) +
    "\r\n\r\n" +
    row("f.cpp:2", "0x20", "add (1|M0) r2", "NA", { "SbidStall[Events]": 1 }); // no trailing \n
  const table = parseStallCsv(messy);
  assert.equal(table.rows.length, 2);
  // A stray \r must not survive into the last field's value.
  assert.equal(table.rows[0].events["OtherStall[Events]"], 0);
  assert.equal(table.rows[1].offset, "0x20");
});

test("splitCsvLine honours quotes, doubled quotes and embedded commas", () => {
  assert.deepEqual(splitCsvLine("\"a,b\",c,\"d \"\"e\"\" f\",,1"), ["a,b", "c", "d \"e\" f", "", "1"]);
  assert.deepEqual(splitCsvLine("\"GEMM\",11598,120"), ["GEMM", "11598", "120"]);
  // Unquoted cells are trimmed (the perf CSV pads after its commas), quoted ones kept whole.
  assert.deepEqual(splitCsvLine("\"k\", 1, 2"), ["k", "1", "2"]);
  assert.deepEqual(splitCsvLine("\" x \""), [" x "]);
  assert.deepEqual(splitCsvLine(""), [""]);
});

// Trimmed from ~/experiments-new/stall_scenario3 (3 modules, 9 kernels): two DISTINCT kernels
// both named GEMM (kernel ids 120 and 121, from gemm_single.cl and gemm_multi.cl), and
// GEMM_Call whose rows span gemm_multi.cl and a header. The case a name-keyed reader breaks on.
const SCENARIO3 = [
  block("GEMM", 12211, 120, [
    row("gemm_single.cl:17:34", "0x000001a8", "(W) mul (1|M0) acc0.0<1>:d r3.8<0;1,0>:d r4.8<0;1,0>:uw {I@1}", "NA", {
      [COL_ACTIVE]: 2
    }),
    row("gemm_single.cl:17:9", "0x00000290", "sync.nop null {Compacted,$3.dst}", "NA", { "SbidStall[Events]": 30 })
  ]),
  block("GEMM", 12211, 121, [
    row("gemm_multi.cl:42:34", "0x000001a8", "(W) mul (1|M0) acc0.0<1>:d r3.8<0;1,0>:d r4.8<0;1,0>:uw {I@1}", "NA", {
      [COL_ACTIVE]: 3,
      "PipeStall[Events]": 1
    })
  ]),
  block("GEMM_Call", 12211, 126, [
    row("NA", "0x00000180", "(W) mul (16|M0) acc0.0<1>:d r38.0<1;1,0>:d r5.8<0;1,0>:uw {I@1}", "NA", {
      "DistStall[Events]": 1
    }),
    row(
      "/localdisk/build/ze_gemm_scenarios/./gemm_helper.h:9:24",
      "0x000001e8",
      "(W) mul (1|M0) acc0.0<1>:d r4.8<0;1,0>:d r5.8<0;1,0>:uw {I@1}",
      "NA",
      { [COL_ACTIVE]: 6, "InstrFetchStall[Events]": 10 }
    )
  ]),
  ""
].join("\n");

test("parseStallCsv keeps two same-named kernels as separate blocks", () => {
  const table = parseStallCsv(SCENARIO3);
  assert.deepEqual(
    table.blocks.map((b) => [b.kernel, b.kernelId, b.rows.length]),
    [["GEMM", 120, 2], ["GEMM", 121, 1], ["GEMM_Call", 126, 2]]
  );
  // Every block carries the pid from its own identity line.
  assert.ok(table.blocks.every((b) => b.pid === 12211));
  // The flat view is file order, and every row knows which block it came from.
  assert.deepEqual(
    table.rows.map((r) => `${r.kernel}#${r.kernelId}@${r.offset}`),
    ["GEMM#120@0x000001a8", "GEMM#120@0x00000290", "GEMM#121@0x000001a8", "GEMM_Call#126@0x00000180", "GEMM_Call#126@0x000001e8"]
  );
  // Types are the union across blocks, once each.
  assert.deepEqual(table.types.map((t) => t.key), ["PSDep", "Control", "Pipe", "Send", "Dist", "Sbid", "Sync", "InstrFetch", "Other"]);
});

test("parseStallCsv skips truncated lines and handles an empty file", () => {
  const truncated = block("K", 1, 2, ["\"f.cpp:1\",0x10,\"mov\",\"NA\",0"]) + "\n";
  assert.equal(parseStallCsv(truncated).rows.length, 0);
  assert.equal(parseStallCsv(truncated).blocks.length, 1);
  assert.deepEqual(parseStallCsv(""), { types: [], rows: [], blocks: [] });
  assert.deepEqual(parseStallCsv("\n \n").rows, []);
  // An identity header with nothing under it, and one whose identity line is garbled.
  assert.deepEqual(parseStallCsv("Kernel,PID,Kernel ID\n").blocks, []);
  assert.deepEqual(parseStallCsv("Kernel,PID,Kernel ID\n\"K\",x,y\n" + COLUMNS + "\n").blocks, []);
});

test("parseStallCsv drops a block cut off before or without its column header", () => {
  // An identity header followed straight by the next block's: that header is not this
  // block's columns, and the next block must still be read.
  const cut = ["Kernel,PID,Kernel ID", "\"A\",1,2", block("B", 1, 3, [row("f.cl:1", "0x10", "mov", "NA", { "PipeStall[Events]": 1 })])].join("\n");
  assert.deepEqual(parseStallCsv(cut).blocks.map((b) => [b.kernel, b.rows.length]), [["B", 1]]);
  // A column header without the fixed columns yields no block, and its rows are skipped.
  const blank = [
    block("A", 1, 2, ["1,2"], "Foo[Events],Bar[Events]"),
    block("B", 1, 3, [row("f.cl:1", "0x10", "mov", "NA", { "PipeStall[Events]": 1 })])
  ].join("\n");
  assert.deepEqual(parseStallCsv(blank).blocks.map((b) => b.kernel), ["B"]);
});

test("Active[Events] is data, never a stall type", () => {
  const table = parseStallCsv(SCENARIO1);
  assert.ok(!table.types.some((t) => t.key === "Active"));
  const r = table.rows[1];
  assert.equal(r.events[COL_ACTIVE], 3);
  // Pipe 2 only: the Active 3 is excluded.
  assert.equal(rowTotal(r, table.types), 2);
  assert.deepEqual(
    rowBreakdown(r, table.types).map((e) => [e.type.key, e.count]),
    [["Pipe", 2]]
  );
  assert.deepEqual(
    rowBreakdown(table.rows[0], table.types).map((e) => [e.type.key, e.count]),
    [["Pipe", 2], ["InstrFetch", 2]]
  );
});

test("rowBreakdown lists only non-zero types, largest first", () => {
  const table = parseStallCsv(SCENARIO1);
  // A row with Active samples but no stalls yields nothing to show.
  assert.deepEqual(rowBreakdown(table.rows[3], table.types), []);
  assert.equal(rowTotal(table.rows[3], table.types), 0);
});

test("topStalledRows ranks by stall total, drops the unstalled and caps at n", () => {
  const table = parseStallCsv(SCENARIO1);
  const ranked = topStalledRows(table.rows, table.types);
  const totals = ranked.map((r) => rowTotal(r, table.types));
  assert.deepEqual(totals, [...totals].sort((a, b) => b - a));
  assert.ok(totals.every((t) => t > 0));
  // Row 3 has Active samples only, so it ranks nothing.
  assert.ok(!ranked.includes(table.rows[3]));
  assert.equal(ranked[0], table.rows[2]);
  assert.equal(topStalledRows(table.rows, table.types, 1).length, 1);
  assert.deepEqual(topStalledRows(table.rows, table.types, 0), []);
});

test("topStalledRows breaks a tie by offset, so the order is stable", () => {
  const table = parseStallCsv(SCENARIO1);
  const [a, b] = [table.rows[0], table.rows[1]];
  const tieA = { ...a, offset: "0x00000020", events: { "SbidStall[Events]": 5 } };
  const tieB = { ...b, offset: "0x00000010", events: { "SbidStall[Events]": 5 } };
  const ranked = topStalledRows([tieA, tieB], table.types);
  assert.deepEqual(ranked.map((r) => r.offset), ["0x00000010", "0x00000020"]);
});

test("isSupportedHeader tells the three metrics_<N>.csv shapes apart from the head alone", () => {
  // The results tree uses this to decide whether to offer a CSV's kernels, so it must
  // agree with parseStallCsv on every shape without reading the whole file.
  assert.equal(isSupportedHeader("Kernel,PID,Kernel ID"), true);
  // Master's spelling, and the two compared loosely: the header has already been renamed once.
  assert.equal(isSupportedHeader("Kernel,Pid,KernelId"), true);
  assert.equal(isSupportedHeader("\nkernel, pid, kernel id\n"), true);
  assert.equal(isSupportedHeader(MASTER), true);
  assert.equal(isSupportedHeader(SCENARIO1), true);
  // Blank lines, CRLF and the stdout-only device banner before the first block do not
  // change the verdict.
  assert.equal(isSupportedHeader("\r\nKernel,PID,Kernel ID\r\n"), true);
  assert.equal(isSupportedHeader("\n=== Device #0 Metrics ===\nKernel,PID,Kernel ID\n"), true);
  // A perf (-k) capture: also blocks, but the identity header names an instance, and there
  // is no instruction text to attribute anything to.
  assert.equal(
    isSupportedHeader("\nKernel, GlobalInstanceId\n\"zeCommandListAppendMemoryCopy(M2D)[4194304]\", 1\nGpuTime[ns], GpuCoreClocks[cycles]\n"),
    false
  );
  // The TAB-separated table vtune-lite wrote before it had blocks.
  assert.equal(isSupportedHeader("Kernel\tSource\tInstruction\tOffset\tActive[Events]\n\"GEMM\"\tgemm.cl:1\tsync.nop null\t0x0\t1"), false);
  // Older still: comma-separated, keyed by IP.
  assert.equal(isSupportedHeader("Kernel, IP[Address], Active[Events], OtherStall[Events]\nk,80,0,1"), false);
  assert.equal(isSupportedHeader(""), false);
  for (const text of [
    SCENARIO1,
    SCENARIO3,
    MASTER,
    "\nKernel, GlobalInstanceId\n\"k\", 1\nGpuTime[ns]\n1\n",
    "Kernel\tInstruction\tOffset\tSbidStall[Events]\n\"k\"\tmov\t0x40\t5",
    ""
  ]) {
    const table = parseStallCsv(text);
    assert.equal(isSupportedHeader(text), table.blocks.length > 0);
  }
});

test("parseDependsOn keeps the instruction text whole", () => {
  // The greedy-group trap: every producer's text carries an execution size in
  // parentheses, so a greedy source group runs past the real ")" and eats the entry.
  const deps = parseDependsOn(
    "0x00000168 (grf.cpp:41:35): add (16|M0) acc0.0<1>:f r11.0<1;1,0>:f r14.0<1;1,0>:f"
  );
  assert.equal(deps.length, 1);
  assert.equal(deps[0].source, "grf.cpp:41:35");
  assert.equal(deps[0].text, "add (16|M0) acc0.0<1>:f r11.0<1;1,0>:f r14.0<1;1,0>:f");
});

test("parseDependsOn handles absent, partial and unparseable entries", () => {
  assert.deepEqual(parseDependsOn("NA"), []);
  assert.deepEqual(parseDependsOn(""), []);
  assert.deepEqual(parseDependsOn("   "), []);

  // A producer vtune-lite could not resolve to an instruction: offset alone.
  assert.deepEqual(parseDependsOn("0x00000140"), [
    { offset: "0x00000140", source: undefined, text: undefined }
  ]);
  // Text but no source: the capture had no debug info for that instruction.
  assert.deepEqual(parseDependsOn("0x00000140: mov (1|M0) r1"), [
    { offset: "0x00000140", source: undefined, text: "mov (1|M0) r1" }
  ]);
  // A garbled entry costs its own producer, not the whole list.
  assert.deepEqual(parseDependsOn("not-an-offset | 0x20: mov (1|M0) r1"), [
    { offset: "0x20", source: undefined, text: "mov (1|M0) r1" }
  ]);
});

test("a producer joins its row by offset value, not by spelling", () => {
  // Producers and rows are matched numerically: vtune-lite pads both to 8 digits today,
  // but a shorter spelling of the same offset must still find the row.
  assert.equal(parseOffset("0x140"), parseOffset("0x00000140"));
  assert.equal(parseOffset("0x00000290"), 656);
  assert.equal(parseOffset("garbage"), 0);
});

test("bareKernelName strips the trace's launch-shape decoration", () => {
  // The join key between a trace slice and the stall CSV: the trace decorates the
  // name with SIMD/group counts (GetZeKernelCommandName), the CSV does not.
  assert.equal(bareKernelName("\"GEMM[SIMD32 {4; 4; 1} {16; 16; 1}]\""), "GEMM");
  assert.equal(bareKernelName("\"zeCommandListAppendMemoryCopy(M2D)[65536]\""), "zeCommandListAppendMemoryCopy(M2D)");
  assert.equal(bareKernelName("\"k[SIMD_ANY {1; 1; 1} {8; 1; 1}]\""), "k");
  // Idempotent: the CSV's own (already bare) name is unchanged.
  assert.equal(bareKernelName("GEMM"), "GEMM");
  assert.equal(bareKernelName("\"GEMM\""), "GEMM");
});

test("kernelIdentity tells a kernel from the others of its name, and says nothing for an unshared one", () => {
  const gemm = { device: 0, pid: 41, kernelId: 120 };
  assert.equal(kernelIdentity(gemm, [gemm]), "");
  // Two modules of one process compiled it: the kernel id alone tells them apart.
  assert.equal(kernelIdentity(gemm, [gemm, { ...gemm, kernelId: 125 }]), "kernel id 120");
  // Two processes, kernel ids restarting in each: the pid has to join it.
  assert.equal(kernelIdentity(gemm, [gemm, { ...gemm, pid: 42 }]), "kernel id 120 (pid 41)");
  // The same pid and kernel id on two devices are two kernels: the device has to join it.
  assert.equal(kernelIdentity(gemm, [gemm, { ...gemm, device: 1 }]), "kernel id 120 (device 0)");
  assert.equal(kernelIdentity(gemm, [gemm, { device: 1, pid: 42, kernelId: 120 }]), "kernel id 120 (pid 41, device 0)");
});

test("sameKernel needs the device, the pid and the kernel id to agree", () => {
  const k = { device: 0, pid: 41, kernelId: 120 };
  assert.equal(sameKernel(k, { ...k }), true);
  assert.equal(sameKernel(k, { ...k, device: 1 }), false);
  assert.equal(sameKernel(k, { ...k, pid: 42 }), false);
  assert.equal(sameKernel(k, { ...k, kernelId: 121 }), false);
});

test("bareKernelName preserves brackets inside C++ names", () => {
  // The strip is anchored at the end precisely because these are legitimate.
  assert.equal(bareKernelName("\"k(int[4])[SIMD16 {1; 1; 1} {64; 1; 1}]\""), "k(int[4])");
  assert.equal(bareKernelName("\"foo<std::array<int,3>>[SIMD32 {2; 2; 2} {8; 8; 1}]\""), "foo<std::array<int,3>>");
  assert.equal(bareKernelName("k(int[4])"), "k(int[4])");
  // A real SYCL lambda name round-trips through decoration and back.
  const sycl =
    "run1(sycl::_V1::queue&, float*)::{lambda(sycl::_V1::handler&)#1}::operator()" +
    "(sycl::_V1::handler&) const::{lambda(sycl::_V1::item<1, true>)#1}";
  assert.equal(bareKernelName(`"${sycl}[SIMD32 {1; 1; 1} {256; 1; 1}]"`), sycl);
  assert.equal(bareKernelName(sycl), sycl);
});

test("parseSourceRef parses file:line[:column]", () => {
  assert.deepEqual(parseSourceRef("gemm.cl:7:9"), { file: "gemm.cl", line: 7, column: 9 });
  assert.deepEqual(parseSourceRef("gemm.cl:1"), { file: "gemm.cl", line: 1, column: undefined });
  assert.deepEqual(parseSourceRef("/abs/path/graph.cpp:21:35"), {
    file: "/abs/path/graph.cpp",
    line: 21,
    column: 35
  });
  // A Windows drive letter must not be mistaken for the line separator.
  assert.deepEqual(parseSourceRef("C:\\src\\k.cpp:12"), {
    file: "C:\\src\\k.cpp",
    line: 12,
    column: undefined
  });
});

test("parseSourceRef rejects locations that would be dead links", () => {
  // vtune-lite's placeholder when the kernel carries no debug line info.
  assert.equal(parseSourceRef("NA"), undefined);
  assert.equal(parseSourceRef("unknown"), undefined);
  assert.equal(parseSourceRef(""), undefined);
  assert.equal(parseSourceRef("   "), undefined);
  // DWARF line 0 means "no statement here" — seen in the real ze_gemm capture as
  // `gemm.cl:0`; it must not resolve to the first line of the file.
  assert.equal(parseSourceRef("gemm.cl:0"), undefined);
  // No line number at all.
  assert.equal(parseSourceRef("gemm.cl"), undefined);
});

test("parseSourceRef tolerates the [entry] marker and normalises /./ segments", () => {
  assert.deepEqual(parseSourceRef("gemm.cl:6:21 [entry]"), { file: "gemm.cl", line: 6, column: 21 });
  // The DWARF reader resolves the first unit through the compilation directory, which is
  // how a real capture spells this file (scenario 3, GEMM_Call).
  assert.deepEqual(parseSourceRef("/localdisk/build/ze_gemm_scenarios/./gemm_helper.h:9:24"), {
    file: "/localdisk/build/ze_gemm_scenarios/gemm_helper.h",
    line: 9,
    column: 24
  });
});

test("normalizeSourcePath and sourceBaseName agree across the two spellings of one file", () => {
  assert.equal(normalizeSourcePath("/a/./b/./c.h"), "/a/b/c.h");
  assert.equal(normalizeSourcePath("./c.h"), "c.h");
  assert.equal(normalizeSourcePath("c.h"), "c.h");
  assert.equal(normalizeSourcePath("C:\\src\\.\\k.cpp"), "C:\\src\\k.cpp");
  // A file literally named "." plus an extension is not a segment.
  assert.equal(normalizeSourcePath("/a/.hidden/c.h"), "/a/.hidden/c.h");
  assert.equal(sourceBaseName("/localdisk/build/ze_gemm_scenarios/./gemm_helper.h"), "gemm_helper.h");
  assert.equal(sourceBaseName("gemm_helper.h"), "gemm_helper.h");
  assert.equal(sourceBaseName("C:\\src\\k.cpp"), "k.cpp");
});

test("offsetValue answers undefined where parseOffset answers zero", () => {
  // The distinction the .asm merge rests on: `parseOffset` is for comparing a producer's
  // offset, which is always written `0x…`, while `offsetValue` identifies an instruction, and
  // every unreadable row answering to 0 would put them all at the kernel's first instruction.
  assert.equal(offsetValue("0x00000010"), 16);
  assert.equal(offsetValue("0X10"), 16);
  assert.equal(offsetValue(" 0x1f "), 31);
  assert.equal(offsetValue("00000000"), 0);
  for (const bad of ["unknown", "NA", "", "0x", "0xzz", "16?"]) {
    assert.equal(offsetValue(bad), undefined, bad);
  }
  // What `parseOffset` answers instead: 0 for most of them, and for a field that merely starts
  // as hex, the number it starts with. Either would place a row at an instruction that is not
  // the one it belongs to.
  for (const bad of ["unknown", "NA", "", "0x", "0xzz"]) {
    assert.equal(parseOffset(bad), 0, bad);
  }
  assert.equal(parseOffset("16?"), 22);
  // A real zero offset is a value, not a failure, and the two agree on it.
  assert.equal(offsetValue("0x00000000"), 0);
  assert.equal(parseOffset("0x00000000"), 0);
});

test("sortRows groups by kernel then orders offsets numerically", () => {
  const table = parseStallCsv(SCENARIO1);
  const shuffled = [table.rows[2], table.rows[0], table.rows[3], table.rows[1]];
  // 0x1c0 must follow 0x1a8, not sort as strings.
  assert.deepEqual(
    sortRows(shuffled).map((r) => r.offset),
    ["0x000001a8", "0x000001c0", "0x00000290", "0x000002a0"]
  );
});

test("sortRows keeps each kernel's instructions together, and same-named kernels apart", () => {
  // Offsets are kernel-relative, so interleaving two kernels by offset alone would scramble
  // both flows. Scenario 3's two GEMMs share a name and an offset, so the kernel id is what
  // keeps them apart.
  const two = [
    block("beta", 1, 2, [row("f.cpp:9", "0x10", "c", "NA"), row("f.cpp:8", "0x08", "d", "NA")]),
    block("alpha", 1, 3, [row("f.cpp:1", "0x20", "a", "NA"), row("f.cpp:2", "0x10", "b", "NA")])
  ].join("\n");
  assert.deepEqual(
    sortRows(parseStallCsv(two).rows).map((r) => `${r.kernel}@${r.offset}`),
    ["alpha@0x10", "alpha@0x20", "beta@0x08", "beta@0x10"]
  );
  assert.deepEqual(
    sortRows(parseStallCsv(SCENARIO3).rows).map((r) => `${r.kernel}#${r.kernelId}@${r.offset}`),
    ["GEMM#120@0x000001a8", "GEMM#120@0x00000290", "GEMM#121@0x000001a8", "GEMM_Call#126@0x00000180", "GEMM_Call#126@0x000001e8"]
  );
});

test("STALL_TYPES is a fixed 9-slot order with Other last", () => {
  // The order is the color-safety mechanism (adjacent-pair CVD separation is
  // validated against it), so pin it.
  assert.deepEqual(
    STALL_TYPES.map((t) => t.key),
    ["PSDep", "Control", "Pipe", "Send", "Dist", "Sbid", "Sync", "InstrFetch", "Other"]
  );
  // Other is the catch-all bucket, so it wears the muted gray rather than a 9th hue.
  const other = STALL_TYPES[8];
  assert.equal(other.light, other.dark);
  // Every named slot has distinct light/dark steps or an intentionally shared one.
  assert.equal(new Set(STALL_TYPES.slice(0, 8).map((t) => t.light)).size, 8);
});

test("stallTypeFor surfaces an unknown upstream type instead of dropping it", () => {
  assert.equal(stallTypeFor("Sbid").label, "Sbid");
  const future = stallTypeFor("BrandNew");
  assert.equal(future.label, "BrandNew");
  assert.equal(future.light, STALL_TYPES[8].light); // muted gray
  // And it is parsed out of a CSV that carries it.
  const table = parseStallCsv(
    block("K", 1, 2, ["\"f.cl:1\",0x10,\"mov r1\",\"NA\",7"], "Source,Offset,Instruction,DependsOn,BrandNewStall[Events]")
  );
  assert.deepEqual(table.types.map((t) => t.key), ["BrandNew"]);
  assert.equal(rowTotal(table.rows[0], table.types), 7);
});

test("hasStallEvents is false when the CSV parses but records nothing", () => {
  // A capture where nothing was sampled: right format, nothing to attribute, so
  // there is no second view to offer and the click must not prompt.
  const noEvents = block("K", 1, 2, [
    row("f.cpp:1", "0x10", "mov (1|M0) r1", "NA"),
    row("f.cpp:2", "0x20", "add (1|M0) r2", "NA", { [COL_ACTIVE]: 42 })
  ]);
  const table = parseStallCsv(noEvents);
  assert.equal(table.rows.length, 2);
  assert.equal(hasStallEvents(table), false);
  // A block with a header and no rows likewise.
  assert.equal(hasStallEvents(parseStallCsv(block("K", 1, 2, []) + "\n")), false);
  // One non-zero event anywhere is enough.
  assert.equal(hasStallEvents(parseStallCsv(SCENARIO1)), true);
});
