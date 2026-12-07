/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  MAX_SOURCE_PATH_CHARS,
  isRemotePath,
  sanitizeAsmRef,
  sanitizeRunIdArg,
  sanitizeSourceRef,
  sanitizeStallRef
} from "../src/sourceRefValidate";

/** Shaped like the argument `stallReportPanel` puts in a `command:` URI. */
const good = { file: "/src/gemm.cl", line: 42, column: 7, kernel: "gemm", runId: "r1", device: 0, pid: 6338, kernelId: 120 };

test("keeps a well-formed request", () => {
  assert.deepEqual(sanitizeSourceRef(good), good);
});

test("rejects anything that is not an object", () => {
  for (const arg of [undefined, null, "gemm.cl", 42, true, () => 0]) {
    assert.equal(sanitizeSourceRef(arg), undefined);
  }
});

test("rejects a missing, empty, non-string or oversize file", () => {
  assert.equal(sanitizeSourceRef({ line: 6 }), undefined);
  assert.equal(sanitizeSourceRef({ file: "", line: 6 }), undefined);
  assert.equal(sanitizeSourceRef({ file: 7, line: 6 }), undefined);
  const long = "a".repeat(MAX_SOURCE_PATH_CHARS + 1);
  assert.equal(sanitizeSourceRef({ file: long, line: 6 }), undefined);
  // The ceiling itself is allowed.
  assert.deepEqual(sanitizeSourceRef({ file: long.slice(1), line: 6 }), {
    file: long.slice(1),
    line: 6
  });
});

test("rejects a line that is not a positive integer", () => {
  for (const line of [undefined, 0, -1, 6.5, NaN, Infinity, "6", true, null]) {
    assert.equal(sanitizeSourceRef({ file: "gemm.cl", line }), undefined);
  }
});

test("drops a column that is not a positive integer, keeping the line", () => {
  for (const column of [0, -1, 7.5, NaN, "7", null]) {
    assert.deepEqual(sanitizeSourceRef({ file: "gemm.cl", line: 6, column }), {
      file: "gemm.cl",
      line: 6
    });
  }
});

test("drops a non-string kernel or runId", () => {
  assert.deepEqual(sanitizeSourceRef({ file: "gemm.cl", line: 6, kernel: 1, runId: {} }), {
    file: "gemm.cl",
    line: 6
  });
});

test("rebuilds the request, so an undeclared field cannot ride along", () => {
  const result = sanitizeSourceRef({ ...good, viewColumn: 99, __proto__: { polluted: true } });
  assert.deepEqual(result, good);
  assert.deepEqual(Object.keys(result ?? {}), ["file", "line", "column", "kernel", "runId", "device", "pid", "kernelId"]);
});

test("drops a kernel triple field that is not a non-negative integer", () => {
  for (const bad of [-1, 1.5, Number.NaN, "120", null]) {
    assert.deepEqual(sanitizeSourceRef({ file: "gemm.cl", line: 6, device: bad, pid: bad, kernelId: bad }), {
      file: "gemm.cl",
      line: 6
    });
  }
});

test("sanitizeRunIdArg keeps a non-empty runId and nothing else", () => {
  assert.equal(sanitizeRunIdArg({ runId: "/tmp/run" }), "/tmp/run");
  assert.equal(sanitizeRunIdArg({ runId: "/tmp/run", extra: 1 }), "/tmp/run");
  for (const bad of [undefined, null, "x", 3, {}, { runId: "" }, { runId: 7 }, []]) {
    assert.equal(sanitizeRunIdArg(bad), undefined, JSON.stringify(bad));
  }
});

test("spots a path on another machine however its two separators are spelled", () => {
  for (const file of [
    "\\\\host\\share\\gemm.cl",
    "//host/share/gemm.cl",
    "\\/host/share/gemm.cl",
    "/\\host/share/gemm.cl",
    // Windows sends this long form over the network too.
    "\\\\?\\UNC\\host\\share\\gemm.cl"
  ]) {
    assert.equal(isRemotePath(file, "win32"), true, file);
  }
});

test("leaves a path on this machine alone", () => {
  for (const file of [
    "/src/gemm.cl",
    "C:\\src\\gemm.cl",
    "gemm.cl",
    "./gemm.cl",
    // One separator is a local path, not a host.
    "\\src\\gemm.cl",
    // Windows' long spelling of a local drive: two separators, still this machine.
    "\\\\?\\C:\\src\\gemm.cl",
    "/",
    ""
  ]) {
    assert.equal(isRemotePath(file, "win32"), false, file);
  }
});

