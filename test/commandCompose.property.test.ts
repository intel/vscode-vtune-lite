/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Two fuzzers on purpose. fuzz/commandCompose.fuzz.ts runs Jazzer.js, the stronger tool: it is
// coverage-guided, so it steers inputs toward unexplored code. This file runs the same quoting
// checks with fast-check, which only draws random inputs. It exists because the OpenSSF
// Scorecard counts fast-check as fuzzing for TypeScript and does not recognise
// Jazzer.js. On failure, replay with the printed `seed` and `path`.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fc from "fast-check";
import { composeArgs, composeCommand, shellQuotePosix, type FlagValues } from "../src/commandCompose";
import type { FlagSchema } from "../src/flagSchema";

const SCHEMA: FlagSchema = {
  schemaVersion: 1,
  vtuneLiteVersion: "property",
  groups: [{ id: "g", label: "G" }],
  flags: [
    { name: "--call-logging", alias: "-c", type: "bool", group: "g" },
    { name: "--stall-sampling", type: "bool", group: "g" },
    { name: "--metric-sampling-interval", type: "int", group: "g" },
    { name: "--group", alias: "-g", type: "enum", group: "g",
      lockedValue: { whenFlag: "--stall-sampling", value: "EuStallSampling", reason: "stall lock" } },
    { name: "--session", type: "string", group: "g" },
  ],
};
const NAMES = ["--call-logging", "-c", "--stall-sampling", "--metric-sampling-interval", "--group", "-g", "--session", "--unknown-raw"];

// The only injection-safe shapes: a bare token from a conservative set, or single-quoted spans
// joined by \' with nothing unquoted between. WORD splits a line into such words; anything
// else (stray backslash, unbalanced quote, live `;`) is left over and fails the residue check.
const BARE_SAFE = /^[A-Za-z0-9_./:=,+-]+$/;
const FULLY_QUOTED = /^(?:'[^']*'|\\')+$/;
const WORD = /(?:'[^']*'|\\'|[^\s'\\])+/g;

function assertLineSafe(line: string, tokens: string[]): void {
  assert.match(line.replace(WORD, ""), /^ *$/, `unparsed characters in ${JSON.stringify(line)}`);
  const words = line.match(WORD) ?? [];
  const values = words.map((w) => w.replace(/'([^']*)'|\\'/g, (_m, inner: string | undefined) => inner ?? "'"));
  assert.deepEqual(values, tokens, `line does not split back to its tokens: ${JSON.stringify(line)}`);
  for (const w of words) {
    assert.ok(BARE_SAFE.test(w) || FULLY_QUOTED.test(w), `metacharacter left unquoted in ${JSON.stringify(w)}`);
  }
}

const text = fc.oneof(
  fc.string({ maxLength: 24 }),
  fc.string({ unit: "binary", maxLength: 24 }),
  fc.constantFrom("--group", "EuStallSampling", " ", "'", "$(", "`", ";", "a b; rm -rf /"),
);
const flags: fc.Arbitrary<FlagValues> = fc
  .array(fc.tuple(fc.constantFrom(...NAMES), fc.oneof(fc.boolean(), fc.integer({ min: -16, max: 65535 }), text)), { maxLength: 8 })
  .map((entries) => Object.fromEntries(entries));

test("shellQuotePosix turns any value into exactly one faithful, fully quoted word", () => {
  fc.assert(fc.property(text, (s) => assertLineSafe(shellQuotePosix(s), [s])), { numRuns: 1000 });
});

test("the composed option line splits back to its tokens", () => {
  fc.assert(fc.property(flags, text, text, fc.option(text, { nil: undefined }), (f, profilerPath, resultDir, session) => {
    const opts = { profilerPath: profilerPath || "vtune-lite", resultDir: resultDir || "/tmp/r", session, platform: "linux" as const };
    assertLineSafe(composeCommand(f, "", SCHEMA, opts), [opts.profilerPath, ...composeArgs(f, SCHEMA, opts)]);
  }), { numRuns: 1000 });
});
