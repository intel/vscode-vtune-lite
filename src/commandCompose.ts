/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure vtune-lite command-composition helpers. No `vscode` dependency so the
 * quoting, --result-dir injection and output-flag mutual-exclusion logic can be
 * unit-tested with plain Node.
 */

import * as path from "path";
import type { FlagOption, FlagSchema } from "./flagSchema";

export type FlagValues = Record<string, boolean | string | number>;

export interface ComposeOptions {
  profilerPath: string;
  /** Directory injected as --result-dir when no output flag is set. */
  resultDir: string;
  /**
   * Session name injected as `--session` when the form set none, so the run can be
   * paused, resumed and stopped from the `Running` view. Undefined leaves the run
   * uncontrollable, which is what an old vtune-lite or a non-Linux host gets (see
   * `sessionControlCore.sessionControlSupported`).
   */
  session?: string;
  /** Target platform for shell quoting. Defaults to the running platform. */
  platform?: NodeJS.Platform;
}

/** The three mutually-exclusive output-destination flags. */
export const OUTPUT_FLAGS = ["--result-dir", "--output", "--output-dir-path"];

/**
 * The flag that names a run's control session. Injected like `--result-dir`, and the one
 * thing the pause/resume/stop buttons need from a launch; `sessionControlCore.ts` holds
 * everything else about it.
 */
export const SESSION_FLAG = "--session";

/**
 * The flags a launch supplies for itself, and therefore the flags a replay must not inherit
 * from the run it replays: a fresh `--result-dir` to write into, and a fresh `--session` to be
 * controlled through. Reusing a session name is the worse of the two, because a name a live
 * session still holds leaves both runs sharing one control channel (see
 * `sessionControlCore.newSessionName`), and vtune-lite warns about it besides.
 *
 * A name the user typed is dropped along with them: `run_config.json` records an injected `--session`
 * exactly as it records a typed one, so nothing on disk tells the two apart, and guessing from
 * the name's shape would only mistake a typed `vtunelite1` for a generated one. Retyping it in
 * the replayed form is the cost, and a run that carries no name still gets one injected.
 */
export const INJECTED_FLAGS = [...OUTPUT_FLAGS, SESSION_FLAG];

/**
 * `flags` with a typed `--session` trimmed, or `flags` unchanged when there is nothing to trim.
 *
 * The session name is the one form value the extension also keeps as an identity: it goes on the
 * command line AND into the row that controls the run. Those must be the same string, so the trim
 * that `terminalRun.resolveSession` applies on the way into the registry has to reach the command
 * line too. A pasted name carries the spaces around it, which is why the trim exists at all --
 * `paths.getProfilerPath` trims `vtuneLite.path` for the same reason.
 *
 * Only a value the form carries. A GENERATED name is not in `flags`, and {@link composeArgs}
 * injects it after `--result-dir`, which is the order the launcher's preview shows; adding it here
 * would move it into schema order and make that preview wrong.
 */
export function trimmedSessionFlag(flags: FlagValues): FlagValues {
  const typed = flags[SESSION_FLAG];
  if (typeof typed !== "string" || typed === typed.trim()) {
    return flags;
  }
  return { ...flags, [SESSION_FLAG]: typed.trim() };
}

function isActive(v: boolean | string | number | undefined): boolean {
  if (v === undefined || v === null) {
    return false;
  }
  if (typeof v === "boolean") {
    return v;
  }
  return String(v).length > 0;
}

