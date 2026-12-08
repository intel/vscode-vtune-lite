/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The launcher's input checks, applied when the user presses Run or Copy Command.
 *
 * The form posts back the values it collected. `validateFlagValues` checks each one
 * against the flag the schema declared, and `validateCommandLine` checks the
 * application and setup lines, before `commandCompose` builds the command line the
 * terminal runs.
 *
 * The form's word is not enough because the form is a webview: a separate renderer
 * process, whose messages the host cannot attribute to the controls it drew. Quoting
 * in `commandCompose` is a different check: it keeps a value inside its shell word,
 * and says nothing about whether the form could have produced that value at all.
 *
 * No `vscode` import, so `test/flagValidate.test.ts` can require it directly.
 */

import type { FlagOption, FlagSchema } from "./flagSchema";
import { SESSION_FLAG, type FlagValues } from "./commandCompose";
import { validSessionName } from "./sessionControlCore";

/**
 * A forward-compat flag the schema does not declare. Long form only, matching
 * `composeArgs`, which forwards `--` flags and silently ignores everything else:
 * accepting `-x` here would report success for a flag that is then dropped.
 */
const UNKNOWN_FLAG_RE = /^--[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Ceiling on one flag value. vtune-lite's own values are a path, a metric group or a
 * count, so this is generous.
 */
export const MAX_FLAG_VALUE_CHARS = 4096;

/**
 * Ceiling on the application and setup command lines. Both are free-form shell by
 * design, so the check is length and character shape only, never grammar.
 */
export const MAX_COMMAND_CHARS = 8192;

/** One rejected value, for the log and for the message that names it. */
export interface FlagProblem {
  /** The key as it arrived, or "" for a problem with the set as a whole. */
  flag: string;
  reason: string;
}

export interface FlagValidation {
  /** The entries that passed, coerced to the type their flag declares. */
  flags: FlagValues;
  /** One entry per rejection; empty when everything passed. */
  problems: FlagProblem[];
}

/**
 * Why a typed `--session` would not reach a run, or undefined when it would.
 *
 * The one flag whose value this module checks by NAME rather than by what the schema declares,
 * because the schema declares nothing that could catch it: `--session` is a `string` like any
 * other, and vtune-lite's own validator is not published in `--print-options-schema`
 * ({@link validSessionName}). Without this the launch composes, vtune-lite exits on the spot with
 * `[ERROR] Invalid value for --session`, and the row appears and vanishes inside a second with
 * the reason buried in the terminal.
 *
 * Trimmed first, because the launch trims: `" abc "` runs as `abc`, so rejecting it would refuse a
 * name the extension itself makes valid. Whitespace-only is therefore not a name at all but the
 * absence of one, exactly as `resolveSession` and `composeArgs` read it.
 */
function sessionNameProblem(name: string, value: unknown): string | undefined {
  if (name !== SESSION_FLAG || typeof value !== "string") {
    return undefined;
  }
  const typed = value.trim();
  if (typed === "" || validSessionName(typed)) {
    return undefined;
  }
  return "a session name must be letters and digits only, which is what the profiler accepts";
}

/**
 * True when `s` holds a C0 or C1 control character. Tab is allowed, since it is
 * whitespace inside a command line. A newline is not: it would turn one composed
 * command into two, and the preview showed one.
 */
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 32 && c !== 9) || (c >= 127 && c <= 159)) {
      return true;
    }
  }
  return false;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type Coerced = { value: FlagValues[string] } | { reason: string };

/**
 * One flag value, checked against the type its flag declares. `flag` is undefined
 * for a forward-compat flag, which has no declared type: those get the shape and
 * size checks only.
 */
