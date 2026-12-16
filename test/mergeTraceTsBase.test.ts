/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Realignment of merged JSON traces whose trace_ts_base_ns differ.
//
// Fixture shapes are transcribed from real captures made by the fixed producer
// (vtune-lite ze_gemm on an Intel Arc B570, runs ja and jb): the base event is
// `{"ph": "M", "name": "trace_ts_base_ns", "pid": N, "args": {"base_ns": B}}` and sits second in
// the file, `ts` is microseconds with six decimals, and B is a multiple of 30 days (2.592e15 ns).
// The "later base" input mirrors the producer's own merged/jb_rebased.json: the same instant
// seen from a base 30 days later has a ts about -1.52e12 us.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mergeTraceFiles, parseBaseEvent, shiftEventTs } from "../src/mergeTraceCore";

const BASE_A = "1796256000000000000";
const BASE_B = "1798848000000000000"; // BASE_A + 30 days
const DAY30_NS = 2592000n * 1000000000n;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-tsbase-test-"));
}

function baseEvent(pid: number, base: string): string {
  return `{"ph": "M", "name": "trace_ts_base_ns", "pid": ${pid}, "args": {"base_ns": ${base}}}`;
}

/** One capture file in the producer's layout: header line, one event per line, closing `]}`. */
function capture(events: string[]): string {
  return "{ \"traceEvents\":[\n" + events.join(",\n") + "\n]\n}\n";
}

// ja (base A) and the same instants seen from base B: B-relative ts = A-relative ts - 30 days in us.
const A_HOST = "{\"ph\": \"M\", \"name\": \"process_name\", \"pid\": 27376, \"ts\": 1071680330239.963013, \"args\": {\"name\": \"HOST<LABHOST>\"}}";
const A_COPY = "{\"ph\": \"X\", \"tid\": 4294091263, \"pid\": 4294091263, \"name\": \"zeCommandListAppendMemoryCopy(M2D)[4194304]\", \"cat\": \"gpu_op\", \"ts\": 1071680354210.696045, \"dur\": 581.875000, \"args\": {\"id\": \"1\"}}";
const B_HOST_LATER = "{\"ph\": \"M\", \"name\": \"process_name\", \"pid\": 27394, \"ts\": -1520318020760.936987, \"args\": {\"name\": \"HOST<LABHOST>\"}}";
const B_COPY_LATER = "{\"ph\": \"X\", \"tid\": 4294090687, \"pid\": 4294090687, \"name\": \"zeCommandListAppendMemoryCopy(M2D)[4194304]\", \"cat\": \"gpu_op\", \"ts\": -1520318009552.430054, \"dur\": 522.500000, \"args\": {\"id\": \"1\"}}";
// An input of the same pass with base A (what jb really was): untouched.
const B_HOST_SAME = "{\"ph\": \"M\", \"name\": \"process_name\", \"pid\": 27394, \"ts\": 1071681979653.062988, \"args\": {\"name\": \"HOST<LABHOST>\"}}";
// A legacy input (no base event): absolute ts, seconds-since-epoch scale in us.
const LEGACY = "{\"ph\": \"X\", \"tid\": 5, \"pid\": 5, \"name\": \"zeContextDestroy\", \"cat\": \"cpu_op\", \"ts\": 1796256000000100.500000, \"dur\": 1.220000, \"id\": 0}";

async function merge(files: string[], chunkSize?: number): Promise<{ text: string; events: any[]; report: any }> {
  const dir = tmpDir();
  const inputs = files.map((content, i) => {
    const p = path.join(dir, `in${i}.json`);
    fs.writeFileSync(p, content);
    return p;
  });
  const out = path.join(dir, "out.json");
  const report = await mergeTraceFiles(inputs, out, { chunkSize });
  const text = fs.readFileSync(out, "utf8");
  return { text, events: JSON.parse(text).traceEvents, report };
}

const baseEvents = (events: any[]): any[] => events.filter((e) => e.name === "trace_ts_base_ns");

test("different bases: ts of the later-base input is shifted exactly onto the earlier base", async () => {
  const a = capture([A_HOST, baseEvent(27376, BASE_A), A_COPY]);
  const b = capture([B_HOST_LATER, baseEvent(27394, BASE_B), B_COPY_LATER]);
  for (const chunkSize of [7, 1 << 20]) {
    const { text, events, report } = await merge([a, b], chunkSize);
    // One base event, carrying the minimum, and the producer's other bytes unchanged.
    assert.equal(baseEvents(events).length, 1);
    assert.match(text, /"base_ns": 1796256000000000000\}/);
    assert.equal(events.length, 5);
    assert.ok(text.includes(A_HOST) && text.includes(A_COPY), "earlier-base input is copied as text");
    // Exact decimal text, not a float round trip.
    assert.ok(text.includes(B_HOST_LATER.replace("-1520318020760.936987", "1071681979239.063013")));
    assert.ok(text.includes(B_COPY_LATER.replace("-1520318009552.430054", "1071681990447.569946")));
    assert.deepEqual(report.files.map((f: any) => f.realigned), [undefined, true]);
  }
});

test("shifted ts keeps every decimal digit (a float would lose the last ones)", () => {
  const ev = B_COPY_LATER;
  const shifted = shiftEventTs(ev, DAY30_NS);
  assert.equal(shifted, ev.replace("-1520318009552.430054", "1071681990447.569946"));
  // Same arithmetic done in floats is off in the microsecond fraction.
  assert.notEqual(String(-1520318009552.430054 + 2592000000000), "1071681990447.569946");
});

