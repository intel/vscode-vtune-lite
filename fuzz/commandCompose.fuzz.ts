/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/// <reference types="node" />

/**
 * Fuzz target for the configuration -> command-line path. vtune-lite
 * configuration (flag values plus the appended app command) is the only
 * untrusted-shaped input this extension has, and composeArgs/composeCommand turn
 * it into the shell line the launcher runs.
 *
 * The security-relevant property is that POSIX quoting is injection-safe: any
 * value becomes exactly one shell word that re-tokenizes to the original, and the
 * quoted form leaves no metacharacter outside single quotes. We also
 * require the composer and the reverse parse never to throw or hang on arbitrary
 * input. We do not assert a compose/parse round-trip identity: parseFlagValues is
 * a documented best-effort reverse for seeding a replay form (a value token that
 * looks like a flag is not perfectly recovered), so no such identity holds.
 *
 * Finally it fuzzes composeArgs against a hostile SCHEMA object (what a corrupted
 * or unexpected `--print-options-schema` dump would decode to): the composer must
 * not throw on arbitrary flag names, unknown types, or self-referential locks. The
 * schema types are imported type-only, so this stays free of `vscode` at runtime.
 *
 * Two fuzzers on purpose. This is the stronger one: Jazzer is coverage-guided, so it steers
 * inputs toward unexplored code.
 * test/commandCompose.property.test.ts repeats the quoting checks with fast-check, which
 * only draws random inputs. It exists because the OpenSSF Scorecard counts
 * fast-check as fuzzing for TypeScript and does not recognise Jazzer.js.
 */

import { FuzzedDataProvider, addDictionary } from "@jazzer.js/core";
import {
  composeArgs,
  composeCommand,
  parseFlagValues,
  shellQuotePosix,
  shellQuoteWin,
  type ComposeOptions,
  type FlagValues,
} from "../src/commandCompose";
import type { FlagOption, FlagSchema } from "../src/flagSchema";

// Interesting tokens for the mutator to splice in, in place of an on-disk seed
// corpus: flag names, the locked group value, shell metacharacters. addDictionary
// entries reach libFuzzer's dict file unconverted (only --dict runs Jazzer's own
// converter, as of 4.0.0), hence the hand-escaping to that format: \xHH bytes in a
// quoted string. If a version ever converts these too the escaping doubles and the
// dict degrades silently; a run log's `ManualDict` lines show the entries decoded.
const dictEntry = (s: string): string =>
  "\"" + [...new TextEncoder().encode(s)].map((b) => "\\x" + b.toString(16).padStart(2, "0")).join("") + "\"";
addDictionary(...[
  "--call-logging", "--stall-sampling", "--metric-sampling-interval",
  "--group", "-g", "EuStallSampling", "--result-dir", "--unknown-raw",
  " ", "'", "$(", "`", ";",
].map(dictEntry));

// Representative schema exercising the bool / value / enum / action / hidden /
// alias / lockedValue branches of composeArgs without needing the live tool. No
// output flag appears here, so the only one is the --result-dir composeArgs adds.
const SCHEMA: FlagSchema = {
  schemaVersion: 1,
  vtuneLiteVersion: "fuzz",
  groups: [{ id: "g", label: "G" }],
  flags: [
    { name: "--call-logging", alias: "-c", type: "bool", group: "g" },
    { name: "--device-timing", type: "bool", group: "g" },
    { name: "--stall-sampling", type: "bool", group: "g" },
    { name: "--metric-sampling-interval", type: "int", group: "g" },
    {
      name: "--group",
      alias: "-g",
      type: "enum",
      group: "g",
      lockedValue: { whenFlag: "--stall-sampling", value: "EuStallSampling", reason: "stall lock" },
    },
    { name: "--print-options-schema", type: "action", group: "g" },
    { name: "--secret", type: "bool", group: "g", hidden: true },
    { name: "--session", type: "string", group: "g" },
  ],
};

// Names the fuzzer assigns values to: schema flags, their aliases, a raw unknown
// long flag (forward-compat path), and a stray positional (must be ignored).
const NAMES = [
  "--call-logging", "-c", "--device-timing", "--stall-sampling",
  "--metric-sampling-interval", "--group", "-g", "--print-options-schema",
  "--secret", "--session", "--unknown-raw", "positional",
];

const PLATFORMS: NodeJS.Platform[] = ["linux", "win32", "darwin"];

// Flag types for the hostile-schema section, including two off-schema values to
// check the composer tolerates a type vtune-lite might add or a corrupted dump.
const TYPES = ["bool", "string", "int", "enum", "path", "action", "nonsense", ""];

