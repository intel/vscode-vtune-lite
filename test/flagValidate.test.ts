/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  MAX_COMMAND_CHARS,
  MAX_FLAG_VALUE_CHARS,
  validateCommandLine,
  validateFlagValues
} from "../src/flagValidate";
import type { FlagSchema } from "../src/flagSchema";

/** Shaped like the real `--print-options-schema` dump, one flag per type. */
const schema: FlagSchema = {
  schemaVersion: 1,
  vtuneLiteVersion: "test",
  groups: [{ id: "core", label: "Core" }],
  flags: [
    { name: "--call-logging", alias: "-c", type: "bool", group: "core" },
    { name: "--output", alias: "-o", type: "path", pathKind: "file", group: "output" },
    { name: "--ranks", type: "string", group: "mpi" },
    { name: "--max-kernel-count", type: "int", group: "core", default: 50 },
    { name: "--output-format", type: "enum", choices: ["json", "protobuf"], group: "output" },
    { name: "--group", alias: "-g", type: "enum", choicesFrom: "metric-groups", group: "metrics" },
    { name: "--device-list", type: "action", group: "metrics" },
    // As the 2.4.0 dump prints it, `valueHint` included. A plain string as far as the schema is
    // concerned, which is the point: nothing here declares the rule vtune-lite enforces on it.
    { name: "--session", type: "string", group: "session", valueHint: "session" },
    {
      name: "--metric-query",
      type: "bool",
      group: "metrics",
      unavailable: true,
      unavailableReason: "no metric groups"
    }
  ]
};

function problemFor(raw: unknown, flag: string): string | undefined {
  return validateFlagValues(raw, schema).problems.find((p) => p.flag === flag)?.reason;
}

