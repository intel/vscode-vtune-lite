/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import {
  canCaptureConsole,
  composeArgs,
  composeCommand,
  hasOutputFlag,
  parseFlagValues,
  quoteCaptureCommand,
  quoteCommandLine,
  resultDirBase,
  shellQuotePosix,
  shellQuoteWin,
  trimmedSessionFlag,
  withConsoleCapture
} from "../src/commandCompose";
import type { FlagSchema } from "../src/flagSchema";

const schema: FlagSchema = {
  schemaVersion: 1,
  vtuneLiteVersion: "test",
  groups: [],
  flags: [
    { name: "--call-logging", alias: "-c", type: "bool", group: "core" },
    { name: "--group", alias: "-g", type: "enum", group: "metrics" },
    { name: "--result-dir", type: "path", pathKind: "directory", group: "output" },
    { name: "--output", alias: "-o", type: "path", pathKind: "file", group: "output" },
    { name: "--output-dir-path", type: "path", pathKind: "directory", group: "output" },
    { name: "--system-time", type: "bool", group: "misc", hidden: true },
    { name: "--device-list", type: "action", group: "metrics" }
  ]
};

const opts = { profilerPath: "vtune-lite", resultDir: "/tmp/r", platform: "linux" as NodeJS.Platform };

// The real coupling: vtune-lite only defaults the metric group to EuStallSampling
// when -g is EMPTY, and its whole stall path keys off group == "EuStallSampling".
// So `--stall-sampling -g ComputeBasic` runs but collects no stalls, hence the
// lock, enforced in composeArgs so a replay/seed cannot bypass the form. Since an
// empty -g is what selects the stall group, the pinned flag is left off entirely.
const lockSchema: FlagSchema = {
  schemaVersion: 1,
  vtuneLiteVersion: "test",
  groups: [],
  flags: [
    { name: "--stall-sampling", type: "bool", group: "metrics" },
    {
      name: "--group",
      alias: "-g",
      type: "enum",
      group: "metrics",
      requires: ["--metric-query", "--stall-sampling"],
      lockedValue: {
        whenFlag: "--stall-sampling",
        value: "EuStallSampling",
        reason: "locked"
      }
    }
  ]
};

test("composeArgs drops a locked flag while its owning flag is active", () => {
  // A stale/wrong group is dropped rather than silently disabling stalls.
  assert.deepEqual(
    composeArgs({ "--stall-sampling": true, "--group": "ComputeBasic" }, lockSchema, opts),
    ["--stall-sampling", "--result-dir", "/tmp/r"]
  );
  // The pinned value itself, as an older run recorded it, is redundant and dropped too.
  assert.deepEqual(
    composeArgs({ "--stall-sampling": true, "--group": "EuStallSampling" }, lockSchema, opts),
    ["--stall-sampling", "--result-dir", "/tmp/r"]
  );
});

test("composeArgs leaves the value alone when the locking flag is off", () => {
  assert.deepEqual(composeArgs({ "--group": "ComputeBasic" }, lockSchema, opts), [
    "--group",
    "ComputeBasic",
    "--result-dir",
    "/tmp/r"
  ]);
});

test("shellQuotePosix leaves simple tokens, quotes the rest", () => {
  assert.equal(shellQuotePosix("abc"), "abc");
  assert.equal(shellQuotePosix("/a/b_c.txt"), "/a/b_c.txt");
  assert.equal(shellQuotePosix("a b"), "'a b'");
  assert.equal(shellQuotePosix(""), "''");
  assert.equal(shellQuotePosix("it's"), "'it'\\''s'");
});

test("composeArgs emits bool as name, value as name+value, in schema order", () => {
  const args = composeArgs({ "--group": "ComputeBasic", "--call-logging": true }, schema, opts);
  assert.deepEqual(args, [
    "--call-logging",
    "--group",
    "ComputeBasic",
    "--result-dir",
    "/tmp/r"
  ]);
});

test("action and hidden flags are never emitted", () => {
  const args = composeArgs({ "--system-time": true, "--device-list": true }, schema, opts);
  assert.deepEqual(args, ["--result-dir", "/tmp/r"]);
});

