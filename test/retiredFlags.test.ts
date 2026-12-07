/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// `--capture-source` as vtune-lite 2.4.1 (0dc22a8) declares it in `--print-options-schema`: a
// bool in the metrics group that requires `--stall-sampling`.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { composeArgs } from "../src/commandCompose";
import type { FlagSchema } from "../src/flagSchema";
import { hideRetiredFlags } from "../src/retiredFlags";

function schema(): FlagSchema {
  return {
    schemaVersion: 1,
    vtuneLiteVersion: "test",
    groups: [],
    flags: [
      { name: "--stall-sampling", type: "bool", group: "metrics" },
      { name: "--capture-source", type: "bool", group: "metrics", requires: ["--stall-sampling"] }
    ]
  };
}

test("a profiler that still lists --capture-source is never sent it", () => {
  const hidden = hideRetiredFlags(schema());
  assert.equal(hidden.flags.find((f) => f.name === "--capture-source")?.hidden, true);
  assert.equal(hidden.flags.find((f) => f.name === "--stall-sampling")?.hidden, undefined);
  // A replay of a run captured with it seeds the flag; the composed line still leaves it out.
  const args = composeArgs({ "--stall-sampling": true, "--capture-source": true }, hidden, {
    profilerPath: "vtune-lite",
    resultDir: "/tmp/r"
  });
  assert.deepEqual(args, ["--stall-sampling", "--result-dir", "/tmp/r"]);
});
