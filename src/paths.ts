/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as cp from "child_process";
import {
  dockerContainer,
  dockerSetupCommand,
  PROFILER_DEFAULT,
  dockerProfilerPath,
  getConfig,
  setupCommand,
  traceProcessorPath
} from "./settings";
import { quoteCaptureCommand, quoteCommandLine } from "./commandCompose";
import { SetupCapture, parseEnvJson, setupCapture } from "./setupEnv";
import { TRACE_PROCESSOR_ALT, TRACE_PROCESSOR_DEFAULT, resolveTraceProcessor } from "./traceProcessor";
import {
  containerMissing,
  dockerLaunchFailed,
  inDocker,
  showContainerNotSet,
  profilerIntrospectArgv
} from "./execContext";
import { ControlContext, controlSpawnPlan } from "./execContextCore";

/**
 * Expand a leading `~` (or `~/…`) to the user's home directory. The shell only
 * expands `~` when it is unquoted, but we single-quote paths when composing
 * commands, so a `~/…` setting would otherwise reach vtune-lite verbatim and fail.
 * Expanding here also makes such a path `path.isAbsolute`, so it resolves on disk
 * like any other absolute path. Non-tilde values are returned unchanged.
 */
export function expandTilde(p: string): string {
  if (p === "~") {
    return os.homedir();
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function getProfilerPath(): string {
  // Trim so a stray trailing space/newline pasted into the setting (which makes
  // fs.existsSync fail on an otherwise-valid absolute path) does not read as a
  // missing binary; expand a leading `~` since neither Node nor our (quoted)
  // command composition would otherwise resolve it to the home directory.
  return expandTilde(getConfig().get<string>("path", PROFILER_DEFAULT).trim());
}

/**
 * Resolve the configured vtune-lite path to an existing file. Only meaningful for
 * absolute paths (relative names are looked up on PATH by the shell at run
 * time). On Windows a bare path is also probed with a `.exe` suffix. Returns the
 * existing path, or undefined when it cannot be found on disk.
 */
export function resolveProfilerBinary(): string | undefined {
  const bin = getProfilerPath();
  if (!path.isAbsolute(bin)) {
    return undefined;
  }
  const candidates =
    process.platform === "win32" && !/\.(exe|bat|cmd)$/i.test(bin) ? [bin, bin + ".exe"] : [bin];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * True when the configured vtune-lite cannot possibly run, cheap enough to check before
 * every launch. Locally that means an absolute `vtuneLite.path` with no such executable.
 * In Docker mode the executable lives in the container, so the host filesystem says
 * nothing about it: the equivalent fail-fast is "no container configured", which
 * {@link showProfilerNotFound} then explains.
 */
export function absoluteProfilerMissing(): boolean {
  if (inDocker()) {
    return containerMissing();
  }
  return path.isAbsolute(getProfilerPath()) && resolveProfilerBinary() === undefined;
}

/** The profiler invocation to use in commands: in Docker mode the in-container path;
 *  otherwise the resolved on-disk path when available (honoring the Windows `.exe`
 *  suffix), else the configured value, a bare command resolved on PATH. */
export function profilerCommand(): string {
  if (inDocker()) {
    return dockerProfilerPath();
  }
  return resolveProfilerBinary() ?? getProfilerPath();
}

/** What a vtune-lite invocation printed, and how it ended. */
export interface ProfilerCaptureResult {
  stdout: string;
  stderr: string;
  /** Both streams, interleaved as they arrived: the output as the terminal showed it. */
  merged: string;
  /** Process exit code, or undefined when it could not be spawned. */
  code: number | undefined;
  /** Spawn `error` code (e.g. "ENOENT" when the binary is missing). */
  errorCode?: string;
  /**
   * True when vtune-lite never ran, as opposed to running and rejecting the flag, which is
   * an old vtune-lite (see `execContextCore.dockerLaunchFailed`). Docker mode only; locally
   * `errorCode` and a shell's 127 say the same thing.
   */
  launchFailed?: boolean;
}

/**
 * Collect what `child` printed and how it ended, streams apart (stdout has to parse as
 * schema JSON) and interleaved, so one implementation serves both a parsed capture and the
 * info panel's transcript.
 */
export function collectOutput(child: cp.ChildProcess): Promise<ProfilerCaptureResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let merged = "";
    child.stdout?.on("data", (d: Buffer) => {
      const text = d.toString();
      stdout += text;
      merged += text;
    });
    child.stderr?.on("data", (d: Buffer) => {
      const text = d.toString();
      stderr += text;
      merged += text;
    });
    child.on("error", (err) =>
      resolve({
        stdout,
        // `stderr` stays what the child wrote, so callers can quote it as the tool's own
        // words; the spawn error goes only into the transcript ("spawn docker ENOENT").
        stderr,
        merged: `${merged}\n${err.message}`,
        code: undefined,
        errorCode: (err as NodeJS.ErrnoException).code
      })
    );
    child.on("close", (code) => resolve({ stdout, stderr, merged, code: code ?? undefined }));
  });
}

