/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Both forms asserted here were measured first: a real `setvars.bat` (130 variables) and Intel's
// own `vtune/2026.2/sep_vars.ps1` (98). `src/setupEnv.ts` has the reasoning.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { commandProgram, parseEnvJson, setupCapture, setupShell } from "../src/setupEnv";

const SETVARS = "C:\\Program Files (x86)\\Intel\\oneAPI\\setvars.bat";
const PS1 = "C:\\tools\\env\\setup.ps1";

test("commandProgram takes the program, quoted or not, and leaves its arguments behind", () => {
  // What the interpreter is chosen from, so a quoted path must survive its own spaces.
  assert.equal(commandProgram(`"${SETVARS}"`), SETVARS);
  assert.equal(commandProgram(`"${SETVARS}" --force`), SETVARS);
  assert.equal(commandProgram(PS1), PS1);
  assert.equal(commandProgram(`  ${PS1} -Foo bar  `), PS1);
  assert.equal(commandProgram(""), "");
  // An unterminated quote is the user mid-edit; take the rest rather than throwing.
  assert.equal(commandProgram(`"${SETVARS}`), SETVARS);
});

test("an unquoted path with spaces stops at the space, as it would in any shell", () => {
  // The mistake a Windows user makes, the default oneAPI location having a space in it. The
  // truncated program has no `.bat`, so it runs as a command line and fails there instead.
  assert.equal(commandProgram(SETVARS), "C:" + String.fromCharCode(92) + "Program");
  assert.equal(setupShell(SETVARS, "win32"), "powershell");
});

test("setupShell picks cmd only for a batch script, and nothing at all off Windows", () => {
  assert.equal(setupShell(`"${SETVARS}"`, "win32"), "cmd");
  assert.equal(setupShell("setup.CMD", "win32"), "cmd", "the extension test is case-blind");
  assert.equal(setupShell(`${PS1} -Force`, "win32"), "powershell");
  assert.equal(setupShell("SETUP.PS1", "win32"), "powershell");
  // A bare command line goes to PowerShell, where the terminal used to run it.
  assert.equal(setupShell("$env:FOO = 'bar'", "win32"), "powershell");
  assert.equal(setupShell("Import-Module Foo", "win32"), "powershell");
  // POSIX sources the setup in the same bash, so there is nothing to capture.
  assert.equal(setupShell("source /opt/intel/oneapi/setvars.sh", "linux"), undefined);
  assert.equal(setupShell("", "win32"), undefined);
  assert.equal(setupShell("   ", "win32"), undefined);
});

test("the captured line keeps stdout for the JSON and stops on a failing setup", () => {
  const capture = setupCapture(`"${SETVARS}" --force`, "win32");
  assert.equal(capture?.shell, "cmd");
  const line = capture?.shell === "cmd" ? capture.commandLine : "";
  // `>NUL` takes stdout only, so stderr still reaches the caller, and `&&` means a failure yields
  // no JSON rather than half an environment.
  assert.match(line, /^\( ".+setvars\.bat" --force\)>NUL && powershell /);
  assert.ok(line.includes("ConvertTo-Json"), line);
  // cmd counts a space before the `)` into the value: a `set VAR=x` setup came back as `x `.
  assert.ok(!line.includes(" )>NUL"), line);
  // Without the encoding pin `Mülleré` came back as `M?ller?`, i.e. a broken path.
  assert.ok(line.includes("[Console]::OutputEncoding=[Text.Encoding]::UTF8;"), line);
  // Escaped rather than quoted: quoting would need escaping again for the outer `cmd /c`.
  assert.ok(line.includes("^|"), line);
  assert.ok(!line.includes("\"ConvertTo-Json"), "no nested quotes to re-escape");
});

test("a .cmd is captured with no space before the closing paren", () => {
  // The shape the trailing space corrupted: cmd counted it into the value.
  const capture = setupCapture("setup.cmd", "win32");
  assert.ok(capture?.shell === "cmd" && capture.commandLine.startsWith("( setup.cmd)>NUL &&"));
});

