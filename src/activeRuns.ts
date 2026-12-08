/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The runs that are going on right now, and the three things that can be asked of one:
 * pause, resume, stop. The registry is what the `Running` view's rows are drawn from
 * (`runningView.ts`), and what `terminalRun.ts` adds a launch to and takes it out of again.
 *
 * A control command is a *separate* short-lived vtune-lite process, `vtune-lite --pause <session>`,
 * reaching the run through shared memory named after its session; the run's own terminal is busy
 * with the workload and is never used for it. Unlike every other non-terminal invocation it does
 * NOT read the settings for its route, but goes through `paths.runProfilerControl` with the
 * `ControlContext` its run recorded at launch (ARCHITECTURE section 6, "The Docker fork").
 *
 * Everything worth testing lives in `sessionControlCore.ts` (ARCHITECTURE section 5), including
 * the one fact that shapes the UI: vtune-lite offers no way to read a session's state back, so what
 * a row shows is the state last *requested*.
 */

import * as vscode from "vscode";
import { runProfilerControl } from "./paths";
import { waitForRunOutput } from "./runDiscovery";
import { ControlContext } from "./execContextCore";
import { detach } from "./util";
import {
  ControlAction,
  ControlOutcome,
  SessionState,
  activeRunLabel,
  canControl,
  classifyControlOutcome,
  controlAcknowledged,
  controlArgs,
  controlFailureReason,
  lastToolLine,
  nextState
} from "./sessionControlCore";

/** One run that has been launched and has not ended yet. */
export interface ActiveRun {
  /** The `--session` name it was launched with: the key, and the control channel. */
  session: string;
  /** How the row reads: the application command, shortened. */
  label: string;
  /** The application command as launched, for the tooltip. */
  appCommand: string;
  /** What vtune-lite was given (the container path in Docker mode). */
  resultDir: string;
  /** The host directory to open, undefined when the results stay in a container. */
  openDir?: string;
  /**
   * How to reach this run: the exec context recorded at launch. Never re-derived from the
   * settings, which describe the next launch and not this one -- see `ControlContext`.
   */
  control: ControlContext;
  /** The terminal the run is in: what a row's click shows, and what terminating kills. */
  terminal: vscode.Terminal;
  state: SessionState;
  /** `Date.now()` at launch, for the row's stopwatch. */
  startedAt: number;
  /**
   * Whether the stop's wait saw this run's output appear and then stop changing. Undefined until a
   * stop has waited. Read by {@link killRun}, which cannot find it out for itself: the folder looks
   * the same afterwards whether the flush finished or stopped half way.
   */
  outputSettled?: boolean;
  /**
   * The launch asked for a metric mode, so its folder is not complete until a metrics CSV is in it
   * (`metricsCsv.writesMetricsCsv`). Read by {@link stopRun}'s wait.
   */
  expectsMetricsCsv?: boolean;
}

/**
 * The live runs. One event: a run appeared, disappeared, or moved state, which is all the
 * `Running` view needs pushed, because it holds each run's `startedAt` and ticks its own
 * clock, so nothing here has to fire once a second to keep an elapsed time honest.
 */
export class ActiveRunsRegistry {
  private readonly runs = new Map<string, ActiveRun>();
  /**
   * The run each in-flight control command belongs to, so a double click cannot race itself and a
   * late one cannot release a claim that is no longer its own. Keyed by session, like `runs`, and
   * holding the run for the same reason: a name outlives the run that held it.
   */
  private readonly inFlight = new Map<string, ActiveRun>();
  /**
   * Session names a launch has taken but not yet registered a row for. A launch is seconds of setup,
   * pre-flight and submission before `register`, so `runs` alone answers "is this name free?" far too
   * late: two launches under one typed name both passed the check and both reached vtune-lite.
   */
  private readonly reserved = new Set<string>();

  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  /** A run was added, removed, or changed state. */
  readonly onDidChange = this.onDidChangeEmitter.event;

  /**
   * Add a run's row. False when it REPLACED one under the same name, which `nameInUse` should make
   * unreachable: the caller logs that rather than this class, which does no logging. Not refused
   * either way, because by here the run has started, and a capture with no row is a workload nobody
   * can stop, which is worse than two rows' worth of confusion.
   */
  register(run: ActiveRun): boolean {
    const fresh = !this.runs.has(run.session);
    this.runs.set(run.session, run);
    this.onDidChangeEmitter.fire();
    return fresh;
  }

