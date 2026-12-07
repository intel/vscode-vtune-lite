/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the shared trace-format predicates: which files discovery treats
// as traces, and which the open path routes to Perfetto. Both used to carry their
// own `.json`-only test, which is how protobuf output went unrecognized.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  hasMixedTraceFormats,
  isProtobufTrace,
  isTraceFileName,
  mergeTraceExt,
  stripTraceExt
} from "../src/traceFormat";

test("isTraceFileName accepts every name vtune-lite writes, in both formats", () => {
  assert.equal(isTraceFileName("/r/graph.100/chrome_trace.json"), true);
  assert.equal(isTraceFileName("/r/graph.100/chrome_trace.pftrace"), true);
  // The KMD timeline (--chrome-kmd-logging) is Chrome-JSON events too.
  assert.equal(isTraceFileName("/r/graph.100/oskmd.json"), true);
  // A merge produced by uniview.py, with and without its rank filter.
  assert.equal(isTraceFileName("/r/combined_trace.json"), true);
  assert.equal(isTraceFileName("/r/combined_trace_ranks_0_1.json"), true);
  // Legacy flat layout: <app>.<pid>, optionally .<rank>. The app name may itself
  // contain dots.
  assert.equal(isTraceFileName("/r/graph.27085.json"), true);
  assert.equal(isTraceFileName("/r/graph.27085.pftrace"), true);
  assert.equal(isTraceFileName("/r/graph.27085.3.json"), true);
  assert.equal(isTraceFileName("/r/my.app.name.42.json"), true);
  // Case-insensitive.
  assert.equal(isTraceFileName("/r/CHROME_TRACE.PFTRACE"), true);
});

test("isTraceFileName rejects non-trace files, including unrelated JSON", () => {
  // The run's own metadata is also .json, but belongs in a text editor.
  assert.equal(isTraceFileName("/r/vtune-lite.100/run_config.json"), false);
  assert.equal(isTraceFileName("/r/RUN_CONFIG.JSON"), false);
  assert.equal(isTraceFileName("/r/graph.100/host_timing.txt"), false);
  assert.equal(isTraceFileName("/r/graph.100/metrics/metrics_0.csv"), false);
  // JSON that has nothing to do with vtune-lite must not be sent to Perfetto or
  // offered for merging just because a user opened the wrong folder.
  for (const stray of ["package.json", "tsconfig.json", "compile_commands.json", "settings.json"]) {
    assert.equal(isTraceFileName(`/r/${stray}`), false, stray);
  }
});

test("isProtobufTrace distinguishes the protobuf format", () => {
  assert.equal(isProtobufTrace("/r/chrome_trace.pftrace"), true);
  assert.equal(isProtobufTrace("/r/chrome_trace.json"), false);
});

test("stripTraceExt drops either trace extension and leaves other names alone", () => {
  assert.equal(stripTraceExt("graph.27085.json"), "graph.27085");
  assert.equal(stripTraceExt("graph.27085.pftrace"), "graph.27085");
  assert.equal(stripTraceExt("host_timing.txt"), "host_timing.txt");
});

test("mergeTraceExt follows the inputs, defaulting to JSON", () => {
  assert.equal(mergeTraceExt(["/r/a.json", "/r/b.json"]), ".json");
  assert.equal(mergeTraceExt(["/r/a.pftrace", "/r/b.pftrace"]), ".pftrace");
  // No traces: vtune-lite's own default format.
  assert.equal(mergeTraceExt([]), ".json");
});

test("hasMixedTraceFormats only flags a genuine mix", () => {
  assert.equal(hasMixedTraceFormats(["/r/a.json", "/r/b.pftrace"]), true);
  assert.equal(hasMixedTraceFormats(["/r/a.json", "/r/b.json"]), false);
  assert.equal(hasMixedTraceFormats(["/r/a.pftrace", "/r/b.pftrace"]), false);
  assert.equal(hasMixedTraceFormats([]), false);
});