test("--result-dir is injected only when no output flag is set", () => {
  assert.ok(!hasOutputFlag({ "--call-logging": true }));
  assert.deepEqual(composeArgs({ "--result-dir": "/x" }, schema, opts), ["--result-dir", "/x"]);
  assert.deepEqual(composeArgs({ "--output": "/x/out.txt" }, schema, opts), ["--output", "/x/out.txt"]);
  assert.deepEqual(composeArgs({ "--output-dir-path": "/x" }, schema, opts), [
    "--output-dir-path",
    "/x"
  ]);
});

/** The base schema plus the flag a controllable run needs (vtune-lite >= 2.4). */
const sessionSchema: FlagSchema = {
  ...schema,
  flags: [...schema.flags, { name: "--session", type: "string", group: "session" }]
};

test("--session is injected when the schema knows it and the form set none", () => {
  const withSession = { ...opts, session: "vtunelite17700001" };
  assert.deepEqual(composeArgs({ "--call-logging": true }, sessionSchema, withSession), [
    "--call-logging",
    "--result-dir",
    "/tmp/r",
    "--session",
    "vtunelite17700001"
  ]);
  // The form's own value wins: it is the name the user will type into `vtune-lite --pause`.
  assert.deepEqual(composeArgs({ "--session": "mine" }, sessionSchema, withSession), [
    "--session",
    "mine",
    "--result-dir",
    "/tmp/r"
  ]);
  // Nothing to inject when the run cannot be controlled anyway.
  assert.deepEqual(composeArgs({}, sessionSchema, opts), ["--result-dir", "/tmp/r"]);
  // An older vtune-lite would reject the unknown option and never start, so the schema
  // decides here exactly as it decides which flags the form offers.
  assert.deepEqual(composeArgs({}, schema, withSession), ["--result-dir", "/tmp/r"]);
});

test("composeCommand quotes the binary and appends the app command verbatim", () => {
  const cmd = composeCommand({ "--call-logging": true }, "./app a b", schema, opts);
  assert.equal(cmd, "vtune-lite --call-logging --result-dir /tmp/r ./app a b");

  const spaced = composeCommand({}, "./app", schema, {
    profilerPath: "/opt/my tools/vtune-lite",
    resultDir: "/tmp/r",
    platform: "linux"
  });
  assert.equal(spaced, "'/opt/my tools/vtune-lite' --result-dir /tmp/r ./app");
});

test("shellQuoteWin leaves Windows path tokens unquoted, double-quotes the rest", () => {
  assert.equal(shellQuoteWin("C:\\tools\\vtune-lite.exe"), "C:\\tools\\vtune-lite.exe");
  assert.equal(shellQuoteWin("abc"), "abc");
  assert.equal(shellQuoteWin("C:\\Program Files\\vtune-lite.exe"), "\"C:\\Program Files\\vtune-lite.exe\"");
  assert.equal(shellQuoteWin(""), "\"\"");
  assert.equal(shellQuoteWin("a\"b"), "\"a\"\"b\"");
});

test("quoteCommandLine prepends the PowerShell call operator only for a quoted exe on win32", () => {
  assert.equal(quoteCommandLine(["C:\\tools\\vtune-lite.exe", "--version"], "win32"), "C:\\tools\\vtune-lite.exe --version");
  assert.equal(
    quoteCommandLine(["C:\\Program Files\\vtune-lite.exe", "--version"], "win32"),
    "& \"C:\\Program Files\\vtune-lite.exe\" --version"
  );
  assert.equal(quoteCommandLine(["/opt/my tools/vtune-lite", "--version"], "linux"), "'/opt/my tools/vtune-lite' --version");
});

test("quoteCaptureCommand targets the capture shell, so it emits no call operator", () => {
  // The capture shell is cmd.exe (`spawn(…, { shell: true })`), which rejects PowerShell's
  // `& ` outright ("& was unexpected at this time") and reads POSIX single quotes as part of
  // the file name. Measured on Windows: both used to make every introspection fail.
  assert.equal(
    quoteCaptureCommand(["C:\\Program Files\\vtune-lite.exe", "--version"], "win32"),
    "\"C:\\Program Files\\vtune-lite.exe\" --version"
  );
  assert.equal(
    quoteCaptureCommand(["C:\\tools\\vtune-lite.exe", "--print-options-schema"], "win32"),
    "C:\\tools\\vtune-lite.exe --print-options-schema"
  );
  // POSIX is unchanged: the same single-quoting the `bash -lc` body always had.
  assert.equal(
    quoteCaptureCommand(["/opt/my tools/vtune-lite", "--version"], "linux"),
    "'/opt/my tools/vtune-lite' --version"
  );
});