function coerceValue(flag: FlagOption | undefined, value: unknown): Coerced {
  // `false` and "" both mean "not set" to `isActive`, whatever the flag's type, and
  // a form whose controls were never touched sends exactly those.
  if (value === false || value === "") {
    return { value: false };
  }
  if (typeof value !== "boolean" && typeof value !== "string" && typeof value !== "number") {
    return { reason: "not a string, number or boolean" };
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { reason: "not a finite number" };
  }
  const text = String(value);
  if (text.length > MAX_FLAG_VALUE_CHARS) {
    return { reason: `longer than ${MAX_FLAG_VALUE_CHARS} characters` };
  }
  if (hasControlChars(text)) {
    return { reason: "contains control characters" };
  }
  if (!flag) {
    return { value: value === true ? true : text };
  }
  switch (flag.type) {
    case "bool":
      if (typeof value === "boolean") {
        return { value };
      }
      // The reverse parse recovers a bool as `true`, but a replayed run_config.json
      // can hold the word instead.
      return text === "true" || text === "false"
        ? { value: text === "true" }
        : { reason: "not a boolean" };
    case "int": {
      const n = typeof value === "number" ? value : Number(text.trim());
      return Number.isInteger(n) ? { value: n } : { reason: "not an integer" };
    }
    case "enum":
      if (value === true) {
        return { reason: "needs a value, not a checkbox" };
      }
      // A `choicesFrom` list is resolved from the install at load time and the form
      // offers free entry beside it, because an install can know a metric group the
      // extension did not find. A static list is exhaustive, so it is enforced.
      if (!flag.choicesFrom && flag.choices && !flag.choices.includes(text)) {
        return { reason: `not one of: ${flag.choices.join(", ")}` };
      }
      return { value: text };
    case "string":
    case "path":
      return value === true ? { reason: "needs a value, not a checkbox" } : { value: text };
    default:
      // `action` reaches here only through a hand-built message: the form sends
      // actions as their own message type, and `composeArgs` never emits one.
      return { reason: `not a run option (type "${flag.type}")` };
  }
}

/** True when a value would make `isActive` in `commandCompose` emit the flag. */
function isSet(value: FlagValues[string] | undefined): boolean {
  return value !== undefined && value !== false && value !== "";
}

/**
 * Check the flag set a launcher message carried, against the schema the form was
 * built from.
 *
 * Reports problems rather than throwing, so the caller can name the flag that was
 * wrong. It refuses the whole run when anything was rejected: composing a command
 * that is not the one the form showed would be worse than not running.
 */
export function validateFlagValues(raw: unknown, schema: FlagSchema): FlagValidation {
  const flags: FlagValues = {};
  const problems: FlagProblem[] = [];
  if (raw === undefined || raw === null) {
    return { flags, problems };
  }
  if (!isRecord(raw)) {
    return { flags, problems: [{ flag: "", reason: "the flag set is not an object" }] };
  }
  const byName = new Map<string, FlagOption>();
  for (const flag of schema.flags) {
    byName.set(flag.name, flag);
    if (flag.alias) {
      byName.set(flag.alias, flag);
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    const flag = byName.get(key);
    if (!flag && !UNKNOWN_FLAG_RE.test(key)) {
      problems.push({ flag: key, reason: "not a flag this profiler declares" });
      continue;
    }
    const coerced = coerceValue(flag, value);
    if ("reason" in coerced) {
      problems.push({ flag: key, reason: coerced.reason });
      continue;
    }
    // Checked after coercion so an unavailable flag that arrived switched *off* is
    // not a problem: the form sends every control it rendered, disabled ones too.
    if (flag?.unavailable && isSet(coerced.value)) {
      problems.push({
        flag: key,
        reason: flag.unavailableReason ?? "not available in this environment"
      });
      continue;
    }
    const session = sessionNameProblem(flag?.name ?? key, coerced.value);
    if (session) {
      problems.push({ flag: key, reason: session });
      continue;
    }
    flags[flag ? flag.name : key] = coerced.value;
  }
  // Two flags that conflict are not checked here: the form disables the pair by
  // construction, and vtune-lite rejects the combination itself.
  return { flags, problems };
}

/**
 * A free-form command line (the application command, or a setup command) as it
 * arrived from the form. Undefined stays undefined: the launcher tells an empty setup
 * field ("run none") from an absent one ("fall back to the setting").
 *
 * Only length and character shape are checked. The line is the user's own, appended
 * verbatim to what the terminal runs, so its grammar is theirs to write. A control
 * character is not, and a newline would append a second command silently.
 */
export function validateCommandLine(
  raw: unknown
): { value: string | undefined } | { reason: string } {
  if (raw === undefined || raw === null) {
    return { value: undefined };
  }
  if (typeof raw !== "string") {
    return { reason: "not a string" };
  }
  if (raw.length > MAX_COMMAND_CHARS) {
    return { reason: `longer than ${MAX_COMMAND_CHARS} characters` };
  }
  if (hasControlChars(raw)) {
    return { reason: "contains control characters" };
  }
  return { value: raw };
}
