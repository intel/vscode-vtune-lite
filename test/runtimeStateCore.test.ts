/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Tests for the pure runtime-state classifier (runtimeStateCore.classifyBinaryProbe),
// which turns a `vtune-lite --print-options-schema` probe outcome into ok/old/missing, and
// for the prerequisite rows the status QuickPick and the welcome view both render.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  RuntimeState,
  classifyBinaryProbe,
  prerequisiteRows
} from "../src/runtimeStateCore";

/** Everything satisfied, for a test to spoil one field of. */
const ALL_GOOD: RuntimeState = { binary: "ok" };

test("classifyBinaryProbe: ran and produced parseable JSON -> ok", () => {
  assert.equal(classifyBinaryProbe({ ok: true, parsedJson: true }), "ok");
});

test("classifyBinaryProbe: not runnable (ENOENT / exit 127) -> missing", () => {
  assert.equal(classifyBinaryProbe({ ok: false, parsedJson: false, errorCode: "ENOENT" }), "missing");
  assert.equal(classifyBinaryProbe({ ok: false, parsedJson: false, exitCode: 127 }), "missing");
});

test("classifyBinaryProbe: ran but unsupported/bad output -> old", () => {
  // Non-zero exit that isn't 127 (an old vtune-lite rejecting the unknown flag).
  assert.equal(classifyBinaryProbe({ ok: false, parsedJson: false, exitCode: 2 }), "old");
  // Ran, exited 0, but stdout wasn't valid schema JSON.
  assert.equal(classifyBinaryProbe({ ok: true, parsedJson: false }), "old");
});

test("prerequisiteRows: everything satisfied leaves nothing to say or fix", () => {
  const rows = prerequisiteRows(ALL_GOOD);
  assert.ok(rows.every((r) => r.level === "ok"));
  assert.ok(rows.every((r) => r.verdict === undefined));
  assert.ok(rows.every((r) => r.fix === undefined));
});

test("prerequisiteRows: nothing satisfied is all warnings, never an error", () => {
  const rows = prerequisiteRows({ binary: "missing" });
  assert.ok(rows.every((r) => r.level === "warn"));
  // Each says what is wrong in a word, since the icon's colour cannot.
  assert.ok(rows.every((r) => typeof r.verdict === "string" && r.verdict.length > 0));
});

test("prerequisiteRows: an unsatisfied prerequisite carries what fixes it", () => {
  const fixes = (s: RuntimeState): (string | undefined)[][] =>
    prerequisiteRows(s)
      .filter((r) => r.level !== "ok")
      .map((r) => [r.fix?.command, r.fix?.arg]);
  const setting = (id: string): (string | undefined)[][] => [["vtuneLite.openSetting", id]];
  assert.deepEqual(fixes({ ...ALL_GOOD, binary: "missing" }), setting("vtuneLite.path"));
});

test("prerequisiteRows: an old binary reads as too old, not as missing", () => {
  const [binary] = prerequisiteRows({ ...ALL_GOOD, binary: "old" });
  assert.equal(binary.level, "warn");
  assert.equal(binary.verdict, "too old");
  assert.deepEqual(binary.fix, { command: "vtuneLite.openSetting", arg: "vtuneLite.path" });
  assert.match(binary.detail, /--print-options-schema/);
});