/** The environment a setup command produced, or a ready-to-show reason it produced none. */
export interface SetupEnvResult {
  env?: Record<string, string>;
  error?: string;
}

/**
 * Cached per command: a real `setvars.bat` is ~6s, and the probe and schema load both want it.
 * Successes only, and a launch passes `fresh` rather than reuse a probe's capture.
 */
const setupEnvCache = new Map<string, Record<string, string>>();

/** Drop the cached environments, for `onDidChangeConfiguration` (`extension.ts`). */
export function clearSetupEnvCache(): void {
  setupEnvCache.clear();
}

const SETUP_TIMEOUT_MS = 120000;

/**
 * Run `setup` and read back the environment it produced, for the run terminal and every captured
 * child (`setupEnv.ts` says why it cannot just be sourced). Windows only; elsewhere this returns
 * nothing. Bounded, because a setup that decides to prompt has no terminal to prompt in.
 */
export async function captureSetupEnv(
  setup: string,
  log?: (msg: string) => void,
  opts: { fresh?: boolean } = {}
): Promise<SetupEnvResult> {
  const capture = setupCapture(setup);
  if (!capture) {
    return {};
  }
  const cached = opts.fresh ? undefined : setupEnvCache.get(setup);
  if (cached) {
    log?.(`[setup] reusing the environment already captured from ${setup}`);
    return { env: cached };
  }
  log?.(`[setup] capturing the environment from ${setup} (${capture.shell})`);
  const result = await runSetupCapture(capture, setup);
  if (result.env) {
    setupEnvCache.set(setup, result.env);
    log?.(`[setup] captured ${Object.keys(result.env).length} variables`);
  } else {
    log?.(`[setup] failed: ${result.error ?? "no environment"}`);
  }
  return result;
}

/** {@link captureSetupEnv} minus the caching, so the cache holds one outcome. */
async function runSetupCapture(capture: SetupCapture, setup: string): Promise<SetupEnvResult> {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let child: cp.ChildProcess;
  try {
    // Two shapes, for the reason `SetupCapture` documents.
    child =
      capture.shell === "cmd"
        ? cp.spawn(capture.commandLine, { shell: true, cwd })
        : cp.spawn(capture.command, capture.args, { cwd });
  } catch (err) {
    return { error: describeSetupFailure(setup, String(err)) };
  }
  const timer = setTimeout(() => child.kill(), SETUP_TIMEOUT_MS);
  const res = await collectOutput(child);
  clearTimeout(timer);
  const env = parseEnvJson(res.stdout);
  if (env) {
    return { env };
  }
  // Its stdout was redirected away, so stderr is what went wrong.
  const said = res.stderr.trim().split("\n").filter(Boolean).slice(-2).join(" ").trim();
  return { error: describeSetupFailure(setup, said || `exit ${res.code ?? res.errorCode ?? "unknown"}`) };
}

/** One wording, claiming nothing about what the caller does next: a launch stops, a probe does not. */
function describeSetupFailure(setup: string, reason: string): string {
  return (
    `The setup command failed: "${setup}". ${reason} Check 'vtuneLite.setupCommand': it is run ` +
    "to collect the environment it sets, so it has to exit 0 without prompting."
  );
}

/**
 * The child that runs `vtune-lite <args>` for its *output*: `docker exec` into the container,
 * or a shell here.
 *
 * On POSIX the setup is sourced in the same `bash -lc` (where /bin/sh is dash), its stdout sent
 * to stderr so a chatty setvars cannot corrupt the schema JSON. On Windows `env` carries it
 * instead ({@link captureSetupEnv}), which also keeps its output off this stream. The quoting is
 * the capture shell's, not the terminal's (see {@link quoteCaptureCommand}).
 *
 * `setupOverride` is the launcher form's field when the call came from there: empty means run
 * no setup command, undefined falls back to the active mode's setting.
 */
