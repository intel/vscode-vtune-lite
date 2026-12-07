/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) core of session control: naming a session, deciding whether it can
 * be controlled at all, the state machine the three buttons move through, how vtune-lite's
 * answer to a control command reads, and how a live run's label reads.
 *
 * The mechanism is vtune-lite's "temporal or out-of-application control": a run started with
 * `--session <name>` can be paused, resumed and stopped by a *separate*
 * `vtune-lite --pause|--resume|--stop <name>` process reaching it through POSIX shared memory keyed
 * by that name. Those three flags are absent from `--print-options-schema`, so they are never
 * launcher fields: they are what `activeRuns.ts` runs behind the row's buttons.
 *
 * Two facts shape everything here, both vtune-lite's rather than ours. The state cannot be **read
 * back** -- there is no query -- so every state below is the state last *requested*. And while a
 * session is named it **overrides** the workload's own `__itt_pause()`, `__itt_resume()` and
 * `PTI_ENABLE_COLLECTION`, rather than racing them; only `__itt_detach()` outranks one. The
 * precedence in `unicontrol.h` and what follows from it: ARCHITECTURE section 6 and invariant 25.
 */

import { randomBytes } from "crypto";
import { SESSION_FLAG, type FlagValues } from "./commandCompose";

/**
 * The two flags that make a run start with collection off. Read by the row's initial state
 * ({@link initialSessionState}) and by the log line that explains an empty capture. Not by the
 * launcher's preview: whether a `--session` is injected is the setting's answer alone, and
 * ticking one of these does not change it ({@link sessionControlSupported}).
 */
export const START_PAUSED_FLAGS = ["--start-paused", "--conditional-collection"];

/** Whether this launch would begin with collection off, and so needs something to resume it. */
export function startsPaused(flags: FlagValues): boolean {
  return START_PAUSED_FLAGS.some((flag) => flags[flag] === true);
}

/** What a live run's controls can ask for. */
export type ControlAction = "pause" | "resume" | "stop";

/**
 * A live run's state, as last requested. `stopped` is terminal: vtune-lite releases the
 * shared memory on `--stop`, so the session can no longer be paused or resumed (the
 * workload itself keeps running, which is vtune-lite's choice, not ours).
 */
export type SessionState = "running" | "paused" | "stopped";

/** `--pause`, `--resume`, `--stop`: the argv of one control invocation. */
export function controlArgs(action: ControlAction, session: string): string[] {
  return [`--${action}`, session];
}

/**
 * Whether vtune-lite will accept `name` as a session, which is letters and digits and nothing else.
 *
 * A transcription of `IsAlphanumericString` (`src/vtune_lite.cc` in the profiler, the validator on
 * `--session`, `--pause`, `--resume` and `--stop`): every character must satisfy `isalnum`, so an
 * underscore or a dot is refused and the parser exits before the workload starts. A rule duplicated
 * because `--print-options-schema` publishes the type but not the validator; ARCHITECTURE section 6
 * has why that copy is worth keeping and why either drift direction is harmless.
 *
 * Empty is NOT a name here, so callers decide what an empty field means before asking: everywhere
 * else it means "none typed". vtune-lite accepts it (`std::all_of` is vacuously true), which is the
 * one place this is deliberately stricter.
 */
export function validSessionName(name: string): boolean {
  return /^[A-Za-z0-9]+$/.test(name);
}

/**
 * A fresh session name: `vtunelite<epoch-ms><random>`. Alphanumeric only, because vtune-lite rejects
 * anything else -- which the timestamped names used for result directories are not. Unique per
 * launch, because a name still held by a live session makes vtune-lite warn ("Session X was not
 * stopped before reusing") and makes the two runs share one control channel.
 *
 * Random rather than a counter because the shared-memory key is machine-wide while the registry
 * that guards names is per extension host: two windows would start the same counter, and launching
 * in the same millisecond is all it takes. 40 bits in base 36 keeps the name far under the 249
 * characters vtune-lite allows.
 */