test("accepts the values the form produces, coerced to the declared type", () => {
  const { flags, problems } = validateFlagValues(
    {
      "--call-logging": true,
      "--output": "/tmp/trace.json",
      "--max-kernel-count": "120",
      "--output-format": "protobuf",
      "--ranks": ""
    },
    schema
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(flags, {
    "--call-logging": true,
    "--output": "/tmp/trace.json",
    "--max-kernel-count": 120,
    "--output-format": "protobuf",
    "--ranks": false
  });
});

test("accepts values under a flag's alias, under its canonical name", () => {
  const { flags, problems } = validateFlagValues({ "-c": true, "-o": "/tmp/t.json" }, schema);
  assert.deepEqual(problems, []);
  // Canonical, because composeArgs would drop the alias keys.
  assert.deepEqual(flags, { "--call-logging": true, "--output": "/tmp/t.json" });
});

test("rejects a flag the schema does not declare, unless it is a long-form unknown", () => {
  assert.equal(problemFor({ "--future-flag": "x" }, "--future-flag"), undefined);
  assert.match(problemFor({ "-z": "x" }, "-z") ?? "", /not a flag this profiler declares/);
  assert.match(problemFor({ "not a flag": 1 }, "not a flag") ?? "", /not a flag this profiler declares/);
});

test("rejects a value of the wrong type for its flag", () => {
  assert.match(problemFor({ "--max-kernel-count": "many" }, "--max-kernel-count") ?? "", /integer/);
  assert.match(problemFor({ "--max-kernel-count": 1.5 }, "--max-kernel-count") ?? "", /integer/);
  assert.match(problemFor({ "--call-logging": "yes" }, "--call-logging") ?? "", /boolean/);
  assert.match(problemFor({ "--output": true }, "--output") ?? "", /needs a value/);
  assert.match(problemFor({ "--ranks": { a: 1 } }, "--ranks") ?? "", /not a string/);
  assert.match(problemFor({ "--max-kernel-count": NaN }, "--max-kernel-count") ?? "", /finite/);
});

test("enforces a static choices list but allows free entry for a dynamic one", () => {
  assert.match(problemFor({ "--output-format": "yaml" }, "--output-format") ?? "", /not one of/);
  // -g's groups come from the install, which can know one the extension did not find.
  assert.equal(problemFor({ "--group": "SomeUnknownGroup" }, "--group"), undefined);
});

test("rejects a control character in a value, so one run cannot become two", () => {
  assert.match(problemFor({ "--ranks": "1\n rm -rf /" }, "--ranks") ?? "", /control characters/);
  assert.equal(problemFor({ "--ranks": "1\t2" }, "--ranks"), undefined);
});

test("rejects an oversized value", () => {
  const long = "x".repeat(MAX_FLAG_VALUE_CHARS + 1);
  assert.match(problemFor({ "--ranks": long }, "--ranks") ?? "", /longer than/);
});

test("rejects an action flag and a flag the environment cannot offer", () => {
  assert.match(problemFor({ "--device-list": true }, "--device-list") ?? "", /not a run option/);
  assert.equal(problemFor({ "--metric-query": true }, "--metric-query"), "no metric groups");
  // Sent switched off, as the form sends every control it rendered: not a problem.
  assert.equal(problemFor({ "--metric-query": false }, "--metric-query"), undefined);
});

test("rejects a session name vtune-lite would reject, before it can kill a run", () => {
  // vtune-lite validates `--session` with `IsAlphanumericString` and exits on the spot when it fails,
  // so an underscore used to cost a launch: the row appeared and vanished, and the reason was in
  // the terminal's scrollback. The schema cannot catch it -- `--session` is declared a `string` --
  // so this is the one flag checked by name.
  for (const bad of ["my_session", "my-session", "run.1", "sesh 1", "sesión", "s!"]) {
    assert.equal(
      problemFor({ "--session": bad }, "--session"),
      "a session name must be letters and digits only, which is what the profiler accepts",
      bad
    );
  }
  // What it accepts, including the shape the extension generates for itself.
  for (const good of ["mysession", "Run2", "vtunelite1770000000000001", "42"]) {
    const { flags, problems } = validateFlagValues({ "--session": good }, schema);
    assert.deepEqual(problems, [], good);
    assert.equal(flags["--session"], good);
  }
});

test("a padded session name is accepted, and an empty one is not a name at all", () => {
  // The launch trims before it uses the value (`terminalRun.resolveSession`), so refusing a pasted
  // name for its spaces would refuse one the extension itself makes valid. It is passed on as
  // typed: `trimmedSessionFlag` is what normalises it, and it has to be the only thing that does,
  // or the preview and the command line would disagree about the flag's order.
  const padded = validateFlagValues({ "--session": "  abc  " }, schema);
  assert.deepEqual(padded.problems, []);
  assert.equal(padded.flags["--session"], "  abc  ");
  // Whitespace only means "none typed" everywhere else, so it is not judged as a name. A name is
  // then generated for the run instead.
  for (const empty of ["", "   "]) {
    assert.deepEqual(validateFlagValues({ "--session": empty }, schema).problems, [], empty);
  }
});

test("treats a missing flag set as empty and a non-object as a problem", () => {
  assert.deepEqual(validateFlagValues(undefined, schema), { flags: {}, problems: [] });
  assert.deepEqual(validateFlagValues([1, 2], schema).problems, [
    { flag: "", reason: "the flag set is not an object" }
  ]);
});

test("validateCommandLine keeps undefined distinct from empty", () => {
  assert.deepEqual(validateCommandLine(undefined), { value: undefined });
  assert.deepEqual(validateCommandLine(""), { value: "" });
  assert.deepEqual(validateCommandLine("./app -n 4"), { value: "./app -n 4" });
});

test("validateCommandLine rejects a second line, a non-string and an oversized line", () => {
  assert.match(
    (validateCommandLine("./app\nrm -rf /") as { reason: string }).reason,
    /control characters/
  );
  assert.match((validateCommandLine(42) as { reason: string }).reason, /not a string/);
  assert.match(
    (validateCommandLine("x".repeat(MAX_COMMAND_CHARS + 1)) as { reason: string }).reason,
    /longer than/
  );
});
