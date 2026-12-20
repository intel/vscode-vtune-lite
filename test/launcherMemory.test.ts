/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The launcher's memory of its last run. Flag shapes follow `vtune-lite --print-options-schema` of
// vtune-lite 3.0.0: `--metric-sampling` (`-k`) and `--capture-assembly` are bools, `--group` (`-g`) a
// string, `--result-dir` and `--session` strings.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { FlagOption, FlagSchema } from "../src/flagSchema";
import { seedFromStored, storedFromLaunch } from "../src/launcherMemory";

const SAMPLING: FlagOption = { name: "--metric-sampling", alias: "-k", type: "bool", group: "metrics" };
const CAPTURE: FlagOption = { name: "--capture-assembly", type: "bool", group: "metrics" };
const GROUP: FlagOption = { name: "--group", alias: "-g", type: "string", group: "metrics" };
const RESULT_DIR: FlagOption = { name: "--result-dir", type: "string", group: "output" };
const SESSION: FlagOption = { name: "--session", type: "string", group: "general" };

function schemaOf(...flags: FlagOption[]): FlagSchema {
  return { schemaVersion: 1, vtuneLiteVersion: "3.0.0", groups: [], flags };
}

const SCHEMA = schemaOf(SAMPLING, CAPTURE, GROUP, RESULT_DIR, SESSION);
const SETTING = "source /opt/intel/oneapi/setvars.sh";

test("a launch round-trips into the next form, without unset or self-supplied flags", () => {
  const stored = storedFromLaunch(
    {
      // The form posts every control it drew, switched-off ones too.
      flags: {
        "--metric-sampling": true,
        "--capture-assembly": false,
        "--group": "ComputeBasic",
        "--result-dir": "/tmp/r",
        "--session": "s1"
      },
      appCommand: "./app --size 4",
      setup: SETTING
    },
    SETTING,
    false
  );
  // A round trip through storage, as `workspaceState` serializes it.
  const { seed, dropped } = seedFromStored(JSON.parse(JSON.stringify(stored)), SCHEMA, SETTING, false);
  assert.deepEqual(seed, {
    // A seed ticks whatever it names, so an unticked box must not be in it; the output and session
    // flags are what each launch supplies for itself.
    flags: { "--metric-sampling": true, "--group": "ComputeBasic" },
    appCommand: "./app --size 4",
    setupCommand: SETTING
  });
  assert.deepEqual(dropped, []);
});

test("the setup field is remembered only when it overrode the setting", () => {
  const same = storedFromLaunch({ flags: {}, appCommand: "./app", setup: SETTING }, SETTING, false);
  // The setting changed since: the new one shows, not a stale copy of the old.
  assert.equal(seedFromStored(same, SCHEMA, "source /new/setvars.sh", false).seed?.setupCommand, "source /new/setvars.sh");

  // Emptied on purpose ("run none") is an override like any other.
  const cleared = storedFromLaunch({ flags: {}, appCommand: "./app", setup: "" }, SETTING, false);
  assert.equal(seedFromStored(cleared, SCHEMA, SETTING, false).seed?.setupCommand, "");
});

test("a flag the current profiler refuses is dropped alone, and named", () => {
  const stored = storedFromLaunch(
    { flags: { "--metric-sampling": true, "--group": "ComputeBasic" }, appCommand: "./app", setup: undefined },
    SETTING,
    false
  );
  // A vtune-lite upgrade removed `--group`.
  const { seed, dropped } = seedFromStored(stored, schemaOf(SAMPLING), SETTING, false);
  assert.deepEqual(seed?.flags, { "--metric-sampling": true });
  assert.deepEqual(
    dropped.map((p) => p.flag),
    ["--group"]
  );
});

test("nothing is restored across Docker modes, or from a malformed record", () => {
  const stored = storedFromLaunch({ flags: { "-k": true }, appCommand: "./app", setup: undefined }, SETTING, false);
  assert.equal(seedFromStored(stored, SCHEMA, SETTING, true).seed, undefined);
  for (const raw of [undefined, null, "x", [], { docker: false, appCommand: 42 }, { docker: false, appCommand: "a\nb" }]) {
    assert.equal(seedFromStored(raw, SCHEMA, SETTING, false).seed, undefined, JSON.stringify(raw));
  }
});
