/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the native trace merge. The scanner is fed in tiny chunks so every
// structural character lands on a chunk boundary at some point, and the on-disk merge is
// checked by parsing what it wrote.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TraceEventScanner, mergeTraceFiles } from "../src/mergeTraceCore";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-mergecore-test-"));
}

/** Push `text` through a scanner `size` characters at a time. */
function scan(text: string, size: number): { events: string[]; scanner: TraceEventScanner } {
  const scanner = new TraceEventScanner();
  const events: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    events.push(...scanner.push(text.slice(i, i + size)));
  }
  return { events, scanner };
}

// Head of a real vtune-lite trace (~/experiments-new/stall_scenario3/gemm_stall_samp.12211): the
// object opens on the same line as the array and every event is one line.
const HEAD = "{ \"traceEvents\":[\n";
const EVENTS = [
  "{\"ph\": \"M\", \"name\": \"process_name\", \"pid\": 12211, \"ts\": 1790062532456736.250000, \"args\": {\"name\": \"HOST<testhost>\"}}",
  // Brackets and braces inside a kernel name are data, not structure.
  "{\"ph\": \"X\", \"name\": \"GEMM[SIMD32 {1; 1024; 1} {1024; 1; 1}]\", \"args\": {\"note\": \"a ] and } and \\\" quote\"}}",
  "{\"ph\": \"X\", \"tid\": 12211, \"pid\": 12211, \"name\": \"zeContextDestroy\", \"cat\": \"cpu_op\", \"ts\": 1790062532534411.750000, \"dur\": 0.413000, \"id\": 0}"
];
const TRACE = HEAD + EVENTS.join(",\n") + "\n]\n}\n";

test("the scanner yields every event exactly, at any chunk size", () => {
  for (const size of [1, 2, 3, 7, 64, TRACE.length]) {
    const { events, scanner } = scan(TRACE, size);
    assert.deepEqual(events, EVENTS, `chunk size ${size}`);
    assert.equal(scanner.done, true);
  }
});

test("top-level keys before traceEvents are skipped, including arrays and nested objects", () => {
  const text =
    "{\"displayTimeUnit\": \"ns\", \"metadata\": {\"traceEvents\": [1, 2], \"tags\": [\"[\", \"{\"]}, " +
    "\"traceEvents\": [" + EVENTS[0] + "]}";
  const { events } = scan(text, 5);
  assert.deepEqual(events, [EVENTS[0]]);
});

test("a truncated trace yields its complete events and drops the partial tail", () => {
  const cut = HEAD + EVENTS[0] + ",\n" + EVENTS[1].slice(0, 40);
  const { events, scanner } = scan(cut, 3);
  assert.deepEqual(events, [EVENTS[0]]);
  assert.equal(scanner.inArray, true);
  assert.equal(scanner.done, false, "no closing bracket was seen");
});

test("a trace without a traceEvents array yields nothing and says so", () => {
  const { events, scanner } = scan("{\"samples\": [{\"a\": 1}]}", 4);
  assert.deepEqual(events, []);
  assert.equal(scanner.inArray, false);
});

test("nothing after the closing bracket is read", () => {
  const { events } = scan(HEAD + EVENTS[0] + "]} {\"traceEvents\": [" + EVENTS[1] + "]}", 6);
  assert.deepEqual(events, [EVENTS[0]]);
});

test("mergeTraceFiles writes one parseable trace holding every input's events in order", async () => {
  const dir = tmpDir();
  const a = path.join(dir, "a.json");
  const b = path.join(dir, "b.json");
  const empty = path.join(dir, "empty.json");
  const truncated = path.join(dir, "cut.json");
  fs.writeFileSync(a, TRACE);
  fs.writeFileSync(b, HEAD + EVENTS[2] + "\n]\n}\n");
  fs.writeFileSync(empty, "");
  fs.writeFileSync(truncated, HEAD + EVENTS[0] + ",\n" + EVENTS[1].slice(0, 30));
  const out = path.join(dir, "chrome_trace.json");

  const report = await mergeTraceFiles([a, empty, b, truncated], out, { chunkSize: 11 });

  const parsed = JSON.parse(fs.readFileSync(out, "utf8")) as { traceEvents: unknown[] };
  assert.deepEqual(parsed.traceEvents, [...EVENTS, EVENTS[2], EVENTS[0]].map((e) => JSON.parse(e)));
  assert.deepEqual(
    report.files.map((f) => [path.basename(f.path), f.copied, f.truncated, f.skipped]),
    [
      ["a.json", 3, false, undefined],
      ["empty.json", 0, false, "empty"],
      ["b.json", 1, false, undefined],
      ["cut.json", 1, true, undefined]
    ]
  );
  // The inputs are never modified (upstream's script appended a closing tag to them).
  assert.equal(fs.readFileSync(truncated, "utf8"), HEAD + EVENTS[0] + ",\n" + EVENTS[1].slice(0, 30));
});

test("mergeTraceFiles with no events still writes a valid empty trace", async () => {
  const dir = tmpDir();
  const a = path.join(dir, "a.json");
  fs.writeFileSync(a, "{\"other\": 1}");
  const out = path.join(dir, "chrome_trace.json");
  const report = await mergeTraceFiles([a], out);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), { traceEvents: [] });
  assert.equal(report.files[0].skipped, "no-events-array");
});

test("mergeTraceFiles concatenates protobuf traces byte for byte", async () => {
  const dir = tmpDir();
  const a = path.join(dir, "a.pftrace");
  const b = path.join(dir, "b.pftrace");
  fs.writeFileSync(a, Buffer.from([0x0a, 0x02, 0xff, 0xfe]));
  fs.writeFileSync(b, Buffer.from([0x0a, 0x01, 0x00]));
  const out = path.join(dir, "chrome_trace.pftrace");
  const report = await mergeTraceFiles([a, b], out, { chunkSize: 2 });
  assert.deepEqual([...fs.readFileSync(out)], [0x0a, 0x02, 0xff, 0xfe, 0x0a, 0x01, 0x00]);
  assert.deepEqual(report.files.map((f) => f.copied), [4, 3]);
});
