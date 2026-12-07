/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) core of the runtime-state probe, split out from
 * `runtimeState.ts` so the classification logic can be unit-tested with plain
 * Node. It also holds the prerequisite rows the two surfaces that report the
 * state render (the status-bar QuickPick and the welcome view), so the three
 * sentences a user reads about a missing prerequisite are written once.
 */

/** Binary status: runs and emits the schema / runs but too old / not runnable. */

export type BinaryState = "ok" | "old" | "missing";

export interface RuntimeState {
  binary: BinaryState;
}

/**
 * Classify a `vtune-lite --print-options-schema` probe result into a
 * {@link BinaryState}:
 *  - it ran and produced parseable schema JSON  -> "ok"
 *  - the process could not be started at all (ENOENT), a shell reported
 *    command-not-found (exit 127), or the caller reports that vtune-lite never ran
 *    (`launchFailed`: in Docker mode `docker exec` itself failed)  -> "missing"
 *  - it ran but failed some other way (an older vtune-lite that rejects the
 *    unknown flag, or non-JSON output)           -> "old"
 */
export function classifyBinaryProbe(res: {
  ok: boolean;
  parsedJson: boolean;
  errorCode?: string;
  exitCode?: number;
  launchFailed?: boolean;
}): BinaryState {
  if (res.ok && res.parsedJson) {
    return "ok";
  }
  if (res.launchFailed || res.errorCode === "ENOENT" || res.exitCode === 127) {
    return "missing";
  }
  return "old";
}

/**
 * How a prerequisite reads. Nothing here is an error: without the binary the extension still
 * views every result, so an unsatisfied prerequisite is a warning about what will not work,
 * never a failure.
 */
export type PrerequisiteLevel = "ok" | "warn";

/** One prerequisite, as both surfaces that report the runtime state render it. */
export interface PrerequisiteRow {
  /** What it is, without an icon: each surface draws its own. */
  label: string;
  level: PrerequisiteLevel;
  /**
   * What is wrong with it, in a word or two, or undefined when nothing is: "not found" reads
   * differently from "too old" or "not installed", and an icon's colour cannot say which.
   */
  verdict?: string;
  /** What was found, or what to do about it. */
  detail: string;
  /** What to run to fix it, when it is not satisfied and something can. */
  fix?: PrerequisiteFix;
}

/**
 * The action a surface offers for an unsatisfied prerequisite: a command id and its one
 * argument.
 */
export interface PrerequisiteFix {
  command: string;
  arg?: string;
}

/** Open one of the extension's settings, which is what most prerequisites need. */
function setting(id: string): PrerequisiteFix {
  return { command: "vtuneLite.openSetting", arg: id };
}

/** The prerequisites, as both surfaces list them. */
export function prerequisiteRows(state: RuntimeState): PrerequisiteRow[] {
  return [
    {
      label: "VTune Lite profiler",
      level: state.binary === "ok" ? "ok" : "warn",
      verdict: state.binary === "ok" ? undefined : state.binary === "old" ? "too old" : "not found",
      detail:
        state.binary === "ok"
          ? "The profiler was found, and prints the option schema the launcher builds its form from."
          : state.binary === "old"
            ? "The profiler that was found does not support --print-options-schema, so the " +
              "launcher cannot build its form. Update it, or point vtuneLite.path at a newer build."
            : "The profiler was not found, so no run can be launched from here. Set vtuneLite.path to " +
              "the executable, or put it on PATH.",
      fix: state.binary === "ok" ? undefined : setting("vtuneLite.path")
    }
  ];
}

/** The walkthrough's id, as `package.json` contributes it. */
export const WALKTHROUGH_ID = "vtuneLite.getStarted";

/** How long after activation the first-start walkthrough opens: past the window's own startup. */
export const WALKTHROUGH_OPEN_DELAY_MS = 3000;

/** The globalState key recording that the walkthrough was opened once for this profile. */
export const WALKTHROUGH_SHOWN_KEY = "vtuneLite.walkthroughOpened";

