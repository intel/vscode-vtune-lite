/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Which flags the launcher ticks for the user. The `--capture-assembly` entry is transcribed from
// `vtune-lite --print-options-schema` of vtune-lite 3.0.0 (774e361):
// `{"name": "--capture-assembly", "type": "bool", "group": "metrics", "default": "false",
//   "requires": ["--metric-query", "--metric-sampling", "--stall-sampling"]}`.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { FlagOption, FlagSchema } from "../src/flagSchema";
import { CAPTURE_ASSEMBLY_FLAG, CAPTURE_ASSEMBLY_NOTE, tickedWithFlags } from "../src/launcherDefaults";

function schemaOf(...flags: FlagOption[]): FlagSchema {
  return { schemaVersion: 1, vtuneLiteVersion: "3.0.0", groups: [{ id: "metrics", label: "Metrics" }], flags };
}

const QUERY: FlagOption = { name: "--metric-query", alias: "-q", type: "bool", group: "metrics" };
const CAPTURE: FlagOption = {
  name: CAPTURE_ASSEMBLY_FLAG,
  type: "bool",
  group: "metrics",
  requires: ["--metric-query", "--metric-sampling", "--stall-sampling"]
};

test("--capture-assembly is ticked with -q and -k, not with stall sampling, when the setting is on", () => {
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, CAPTURE), { captureAssembly: true }), {
    [CAPTURE_ASSEMBLY_FLAG]: { withFlags: ["--metric-query", "--metric-sampling"], note: CAPTURE_ASSEMBLY_NOTE }
  });
  // The note is what makes the default visible: it says what the flag is for and how to turn
  // the default off.
  assert.match(CAPTURE_ASSEMBLY_NOTE, /Assembly link/);
  assert.match(CAPTURE_ASSEMBLY_NOTE, /vtuneLite\.captureAssembly\.enabled/);
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, CAPTURE), { captureAssembly: false }), {});
});

test("a profiler that does not offer --capture-assembly is never sent it", () => {
  // An older vtune-lite has no such flag, and the tool refuses an unknown option.
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY), { captureAssembly: true }), {});
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, { ...CAPTURE, hidden: true }), { captureAssembly: true }), {});
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, { ...CAPTURE, unavailable: true }), { captureAssembly: true }), {});
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, { ...CAPTURE, type: "string" }), { captureAssembly: true }), {});
  // Required by stall sampling alone, it adds nothing to any run: never ticked, not even on open.
  assert.deepEqual(
    tickedWithFlags(schemaOf(QUERY, { ...CAPTURE, requires: ["--stall-sampling"] }), { captureAssembly: true }),
    {}
  );
});

test("a --capture-assembly that requires nothing is ticked from the start", () => {
  const free: FlagOption = { name: CAPTURE_ASSEMBLY_FLAG, type: "bool", group: "metrics" };
  assert.deepEqual(tickedWithFlags(schemaOf(QUERY, free), { captureAssembly: true })[CAPTURE_ASSEMBLY_FLAG].withFlags, []);
});
