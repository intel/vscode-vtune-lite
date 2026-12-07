/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the assembly view's Back and Forward history. Entries are kernel ids with the
// shared function shown, the shape the panel records when a link opens another kernel's tab.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { NavHistory } from "../src/navHistory";

interface Entry {
  kernelId: number;
  fn?: string;
}

const byKernel = (a: Entry, b: Entry): boolean => a.kernelId === b.kernelId;

test("NavHistory steps back and forward, and a new step drops what was ahead", () => {
  const h = new NavHistory<Entry>(byKernel);
  assert.equal(h.back(), undefined);
  h.push({ kernelId: 123 });
  assert.ok(!h.canBack && !h.canForward);
  // GEMM_Shared3's dot link: back returns to that function, not the top of the listing.
  h.replaceCurrent({ kernelId: 123, fn: "gemm_shared_dot" });
  h.push({ kernelId: 120, fn: "gemm_shared_dot" });
  assert.deepEqual(h.back(), { kernelId: 123, fn: "gemm_shared_dot" });
  assert.ok(h.canForward);
  assert.deepEqual(h.forward(), { kernelId: 120, fn: "gemm_shared_dot" });
  assert.equal(h.forward(), undefined);
  h.back();
  h.push({ kernelId: 121 });
  assert.ok(!h.canForward, "kernel 120 was ahead and is gone");
  assert.deepEqual(h.back(), { kernelId: 123, fn: "gemm_shared_dot" });
});

test("NavHistory does not repeat the shown entry and keeps only the newest", () => {
  const h = new NavHistory<Entry>(byKernel, 3);
  h.push({ kernelId: 1 });
  h.push({ kernelId: 1, fn: "f" });
  assert.ok(!h.canBack, "reopening the same tab is no step");
  assert.deepEqual(h.current, { kernelId: 1, fn: "f" });
  for (const kernelId of [2, 3, 4]) {
    h.push({ kernelId });
  }
  assert.deepEqual(h.back(), { kernelId: 3 });
  assert.deepEqual(h.back(), { kernelId: 2 });
  assert.equal(h.back(), undefined, "kernel 1 fell off the end");
});