  /**
   * Whether `session` is taken, for any of the three reasons a name can be: a row holds it, a
   * control command for it is still draining, or another launch has reserved it and not registered
   * yet. The launch guard's one question (`terminalRun.runProfiler`).
   */
  nameInUse(session: string): boolean {
    return this.runs.has(session) || this.inFlight.has(session) || this.reserved.has(session);
  }

  /** Which of the three it is, for the message that refuses a launch. */
  whyInUse(session: string): "running" | "controlling" | "starting" | undefined {
    if (this.runs.has(session)) {
      return "running";
    }
    if (this.inFlight.has(session)) {
      return "controlling";
    }
    return this.reserved.has(session) ? "starting" : undefined;
  }

  /**
   * Hold `session` for a launch that has not registered a row yet. Taken with no `await` between it
   * and the check that allowed it, which is the whole of the atomicity available here and enough on
   * a single thread. Released when that launch's `executeRun` returns, however it returns.
   */
  reserve(session: string): void {
    this.reserved.add(session);
  }

  unreserve(session: string): void {
    this.reserved.delete(session);
  }

  /**
   * Take a run out of the view. `run` makes the removal identity-checked: a handler holding a
   * finished run must not remove whatever is under that key NOW, which is what would happen if a
   * second run reused the name. `terminalRun` refuses such a launch, so this is the second line of
   * defence rather than the rule -- but the two removals here fire from a terminal's close event,
   * whose ordering is the kind of thing that is only ever nearly guaranteed.
   */
  unregister(session: string, run?: ActiveRun): boolean {
    if (run && this.runs.get(session) !== run) {
      return false;
    }
    const removed = this.runs.delete(session);
    if (removed) {
      // The claim is NOT released here, though this used to: a control command is a child process
      // that outlives the row when a terminal closes mid-click, and freeing its name let the next
      // launch take it while that child was still running. `control`'s `finally` is the only
      // release, so the name stays reserved for exactly as long as something is using it.
      this.onDidChangeEmitter.fire();
    }
    return removed;
  }

  get(session: string): ActiveRun | undefined {
    return this.runs.get(session);
  }

  /** In launch order, which is what a Map preserves, so the rows do not shuffle. */
  list(): ActiveRun[] {
    return [...this.runs.values()];
  }

  hasActive(): boolean {
    return this.runs.size > 0;
  }

  /**
   * Move a run's state, if it is still the run under that name. The check is the point: `control`
   * computes the new state before awaiting a child process, so by the time this is called the name
   * may belong to a later launch, and moving ITS row to what an earlier button asked for is a lie
   * the view has no way to notice.
   */
  setState(run: ActiveRun, state: SessionState): void {
    if (this.runs.get(run.session) !== run) {
      return;
    }
    if (run.state !== state) {
      run.state = state;
      this.onDidChangeEmitter.fire();
    }
  }

  dispose(): void {
    this.runs.clear();
    this.onDidChangeEmitter.dispose();
  }

  /**
   * Claim `session` for one control command. False when one is already running: the two
   * would race to write the same shared-memory word and the second answer would decide
   * the row's state regardless of which was asked for first.
   */
  claim(run: ActiveRun): boolean {
    if (this.inFlight.has(run.session)) {
      return false;
    }
    this.inFlight.set(run.session, run);
    return true;
  }

  /** Release only your own claim: a command that ends after its run was unregistered must not free
   *  a name a later launch has since taken and claimed. */
  release(run: ActiveRun): void {
    if (this.inFlight.get(run.session) === run) {
      this.inFlight.delete(run.session);
    }
  }

  /**
   * Whether a control command is in flight for `session`, whatever run it belongs to.
   *
   * Read by the launch guard, not by the view: a name whose row has gone but whose last control
   * command is still draining is not free yet, and handing it to a second capture would put both on
   * one shared-memory segment (`terminalRun.runProfiler`).
   */
  claimed(session: string): boolean {
    return this.inFlight.has(session);
  }
}

/** Pause collection for a live run. */
export async function pauseRun(
  run: ActiveRun,
  registry: ActiveRunsRegistry,
  output: vscode.LogOutputChannel
): Promise<void> {
  await control(run, "pause", registry, output);
}

/** Resume collection for a paused run (the one thing a `--start-paused` run needs). */
export async function resumeRun(
  run: ActiveRun,
  registry: ActiveRunsRegistry,
  output: vscode.LogOutputChannel
): Promise<void> {
  await control(run, "resume", registry, output);
}

