/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { FlagSchema } from "./flagSchema";
import {
  FlagValues,
  SESSION_FLAG,
  canCaptureConsole,
  composeCommand,
  hasOutputFlag,
  quoteCommandLine,
  resultDirBase as baseFor,
  trimmedSessionFlag,
  withConsoleCapture
} from "./commandCompose";
import { ActiveRun, ActiveRunsRegistry, makeActiveRun } from "./activeRuns";
import type { ControlContext } from "./execContextCore";
import {
  SessionState,
  initialSessionState,
  newSessionName,
  startsPaused,
  sessionControlPossible,
  sessionControlSupported
} from "./sessionControlCore";
import {
  absoluteProfilerMissing,
  captureControlContext,
  captureSetupEnv,
  expandTilde,
  showProfilerNotFound,
  profilerCommand
} from "./paths";
import { setupCapture } from "./setupEnv";
import { captureConsole, defaultResultDir, sessionEnabled, setupCommand } from "./settings";
import { CONSOLE_LOG_NAME } from "./runDiscovery";
import { writesMetricsCsv } from "./metricsCsv";
import { detach } from "./util";
import {
  dockerLaunchFailed,
  inDocker,
  resultMount,
  showResultMountNotSet,
  toHostPath,
  wrapShellCommand
} from "./execContext";