// Shape of injection-safe shellQuotePosix output, asserted alongside the word
// split below. The splitter understands only whitespace, ' and \, so to it a bare
// `;` or `$(` is an ordinary character and it would happily accept a quoter that
// emitted live separators or command substitution as one "word". These pin the
// output to one of the only two safe forms: a bare token drawn from a
// conservative set, or a concatenation of single-quoted spans and \' escapes with
// nothing unquoted between them (`'a'\''b'` is 'a' + \' + 'b'). No metacharacter
// can reach the shell through either.
const BARE_SAFE = /^[A-Za-z0-9_./:=,+-]+$/;
const FULLY_QUOTED = /^(?:'[^']*'|\\')+$/;

interface PosixWord {
  /** The word after quote removal: what the shell would hand the process. */
  value: string;
  /** The word exactly as it sits in the line, quotes and escapes included. */
  raw: string;
}

/**
 * splits the input to multiple <value, raw> pairs
 * split by spaces, tabs, newline,
 * expression inside quotes are treated as one element
 * backslashes - treated as escape characters
 * example:
 * input: vtune-lite --group 'a b; rm -rf /' --result-dir /tmp/r
 * output:
 * [
 *   { value: "vtune-lite", raw: "vtune-lite" },
 *   { value: "--group", raw: "--group" },
 *   { value: "a b; rm -rf /", raw: "'a b; rm -rf /'" },
 *   { value: "--result-dir", raw: "--result-dir" },
 *   { value: "/tmp/r", raw: "/tmp/r" }
 * ]
 */
function posixSplit(input: string): PosixWord[] {
  const words: PosixWord[] = [];
  let value = "";
  let raw = "";
  let started = false;
  for (let i = 0; i < input.length;) {
    const c = input[i];
    if (c === " " || c === "\t" || c === "\n") {
      if (started) { words.push({ value, raw }); value = ""; raw = ""; started = false; }
      i++;
      continue;
    }
    started = true;
    if (c === "'") {
      raw += c;
      i++;
      while (i < input.length && input[i] !== "'") { value += input[i]; raw += input[i]; i++; }
      if (i < input.length) { raw += input[i]; }
      i++; // closing quote (shellQuotePosix output is balanced)
    } else if (c === "\\") {
      raw += c;
      if (i + 1 < input.length) { value += input[i + 1]; raw += input[i + 1]; i += 2; } else { i++; }
    } else {
      value += c;
      raw += c;
      i++;
    }
  }
  if (started) { words.push({ value, raw }); }
  return words;
}

/**
 * The end-to-end injection property, on a real composed option line: the line must
 * split back into exactly `tokens` byte for byte (nothing merged, split, dropped or
 * reordered), and no word may carry a metacharacter outside single quotes. Checking
 * shellQuotePosix alone does not cover this - quoteCommandLine/composeCommand could
 * stop calling it, or join the words wrongly, and the per-token check would still
 * pass. POSIX only: shellQuoteWin has a documented literal-fidelity caveat.
 */
function assertLineSafe(head: string, tokens: string[]): void {
  const split = posixSplit(head);
  if (split.length !== tokens.length || split.some((w, i) => w.value !== tokens[i])) {
    throw new Error(`composed line does not split back to its tokens: ${JSON.stringify({ head, tokens, split })}`);
  }
  const unquoted = split.find((w) => !BARE_SAFE.test(w.raw) && !FULLY_QUOTED.test(w.raw));
  if (unquoted) {
    throw new Error(`composed line leaves a metacharacter unquoted: ${JSON.stringify({ head, word: unquoted.raw })}`);
  }
}