test("composeCommand uses Windows quoting and call operator for a spaced exe on win32", () => {
  const cmd = composeCommand({}, "app.exe", schema, {
    profilerPath: "C:\\Program Files\\vtune-lite.exe",
    resultDir: "C:\\Temp\\vtune-lite\\run",
    platform: "win32"
  });
  assert.equal(
    cmd,
    "& \"C:\\Program Files\\vtune-lite.exe\" --result-dir C:\\Temp\\vtune-lite\\run app.exe"
  );
});

test("parseFlagValues resolves aliases and reads values, dropping output flags", () => {
  const flags = parseFlagValues(
    ["-c", "-g", "ComputeBasic", "--result-dir", "/tmp/old"],
    schema
  );
  assert.deepEqual(flags, { "--call-logging": true, "--group": "ComputeBasic" });
});

test("parseFlagValues keeps the injected flags when asked", () => {
  const flags = parseFlagValues(["-o", "/tmp/out.txt"], schema, { keepInjectedFlags: true });
  assert.deepEqual(flags, { "--output": "/tmp/out.txt" });
  assert.deepEqual(
    parseFlagValues(["--session", "vtunelite17700001"], sessionSchema, { keepInjectedFlags: true }),
    { "--session": "vtunelite17700001" }
  );
});

test("parseFlagValues drops --session, so a replay is given a fresh one", () => {
  // A replay seeds the form from run_config.json, which records the injected --session the
  // same way it records --result-dir. Inheriting it would point two runs at one control
  // channel while the first is still live.
  assert.deepEqual(
    parseFlagValues(
      ["--call-logging", "--session", "vtunelite17700001", "--result-dir", "/tmp/old"],
      sessionSchema
    ),
    { "--call-logging": true }
  );
  // Same when the installed vtune-lite has no --session in its schema: the token still has to
  // go, and its value with it, or it would be forwarded as an unknown flag.
  assert.deepEqual(
    parseFlagValues(["--session", "vtunelite17700001", "-c"], schema),
    { "--call-logging": true }
  );
});

test("parseFlagValues forwards unknown long flags (value or bool)", () => {
  assert.deepEqual(parseFlagValues(["--future-flag", "42"], schema), { "--future-flag": "42" });
  assert.deepEqual(parseFlagValues(["--future-bool"], schema), { "--future-bool": true });
  // An unknown flag followed by another flag is a bare bool, not a value.
  assert.deepEqual(parseFlagValues(["--future-bool", "-c"], schema), {
    "--future-bool": true,
    "--call-logging": true
  });
});

test("parseFlagValues round-trips composeArgs output back to the input flags", () => {
  const input = { "--call-logging": true, "--group": "MemoryProfile" };
  const args = composeArgs(input, schema, opts); // appends --result-dir /tmp/r
  // The injected output dir is dropped on the way back, leaving the real flags.
  assert.deepEqual(parseFlagValues(args, schema), input);
});

test("parseFlagValues does not consume a following flag-like token as an unknown flag's value", () => {
  // "--foo" then "--bar" -> --foo is a bare bool (the heuristic treats a token
  // starting with '-' as the next flag, not --foo's value).
  assert.deepEqual(parseFlagValues(["--foo", "--bar"], schema), {
    "--foo": true,
    "--bar": true
  });
  // A negative numeric value still reads as a value only for a KNOWN value flag;
  // for an unknown flag a leading '-' is treated as the next flag.
  assert.deepEqual(parseFlagValues(["--future", "-5"], schema), { "--future": true });
});

test("parseFlagValues ignores stray positional tokens and short unknown flags", () => {
  // A bare positional (no leading '-') is skipped; only long --flags forward.
  assert.deepEqual(parseFlagValues(["stray", "-c", "-z"], schema), { "--call-logging": true });
});

test("resultDirBase keeps the configured value exactly, tilde included", () => {
  // The launcher prints this in its command preview and the run path expands it, so an
  // unexpanded "~" is the contract, not an oversight.
  assert.equal(resultDirBase("~/captures", "/tmp"), "~/captures");
  assert.equal(resultDirBase("/mnt/scratch/runs", "/tmp"), "/mnt/scratch/runs");
});