/** Compute a timestamp suffix like 20260724-153012-482 for default result dirs. */
function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-` +
    String(d.getMilliseconds()).padStart(3, "0")
  );
}

/** Return `candidate` if free, else the first `candidate-2`, `candidate-3`, ... that is. */
function uniqueDir(candidate: string): string {
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  for (let i = 2; ; i++) {
    const alt = `${candidate}-${i}`;
    if (!fs.existsSync(alt)) {
      return alt;
    }
  }
}

function workspaceCwd(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * Where a run's result folder is created, when no output flag names one: the
 * `vtuneLite.defaultResultDir` setting, or a `vtune-lite` folder in the OS temp dir.
 *
 * As configured, so a `~` stays a `~`: this is also what the launcher shows in its
 * command preview, and the expanded home directory would only make that line longer
 * than the reader needs.
 */
function resultDirBase(): string {
  return baseFor(defaultResultDir(), os.tmpdir());
}

/**
 * The directory a run will be written under, `placeholder` standing in for the folder name
 * chosen at launch: the launcher's preview. In Docker mode that is the container side of
 * the mount, joined POSIX-style; with no usable mount the local default is shown and Run
 * is the one that reports it.
 */
export function resultDirPreview(placeholder: string): string {
  const mount = inDocker() ? resultMount() : undefined;
  return mount
    ? path.posix.join(mount.container, placeholder)
    : path.join(resultDirBase(), placeholder);
}

/** The directory to open after a run finishes, honoring explicit output flags. */
function resolveResultDir(flags: FlagValues): string {
  const explicit = flags["--result-dir"] ?? flags["--output-dir-path"];
  if (typeof explicit === "string" && explicit.length > 0) {
    return explicit;
  }
  const output = flags["--output"];
  if (typeof output === "string" && output.length > 0) {
    return path.dirname(output);
  }
  // A fresh timestamped experiment folder, so a new result set is created per run
  // (never overwriting a previous one) and is present as soon as the run ends.
  return uniqueDir(path.join(expandTilde(resultDirBase()), timestamp()));
}

/**
 * The session name this launch can be controlled through, or undefined when it cannot be
 * controlled at all: the vtune-lite is older than `--session`, the host is neither Linux nor a
 * container, or `vtuneLite.session.enabled` is off and nothing about the launch asks for a
 * session anyway.
 *
 * A name the form carries wins and is used as typed: it is what the user would put on a
 * `vtune-lite --pause` command line themselves, and vtune-lite validates it. Otherwise a fresh
 * one is generated, and {@link composeCommand} injects it the way it injects `--result-dir`.
 */
function resolveSession(
  flags: FlagValues,
  schema: FlagSchema,
  /** Absent for `runnableCommand`, which builds a line to copy rather than starting a run, so
   *  the note below would be about nothing. */
  output?: vscode.LogOutputChannel
): string | undefined {
  const flagNames = schema.flags.map((f) => f.name);
  if (!sessionControlPossible(flagNames, process.platform, inDocker())) {
    return undefined;
  }
  const typed = flags[SESSION_FLAG];
  const named = typeof typed === "string" ? typed.trim() : "";
  if (named) {
    // A name in the form is the user asking for a session outright, so it is honoured even
    // with `vtuneLite.session.enabled` off: that setting decides whether one is *invented*, not
    // whether vtune-lite may have one. The row and its buttons follow the session, not the
    // setting, or a run would carry one that the view pretended not to see.
    return named;
  }
  const wanted = sessionControlSupported(flagNames, process.platform, inDocker(), sessionEnabled());
  if (!wanted && startsPaused(flags)) {
    // Worth one line, because an empty result otherwise has no explanation: a start-paused run
    // with no session collects nothing until the WORKLOAD resumes it. That is the point of
    // turning `vtuneLite.session.enabled` off -- with a session, `unicontrol.h` never consults
    // `__itt_resume()` or `PTI_ENABLE_COLLECTION` at all -- but a user who ticked the flag
    // without meaning that gets a trace with nothing in it and no idea why.
    output?.info(
      "[session] this run starts paused and has no session, so nothing here can resume it: " +
        "collection begins when the workload calls __itt_resume() or sets PTI_ENABLE_COLLECTION=1"
    );
  }
  return wanted ? newSessionName() : undefined;
}

/**
 * Wait until a terminal's shell integration is ready, or time out.
 *
 * `output` only to say when the wait was spent for nothing, because that one fact explains
 * everything the user sees afterwards: no exit code, so the run is reported as "started" with a
 * button rather than "finished", and nothing removes its row until the terminal closes. Silent
 * before, which made that look arbitrary.
 *
 * The wait itself is not reported here. It is invisible -- the command has not been sent, so the
 * terminal shows nothing -- but each of the three launch phases wraps its own call in one
 * {@link launchPhase}, which covers this wait and the command after it as a single item.
 */
async function waitForShellIntegration(
  terminal: vscode.Terminal,
  output?: vscode.LogOutputChannel,
  timeoutMs = 5000
): Promise<vscode.TerminalShellIntegration | undefined> {
  if (terminal.shellIntegration) {
    return terminal.shellIntegration;
  }
  const si = await new Promise<vscode.TerminalShellIntegration | undefined>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      sub.dispose();
      resolve(terminal.shellIntegration);
    };
    const timer = setTimeout(finish, timeoutMs);
    const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
      if (e.terminal === terminal) {
        finish();
      }
    });
  });
  if (!si) {
    output?.info(
      `[launch] this terminal has no shell integration after ${Math.round(timeoutMs / 1000)}s, so ` +
        "the command is sent without one: nothing will report its exit code"
    );
  }
  return si;
}

/**
 * Run one phase of a launch under a single status-bar progress item.
 *
 * `Window` rather than `Notification`: a launch is three commands and most of them are quick, so a
 * toast each would be noise, and this is ambient by nature. One per phase and never nested, so the
 * status bar is never two competing titles -- the phase owns the report, including the wait for
 * shell integration inside it, which is the stretch with nothing to look at at all.
 *
 * The last phase is the run command's submission, and it ends where the row takes over: the status
 * bar clears as the Running view's row appears, so there is always exactly one thing on screen
 * saying a capture is starting.
 */
async function launchPhase<T>(title: string, work: () => Promise<T>): Promise<T> {
  return await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: `VTune Lite: ${title}` },
    work
  );
}

/** How a command in the terminal ended, which is three things and not two. */
type TerminalOutcome =
  /** The shell reported the end, with the code it exited on (127 for command-not-found). */
  | { kind: "exited"; code: number | undefined }
  /**
   * The terminal was disposed before the command ended, so no end-of-execution event will ever
   * arrive. The row's Kill does exactly this, and so does closing the terminal by hand.
   */
  | { kind: "closed" }
  /** No shell integration: the command was sent and is running, unobservably. */
  | { kind: "unobservable" };

/**
 * Run `command` in `terminal` exactly like any application command, and resolve with how it
 * ended. Uses shell integration so the exit code reflects the terminal's real shell environment.
 *
 * The three outcomes used to be two, `number | undefined`, and the ambiguity was a bug: `closed`
 * and `unobservable` both arrived as undefined, so a run the user had KILLED was reported as
 * having started. `Kill` is the row's own button, which made a rare accident into a routine one.
 * Anything reading this must therefore distinguish "ended, verdict unknown" from "still going,
 * unobservable" -- see how `executeRun` reports each.
 */
async function execInTerminal(
  terminal: vscode.Terminal,
  command: string,
  output?: vscode.LogOutputChannel
): Promise<TerminalOutcome> {
  const issued = await issueInTerminal(terminal, command, output);
  return issued ? issued.done : { kind: "unobservable" };
}

/**
 * The first half of {@link execInTerminal}: hand `command` to the shell and return a promise for how
 * it ends, or `undefined` when there is no shell integration and nothing will ever say.
 *
 * Split out for one caller, the run itself, which has to do something BETWEEN submitting the command
 * and awaiting it: put the row in the Running view. Registering before submission left the row
 * clickable for as long as the wait above takes -- five seconds on a terminal with no integration --
 * with no vtune-lite process behind it, and a control command in that window exits 0 against nothing
 * and moves the row. A `--start-paused` run pressed Resume there collected nothing and said
 * "running" throughout.
 *
 * The end-event subscription is built in the same synchronous turn as `executeCommand`, with no
 * `await` between them, because `onDidEndTerminalShellExecution` is not replayed: a command that
 * finishes before the listener exists would never be reported, and the run would never end.
 */
async function issueInTerminal(
  terminal: vscode.Terminal,
  command: string,
  output?: vscode.LogOutputChannel
): Promise<{ done: Promise<TerminalOutcome> } | undefined> {
  const si = await waitForShellIntegration(terminal, output);
  if (!si) {
    terminal.sendText(command);
    return undefined;
  }
  const execution = si.executeCommand(command);
  return {
    done: new Promise((resolve) => {
      const endSub = vscode.window.onDidEndTerminalShellExecution((e) => {
        if (e.execution === execution) {
          endSub.dispose();
          closeSub.dispose();
          // An exit code of undefined from a shell that reported the end is still an end, and
          // nothing downstream compares it to a number without checking.
          resolve({ kind: "exited", code: e.exitCode });
        }
      });
      // If the terminal is closed (or dies) mid-run, onDidEndTerminalShellExecution
      // never fires for this execution; resolve so callers don't await forever.
      const closeSub = vscode.window.onDidCloseTerminal((t) => {
        if (t === terminal) {
          endSub.dispose();
          closeSub.dispose();
          resolve({ kind: "closed" });
        }
      });
    })
  };
}

/**
 * The command line this form would run, as one pasteable shell line: the same
 * {@link composeCommand} and {@link resolveResultDirs} as {@link runProfiler}, so the copy
 * is what Run would do (a real result directory, not the `<timestamp>` placeholder, and the
 * setup command joined with `&&`), but creating nothing, hence `create: false`.
 *
 * In Docker mode that is the `docker exec` line. Undefined with no usable mount: the only
 * directory left to name would be a host path the container cannot see.
 */
export function runnableCommand(
  flags: FlagValues,
  appCommand: string,
  schema: FlagSchema,
  setup: string | undefined
): string | undefined {
  const docker = inDocker();
  const dirs = resolveResultDirs(flags, false);
  if (!dirs) {
    return undefined;
  }
  // The same normalisation the launch does, or Copy Command would hand over a line that differs
  // from the one Run would build.
  const command = composeCommand(trimmedSessionFlag(flags), appCommand, schema, {
    profilerPath: profilerCommand(),
    resultDir: dirs.resultDir,
    // A fresh name, as Run would use: the copy is a line that reproduces the run, and two
    // runs sharing one session name would share one control channel.
    session: resolveSession(flags, schema),
    platform: docker ? "linux" : process.platform
  });
  if (docker) {
    return wrapShellCommand(command, setup);
  }
  const before = (setup ?? setupCommand()).trim();
  return before ? `${before} && ${command}` : command;
}

/**
 * Compose the vtune-lite command from the launcher form and run it in an integrated
 * terminal.
 *
 * A setup command runs first so its environment applies to vtune-lite and the application.
 * `setup` is the form's own field: empty means none, undefined falls back to the setting
 * for the mode in force.
 *
 * A `--version` pre-flight then confirms vtune-lite is runnable, and only that pre-flight
 * maps 127 to "set vtuneLite.path"; the application's own 127 (a missing shared library) is
 * reported as-is. Injects `--result-dir` when no output flag is set, and `--session` when
 * the run can be controlled, which is what puts it in `activeRuns` with pause/resume/stop
 * buttons. Hands the results to `onResults`.
 */
export async function runProfiler(
  flags: FlagValues,
  appCommand: string,
  schema: FlagSchema,
  setup: string | undefined,
  output: vscode.LogOutputChannel,
  onResults: (dir: string) => void,
  activeRuns: ActiveRunsRegistry
): Promise<void> {
  // Fail fast when an absolute vtuneLite.path points at a non-existent file (or, in
  // Docker mode, when no container is configured), before spawning a terminal.
  if (absoluteProfilerMissing()) {
    await showProfilerNotFound();
    return;
  }
  const bin = profilerCommand();
  // Resolved once, like the result directory: a second call would invent a second name,
  // and the run would then be controlled through a session nothing is listening on.
  //
  // Before the result directory, so the refusal below leaves nothing behind: in Docker mode
  // `resolveResultDirs` creates the folder up front, and returning after it would put an empty run
  // in the tree.
  const session = resolveSession(flags, schema, output);
  if (session && activeRuns.nameInUse(session)) {
    // Only reachable through a name typed into the form -- a generated one carries a random
    // suffix -- and refusing is the only honest answer. Two runs under one session name are two
    // processes on one shared-memory segment, so a single Pause reaches both, and the registry is
    // keyed by the name, so the second row would replace the first and the first run to exit would
    // take the survivor's row with it. Refused rather than renamed: the name was typed in order to
    // be reached from somewhere else, and substituting another would break exactly that.
    //
    // Three ways a name is taken, and `nameInUse` answers all of them. A row holds it. Or a row has
    // gone while its last control command is still draining, because a terminal closed mid-click
    // unregisters the run and that command's completion would otherwise land on this launch's row.
    // Or another launch reserved it and has not registered yet -- the widest window by far, since a
    // launch is seconds of setup and pre-flight before its row exists, and two launches under one
    // typed name used to pass this check together.
    const held = {
      running: { log: "the session of a run in progress", user: "A run in progress is already using" },
      controlling: {
        log: "still in use by a control command",
        user: "A control command is still finishing for"
      },
      starting: { log: "reserved by a launch that is starting", user: "Another launch is starting with" }
    }[activeRuns.whyInUse(session) ?? "running"];
    output.error(`[session] refused: ${session} is ${held.log}`);
    await vscode.window.showErrorMessage(
      `VTune Lite: ${held.user} the session name "${session}". Two runs cannot share one, because a ` +
        "pause or a stop would reach both. Change the \"--session\" value, or clear it to have a " +
        "unique name generated."
    );
    return;
  }
  let dirs: { resultDir: string; openDir?: string } | undefined;
  try {
    dirs = resolveResultDirs(flags, true);
  } catch (err) {
    output.error(`[error] could not create the results directory: ${String(err)}`);
    await vscode.window.showErrorMessage(
      "VTune Lite: could not create the results directory. See the VTune Lite output for details."
    );
    return;
  }
  if (!dirs) {
    // Docker mode with no usable result mount: `docker exec` cannot add one, so a run
    // would write where nothing can read it.
    await showResultMountNotSet();
    return;
  }
  // And ONE version of that name. `resolveSession` trims a name typed into the form, because a
  // pasted value carries the spaces around it (`vtuneLite.path` is trimmed for the same reason),
  // so the same trim has to reach the command line: otherwise it would carry the padded original
  // while the row's buttons used the trimmed one, and the extension would hold two versions of one
  // identity. It would not even reach a run -- vtune-lite validates the name with
  // `IsAlphanumericString` and rejects a padded one outright -- but the mismatch is worth removing
  // rather than left for the tool to catch.
  //
  // Only a value the FORM carries is rewritten. A generated name is not in `flags` at all and is
  // injected by `composeArgs` after `--result-dir`, which is the order the launcher's preview
  // shows; putting it in `flags` here would move it into schema order and make the preview lie.
  // Beside `bin` and the command, for the reason on `RunTarget.control`, and from `bin` itself so
  // the row's buttons name the binary this launch resolved rather than whatever the setting says by
  // the time the row appears.
  const control = captureControlContext(bin, setup);
  const launchFlags = trimmedSessionFlag(flags);
  // In Docker mode the command runs in a shell inside the container, which is Linux
  // regardless of what the extension host is.
  const command = composeCommand(launchFlags, appCommand, schema, {
    profilerPath: bin,
    resultDir: dirs.resultDir,
    session,
    platform: inDocker() ? "linux" : process.platform
  });
  // Held from here until the launch is over, however it ends. Taken this late on purpose: everything
  // between the guard above and this line is synchronous on the success path, so the check and the
  // reservation are one turn, and there is exactly one place to release it rather than one per exit
  // of `executeRun`. A missed release would make the name unusable until the window reloads.
  if (session) {
    activeRuns.reserve(session);
  }
  try {
    await executeRun(
      {
        bin,
        command,
        appCommand,
        resultDir: dirs.resultDir,
        openDir: dirs.openDir,
        session,
        sessionState: initialSessionState(flags),
        expectsMetricsCsv: writesMetricsCsv(flags),
        control
      },
      setup,
      output,
      onResults,
      activeRuns
    );
  } finally {
    // Correct even when the run is still going: an unobservable run keeps its row, so `nameInUse`
    // still refuses through `runs`. The reservation only has to cover the stretch with no row.
    if (session) {
      activeRuns.unreserve(session);
    }
  }
}

/**
 * Where a run writes its results: the path vtune-lite is given, and the host directory the
 * Results view opens. They differ only in Docker mode, where vtune-lite gets a container
 * path. One function for both, since resolving twice would invent a second directory.
 *
 * Undefined with no usable mount; `openDir` alone is undefined when an output flag points
 * outside it, leaving the results in the container only. `create` makes the host directory,
 * which only a real launch does.
 */
function resolveResultDirs(
  flags: FlagValues,
  create: boolean
): { resultDir: string; openDir?: string } | undefined {
  if (!inDocker()) {
    const dir = resolveResultDir(flags);
    return { resultDir: dir, openDir: dir };
  }
  const mount = resultMount();
  if (!mount) {
    return undefined;
  }
  if (hasOutputFlag(flags)) {
    const container = resolveResultDir(flags);
    return { resultDir: container, openDir: toHostPath(container) };
  }
  // A fresh folder on the host side of the mount, not under `vtuneLite.defaultResultDir`,
  // which the container cannot see; same leaf on both sides, so no translation. Created here
  // so the directory is the user's (a rename writes into it), though what vtune-lite writes
  // inside it is owned by the container's uid.
  const hostDir = uniqueDir(path.join(mount.host, timestamp()));
  if (create) {
    fs.mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  }
  return {
    resultDir: path.posix.join(mount.container, path.basename(hostDir)),
    openDir: hostDir
  };
}

/**
 * The captured environment as a terminal override. `TerminalOptions.env` is MERGED over the
 * extension host's, so a variable the setup removed would still be inherited; an explicit `null`
 * is what deletes one.
 */
function withRemovals(
  captured: Record<string, string> | undefined
): { [key: string]: string | null } | undefined {
  if (!captured) {
    return undefined;
  }
  const env: { [key: string]: string | null } = { ...captured };
  for (const key of Object.keys(process.env)) {
    if (!(key in captured)) {
      env[key] = null;
    }
  }
  return env;
}

/** One launch: what to run, and where it writes. */
interface RunTarget {
  bin: string;
  command: string;
  /**
   * How a control command reaches this run, taken in the same synchronous stretch as `bin` and
   * `command`. Not at registration, which is where it used to be: that is after the setup command,
   * the pre-flight and the submission, so a `vtuneLite.docker.enabled` toggled during those seconds
   * launched the run one way and aimed its buttons the other, silently (`shm_open` finds nothing and
   * vtune-lite still exits 0).
   */
  control: ControlContext;
  /** The application command, as the launcher gave it: the Running row's label. */
  appCommand: string;
  /** What vtune-lite is given: the container side of the mount in Docker mode. */
  resultDir: string;
  /** The host directory, undefined when the results never leave a container. */
  openDir?: string;
  /** The `--session` name, undefined when this run cannot be controlled. */
  session?: string;
  /** `paused` when the run was launched with `--start-paused`. */
  sessionState: SessionState;
  /** A metric mode was asked for, so a stop waits for its CSV (`metricsCsv.writesMetricsCsv`). */
  expectsMetricsCsv: boolean;
}

/**
 * Run `command` in a fresh vtune-lite terminal: setup command, a `--version` pre-flight
 * (127 -> not-found), the run, then the results in `openDir`, or an explanation when they
 * never reached this machine.
 *
 * In Docker mode both commands are wrapped into `docker exec` here, with the setup inside
 * that shell. Each exec is its own process, so a slow setvars is paid twice per launch,
 * where local mode sources it once.
 *
 * The console output is captured into the result directory, so vtune-lite's `[WARNING]` and
 * `[ERROR]` lines survive the terminal scrolling away; the tree's `Logs` group is how it is
 * read. Not the pre-flight: that prints a version, and a failing one has its own dialog.
 */
async function executeRun(
  target: RunTarget,
  setupOverride: string | undefined,
  output: vscode.LogOutputChannel,
  onResults: (dir: string) => void,
  activeRuns: ActiveRunsRegistry
): Promise<void> {
  const { bin, command, resultDir, openDir } = target;
  const docker = inDocker();
  // Nothing to set up in Docker mode, not even the setting: the setup belongs inside the
  // container, where the wrapped commands carry it.
  const setup = docker ? "" : (setupOverride ?? setupCommand()).trim();

  // Windows gives the terminal the environment the setup produced, no Windows script being able
  // to set one in the terminal that ran it (`setupEnv.ts`). Elsewhere it is sourced there.
  const captureFirst = setup !== "" && setupCapture(setup) !== undefined;
  let env: { [key: string]: string | null } | undefined;
  if (captureFirst) {
    // A real setvars is ~6s with no terminal to watch yet, so say what is happening.
    const captured = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "VTune Lite: running the setup command…" },
      // `fresh`: a launch runs the setup as it is now, rather than reusing a probe's capture.
      () => captureSetupEnv(setup, (m) => output.info(m), { fresh: true })
    );
    if (captured.error) {
      output.error(`[setup] ${captured.error}`);
      await vscode.window.showErrorMessage(`VTune Lite: ${captured.error} The run was not started.`);
      return;
    }
    env = withRemovals(captured.env);
  }

  const terminal = vscode.window.createTerminal({ name: "vtune-lite", cwd: workspaceCwd(), env });
  terminal.show();

  output.debug(`[launch] result dir ${resultDir}${openDir && openDir !== resultDir ? ` (host: ${openDir})` : ""}`);

  // Sourced here so it applies to the version check, the run and the application.
  if (setup && !captureFirst) {
    output.info(`[setup] ${setup}`);
    // The terminal shows the setup's own output, which is the real diagnostic, but a
    // `source setvars.sh` that hangs looks like an extension doing nothing unless something says
    // whose command it is. The Windows path says it with a notification instead, having no terminal
    // to show at that point.
    const setupOutcome = await launchPhase("running the setup command…", () =>
      execInTerminal(terminal, setup, output)
    );
    // Gone before the run was even composed: the user closed the terminal, or its shell died. Every
    // step after this would talk to a disposed terminal, and `registerActiveRun` would subscribe to
    // a close event that has already fired, leaving a row nothing can ever remove -- which keeps
    // `vtuneLite.hasActiveRuns` true and the welcome view hidden for the rest of the window. Said in
    // the log and nowhere else: closing a terminal is how a launch is cancelled, and a toast for
    // doing it deliberately is noise.
    if (setupOutcome.kind === "closed") {
      output.warn("[launch] the terminal was closed while the setup command ran, so nothing started");
      return;
    }
    const setupCode = setupOutcome.kind === "exited" ? setupOutcome.code : undefined;
    if (setupCode !== undefined && setupCode !== 0) {
      output.error(`[setup] failed (exit ${setupCode})`);
      await vscode.window.showErrorMessage(
        "VTune Lite: the setup command failed. See the VTune Lite output for details."
      );
      return;
    }
  }

  // Verify vtune-lite is runnable in the same shell/environment as the run itself.
  const platform = docker ? "linux" : process.platform;
  const preflight = wrapShellCommand(quoteCommandLine([bin, "--version"], platform), setupOverride);
  const versionOutcome = await launchPhase("checking that the profiler runs…", () =>
    execInTerminal(terminal, preflight, output)
  );
  if (versionOutcome.kind === "closed") {
    // The same abort as the setup above, for the same reason.
    output.warn("[launch] the terminal was closed during the pre-flight, so nothing started");
    return;
  }
  const versionCode = versionOutcome.kind === "exited" ? versionOutcome.code : undefined;
  // `--version` exits 0 on any vtune-lite that runs, so in Docker mode docker's own failure
  // codes (a stopped container included) all mean the same thing: no vtune-lite.
  if (versionCode === 127 || (docker && dockerLaunchFailed(versionCode))) {
    output.error(`[launch] the profiler is not runnable: "${bin}" exited ${versionCode}`);
    await showProfilerNotFound();
    return;
  }

  // Outside `docker exec`, so the capture runs here and writes a host path: docker's own
  // refusals land in the output, and the file is the user's.
  const consoleLog = prepareConsoleLog(openDir, output);
  const wrapped = wrapShellCommand(command, setupOverride);
  const runCommand = consoleLog
    ? withConsoleCapture(wrapped, consoleLog.file, consoleLog.scriptTool)
    : wrapped;
  output.info(`[launch] ${runCommand}`);
  // Submitted BEFORE the row is registered, which is the whole reason `issueInTerminal` exists: the
  // row is what makes the buttons clickable, and until the shell has the command there is no
  // vtune-lite process for them to reach. So the row is up for the capture and not for the setup, the
  // pre-flight, or the wait for shell integration in front of it.
  const issued = await launchPhase("starting the capture…", () =>
    issueInTerminal(terminal, runCommand, output)
  );
  // After the submission, not before it: without shell integration the submission waits up to
  // five seconds first, and the walkthrough must not count a launch the terminal never received.
  runStarted.fire();
  const active = registerActiveRun(target, terminal, output, activeRuns);
  const outcome: TerminalOutcome = issued ? await issued.done : { kind: "unobservable" };
  output.info(`[launch] ${describeOutcome(outcome)}`);
  // Only a reported end removes the row here. `unobservable` means the run is still going and
  // nothing will say when it stops, and `closed` means the terminal has gone -- in both cases the
  // terminal-close subscription is the end of the run this extension can observe, so it is left
  // to do the unregistering.
  if (active && outcome.kind === "exited") {
    active.closeSub.dispose();
    activeRuns.unregister(active.run.session, active.run);
  }

  if (!openDir) {
    // Docker mode, results written outside every mount: nothing here to open, and
    // offering the container path would show an empty or unrelated directory.
    const choice = await vscode.window.showWarningMessage(
      "VTune Lite: the run wrote its results inside the container only, so they cannot be " +
        "opened here. Point the output flag inside the directory named by " +
        "\"vtuneLite.docker.resultMount\", or leave it unset to let the extension pick a " +
        "folder there.",
      "Open Settings"
    );
    if (choice === "Open Settings") {
      await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.docker.resultMount");
    }
    return;
  }

  // Collection was stopped from the row, so `stopRun` has already waited for the results and opened
  // them. What is ending here is only the workload that was deliberately left running, and every
  // branch below would misreport it: a clean exit would re-open and refocus the same results behind
  // a second "run finished", and a Kill -- the row's own next button -- would come back as "the run
  // ended early", which is precisely what it was not.
  if (active && active.run.state === "stopped") {
    output.info(
      `[launch] ${active.run.session} had already been stopped from the Running view, so its ` +
        "results are open and this is only the workload finishing"
    );
    return;
  }

  const openResults = "Open Results";
  if (outcome.kind === "exited" && outcome.code === 0) {
    // Success: pull the fresh results into the tree and focus them.
    onResults(openDir);
    detach(vscode.window.showInformationMessage("VTune Lite: run finished."), output);
  } else if (outcome.kind === "closed") {
    // The terminal went away mid-run: the row's Kill, or the user closing it. Whatever it
    // collected before that is on disk and may be worth a look, but partially -- so it is offered
    // rather than opened, and the message says what happened instead of claiming the run started,
    // which is what this branch used to do for want of telling the two undefineds apart.
    const choice = await vscode.window.showWarningMessage(
      "VTune Lite: the run's terminal was closed, so the run ended early. Any results it had " +
        "written are still there.",
      openResults
    );
    if (choice === openResults) {
      onResults(openDir);
    }
  } else if (outcome.kind === "unobservable") {
    // No shell integration: the run was launched but we cannot await it, so let
    // the user open the results once the terminal reports completion.
    const choice = await vscode.window.showInformationMessage("VTune Lite: run started.", openResults);
    if (choice === openResults) {
      onResults(openDir);
    }
  } else {
    const choice = await vscode.window.showWarningMessage(
      `VTune Lite: run exited (code ${outcome.code ?? "unknown"}).`,
      openResults
    );
    if (choice === openResults) {
      onResults(openDir);
    }
  }
}

/** One line for the log, naming which of the three ends this was. */
function describeOutcome(outcome: TerminalOutcome): string {
  switch (outcome.kind) {
    case "exited":
      return `exited ${outcome.code ?? "(no code reported)"}`;
    case "closed":
      return "the terminal was closed before the run ended";
    default:
      return "started, and cannot be awaited (no shell integration)";
  }
}

/**
 * List this run in the Running group, so its collection can be paused, resumed and stopped
 * while it goes. Undefined when the run carries no session and therefore cannot be
 * controlled: a row with no working button would be worse than no row.
 *
 * The row is also removed when the terminal closes, which covers the two ends
 * {@link execInTerminal} cannot report: a terminal closed mid-run, and a run launched with
 * no shell integration, whose exit code never arrives.
 */
function registerActiveRun(
  target: RunTarget,
  terminal: vscode.Terminal,
  output: vscode.LogOutputChannel,
  activeRuns: ActiveRunsRegistry
): { run: ActiveRun; closeSub: vscode.Disposable } | undefined {
  if (!target.session) {
    output.debug("[session] this run cannot be controlled: no session name was injected");
    return undefined;
  }
  const run = makeActiveRun({
    session: target.session,
    appCommand: target.appCommand,
    resultDir: target.resultDir,
    openDir: target.openDir,
    control: target.control,
    terminal,
    state: target.sessionState,
    expectsMetricsCsv: target.expectsMetricsCsv
  });
  if (!activeRuns.register(run)) {
    // `nameInUse` gates every launch, so this is unreachable rather than merely unlikely: if it ever
    // prints, a name got past the guard and one capture has just lost its row.
    output.error(
      `[session] ${run.session} was already registered, so an earlier run's row has been replaced`
    );
  }
  output.info(`[session] ${run.label} is listed as ${run.state}, session ${run.session}`);
  // What its buttons will run, for the rest of the run's life whatever the settings do next. A
  // support request that says "pause did nothing" is answered by this line plus the control
  // command's own, and nothing else can explain the pair.
  output.debug(
    `[session] ${run.session} is controlled through ` +
      (run.control.docker ? `docker exec ${run.control.container} ` : "") +
      `${run.control.profilerPath}${run.control.setup ? " (with the launch's setup command)" : ""}`
  );
  const closeSub = vscode.window.onDidCloseTerminal((closed) => {
    if (closed === terminal) {
      closeSub.dispose();
      activeRuns.unregister(run.session, run);
    }
  });
  return { run, closeSub };
}