async function spawnForOutput(args: string[], setupOverride?: string): Promise<cp.ChildProcess> {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (inDocker()) {
    const argv = profilerIntrospectArgv(args, setupOverride);
    return cp.spawn(argv[0], argv.slice(1), { cwd });
  }
  const setup = (setupOverride ?? setupCommand()).trim();
  const cmd = quoteCaptureCommand([profilerCommand(), ...args]);
  if (process.platform === "win32") {
    // A failed setup leaves `env` undefined and the probe still runs, so vtune-lite reports itself
    // rather than a bad setup being read as "vtune-lite not found". A capture is the whole
    // environment, so it goes as-is: merging `process.env` back would undo a removal.
    const { env } = setup ? await captureSetupEnv(setup) : {};
    return cp.spawn(cmd, { shell: true, cwd, env });
  }
  const full = setup ? `{ ${setup} ; } 1>&2 && ${cmd}` : cmd;
  return cp.spawn("bash", ["-lc", full], { cwd });
}

/**
 * What {@link spawnForOutput} is about to run, for the log. Keep the branches in step with it: a
 * logged line is there to be pasted back, and omitting the POSIX setup wrapper made every logged
 * introspection irreproducible. Windows spawns the command alone, its setup running separately.
 */
export function describeCaptureCommand(args: string[], setupOverride?: string): string {
  if (inDocker()) {
    return quoteCommandLine(profilerIntrospectArgv(args, setupOverride));
  }
  const cmd = quoteCaptureCommand([profilerCommand(), ...args]);
  const setup = (setupOverride ?? setupCommand()).trim();
  if (!setup || process.platform === "win32") {
    return cmd;
  }
  return `{ ${setup} ; } 1>&2 && ${cmd}`;
}

/**
 * Run `vtune-lite <args>` and capture its output. The one capture path: the schema load, the runtime
 * probe and both listing panels share it, so all of them agree with the run and, in Docker mode,
 * describe the in-container vtune-lite. `setupOverride` carries the launcher form's setup field.
 *
 * All of those describe the install **as it is configured now**, which is right for them. A control
 * command must NOT come through here: it acts on a process started earlier, so it takes a recorded
 * {@link ControlContext} instead ({@link runProfilerControl}).
 */
export async function runProfilerCapture(
  args: string[],
  setupOverride?: string
): Promise<ProfilerCaptureResult> {
  if (containerMissing()) {
    // Nothing to run against; report it the way a missing binary is reported.
    return { stdout: "", stderr: "", merged: "", code: undefined, launchFailed: true };
  }
  const res = await collectOutput(await spawnForOutput(args, setupOverride));
  if (!inDocker()) {
    return res;
  }
  return {
    ...res,
    launchFailed: res.errorCode !== undefined || dockerLaunchFailed(res.code, res.stdout)
  };
}

/**
 * Snapshot what a control command will need, at launch, while the settings still describe the run
 * being started. `setup` is the launcher's own field for this launch, resolved here to a string so
 * that nothing can later fall back to `vtuneLite.setupCommand`.
 *
 * Every value a control command depends on is taken here and nowhere else, which is the whole
 * point: `vtuneLite.docker.enabled`, `docker.container`, `docker.path`, `vtuneLite.path`,
 * `docker.setupCommand` and `setupCommand` all stop mattering to a run once it has started.
 *
 * `profilerPath` is a PARAMETER rather than another `profilerCommand()` call, so the buttons and the
 * command line cannot name different binaries: the caller passes the string it already put on the
 * command line. Two reads that happen to agree is not the same property.
 */
export function captureControlContext(profilerPath: string, setup?: string): ControlContext {
  const docker = inDocker();
  return {
    docker,
    container: docker ? dockerContainer() : "",
    profilerPath,
    setup: (setup ?? (docker ? dockerSetupCommand() : setupCommand())).trim()
  };
}