/**
 * Stop collection: vtune-lite flushes what it has and the session is over, while the workload is left
 * running, on purpose (it is the user's application, not vtune-lite's).
 *
 * The results open without a second click, but not the instant the command exits: the flush is the
 * traced process's and happens afterwards, so the folder is polled until its output stops changing
 * ({@link waitForRunOutput}, bounded by `waitMs`) and opened either way. Nothing is asked here; the
 * offer to kill the workload belongs in the row. ARCHITECTURE section 6 has the reasoning for all
 * three, including why "left running" is vtune-lite's intent rather than a promise this can keep.
 */
export async function stopRun(
  run: ActiveRun,
  registry: ActiveRunsRegistry,
  output: vscode.LogOutputChannel,
  onResults: (dir: string) => void,
  waitMs: number = STOP_OUTPUT_WAIT_MS
): Promise<void> {
  const outcome = await control(run, "stop", registry, output);
  // Only a command that could not run leaves the results alone, and `control` has already
  // reported why. A stop that exited cleanly is treated as a stop, whether or not there was
  // still a session behind it: either way what was collected is on disk.
  if (outcome === "declined" || outcome === "failed") {
    return;
  }
  // In Docker mode the results stay in the container, so there is no host directory to show.
  if (!run.openDir) {
    return;
  }
  // Give the flush a chance to land before the folder is scanned. Without this the scan happens
  // the instant the control process exits, which for a long capture means the tree gets a folder
  // holding nothing but our own console log -- and nothing re-reads it, because there are no file
  // watchers (invariant 2) and the only other scan is the one a workload's clean exit triggers,
  // which never comes if the user takes the row's own suggestion and presses Kill.
  const wait = await waitForRunOutput(run.openDir, waitMs, undefined, run.expectsMetricsCsv);
  // Recorded for Kill, which cannot take this reading itself: by the time it is clicked the folder
  // looks the same whether the flush finished or stalled, and this is the one moment anything
  // watched it change.
  run.outputSettled = wait === "settled";
  if (wait !== "settled") {
    // Still opened: the folder is where the results will appear, and a run that genuinely wrote
    // nothing is worth showing as empty. `openResults` offers a Refresh for exactly this.
    const what =
      wait === "empty"
        ? "holds no results"
        : "holds results that are still growing, so the profiler has not finished writing them";
    output.warn(
      `[session] ${run.session} stopped, but ${run.openDir} ${what} after ` +
        `${Math.round(waitMs / 1000)}s`
    );
  }
  onResults(run.openDir);
}

/**
 * How long a stop waits for vtune-lite to write something before opening the folder anyway.
 *
 * A guess, and unavoidably so: nothing can be asked how long a flush takes, and it scales with what
 * was collected. Ten seconds covers the captures this was tested against without leaving the user
 * looking at a view that has not reacted to their click. Overrun is not a dead end -- the folder is
 * opened regardless, and both the notification's Refresh and the row's Kill re-check on demand.
 */
const STOP_OUTPUT_WAIT_MS = 10_000;

/**
 * Kill the workload of a run whose session is over: the row's last button.
 *
 * Not a vtune-lite control command at all, there being no session left to talk to. Disposing the
 * terminal is the whole of it (the extension knows the terminal, not the workload's pid), and the
 * row then goes away through the `onDidCloseTerminal` subscription, so nothing here unregisters.
 *
 * It is NOT safe merely because it can be clicked: a stopped session says only that the control
 * command exited, and the flush happens after it. So it acts unasked in one case only, `outputSettled`
 * -- the stop's own wait saw the output stop changing -- and asks otherwise. Why that flag rather
 * than a look at the folder here, and why the question is a notification and not a modal:
 * ARCHITECTURE section 6 and section 13's recipe for a destructive action.
 */
export async function killRun(run: ActiveRun, output: vscode.LogOutputChannel): Promise<void> {
  if (!(await confirmKillIfUnwritten(run, output))) {
    return;
  }
  output.info(`[session] killing the workload of ${run.session} (its terminal is closed)`);
  run.terminal.dispose();
}

/**
 * True when the workload may be killed: either the stop saw its results settle, or the user said to
 * go ahead anyway. In Docker mode `openDir` is undefined because the results never left the
 * container, so nothing was ever watched and the question is always asked.
 */
async function confirmKillIfUnwritten(
  run: ActiveRun,
  output: vscode.LogOutputChannel
): Promise<boolean> {
  if (run.outputSettled) {
    return true;
  }
  const kill = "Kill the Workload";
  const where = run.openDir
    ? `the results in ${run.openDir} were still being written, or had not appeared`
    : "the results are inside the container, so this cannot be checked";
  output.warn(`[session] kill of ${run.session} may interrupt a flush: ${where}`);
  const choice = await vscode.window.showWarningMessage(
    `VTune Lite: collection has stopped, but ${where}. the profiler may still be writing the results, ` +
      `and killing ${run.label} now would cut that short.`,
    kill
  );
  if (choice !== kill) {
    output.info(`[session] kill of ${run.session} was not confirmed, so the workload is left alone`);
    return false;
  }
  return true;
}

