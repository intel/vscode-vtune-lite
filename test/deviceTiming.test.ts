/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the device_timing.txt reader. The fixtures are exact excerpts of real
// vtune-lite reports (the `graph` SYCL test and the `cl_gemm` OpenCL test), so the column
// padding, the quoting, the comma-bearing mangled names and the section markers are the
// ones the extension actually has to parse.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { KernelTiming, formatTimingValue, parseDeviceTiming } from "../src/deviceTiming";
import { bareKernelName } from "../src/stallCsv";

/**
 * A real L0 report: three SYCL kernels plus two memory copies, then the Kernel
 * Properties section that follows the timing table and carries its own `Kernel,`
 * header. Names are right-padded to the longest one, as vtune-lite prints them.
 */
const L0_REPORT = `
=== Device Timing Summary ===

                Total Execution Time (ns):             99068044
    Total Device Time for L0 backend (ns):                35302

== L0 Backend ==

                                                                        Kernel,        Calls,            Time (ns),     Time (%),         Average (ns),             Min (ns),             Max (ns)
"run1(sycl::_V1::queue&, float*, float*, float*, float*, int)::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::{lambda(sycl::_V1::item<1, true>)#1}[SIMD32 {16; 1; 1} {1024; 1; 1}]",            6,                15309,    43.365814,                 2551,                 2291,                 3854
"run1(sycl::_V1::queue&, float*, float*, float*, float*, int)::{lambda(sycl::_V1::handler&)#2}::operator()(sycl::_V1::handler&) const::{lambda(sycl::_V1::item<1, true>)#1}[SIMD32 {16; 1; 1} {1024; 1; 1}]",            6,                 9267,    26.250637,                 1544,                 1145,                 2291
                                   "zeCommandListAppendMemoryCopy(M2D)[65536]",            1,                 4166,    11.801031,                 4166,                 4166,                 4166


=== Kernel Properties ===

                                                                        Kernel, Compiled, SIMD, Number of Arguments, SLM Per Work Group, Private Memory Per Thread, Spill Memory Per Thread, Register File Size Per Thread
"run1(sycl::_V1::queue&, float*, float*, float*, float*, int)::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::{lambda(sycl::_V1::item<1, true>)#1}[SIMD32 {16; 1; 1} {1024; 1; 1}]",      JIT,   32,                   2,                  0,                         0,                       0,                           128
`;

/** The OpenCL variant: a different backend heading and unquoted, short names. */
const CL_REPORT = `
=== Device Timing Summary ===

                Total Execution Time (ns):             70134732
Total Device Time for CL GPU backend (ns):             15485982

== CL GPU Backend ==

              Kernel,       Calls,           Time (ns),    Time (%),        Average (ns),            Min (ns),            Max (ns)
                GEMM,           4,            12749478,       82.32,             3187369,             3178541,             3205625
clEnqueueWriteBuffer,           8,             2407704,       15.54,              300963,              207604,              641458
`;

/** A row's columns as `label=value`, for asserting the whole shape at once. */
function columns(row: KernelTiming): string[] {
  return row.columns.map((c) => `${c.label}=${c.value}`);
}

/** One column's value by header label — what a consumer needing a specific one does. */
function value(row: KernelTiming, label: string): number | undefined {
  return row.columns.find((c) => c.label === label)?.value;
}

test("every column is read off the header, in file order", () => {
  const rows = parseDeviceTiming(L0_REPORT);
  assert.equal(rows.length, 3);
  // No column is hard-coded: the labels come from the report itself.
  assert.deepEqual(columns(rows[0]), [
    "Calls=6",
    "Time (ns)=15309",
    "Time (%)=43.365814",
    "Average (ns)=2551",
    "Min (ns)=2291",
    "Max (ns)=3854"
  ]);
});

test("a column vtune-lite adds later needs no code change", () => {
  // The whole point of reading the header: an unfamiliar metric flows through.
  const withNewColumn = `
== L0 Backend ==

  Kernel,  Calls,  Time (ns),  Time (%),  Average (ns),  Min (ns),  Max (ns),  Spills
  "GEMM",      6,      15309, 43.365814,          2551,      2291,      3854,      12
`;
  const rows = parseDeviceTiming(withNewColumn);
  assert.equal(rows.length, 1);
  assert.equal(value(rows[0], "Spills"), 12);
  assert.equal(rows[0].columns.length, 7);
});

test("a column vtune-lite drops later also needs no code change", () => {
  const fewerColumns = `
== L0 Backend ==

  Kernel,  Calls,  Time (ns)
  "GEMM",      6,      15309
`;
  const rows = parseDeviceTiming(fewerColumns);
  assert.deepEqual(columns(rows[0]), ["Calls=6", "Time (ns)=15309"]);
});