test("resultDirBase falls back to a vtune-lite folder in the temp dir when unset", () => {
  assert.equal(resultDirBase("", "/tmp"), path.join("/tmp", "vtune-lite"));
  // Whitespace only is "unset": the setting is a path, and a space is not one.
  assert.equal(resultDirBase("   ", "/tmp"), path.join("/tmp", "vtune-lite"));
  // A configured value keeps its own surrounding whitespace trimmed off.
  assert.equal(resultDirBase("  ~/captures  ", "/tmp"), "~/captures");
});

test("withConsoleCapture runs the command under script, as one command", () => {
  // A `| tee` pipeline cost VS Code's shell integration its end-of-execution event, so the
  // run flow waited forever for an exit code; a `> >(tee …)` redirection hung vtune-lite on its
  // way out. `script` is one external command, and `-e` reports the run's own code.
  assert.equal(
    withConsoleCapture("vtune-lite -d ./app", "/tmp/run/vtune-lite-console.log", "/usr/bin/script"),
    "/usr/bin/script -q -e -c 'vtune-lite -d ./app' /tmp/run/vtune-lite-console.log"
  );
});

test("withConsoleCapture passes the command as one argument, quotes and all", () => {
  // The command carries quoting of its own, which has to survive being re-quoted or the run
  // is cut in half.
  assert.equal(
    withConsoleCapture("vtune-lite '/opt/my app/run' --flag", "/tmp/c.log", "/usr/bin/script"),
    "/usr/bin/script -q -e -c 'vtune-lite '\\''/opt/my app/run'\\'' --flag' /tmp/c.log"
  );
});

test("withConsoleCapture wraps a docker exec line whole", () => {
  // Applied outside `docker exec`, so the setup's `&&` stays inside `bash -lc`, where it
  // still guards the run.
  const line = withConsoleCapture(
    "docker exec -i -t box bash -lc 'source setvars.sh && vtune-lite ./app'",
    "/mnt/results/vtune-lite-console.log",
    "/usr/bin/script"
  );
  assert.ok(line.startsWith("/usr/bin/script -q -e -c 'docker exec -i -t box"), line);
  assert.ok(line.includes("source setvars.sh && vtune-lite ./app"), line);
  assert.ok(line.endsWith(" /mnt/results/vtune-lite-console.log"), line);
});

test("canCaptureConsole is Linux only", () => {
  // util-linux `script`: macOS's BSD version has no -c/-e, and the Windows equivalents are
  // untested, where being wrong costs the run.
  assert.equal(canCaptureConsole("linux"), true);
  assert.equal(canCaptureConsole("darwin"), false);
  assert.equal(canCaptureConsole("win32"), false);
});

test("a typed --session is trimmed once, for the command line and the row alike", () => {
  // The session name is the one form value that doubles as an identity: it goes on the command
  // line AND into the registry the row's buttons act through. `resolveSession` trims it on the way
  // into the registry, so the same string has to reach the command line, or the extension would
  // hold two versions of one name.
  const padded = { "--call-logging": true, "--session": "  mysession  " };
  assert.deepEqual(trimmedSessionFlag(padded), {
    "--call-logging": true,
    "--session": "mysession"
  });
  assert.deepEqual(
    composeArgs(trimmedSessionFlag(padded), sessionSchema, opts),
    ["--call-logging", "--session", "mysession", "--result-dir", "/tmp/r"]
  );

  // Untouched when there is nothing to trim, and the SAME object, so nothing downstream can come
  // to depend on a copy being made.
  const clean = { "--session": "mysession" };
  assert.equal(trimmedSessionFlag(clean), clean, "the same object, not a copy");
  const none = { "--group": " ComputeBasic " };
  // Only the session flag: every other value reaches vtune-lite as typed, which is the existing
  // behaviour and not this fix's business.
  assert.equal(trimmedSessionFlag(none), none);
});

test("a generated --session is not written into the flags, so its position holds", () => {
  // It is injected after `--result-dir`, which is the order the launcher's preview shows. Writing
  // it into the flags would move it into schema order and make that preview wrong.
  const args = composeArgs({ "--call-logging": true }, sessionSchema, {
    ...opts,
    session: "vtunelite17700001"
  });
  assert.deepEqual(args, [
    "--call-logging",
    "--result-dir",
    "/tmp/r",
    "--session",
    "vtunelite17700001"
  ]);
});