export function fuzz(data: Buffer): void {
  const fdp = new FuzzedDataProvider(data);

  // Invariant: POSIX quoting is injection-safe. The quoted token must be a single
  // shell word that re-tokenizes to the original byte-for-byte - no argument
  // splitting, no command substitution escaping the quotes.
  const s = fdp.consumeString(fdp.consumeIntegralInRange(0, 64));
  const quoted = shellQuotePosix(s);
  if (!BARE_SAFE.test(quoted) && !FULLY_QUOTED.test(quoted)) {
    throw new Error(`shellQuotePosix left a metacharacter unquoted: ${JSON.stringify({ s, quoted })}`);
  }
  const words = posixSplit(quoted);
  if (words.length !== 1 || words[0].value !== s) {
    throw new Error(`shellQuotePosix not one faithful word: ${JSON.stringify({ s, quoted, words })}`);
  }
  shellQuoteWin(s); // must not throw (its $()/backtick fidelity caveat is not asserted).

  // Build a fuzzed configuration: a handful of flag values.
  const flags: FlagValues = {};
  const n = fdp.consumeIntegralInRange(0, 10);
  for (let i = 0; i < n; i++) {
    const name = fdp.pickValue(NAMES);
    const kind = fdp.consumeIntegralInRange(0, 2);
    flags[name] =
      kind === 0 ? fdp.consumeBoolean()
      : kind === 1 ? fdp.consumeIntegralInRange(-16, 65535)
      : fdp.consumeString(fdp.consumeIntegralInRange(0, 24));
  }
  const opts: ComposeOptions = {
    profilerPath: fdp.consumeString(fdp.consumeIntegralInRange(0, 24)) || "vtune-lite",
    resultDir: fdp.consumeString(fdp.consumeIntegralInRange(0, 24)) || "/tmp/r",
    // The injected session name. Generated names are alphanumeric, but a form value
    // reaches the same line unvalidated, so it is fuzzed like every other value.
    session: fdp.consumeBoolean() ? fdp.consumeString(fdp.consumeIntegralInRange(0, 24)) : undefined,
    platform: fdp.pickValue(PLATFORMS),
  };
  // A raw token list, as a replay would hand parseFlagValues (mix of known flags,
  // aliases, and free strings).
  const raw: string[] = [];
  const t = fdp.consumeIntegralInRange(0, 12);
  for (let i = 0; i < t; i++) {
    raw.push(fdp.consumeBoolean() ? fdp.pickValue(NAMES) : fdp.consumeString(fdp.consumeIntegralInRange(0, 16)));
  }
  const keepInjectedFlags = fdp.consumeBoolean();

  // A hostile schema object: arbitrary flag names, unknown types, self-referential
  // locks. Built before appCommand, which consumes the rest of the input.
  const hostileFlags: FlagOption[] = [];
  const hostileValues: FlagValues = {};
  const hn = fdp.consumeIntegralInRange(0, 10);
  for (let i = 0; i < hn; i++) {
    const hname = (fdp.consumeBoolean() ? "--" : "") + (fdp.consumeString(fdp.consumeIntegralInRange(0, 10)) || `f${i}`);
    const flag: FlagOption = { name: hname, type: fdp.pickValue(TYPES) as FlagOption["type"], group: "g" };
    if (fdp.consumeBoolean()) { flag.hidden = true; }
    if (fdp.consumeBoolean()) { flag.lockedValue = { whenFlag: hname, value: fdp.consumeString(8), reason: "r" }; }
    hostileFlags.push(flag);
    if (fdp.consumeBoolean()) {
      hostileValues[hname] = fdp.consumeBoolean() ? true : fdp.consumeString(fdp.consumeIntegralInRange(0, 10));
    }
  }
  const hostileSchema: FlagSchema = {
    schemaVersion: 1, vtuneLiteVersion: "x", groups: [{ id: "g", label: "G" }], flags: hostileFlags,
  };

  const appCommand = fdp.consumeRemainingAsString(); // consumes the rest, so it stays last.

  // The line the launcher would actually run. Composed with an empty app command so
  // the whole line is vtune-lite plus its options: the app command is appended
  // verbatim by design (it is the user's own command, vtune-lite grammar is
  // `vtune-lite [options] <application> <args>`), so it is not part of this property.
  // Pinned to a POSIX platform so the assertion runs on every iteration; the fuzzed
  // platform still goes through composeCommand below for the win32 quoter. composeArgs
  // does not read opts.platform, so `args` is the same token list either way.
  const args = composeArgs(flags, SCHEMA, opts);
  const posixOpts: ComposeOptions = { ...opts, platform: "linux" };
  assertLineSafe(composeCommand(flags, "", SCHEMA, posixOpts), [posixOpts.profilerPath, ...args]);

  // Must not throw or hang on an arbitrary app command, or on the win32 branch.
  composeCommand(flags, appCommand, SCHEMA, opts);

  // parseFlagValues must never throw on an arbitrary token list, and the line
  // recomposed from what it recovered must be just as safe: a value that survived a
  // replay round trip is still headed for a shell. Feed it both the just-composed
  // args and the raw fuzzed token list.
  for (const tokens of [args, raw]) {
    const parsed = parseFlagValues(tokens, SCHEMA, { keepInjectedFlags });
    const parsedArgs = composeArgs(parsed, SCHEMA, posixOpts);
    assertLineSafe(composeCommand(parsed, "", SCHEMA, posixOpts), [posixOpts.profilerPath, ...parsedArgs]);
  }

  // The hostile schema must compose to a safe line too: its flag *names* are fuzzer
  // strings, so they go through the quoter as much as the values do.
  const hostileArgs = composeArgs(hostileValues, hostileSchema, posixOpts);
  assertLineSafe(composeCommand(hostileValues, "", hostileSchema, posixOpts), [posixOpts.profilerPath, ...hostileArgs]);
}