test("a mangled name containing commas survives intact", () => {
  // The reason rows are parsed right-to-left: this name has five commas of its own.
  const rows = parseDeviceTiming(L0_REPORT);
  assert.ok(rows[0].name.startsWith("run1(sycl::_V1::queue&, float*, float*, float*, float*, int)"));
  assert.ok(rows[0].name.endsWith("[SIMD32 {16; 1; 1} {1024; 1; 1}]"));
  // Quotes stripped, padding trimmed.
  assert.ok(!rows[0].name.startsWith("\""));
  assert.equal(rows[0].name, rows[0].name.trim());
});

test("rows join to stall-CSV kernels through bareKernelName", () => {
  // The launch-shape suffix is what differs between the two files; both go through
  // the same normalizer, which is what makes the join work.
  const rows = parseDeviceTiming(L0_REPORT);
  const bare = bareKernelName(rows[0].name);
  assert.ok(!bare.includes("[SIMD32"));
  assert.ok(bare.endsWith("{lambda(sycl::_V1::item<1, true>)#1}"));
  // Idempotent, so a CSV name already lacking the suffix maps to the same key.
  assert.equal(bareKernelName(bare), bare);
});

test("the Kernel Properties section does not leak rows", () => {
  // It follows the timing table and has its own `Kernel,` header line; a parse that
  // did not stop at `=== … ===` would emit its rows too.
  const rows = parseDeviceTiming(L0_REPORT);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.columns.every((c) => Number.isFinite(c.value))));
  // "JIT" would have become a name if the properties table had been parsed.
  assert.ok(!rows.some((r) => r.name.includes("JIT")));
});

test("rows keep vtune-lite's own descending-time order", () => {
  const rows = parseDeviceTiming(L0_REPORT);
  assert.deepEqual(rows.map((r) => value(r, "Time (ns)")), [15309, 9267, 4166]);
});

test("non-kernel device work is returned, for the caller to filter", () => {
  // Memory copies are real device time and belong in the report; excluding them is
  // the tree's decision (they have no stall rows), not the parser's.
  const rows = parseDeviceTiming(L0_REPORT);
  assert.ok(rows.some((r) => r.name.startsWith("zeCommandListAppendMemoryCopy")));
});

test("the OpenCL backend heading and unquoted names parse the same", () => {
  const rows = parseDeviceTiming(CL_REPORT);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "GEMM");
  assert.equal(value(rows[0], "Calls"), 4);
  assert.equal(value(rows[0], "Time (ns)"), 12749478);
  assert.equal(value(rows[0], "Time (%)"), 82.32);
  assert.equal(rows[1].name, "clEnqueueWriteBuffer");
});

test("a summary-only report yields no rows rather than throwing", () => {
  // Real shape from a session-mode run that recorded no device work: the header is
  // written but no backend section follows.
  const summaryOnly = `
=== Device Timing Summary ===

                Total Execution Time (ns):             43682803

`;
  assert.deepEqual(parseDeviceTiming(summaryOnly), []);
});

test("unparseable input degrades to no timing", () => {
  // Timing is decoration on the stall report, so nothing here may throw.
  assert.deepEqual(parseDeviceTiming(""), []);
  assert.deepEqual(parseDeviceTiming("garbage\nmore garbage"), []);
  // A header with no rows under it.
  assert.deepEqual(
    parseDeviceTiming("== L0 Backend ==\n\nKernel,  Calls,  Time (ns)\n"),
    []
  );
  // A row whose numeric fields are not numbers is skipped, not emitted.
  assert.deepEqual(
    parseDeviceTiming("Kernel,  Calls,  Time (ns),  Time (%),  Average (ns),  Min (ns),  Max (ns)\n" +
      "k, a, b, c, d, e, f\n"),
    []
  );
});

test("a short row is skipped without ending the table", () => {
  const text =
    "== L0 Backend ==\n\n" +
    "Kernel,  Calls,  Time (ns),  Time (%),  Average (ns),  Min (ns),  Max (ns)\n" +
    "truncated, 1, 2\n" +
    "good, 3, 400, 50.0, 133, 100, 200\n";
  const rows = parseDeviceTiming(text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "good");
  assert.equal(value(rows[0], "Calls"), 3);
});

test("CRLF line endings parse", () => {
  const rows = parseDeviceTiming(CL_REPORT.replace(/\n/g, "\r\n"));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "GEMM");
  assert.equal(value(rows[0], "Max (ns)"), 3205625);
});

test("formatTimingValue distinguishes counts from shares by the value itself", () => {
  // No column name is consulted: integers (counts, nanoseconds) get separators, and
  // fractional values (shares) get two decimals.
  assert.equal(formatTimingValue(1413644), "1,413,644");
  assert.equal(formatTimingValue(6), "6");
  assert.equal(formatTimingValue(89.663857), "89.66");
  assert.equal(formatTimingValue(0.462386), "0.46");
  // A whole-numbered share still reads as a count, which is the honest rendering of a
  // value the file wrote without a fraction.
  assert.equal(formatTimingValue(100), "100");
});