/** POSIX single-quote a shell word, leaving simple tokens unquoted. */
export function shellQuotePosix(s: string): string {
  if (s === "") {
    return "''";
  }
  if (/^[A-Za-z0-9_./:=,+-]+$/.test(s)) {
    return s;
  }
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Windows-quote a shell word for the default PowerShell / cmd.exe integrated
 * terminals. Simple path-like tokens (including drive letters and backslashes)
 * are left unquoted; anything with spaces or special characters is double-quoted
 * with embedded double quotes doubled.
 *
 * Caveat: a PowerShell double-quoted string still interprets `$(...)`, `$var`
 * and backtick escapes, and cmd.exe still expands `%VAR%` inside one, so a value
 * carrying those would not reach vtune-lite byte-for-byte on either Windows shell
 * (POSIX single-quoting has no such issue). This is a literal-fidelity
 * limitation, not a security one. The launcher runs the user's own command in
 * the user's own terminal.
 */
export function shellQuoteWin(s: string): string {
  if (s === "") {
    return "\"\"";
  }
  if (/^[A-Za-z0-9_.\\:/=,+-]+$/.test(s)) {
    return s;
  }
  return "\"" + s.replace(/"/g, "\"\"") + "\"";
}

/** Quote a shell word for the given platform (defaults to the running one). */
export function shellQuote(s: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? shellQuoteWin(s) : shellQuotePosix(s);
}

/**
 * Join an executable and its arguments into a single shell command line. On
 * Windows, when the executable itself had to be quoted (e.g. a path with
 * spaces), PowerShell requires the call operator `&` to run it rather than echo
 * the string, so it is prepended.
 */
export function quoteCommandLine(tokens: string[], platform: NodeJS.Platform = process.platform): string {
  const quoted = tokens.map((t) => shellQuote(t, platform));
  if (platform === "win32" && quoted.length > 0 && quoted[0] !== tokens[0]) {
    return "& " + quoted.join(" ");
  }
  return quoted.join(" ");
}

/**
 * Join an executable and its arguments for the shell a *captured* child runs in: cmd.exe on
 * Windows (`spawn(…, { shell: true })`), a POSIX shell elsewhere. Not
 * {@link quoteCommandLine}, which targets the terminal: cmd rejects PowerShell's `& ` call
 * operator, and reads POSIX single quotes as part of the file name.
 */
export function quoteCaptureCommand(
  tokens: string[],
  platform: NodeJS.Platform = process.platform
): string {
  return tokens.map((t) => shellQuote(t, platform)).join(" ");
}

/** True if any output-destination flag is set in `flags`. */
export function hasOutputFlag(flags: FlagValues): boolean {
  return OUTPUT_FLAGS.some((name) => isActive(flags[name]));
}

/**
 * The directory a run's result folder goes under: `configured`
 * (`vtuneLite.defaultResultDir`) when it holds anything, else a `vtune-lite` folder in
 * `tmpDir`.
 *
 * Returns `configured` exactly as given, so a leading `~` survives: the launcher shows
 * this string in its command preview, where the expanded home directory would only make
 * the line longer, and the caller that actually runs vtune-lite expands it itself.
 */
export function resultDirBase(configured: string, tmpDir: string): string {
  return configured.trim() || path.join(tmpDir, "vtune-lite");
}

/**
 * Build the vtune-lite option argv (excluding the binary and the application
 * command). Flags are emitted in schema order for stability. Action and hidden
 * flags are never emitted. `--result-dir <dir>` is injected when no output flag
 * is present.
 */
export function composeArgs(flags: FlagValues, schema: FlagSchema, opts: ComposeOptions): string[] {
  const byName = new Map<string, FlagOption>(schema.flags.map((f) => [f.name, f]));
  const args: string[] = [];
  for (const flag of schema.flags) {
    if (flag.type === "action" || flag.hidden) {
      continue;
    }
    const value = flags[flag.name];
    if (!isActive(value)) {
      continue;
    }
    // A pinned flag is implied by the flag that pins it, so it is dropped rather than
    // emitted. Enforced here as well as in the form, so a replay seeded from an older run
    // cannot pair --stall-sampling with a group that disables stall collection, nor carry
    // the redundant `--group EuStallSampling` such runs recorded. See `lockedValue` in
    // flagSchema.ts.
    const lock = flag.lockedValue;
    if (lock && isActive(flags[lock.whenFlag])) {
      continue;
    }
    if (flag.type === "bool") {
      args.push(flag.name);
    } else {
      args.push(flag.name, String(value));
    }
  }
  // Also honor any raw flags supplied that are not in the schema (forward-compat),
  // as long as they are not the schema's action/hidden flags.
  for (const [name, value] of Object.entries(flags)) {
    if (byName.has(name) || !name.startsWith("--") || !isActive(value)) {
      continue;
    }
    if (typeof value === "boolean") {
      args.push(name);
    } else {
      args.push(name, String(value));
    }
  }
  if (!hasOutputFlag(flags)) {
    args.push("--result-dir", opts.resultDir);
  }
  // Same shape as --result-dir: injected only when the form named none, and only when the
  // installed vtune-lite knows the flag, a name it would reject turning a launch into an
  // error message about an unknown option. A session the user typed wins and is passed as
  // typed; whether it is a name vtune-lite accepts is settled before this, in
  // `flagValidate.validateFlagValues`, so nothing here has to judge it.
  if (opts.session && !isActive(flags[SESSION_FLAG]) && byName.has(SESSION_FLAG)) {
    args.push(SESSION_FLAG, opts.session);
  }
  return args;
}

/**
 * Reverse of {@link composeArgs}: parse a vtune-lite option token list (no binary,
 * no application command) back into {@link FlagValues} for seeding the launcher
 * form. Resolves aliases (`-c` → `--call-logging`) via the schema, reads a value
 * token for non-bool flags, and passes through unknown `--flags` (forward-compat).
 * {@link INJECTED_FLAGS} are dropped by default, matching what the launcher injects
 * for itself: a replay writes to a fresh result dir and is controlled through a fresh
 * session.
 */
export function parseFlagValues(
  tokens: string[],
  schema: FlagSchema,
  opts: { keepInjectedFlags?: boolean } = {}
): FlagValues {
  const byName = new Map<string, FlagOption>();
  const byAlias = new Map<string, FlagOption>();
  for (const flag of schema.flags) {
    byName.set(flag.name, flag);
    if (flag.alias) {
      byAlias.set(flag.alias, flag);
    }
  }
  const flags: FlagValues = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) {
      continue; // stray positional (shouldn't occur in option tokens); skip
    }
    const flag = byName.get(tok) ?? byAlias.get(tok);
    if (!opts.keepInjectedFlags && flag && INJECTED_FLAGS.includes(flag.name)) {
      // Skip the flag and (for value flags) its following value token.
      if (flag.type !== "bool") {
        i++;
      }
      continue;
    }
    if (flag) {
      if (flag.type === "bool" || flag.type === "action") {
        flags[flag.name] = true;
      } else {
        flags[flag.name] = tokens[i + 1] ?? "";
        i++;
      }
      continue;
    }
    // Unknown flag: only long `--name` forms are forwarded. Treat the next token
    // as its value unless it looks like another flag.
    if (tok.startsWith("--")) {
      if (!opts.keepInjectedFlags && INJECTED_FLAGS.includes(tok)) {
        if (tokens[i + 1] && !tokens[i + 1].startsWith("-")) {
          i++;
        }
        continue;
      }
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[tok] = next;
        i++;
      } else {
        flags[tok] = true;
      }
    }
  }
  return flags;
}

