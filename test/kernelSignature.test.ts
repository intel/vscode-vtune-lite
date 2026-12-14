/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the `--no-kernel-signature` name and the timing join that uses it. The
// stripping cases are transcribed verbatim from vtune-lite's own unit test
// (`test/cpp_test/kernel_signature/kernel_signature_test.cpp`), so a change there shows up as a
// failure here. The join is checked on a real `--stall-sampling --no-kernel-signature -d`
// capture (`NOSIG_TIMING`, `NOSIG_INFO`, `NOSIG_METRICS` at the end). The other timing rows are
// hand-written for the cases no capture has (ambiguity, exact over stripped): their names follow
// the shape vtune-lite's GPU test asserts for a `-d` report with the option.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { findKernelTiming, kernelTimingIndex, stripKernelSignature } from "../src/kernelSignature";
import { parseDeviceTiming, type KernelTiming } from "../src/deviceTiming";
import { kernelsOfDevice, parseKernelInfo } from "../src/kernelInfoCsv";
import { parseStallCsv } from "../src/stallCsv";

const CCL = "allreduce_small_impl(void const**, void**, unsigned long, ccl::v1::datatype, ccl::v1::reduction, ccl_comm*, ccl_stream*, std::vector<ccl::event> const&)::{lambda(std::vector<ccl::event>)#1}::operator()<8, 16, 1, 1, sycl::_V1::vec<int, 4> >(std::vector<ccl::event>) const::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::{lambda(sycl::_V1::nd_item<1>)#1}";

const UPSTREAM_CASES: [string, string][] = [
  [CCL, "allreduce_small_impl()"],
  ["main::{lambda(int)#1}::operator()", "main()"],
  ["main::{lambda(auto:1)#4}", "main()"],
  ["main::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::{lambda(sycl::_V1::nd_item<1>)#1}", "main()"],
  ["MyKernel", "MyKernel()"],
  ["main::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::MyKernel", "main::MyKernel()"],
  ["ns::Kernel<int>", "ns::Kernel()"],
  ["a::b::Kernel<std::pair<int, int> >", "a::b::Kernel()"],
  ["foo(int)::Kernel<8, sycl::_V1::vec<int, 4> >", "foo::Kernel()"],
  ["ns::Class::method(int, float) const", "ns::Class::method()"],
  ["ns::foo<int>(int)", "ns::foo()"],
  ["gemm", "gemm()"],
  ["", ""],
  ["(anonymous)", "(anonymous)"],
  ["{lambda()#1}", "{lambda()#1}"],
  ["ns::Class::operator<(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator<<(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator<=(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator<=>(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator<<=(int)::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator>(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator>>(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator>=(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator>>=(int)::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator()(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator< <int>(int) const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator target::Value() const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator int*() const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator target::Value const&() const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator std::vector<ns::Value, std::allocator<ns::Value> >() const::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator target::Value() const::{lambda()#1}", "ns::Class()"],
  ["ns::Class::operator new[](unsigned long)::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator delete(void*)::Kernel", "ns::Class::Kernel()"],
  ["ns::Class::operator<(int) const::{lambda()#1}", "ns::Class()"],
  ["(anonymous namespace)::foo(int)::{lambda()#1}", "(anonymous namespace)::foo()"],
  ["(anonymous namespace)::Kernel", "(anonymous namespace)::Kernel()"],
  ["ns::(anonymous namespace)::Kernel<int>", "ns::(anonymous namespace)::Kernel()"],
  ["(anonymous namespace)::{lambda()#1}", "(anonymous namespace)::{lambda()#1}"],
  ["ns::operator_kernel<int>", "ns::operator_kernel()"],
  ["operator_kernel", "operator_kernel()"],
  ["ns::operatorKernel(int)", "ns::operatorKernel()"],
  ["ns::my_operator::Kernel", "ns::my_operator::Kernel()"],
  ["ns::operator_kernel<int>::{lambda()#1}", "ns::operator_kernel()"]
];

test("stripKernelSignature: every case of vtune-lite's own unit test", () => {
  for (const [input, expected] of UPSTREAM_CASES) {
    assert.equal(stripKernelSignature(input), expected, input);
  }
});

test("stripKernelSignature: kernels differing only in template arguments strip alike", () => {
  assert.equal(stripKernelSignature("ns::Kernel<int>"), stripKernelSignature("ns::Kernel<float>"));
});

// The stall kernel info name of the dpc_gemm capture (out_stall, kernelinfo_0.csv).
const GEMM =
  "RunAndCheck(sycl::_V1::queue, std::vector<float, std::allocator<float> > const&, std::vector<float, std::allocator<float> > const&, " +
  "std::vector<float, std::allocator<float> >&, unsigned int, float)::{lambda(sycl::_V1::handler&)#1}::operator()(sycl::_V1::handler&) const::__GEMM";

function row(name: string, ns: number): KernelTiming {
  return { name, columns: [{ label: "Calls", value: 1 }, { label: "Time (ns)", value: ns }] };
}

test("findKernelTiming: the full name still matches by its bare name, launch shape dropped", () => {
  const rows = [row(`${GEMM}[SIMD32 {1; 1024; 1} {1024; 1; 1}]`, 10)];
  assert.equal(findKernelTiming(rows, GEMM)?.columns[1].value, 10);
});