/**
 * Run a control command against the run `ctx` was recorded for, and capture its output.
 *
 * The twin of {@link runProfilerCapture} for the one invocation that does not describe the
 * present. Nothing here reads a setting; `containerMissing` is replaced by the recorded container,
 * so a container name emptied since the launch cannot make this look like a different failure.
 */
export async function runProfilerControl(
  ctx: ControlContext,
  args: string[]
): Promise<ProfilerCaptureResult> {
  if (ctx.docker && !ctx.container) {
    return { stdout: "", stderr: "", merged: "", code: undefined, launchFailed: true };
  }
  const plan = controlSpawnPlan(ctx, args);
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const child =
    "argv" in plan
      ? cp.spawn(plan.argv[0], plan.argv.slice(1), { cwd })
      : cp.spawn("bash", ["-lc", plan.shellCommand], { cwd });
  const res = await collectOutput(child);
  if (!ctx.docker) {
    return res;
  }
  return {
    ...res,
    launchFailed: res.errorCode !== undefined || dockerLaunchFailed(res.code, res.stdout)
  };
}

/**
 * The `trace_processor` binary the large-trace path should run, or undefined when the
 * configured one cannot be found. The setting is read here so `traceProcessor.ts` can stay
 * free of `vscode` and testable. Always this machine's, even in Docker mode: it serves the
 * trace to a webview here.
 */
export function traceProcessorBinary(): string | undefined {
  return resolveTraceProcessor(expandTilde(traceProcessorPath().trim()));
}

/**
 * Show a "vtune-lite not found" error with a button that opens the setting. In Docker mode
 * the cause may be the container rather than the path (stopped, gone, or without vtune-lite),
 * so `detail` carries whatever docker said: nothing else tells those apart.
 */
export async function showProfilerNotFound(detail?: string): Promise<void> {
  if (inDocker()) {
    await showDockerProfilerNotFound(detail);
    return;
  }
  const bin = getProfilerPath();
  const choice = await vscode.window.showErrorMessage(
    `VTune Lite: profiler executable not found: "${bin}". Set "vtuneLite.path" to it.`,
    "Open Settings"
  );
  if (choice === "Open Settings") {
    await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.path");
  }
}

/** The Docker-mode half of {@link showProfilerNotFound}. */
async function showDockerProfilerNotFound(detail?: string): Promise<void> {
  if (containerMissing()) {
    await showContainerNotSet();
    return;
  }
  // Keep the tail: docker's useful line is the last one, and a notification holds no more.
  // Two, because a failing setup command puts its error last and docker's context above it.
  // With no detail, point at the terminal, which has a run's own error.
  const lines = (detail ?? "").trim().split("\n").filter(Boolean);
  const reason = lines.length
    ? ` ${lines.slice(-2).map((l) => l.trim()).join(" ")}`
    : " The terminal has the failing line: the container may not be running, or the " +
      "setup command may have failed.";
  const choice = await vscode.window.showErrorMessage(
    `VTune Lite: could not run "${dockerProfilerPath()}" in the container "${dockerContainer()}".` +
      `${reason} Check the container, the in-container path and the setup command under ` +
      "\"vtuneLite.docker\".",
    "Open Settings"
  );
  if (choice === "Open Settings") {
    await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.docker");
  }
}

/**
 * Show a "trace_processor not found" error, the large-trace counterpart of
 * {@link showProfilerNotFound}. One button, since the setting's own description carries the
 * link to Perfetto's instructions for obtaining the binary.
 */
export async function showTraceProcessorNotFound(): Promise<void> {
  const configured = traceProcessorPath().trim() || TRACE_PROCESSOR_DEFAULT;
  // Name the Windows prebuilt too while the setting is default: that is the file they downloaded.
  const alsoTried =
    configured === TRACE_PROCESSOR_DEFAULT ? ` (nor "${TRACE_PROCESSOR_ALT}")` : "";
  const choice = await vscode.window.showErrorMessage(
    `VTune Lite: trace_processor not found: "${configured}"${alsoTried}. Opening a large ` +
      "trace needs Perfetto's trace_processor; set " +
      "\"vtuneLite.perfetto.traceProcessorPath\" to it, or put it on PATH.",
    "Open Settings"
  );
  if (choice === "Open Settings") {
    await vscode.commands.executeCommand(
      "vtuneLite.openSetting",
      "vtuneLite.perfetto.traceProcessorPath"
    );
  }
}