test("a bare command line runs as PowerShell, not cmd", () => {
  // Sending these to cmd broke setups that worked in the terminal.
  const capture = setupCapture("$env:FOO = 'bar'", "win32");
  assert.equal(capture?.shell, "powershell");
  assert.ok(
    capture?.shell === "powershell" && capture.args.at(-1)?.startsWith("$env:FOO = 'bar' *>"),
    "no call operator, the line not starting with a quote"
  );
});

test("the PowerShell form suppresses every stream, pins the encoding and refuses a failed script", () => {
  const capture = setupCapture(PS1, "win32");
  assert.equal(capture?.shell, "powershell");
  assert.equal(capture?.shell === "powershell" ? capture.command : "", "powershell.exe");
  const payload = capture?.shell === "powershell" ? (capture.args.at(-1) ?? "") : "";
  // `*>` not `1>`: Write-Host, which Intel's own sep_vars.ps1 uses, is not on the success stream.
  assert.ok(payload.startsWith(`${PS1} *> $null ;`), payload);
  // Without this a failing script still reports the ambient environment as its own.
  assert.ok(payload.includes("if (-not $?) { exit 1 }"), payload);
  // This form needs the same encoding pin as the cmd one.
  assert.ok(payload.includes("[Console]::OutputEncoding=[Text.Encoding]::UTF8;"), payload);
  assert.ok(payload.includes("ConvertTo-Json"), payload);
  assert.deepEqual(
    capture?.shell === "powershell" ? capture.args.slice(0, 4) : [],
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]
  );
});

test("a quoted .ps1 path gets the call operator, and nothing else does", () => {
  // Without `&` a quoted path is a string expression, so the script never runs: measured as exit 0
  // with the ambient environment reported as the setup's own.
  const payloadOf = (setup: string): string => {
    const capture = setupCapture(setup, "win32");
    return capture?.shell === "powershell" ? (capture.args.at(-1) ?? "") : "";
  };
  assert.ok(payloadOf(`"${PS1}"`).startsWith(`& "${PS1}" *>`), payloadOf(`"${PS1}"`));
  assert.ok(payloadOf(`'${PS1}' -Force`).startsWith(`& '${PS1}' -Force *>`));
  // An unquoted path is already a command, and `&` in front of a cmdlet would break it.
  assert.ok(payloadOf(PS1).startsWith(`${PS1} *>`), payloadOf(PS1));
});

test("setupCapture declines when there is nothing to capture", () => {
  assert.equal(setupCapture("source /opt/intel/oneapi/setvars.sh", "linux"), undefined);
  assert.equal(setupCapture(`"${PS1}"`, "linux"), undefined);
  assert.equal(setupCapture("", "win32"), undefined);
});

test("parseEnvJson survives the values that break parsing `set` output", () => {
  // Why it is JSON: the `set`-parsing prior art splits on `=` and cannot hold a newline at all.
  const env = parseEnvJson(
    JSON.stringify([
      { Key: "ONEAPI_ROOT", Value: SETVARS },
      { Key: "CFLAGS", Value: "-DX=1 -DY=2" },
      { Key: "TWO_LINES", Value: "first\nsecond" },
      { Key: "EMPTY", Value: null }
    ])
  );
  assert.equal(env?.ONEAPI_ROOT, SETVARS);
  assert.equal(env?.CFLAGS, "-DX=1 -DY=2", "a value holding = is one value");
  assert.equal(env?.TWO_LINES, "first\nsecond", "and a newline is not a record separator");
  assert.equal(env?.EMPTY, "", "cleared differs from never mentioned");
});

test("parseEnvJson reports nothing rather than a half-read environment", () => {
  // An empty stdout is how a failed setup reports itself, `&&` having skipped the dump.
  assert.equal(parseEnvJson(""), undefined);
  assert.equal(parseEnvJson("setvars: command not found"), undefined);
  assert.equal(parseEnvJson("[]"), undefined);
  assert.equal(parseEnvJson(JSON.stringify([{ Key: "", Value: "x" }])), undefined);
  // ConvertTo-Json emits a bare object for a single variable rather than an array of one.
  assert.deepEqual(parseEnvJson(JSON.stringify({ Key: "ONLY", Value: "1" })), { ONLY: "1" });
});