/**
 * Run one control command and fold its answer into the row's state.
 *
 * Every refusal is reported: a button that appears to do nothing reads as broken, and the
 * state it would have moved to is not observable anywhere else.
 */
async function control(
  run: ActiveRun,
  action: ControlAction,
  registry: ActiveRunsRegistry,
  output: vscode.LogOutputChannel
): Promise<ControlOutcome | "declined"> {
  if (!canControl(run.state, action)) {
    // The row only draws the buttons that are legal for its state (`canPause` and friends), so
    // this is a click that raced a state change; say so rather than pretending it worked.
    output.debug(`[session] ${action} ignored: ${run.session} is ${run.state}`);
    return "declined";
  }
  if (!registry.claim(run)) {
    output.debug(`[session] ${action} ignored: another control command is in flight for ${run.session}`);
    return "declined";
  }
  try {
    const args = controlArgs(action, run.session);
    output.debug(`[session] ${args.join(" ")}`);
    const res = await runProfilerControl(run.control, args);
    // vtune-lite acknowledges on stderr, and the setup command's own output is redirected there
    // too (see `execContextCore.controlSpawnPlan`), which for a `source setvars.sh` is twenty
    // lines of banner per button press. So only the tool's own status lines are worth `info`; the rest
    // stays in the log at `debug`, where a support request can still find it.
    for (const line of res.stderr.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (/^\[(INFO|WARNING|ERROR)\]/.test(line)) {
        output.info(`[session] ${line}`);
      } else {
        output.debug(`[session] ${line}`);
      }
    }
    const outcome = classifyControlOutcome(res);
    if (outcome === "ok") {
      // The state that was ASKED for, which is all a row has ever claimed to show (invariant 25).
      // Logged from the computed value rather than by re-reading the run: `setState` is a no-op
      // for a run that was unregistered while this was in flight, and the log would then report a
      // move that never happened.
      const moved = nextState(run.state, action);
      registry.setState(run, moved);
      output.info(`[session] ${run.label} is now ${moved}`);
      reportUnconfirmed(run, action, res.stderr, output);
    } else {
      const reason = controlFailureReason(res.stderr) || res.merged.trim().split("\n").pop() || "";
      output.error(
        `[session] ${action} ${run.session} failed (exit ${res.code ?? "unknown"})` +
          `${reason ? `: ${reason}` : ""}`
      );
      detach(vscode.window.showErrorMessage(
        `VTune Lite: could not ${action} ${run.label}.${reason ? ` ${reason}` : ""} ` +
          "See the VTune Lite output for details."
      ), output);
    }
    return outcome;
  } finally {
    registry.release(run);
  }
}

/**
 * Say so when a control command exited cleanly without confirming what it was asked to do.
 *
 * Reports only: the row has already moved and stays there. The wording says what was *not* seen and
 * quotes what vtune-lite printed rather than asserting a cause, because four situations produce that
 * silence and nothing here can tell them apart (ARCHITECTURE section 6). Not raised for a stop,
 * where the results opening says the same thing where the click was.
 */
function reportUnconfirmed(
  run: ActiveRun,
  action: ControlAction,
  stderr: string,
  output: vscode.LogOutputChannel
): void {
  if (action === "stop" || controlAcknowledged(action, stderr)) {
    return;
  }
  // The log takes the command's last line whoever printed it, since a support request wants all of
  // it; the notification quotes only vtune-lite's own, since it attributes the words to vtune-lite.
  const said = lastToolLine(stderr);
  output.warn(
    `[session] ${action} ${run.session} exited 0 but did not confirm; last output: ` +
      (controlFailureReason(stderr) || "(none)")
  );
  detach(vscode.window.showWarningMessage(
    `VTune Lite: the profiler did not confirm the ${action} of ${run.label}.` +
      `${said ? ` It reported: ${said}` : " It reported nothing."} ` +
      "The row shows the state that was requested; the profiler cannot be asked for the real one."
  ), output);
}

/**
 * Build a registry entry for a launch. Here rather than in `terminalRun.ts` so the label
 * rule lives beside the rows that use it.
 */
export function makeActiveRun(fields: Omit<ActiveRun, "label" | "startedAt">): ActiveRun {
  return {
    ...fields,
    label: activeRunLabel(fields.appCommand, fields.session),
    startedAt: Date.now()
  };
}