export function newSessionName(now: number = Date.now()): string {
  const random = parseInt(randomBytes(5).toString("hex"), 16).toString(36);
  return `vtunelite${now}${random}`;
}

/**
 * Whether a session could be controlled at all on this machine, with this vtune-lite: the
 * installed vtune-lite has to know `--session` (the schema is the only authority on that, as
 * everywhere else in the launcher), and the host has to be Linux, or Docker mode, where the
 * container is Linux whatever the host is and the control command is a `docker exec` into that
 * same container.
 *
 * The platform condition is this extension's scope, not a limit of vtune-lite's, which implements the
 * channel on Windows too: ARCHITECTURE section 6 has the evidence, so nobody "corrects" the
 * sentence above into a claim about vtune-lite.
 *
 * This is the capability, not the choice: a `--session` the user typed into the form is honoured
 * whenever this holds, because they asked for one outright.
 */
export function sessionControlPossible(
  flagNames: readonly string[],
  platform: NodeJS.Platform,
  docker: boolean
): boolean {
  return flagNames.includes(SESSION_FLAG) && (docker || platform === "linux");
}

/**
 * Whether a session name will be *added* to a launch that carries none: the capability above,
 * plus `vtuneLite.session.enabled`.
 *
 * The setting decides alone, and a ticked `--start-paused` does NOT override it: with no session the
 * workload's own `__itt_resume()` starts collection, and with one it is ignored, so injecting a name
 * there would disable the only mechanism such a user had left. Turning the setting off is how
 * in-application control is asked for, and `terminalRun.resolveSession` says so once in the log.
 * ARCHITECTURE section 6 has the precedence this rests on, and the override it replaced.
 *
 * One predicate rather than a check per call site, so the launch and the launcher's command preview
 * cannot disagree about whether a `--session` is coming.
 */
export function sessionControlSupported(
  flagNames: readonly string[],
  platform: NodeJS.Platform,
  docker: boolean,
  enabled: boolean
): boolean {
  return enabled && sessionControlPossible(flagNames, platform, docker);
}

/**
 * The state a run starts in: `--start-paused` (or the deprecated
 * `--conditional-collection`) means vtune-lite collects nothing until something resumes it,
 * which for a run launched from here is the row's Resume button.
 */
export function initialSessionState(flags: FlagValues): SessionState {
  return startsPaused(flags) ? "paused" : "running";
}

export function canPause(state: SessionState): boolean {
  return state === "running";
}

export function canResume(state: SessionState): boolean {
  return state === "paused";
}

export function canStop(state: SessionState): boolean {
  return state !== "stopped";
}

/** Whether `action` is legal in `state`; anything after a stop is not. */
export function canControl(state: SessionState, action: ControlAction): boolean {
  return action === "pause" ? canPause(state) : action === "resume" ? canResume(state) : canStop(state);
}

/** The state `action` leaves behind, or `state` unchanged when it is not legal. */
export function nextState(state: SessionState, action: ControlAction): SessionState {
  if (!canControl(state, action)) {
    return state;
  }
  return action === "pause" ? "paused" : action === "resume" ? "running" : "stopped";
}

/** How a control invocation ended. */
export type ControlOutcome =
  /** It ran and ended cleanly: the row moves to the state that was asked for. */
  | "ok"
  /** It could not run, or ran and failed (a setup command, a docker refusal, a bad mapping). */
  | "failed";

/**
 * Classify what `vtune-lite --pause|--resume|--stop` did, **from its exit status alone**.
 *
 * The extension is a front end: it may read what vtune-lite *returns*, not reason about what vtune-lite
 * is doing inside. So a clean exit means the request was delivered and nothing more is claimed,
 * while a non-zero one is a real failure (a failed mapping, `unicontrol.h` exiting -1 for
 * `SHM_FAILED`; a setup command; docker refusing the container).
 *
 * Reading the stderr acknowledgement instead is the mistake this replaced, and ARCHITECTURE
 * section 6 keeps the full account so nobody restores it: three different situations produce one
 * indistinguishable answer, and treating a non-match as "the session is gone" cost a healthy
 * capture every one of its controls. What vtune-lite said is still logged by `activeRuns.control`,
 * where a support request can read it without any code branching on it.
 */
