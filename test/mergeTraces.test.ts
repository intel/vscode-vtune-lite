/**
 * Copyright (c) 2026 Intel Corporation
 * SPDX-License-Identifier: MIT
 */

// Coverage for the trace-merge feature's on-disk convention (the merge itself is
// mergeTraceCore.test.ts): mergedTracePath() decides where the merged file lands
// (routing by trace format, which mergeTraceCore depends on), and scanRun() must
// NOT feed a prior merge back in as a merge input.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MERGED_DIR_NAME, mergedTracePath, scanRun } from "../src/runDiscovery";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-merge-test-"));
}

function write(file: string, content = "{}"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test("mergedTracePath routes by trace format and is deterministic per folder", () => {
  const root = tmpRoot();
  assert.equal(
    mergedTracePath(root, ["/x/a.json", "/x/b.json"]),
    path.join(root, MERGED_DIR_NAME, "chrome_trace.json")
  );
  // The merge routes by extension, so a protobuf run must not merge to .json.
  assert.equal(
    mergedTracePath(root, ["/x/a.pftrace", "/x/b.pftrace"]),
    path.join(root, MERGED_DIR_NAME, "chrome_trace.pftrace")
  );
});

test("a prior merge output is not itself a merge input", () => {
  const root = tmpRoot();
  write(path.join(root, "graph.801", "chrome_trace.json"), "{}");
  write(path.join(root, "graph.802", "chrome_trace.json"), "{}");
  // The merge command wrote its output here on a previous run.
  write(mergedTracePath(root), "{}");

  const traces = scanRun(root).files.traces;
  assert.equal(traces.length, 2, "the two source traces, not the merged one");
  assert.ok(!traces.some((t) => t.includes(MERGED_DIR_NAME)));
});