/**
 * Whether to open the Get Started walkthrough on this activation: once per profile, the first
 * time the extension starts. VS Code opens a new extension's walkthrough itself only on an install
 * into a focused window, so a VSIX installed from the command line, or the F5 development window,
 * never shows it otherwise. Never in the test host, and never when the user turned off
 * `workbench.welcomePage.walkthroughs.openOnInstall`, VS Code's own switch for this.
 */
export function shouldOpenWalkthrough(state: { shownBefore: boolean; openOnInstall: boolean; testHost: boolean }): boolean {
  return !state.shownBefore && state.openOnInstall && !state.testHost;
}

/**
 * The fully qualified ids of the Get Started walkthrough's two versions of its first step, as
 * VS Code's walkthrough service builds them: `<extension id>#<walkthrough id>#<step id>`.
 * `configure` shows while vtune-lite is unusable, `connected` (titled with a ✅) once it works:
 * their `when` clauses swap them on `vtuneLite.binaryOk`, so the title tells the truth even when
 * the user has clicked the tick by hand, which VS Code always allows. A test checks the ids
 * against package.json, since a mismatch fails silently (the mark commands ignore an unknown id).
 */
export const WALKTHROUGH_PATH_STEPS = [
  "intel-corporation.vtune-lite#vtuneLite.getStarted#configure",
  "intel-corporation.vtune-lite#vtuneLite.getStarted#connected"
];

/**
 * The walkthrough's "Launch your first run" step, ticked by code when vtune-lite is handed to the
 * terminal (terminalRun.onDidStartRun) rather than by `onCommand:vtuneLite.launch`, which fired
 * when the launcher merely opened.
 */
export const WALKTHROUGH_LAUNCH_STEP = "intel-corporation.vtune-lite#vtuneLite.getStarted#launch";

/**
 * The walkthrough's "View a trace in Perfetto" step, ticked by code when a trace is actually
 * shown (PerfettoPanel.onDidOpenTrace), not when a result folder is merely picked.
 */
export const WALKTHROUGH_TRACE_STEP = "intel-corporation.vtune-lite#vtuneLite.getStarted#openResult";

/**
 * The walkthrough's "How to: chart kernel metrics" step, ticked by code when a chart tab is
 * shown (PerfDrilldownPanel.onDidShow), not when the step is merely read.
 */
export const WALKTHROUGH_METRICS_STEP = "intel-corporation.vtune-lite#vtuneLite.getStarted#metrics";

/**
 * The walkthrough's "Select a result folder" step: ticked by code exactly while a result folder
 * is open (`vtuneLite.hasResults`), the same state that swaps the next two steps' waiting versions
 * for the ones with buttons.
 */
export const WALKTHROUGH_SELECT_STEP = "intel-corporation.vtune-lite#vtuneLite.getStarted#selectResult";

/**
 * The waiting version that stands in for a step while no result folder is open. A step and its
 * twin are separate walkthrough steps with separate ticks, so a tick is set on both: otherwise
 * closing the folder brings back an unticked twin of a step the user already did.
 */
export const WALKTHROUGH_WAITING_TWIN: Record<string, string> = {
  [WALKTHROUGH_TRACE_STEP]: "intel-corporation.vtune-lite#vtuneLite.getStarted#openResultWaiting",
  [WALKTHROUGH_METRICS_STEP]: "intel-corporation.vtune-lite#vtuneLite.getStarted#metricsWaiting"
};

/**
 * The workbench command that makes the first walkthrough step's tick say what the probe
 * found. The tick is driven from here rather than by a `completionEvents` entry because VS
 * Code's events can only ever tick: nothing removes a tick when the path goes bad, and an
 * `onContext:` key that is already true when the walkthrough registers never ticks at all in
 * that window. Only "ok" counts: a too-old vtune-lite cannot drive the launcher either.
 */
export function configureStepCommand(
  binary: BinaryState
): "welcome.markStepComplete" | "welcome.markStepIncomplete" {
  return binary === "ok" ? "welcome.markStepComplete" : "welcome.markStepIncomplete";
}