test("shift with a sub-microsecond part widens the fraction, and a negative result keeps its sign", () => {
  assert.equal(shiftEventTs("{\"ts\": 10}", 1500n), "{\"ts\": 11.500}");
  assert.equal(shiftEventTs("{\"ts\": 1.25}", -2000n), "{\"ts\": -0.75}");
  assert.equal(shiftEventTs("{\"ts\": 2.0e2}", 1000n), "{\"ts\": 201}");
});

test("only the top-level numeric ts is rewritten", () => {
  const nested = "{\"name\": \"a \\\"ts\\\": 5\", \"args\": {\"ts\": 7}, \"ts\": 100, \"dur\": 1}";
  assert.equal(shiftEventTs(nested, 1000n), nested.replace("\"ts\": 100,", "\"ts\": 101,"));
  const noTs = "{\"ph\": \"M\", \"args\": {\"ts\": 7}}";
  assert.equal(shiftEventTs(noTs, 1000n), noTs);
  const strTs = "{\"ts\": \"soon\"}";
  assert.equal(shiftEventTs(strTs, 1000n), strTs);
});

test("equal bases: output is the plain copy, per-input base events and all", async () => {
  const a = capture([A_HOST, baseEvent(27376, BASE_A), A_COPY]);
  const b = capture([B_HOST_SAME, baseEvent(27394, BASE_A)]);
  const { text, events, report } = await merge([a, b]);
  assert.equal(text, "{\n\"traceEvents\": [\n" + [A_HOST, baseEvent(27376, BASE_A), A_COPY, B_HOST_SAME, baseEvent(27394, BASE_A)].join(",\n") + "\n]\n}\n");
  assert.equal(baseEvents(events).length, 2);
  assert.ok(report.files.every((f: any) => !f.realigned));
});

test("no base anywhere: plain copy", async () => {
  const a = capture([A_HOST, A_COPY]);
  const b = capture([LEGACY]);
  const { text } = await merge([a, b]);
  assert.equal(text, "{\n\"traceEvents\": [\n" + [A_HOST, A_COPY, LEGACY].join(",\n") + "\n]\n}\n");
});

test("mixed based and legacy: legacy is treated as base 0 and shifted onto the base", async () => {
  // The producer's rule (mergetrace.py RealignEvents(events, 0, target_base)), in either input order.
  for (const order of [0, 1]) {
    const based = capture([A_HOST, baseEvent(27376, BASE_A), A_COPY]);
    const legacy = capture([LEGACY]);
    const { events, text } = await merge(order === 0 ? [based, legacy] : [legacy, based]);
    assert.equal(baseEvents(events).length, 1);
    assert.equal(events.find((e) => e.name === "zeContextDestroy").ts, 100.5);
    assert.ok(text.includes("\"ts\": 100.500000,") || text.includes("\"ts\": 100.5,"), text);
    assert.ok(text.includes(A_COPY));
  }
});

test("the lowest base wins whatever the input order, and the base event is written once", async () => {
  const a = capture([A_HOST, baseEvent(27376, BASE_A), A_COPY]);
  const b = capture([B_HOST_LATER, baseEvent(27394, BASE_B), B_COPY_LATER]);
  const { events } = await merge([b, a]);
  const base = baseEvents(events);
  assert.equal(base.length, 1);
  assert.equal(base[0].pid, 27376);
  const copies = events.filter((e) => e.name.startsWith("zeCommandListAppendMemoryCopy"));
  assert.equal(copies.length, 2);
  assert.ok(copies.every((e) => e.ts > 1.07e12 && e.ts < 1.08e12), "both on the earlier base");
});

test("base metadata is matched structurally: an ordinary event that quotes one is not a base", () => {
  const real = parseBaseEvent(baseEvent(27376, BASE_A));
  assert.equal(real?.base, BigInt(BASE_A));
  assert.equal(real?.pid, "27376");
  const decoy = "{\"ph\": \"X\", \"name\": \"k\", \"ts\": 5, \"args\": {\"ph\":\"M\",\"name\":\"trace_ts_base_ns\",\"base_ns\":2000}}";
  assert.equal(parseBaseEvent(decoy), undefined);
  assert.equal(parseBaseEvent("{\"ph\": \"M\", \"name\": \"trace_ts_base_ns\", \"args\": {}}"), undefined);
});

test("base_ns is read from the top-level args only, whatever else the event nests", () => {
  const early = "{\"ph\": \"M\", \"name\": \"trace_ts_base_ns\", \"extra\": {\"args\": {\"base_ns\": 2000}}, \"pid\": 7, \"args\": {\"base_ns\": 3000000000000000001}}";
  assert.equal(parseBaseEvent(early)?.base, 3000000000000000001n);
  const nested = "{\"ph\": \"M\", \"name\": \"trace_ts_base_ns\", \"pid\": 7, \"args\": {\"meta\": {\"x\": [1, {\"y\": \"}\"}]}, \"s\": \"a\\\"b\", \"base_ns\": 4000000000000000003}}";
  assert.equal(parseBaseEvent(nested)?.base, 4000000000000000003n);
  const deep = "{\"ph\": \"M\", \"name\": \"trace_ts_base_ns\", \"args\": {\"meta\": {\"base_ns\": 5}}}";
  assert.equal(parseBaseEvent(deep), undefined);
});