/** Where util-linux `script` lives. Absolute, so PATH cannot turn the capture into a 127. */
/**
 * Fires once per launch, once the capture command has been submitted to the terminal: after the
 * setup, the pre-flight and the submission, so a launch refused or cancelled before that never
 * counts. The Get
 * Started walkthrough ticks its "Launch your first run" step on it (extension.ts).
 */
const runStarted = new vscode.EventEmitter<void>();
export const onDidStartRun = runStarted.event;

const SCRIPT_TOOLS = ["/usr/bin/script", "/bin/script"];

/**
 * The file this run's output will be captured into and the `script` binary to do it with,
 * else undefined. `script` creates the file before vtune-lite starts, so the directory has to
 * exist and be writable first.
 *
 * Only an absolute directory is used. A relative one (`-o out/trace.json`) would resolve
 * against the extension host here and against the terminal's own directory there, so it is
 * left to vtune-lite. Every reason to decline is logged, because "why is there no console
 * log?" must not be a mystery.
 */
function prepareConsoleLog(
  openDir: string | undefined,
  output: vscode.LogOutputChannel
): { file: string; scriptTool: string } | undefined {
  if (!captureConsole()) {
    output.debug("[console] capture is off (vtuneLite.log.captureConsole)");
    return undefined;
  }
  if (!openDir) {
    // Docker mode with the results outside every mount. The run flow reports that to the
    // user; said here too, so the log accounts for every skipped capture.
    output.debug("[console] no capture: the results do not land on this machine");
    return undefined;
  }
  if (!canCaptureConsole()) {
    output.debug(`[console] no capture: not available on ${process.platform}`);
    return undefined;
  }
  const scriptTool = SCRIPT_TOOLS.find((tool) => fs.existsSync(tool));
  if (!scriptTool) {
    output.debug(`[console] no capture: none of ${SCRIPT_TOOLS.join(", ")} exists`);
    return undefined;
  }
  if (!path.isAbsolute(openDir)) {
    // As given, not expanded: vtune-lite is handed this path quoted, so expanding a `~` here
    // would capture into a different directory than the one it writes to.
    output.debug(`[console] no capture: ${openDir} is not absolute`);
    return undefined;
  }
  try {
    // Ahead of vtune-lite, which creates it only when it is missing (`logger_factory.cc`),
    // so finding it there changes nothing for it.
    fs.mkdirSync(openDir, { recursive: true, mode: 0o700 });
    fs.accessSync(openDir, fs.constants.W_OK);
  } catch (err) {
    // Existence is not enough: a read-only mount or a root-owned directory would fail the
    // capture at open. vtune-lite's own write error explains it better than a dialog here.
    output.debug(`[console] no capture: ${openDir} is not writable: ${String(err)}`);
    return undefined;
  }
  return { file: path.join(openDir, CONSOLE_LOG_NAME), scriptTool };
}