test("findKernelTiming: a --no-kernel-signature report is matched on the stripped name (hand-written row)", () => {
  assert.equal(stripKernelSignature(GEMM), "RunAndCheck::__GEMM()");
  const rows = [
    row("zeCommandListAppendMemoryCopy(M2D)[4194304]", 1),
    row("RunAndCheck::__GEMM()[SIMD32 {1; 1024; 1} {1024; 1; 1}]", 20)
  ];
  assert.equal(findKernelTiming(rows, GEMM)?.columns[1].value, 20);
});

test("findKernelTiming: an exact match wins over a stripped one", () => {
  const rows = [row("ns::Kernel()", 1), row("ns::Kernel<int>", 2)];
  assert.equal(findKernelTiming(rows, "ns::Kernel<int>")?.columns[1].value, 2);
});

test("findKernelTiming: no row when the stripped name is ambiguous (hand-written)", () => {
  // Two rows of one stripped name: vtune-lite aggregates by the full name.
  const twoRows = [row("ns::Kernel()", 1), row("ns::Kernel()", 2)];
  assert.equal(findKernelTiming(twoRows, "ns::Kernel<int>"), undefined);
  // One row, but another kernel of the process strips to the same name.
  const oneRow = [row("ns::Kernel()", 1)];
  assert.equal(findKernelTiming(oneRow, "ns::Kernel<int>", ["ns::Kernel<int>", "ns::Kernel<float>"]), undefined);
  assert.equal(findKernelTiming(oneRow, "ns::Kernel<int>", ["ns::Kernel<int>", "other"])?.columns[1].value, 1);
});

test("findKernelTiming: a name with nothing to strip has no fallback", () => {
  assert.equal(findKernelTiming([row("gemm()", 1)], "{lambda()#1}"), undefined);
  assert.equal(findKernelTiming([], GEMM), undefined);
});

test("kernelTimingIndex: a kernel with no samples still makes the stripped name ambiguous (hand-written)", () => {
  // ns::Kernel<float> is a kernel-info-only block: no tree node, but it strips alike.
  const lookup = kernelTimingIndex([row("ns::Kernel()", 1)], ["ns::Kernel<int>", "ns::Kernel<float>"]);
  assert.equal(lookup("ns::Kernel<int>"), undefined);
});

test("kernelTimingIndex: answers each kernel of a process from one index", () => {
  const rows = [row(`${GEMM}[SIMD32 {1; 1024; 1} {1024; 1; 1}]`, 10), row("a::B()", 2), row("zeCommandListAppendMemoryCopy(M2D)[4194304]", 3)];
  const lookup = kernelTimingIndex(rows, [GEMM, "a::B<int>"]);
  assert.equal(lookup(GEMM)?.columns[1].value, 10);
  assert.equal(lookup("a::B<int>")?.columns[1].value, 2);
  assert.equal(lookup("missing"), undefined);
});

// A real `--stall-sampling --no-kernel-signature -d --result-dir` capture of dpc_gemm (gpu 1024 4)
// on an Arc B580 (xe, kernel 6.17): device_timing.txt verbatim, kernelinfo_0.csv verbatim, and the
// header plus first row of metrics_0.csv. The timing report prints the stripped name, the stall
// kernel info the full one.
const NOSIG_TIMING = `=== Device Timing Summary ===

                Total Execution Time (ns):            238474421
    Total Device Time for L0 backend (ns):             26648847

== L0 Backend ==

                              Kernel,        Calls,            Time (ns),     Time (%),         Average (ns),             Min (ns),             Max (ns)
             "RunAndCheck::__GEMM()",            4,             21112499,    79.224815,              5278124,              3622500,              6708437
"zeCommandListAppendMemoryCopy(M2D)",           12,              4351297,    16.328274,               362608,               312135,               737031
"zeCommandListAppendMemoryCopy(D2M)",            4,              1185051,     4.446913,               296262,               295729,               296927


=== Kernel Properties ===

                              Kernel, Compiled, SIMD, Number of Arguments, SLM Per Work Group, Private Memory Per Thread, Spill Memory Per Thread, Register File Size Per Thread
             "RunAndCheck::__GEMM()",      JIT,   32,                   4,                  0,                         0,                       0,                           128
`;
const NOSIG_INFO = `Pid, KernelId, Kernel
7924, 120, "${GEMM}"
`;
const NOSIG_METRICS = `Pid, KernelId, Source, Offset, Instruction, Dependency, Active[Events], PSDepStall[Events], ControlStall[Events], PipeStall[Events], SendStall[Events], DistStall[Events], SbidStall[Events], SyncStall[Events], InstrFetchStall[Events], OtherStall[Events]
7924, 120, "NA", 0x00000080, "(W) and (1|M0) r127.0<1>:ud r0.0<0;1,0>:ud 0xFFFFFFC0:ud {$0.src}", "NA", 0, 0, 0, 0, 0, 0, 0, 0, 6, 0
`;

test("kernelTimingIndex: a real --no-kernel-signature capture joins the stall kernel to its stripped timing row", () => {
  const rows = parseDeviceTiming(NOSIG_TIMING);
  const [block] = parseStallCsv(NOSIG_METRICS, kernelsOfDevice(parseKernelInfo(NOSIG_INFO), 0)).blocks;
  assert.equal(block.kernel, GEMM);
  // The bare name alone finds nothing: the time used to drop off.
  assert.ok(!rows.some((r) => r.name === GEMM));
  const timing = kernelTimingIndex(rows, [block.kernel])(block.kernel);
  assert.equal(timing?.name, "RunAndCheck::__GEMM()");
  assert.deepEqual(timing?.columns.slice(0, 2).map((c) => c.value), [4, 21112499]);
});