/**
 * Whether the console capture can run on `platform`. Linux only: it is util-linux `script`,
 * whose `-c`/`-e` macOS's BSD version lacks, and the Windows equivalents are untested. Those
 * hosts keep the output channel and do without the console log.
 */
export function canCaptureConsole(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux";
}

/**
 * `command` under `scriptTool` (util-linux `script`), so its output also lands in `logPath`
 * while still reaching the terminal. Not a `tee` pipe or redirection: both broke the run, and
 * `script` keeps it one command with a pty of its own (ARCHITECTURE section 15). `-e` reports
 * the run's own exit code, and the typescript it writes carries CR line endings and a
 * `Script done` line with that code.
 *
 * Wraps the *outermost* command, `docker exec` included, so the file is the user's. Not in
 * {@link composeCommand}, which the copy button needs plain.
 */
export function withConsoleCapture(command: string, logPath: string, scriptTool: string): string {
  return quoteCommandLine([scriptTool, "-q", "-e", "-c", command, logPath], "linux");
}

/**
 * Compose the full command line: quoted binary + quoted option args, followed by
 * the application command appended verbatim (vtune-lite grammar is
 * `vtune-lite [options] <application> <args>`).
 */
export function composeCommand(
  flags: FlagValues,
  appCommand: string,
  schema: FlagSchema,
  opts: ComposeOptions
): string {
  const args = composeArgs(flags, schema, opts);
  const head = quoteCommandLine([opts.profilerPath, ...args], opts.platform ?? process.platform);
  const tail = appCommand.trim();
  return tail ? `${head} ${tail}` : head;
}