export function classifyControlOutcome(
  res: { code: number | undefined; errorCode?: string; launchFailed?: boolean }
): ControlOutcome {
  return res.launchFailed || res.errorCode !== undefined || res.code !== 0 ? "failed" : "ok";
}

/**
 * Whether vtune-lite's output *looks like* it confirmed `action`: the past participle it uses,
 * `is paused` / `is resumed` / `is stopped`.
 *
 * **For reporting only. Nothing may branch on this to change a row's state** -- that is the mistake
 * {@link classifyControlOutcome} exists to prevent. It is good for telling the user a request went
 * unconfirmed, beside vtune-lite's own words. A `false` means only "the sentence I recognise is
 * absent", which covers four different situations (ARCHITECTURE section 6), and that ambiguity is
 * why it may inform and never decide.
 */
export function controlAcknowledged(action: ControlAction, stderr: string): boolean {
  return new RegExp(
    `Session\\s+\\S+\\s+is\\s+${action === "stop" ? "stopped" : action + "d"}`
  ).test(stderr);
}

/**
 * Whether the row should offer to kill the workload: exactly when the session is over, which
 * is the one state where none of the three collection controls is legal any more.
 *
 * So the row's buttons *swap* rather than empty out: pause/resume/stop while there is a session to
 * control, a single kill once there is not. It is the question a stop used to ask in a toast, moved
 * into the row where it cannot be missed or dismissed by accident (ARCHITECTURE section 6).
 */
export function canKill(state: SessionState): boolean {
  return state === "stopped";
}

/**
 * The last line worth quoting out of a failed control command, so a dialog can carry
 * vtune-lite's (or docker's) own words rather than only an exit code. Empty when it said
 * nothing, which the caller reports as the code alone.
 */
export function controlFailureReason(stderr: string): string {
  const lines = stderr.trim().split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

/**
 * The last line vtune-lite itself printed, recognised by the `[INFO]` / `[WARNING]` / `[ERROR]` tag
 * every message of its control path carries (`unicontrol.h`), or empty when there is none.
 *
 * Not {@link controlFailureReason}, because the stderr a control command returns starts with the
 * setup command's output: when vtune-lite printed nothing, which is exactly when a request goes
 * unconfirmed, the last line is a `setvars` banner, and a warning quoting it would put the setup
 * script's words in vtune-lite's mouth.
 */
export function lastToolLine(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim());
  return lines.filter((line) => /^\[(INFO|WARNING|ERROR)\]/.test(line)).pop() ?? "";
}

/**
 * A live run's label: the application command, shortened to the executable's base name
 * plus its arguments, so a row reads `longrun 120` rather than a 200-character path.
 * Falls back to the session name, which is all a run with no application command has.
 */
export function activeRunLabel(appCommand: string, session: string, maxLength = 60): string {
  const command = appCommand.trim();
  if (!command) {
    return session;
  }
  const [head, ...rest] = command.split(/\s+/);
  // Both separators, since a Windows-style path can reach here through the form.
  const base = head.slice(Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\")) + 1) || head;
  const label = [base, ...rest].join(" ");
  // By code POINT, both the check and the cut, so `maxLength` means what its name says and a cut
  // never lands between the two halves of an astral character (an emoji in a script's name is
  // enough): `length` and `slice` count UTF-16 units, which would ellipsize a label that fits and
  // could leave a lone surrogate in front of the ellipsis.
  const chars = Array.from(label);
  if (chars.length <= maxLength) {
    return label;
  }
  return chars.slice(0, maxLength - 1).join("") + "…";
}

