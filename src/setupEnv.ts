/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * How a Windows setup command is run so the environment it sets can be read back.
 *
 * No Windows script can pass its environment to its parent: a `.bat` run in the PowerShell
 * terminal sets nothing, and a `.ps1` called from a `.bat` loses it just as silently (both
 * measured). Nor can the terminal move to cmd, VS Code having shell integration for bash, zsh,
 * fish and PowerShell only, so its exit codes would go. So the setup runs once as the TOP-LEVEL
 * process, in the interpreter its extension names, and serializes the resulting environment for
 * the caller to inject; nothing in between can lose it.
 *
 * The technique is `Kitware/CMake`'s `.gitlab/ci/intel-vars.ps1` and
 * `intel/vscode-oneapi-environment-configurator`'s, with JSON in place of the `set` output they
 * parse, which cannot express a value holding a newline.
 *
 * Pure (no `vscode`), so `test/setupEnv.test.ts` can require it directly.
 */

/** The interpreter a setup command needs, from the script it names. */
export type SetupShell = "powershell" | "cmd";

/**
 * What to spawn. The shapes differ because cmd is the interpreter and needs the `cmd /d /s /c
 * "<line>"` wrapping Node builds for `shell: true` (through an argv, Node escapes the line's
 * quotes and cmd reads them as part of the file name), while PowerShell is an ordinary program an
 * argv reaches exactly.
 */
export type SetupCapture =
  | { shell: "cmd"; commandLine: string }
  | { shell: "powershell"; command: string; args: string[] };

/**
 * The pipeline that serializes the environment. `OutputEncoding` first, or a non-ASCII value comes
 * back corrupted and vtune-lite is handed a broken path; CMake Tools uses `chcp 65001` for the same
 * reason, but pinning it here leaves the setup itself in an unmodified shell.
 */
const ENV_TO_JSON =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
  "Get-ChildItem env: | Select-Object -Property Key,Value | ConvertTo-Json";

/** The same, with `|` escaped for a cmd command line, which quoting would only complicate. */
const ENV_TO_JSON_FOR_CMD = ENV_TO_JSON.replace(/\|/g, "^|");

/**
 * The first token of a command line, unquoted: the program, which says how to run it. Either quote
 * character, since cmd knows only `"` while a PowerShell user may well write `'C:\env.ps1'`.
 */
export function commandProgram(line: string): string {
  const trimmed = line.trim();
  const quote = trimmed.startsWith("\"") ? "\"" : trimmed.startsWith("'") ? "'" : undefined;
  if (quote) {
    const end = trimmed.indexOf(quote, 1);
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  const space = trimmed.search(/\s/);
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

/**
 * Which interpreter `setup` needs, or undefined when there is nothing to capture: POSIX, where
 * sourcing already works, and an empty command. Only a `.bat`/`.cmd` needs cmd; anything else is a
 * command line for the terminal, PowerShell on Windows, which is where it used to run.
 */
export function setupShell(
  setup: string,
  platform: NodeJS.Platform = process.platform
): SetupShell | undefined {
  if (platform !== "win32" || setup.trim() === "") {
    return undefined;
  }
  return /\.(bat|cmd)$/i.test(commandProgram(setup)) ? "cmd" : "powershell";
}

/**
 * PowerShell parses a statement starting with a quote as a string expression, so a quoted path
 * needs the call operator or the script silently runs nothing. Anything else is already a command,
 * and `&` would break it.
 */
function powershellInvocation(setup: string): string {
  return /^["']/.test(setup) ? `& ${setup}` : setup;
}

/**
 * What to spawn to run `setup` and get its environment as JSON on stdout, or undefined per
 * {@link setupShell}. Both forms send the setup's own stdout elsewhere and stop on its failure, so
 * stdout is either parseable JSON or nothing: `>NUL` and `&&` for cmd (no space before the `)`, or
 * cmd counts it into the value of a `set VAR=x`), `*> $null` and `$?` for PowerShell, where `*>`
 * is needed because `Write-Host` is not on the success stream.
 *
 * `-ExecutionPolicy Bypass` because a client Windows defaults to `Restricted`. It does mean a
 * script can run here that the user's own terminal would refuse; the setting says so.
 */
export function setupCapture(
  setup: string,
  platform: NodeJS.Platform = process.platform
): SetupCapture | undefined {
  const shell = setupShell(setup, platform);
  if (shell === undefined) {
    return undefined;
  }
  const trimmed = setup.trim();
  if (shell === "powershell") {
    return {
      shell,
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `${powershellInvocation(trimmed)} *> $null ; if (-not $?) { exit 1 } ; ${ENV_TO_JSON}`
      ]
    };
  }
  return {
    shell,
    commandLine: `( ${trimmed})>NUL && powershell -NoProfile -Command ${ENV_TO_JSON_FOR_CMD}`
  };
}

/**
 * The `[{Key,Value}]` JSON as a record, or undefined when the text is not that shape: an empty
 * stdout is how a failed setup reports itself. `ConvertTo-Json` emits a bare object for a single
 * variable, which no real environment is, but that parses too.
 */
export function parseEnvJson(text: string): Record<string, string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const env: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
    if (typeof Key === "string" && Key !== "") {
      // A variable set to nothing comes back as null; "" keeps "cleared" apart from "untouched".
      env[Key] = typeof Value === "string" ? Value : "";
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}