test("only Windows goes to the network, so `//tmp/f` elsewhere stays a local path", () => {
  for (const platform of ["linux", "darwin"] as const) {
    assert.equal(isRemotePath("//host/share/gemm.cl", platform), false, platform);
    assert.equal(isRemotePath("\\\\host\\share\\gemm.cl", platform), false, platform);
  }
});

test("a path on another machine still makes a valid request, so the base-name search can have it", () => {
  const unc = "\\\\host\\share\\gemm.cl";
  assert.deepEqual(sanitizeSourceRef({ file: unc, line: 6 }), { file: unc, line: 6 });
});

test("sanitizeAsmRef keeps a tree node's request and a stall report's triple", () => {
  const fromTree = { runId: "/runs/r1", kernel: "GEMM", csv: "/runs/r1/vtune-lite.34/metrics/metrics_0.csv" };
  assert.deepEqual(sanitizeAsmRef(fromTree), fromTree);
  const fromReport = { runId: "/runs/r1", kernel: "GEMM", device: 0, pid: 41, kernelId: 120 };
  assert.deepEqual(sanitizeAsmRef(fromReport), fromReport);
  // A triple alone is enough; a name alone is enough.
  assert.deepEqual(sanitizeAsmRef({ runId: "r", pid: 1, kernelId: 2 }), { runId: "r", pid: 1, kernelId: 2 });
  assert.deepEqual(sanitizeAsmRef({ runId: "r", kernel: "K" }), { runId: "r", kernel: "K" });
});

test("sanitizeAsmRef refuses what could not name a listing", () => {
  for (const arg of [undefined, null, "GEMM", 42, {}, { kernel: "GEMM" }, { runId: "" }]) {
    assert.equal(sanitizeAsmRef(arg), undefined, JSON.stringify(arg));
  }
  // A run id with nothing to look for in it.
  assert.equal(sanitizeAsmRef({ runId: "r" }), undefined);
  assert.equal(sanitizeAsmRef({ runId: "r", pid: 1 }), undefined, "half a triple is no triple");
});

test("sanitizeAsmRef drops ids that are not non-negative integers rather than making a file name of them", () => {
  const cleaned = sanitizeAsmRef({ runId: "r", kernel: "K", device: "0", pid: 1.5, kernelId: -3, csv: 7 });
  assert.deepEqual(cleaned, { runId: "r", kernel: "K" });
  assert.deepEqual(
    sanitizeAsmRef({ runId: "r", kernel: "K", csv: "x".repeat(MAX_SOURCE_PATH_CHARS + 1) }),
    { runId: "r", kernel: "K" }
  );
});

test("sanitizeAsmRef keeps the shared function an assembly-view link asks to show", () => {
  const link = { runId: "r", device: 0, pid: 10407, kernelId: 120, fn: "gemm_shared_dot" };
  assert.deepEqual(sanitizeAsmRef(link), link);
  for (const fn of ["", 7, "x".repeat(MAX_SOURCE_PATH_CHARS + 1)]) {
    assert.deepEqual(sanitizeAsmRef({ runId: "r", pid: 1, kernelId: 2, fn }), { runId: "r", pid: 1, kernelId: 2 });
  }
});

test("sanitizeStallRef keeps a kernel's ids and drops what a command URI could smuggle in", () => {
  const link = { runId: "/runs/r1", device: 0, pid: 10407, kernelId: 120, csv: "/runs/r1/vtune-lite.1/metrics/metrics_0.csv" };
  assert.deepEqual(sanitizeStallRef(link), link);
  assert.deepEqual(sanitizeStallRef({ runId: "r", device: 1, pid: 1, kernelId: 2, csv: 3, extra: "x" }), {
    runId: "r",
    device: 1,
    pid: 1,
    kernelId: 2
  });
  // The device is part of the identity: a request without one names no kernel.
  for (const arg of [undefined, "r", { runId: "r" }, { runId: "r", device: 0, pid: 1 }, { runId: "r", pid: 1, kernelId: 2 },
    { runId: "", device: 0, pid: 1, kernelId: 2 }, { runId: "r", device: -1, pid: 1, kernelId: 2 },
    { runId: "r", device: 0, pid: "1", kernelId: 2 }, { runId: "r", device: 0, pid: 1, kernelId: -2 },
    { runId: "r", device: 0, pid: 1.5, kernelId: 2 }]) {
    assert.equal(sanitizeStallRef(arg), undefined, JSON.stringify(arg));
  }
});
