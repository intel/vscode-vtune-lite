/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import { describeConfig } from "./util";

const SECTION = "vtuneLite";

/** Default for `vtuneLite.path` and `vtuneLite.docker.path`: a bare name, so PATH answers. */
export const PROFILER_DEFAULT = "vtune-lite";

export function getConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION);
}

/**
 * The public Perfetto UI, fixed. Trace bytes are sent to it only via in-page
 * postMessage and never leave the machine. Perfetto is always loaded through the
 * local link-interception proxy (see {@link PerfettoProxy}) so in-UI links (e.g.
 * a kernel's `metrics` drilldown link) can be opened in VS Code.
 */
export const PERFETTO_URL = "https://ui.perfetto.dev/#!/";

export function perfettoEmbedded(): boolean {
  return getConfig().get<boolean>("perfetto.embedded", true);
}

export function traceProcessorPath(): string {
  return getConfig().get<string>("perfetto.traceProcessorPath", "");
}

export function defaultResultDir(): string {
  return getConfig().get<string>("defaultResultDir", "");
}

/**
 * Whether a run's console output is captured into `vtune-lite-console.log`. On by default:
 * vtune-lite reports what went wrong only there. Off leaves the run command untouched.
 */
export function captureConsole(): boolean {
  return getConfig().get<boolean>("log.captureConsole", true);
}

/** Optional shell command sourced/run in the run terminal before vtune-lite. */
export function setupCommand(): string {
  return getConfig().get<string>("setupCommand", "");
}

/**
 * Whether a launch is given a `--session` name, which is what lets its collection be paused,
 * resumed and stopped while it runs. On by default. Off makes a run what it was before the
 * feature: no session, no Running view, nothing for vtune-lite to keep shared memory and a
 * watcher thread for. Read per launch, so turning it off never affects a capture already
 * going (`sessionControlCore.sessionControlSupported`).
 *
 * One thing outranks it: a `--session` typed into the launcher, which is the user asking for a
 * session outright. A ticked `--start-paused` does NOT, though an earlier version of this said so:
 * without a session such a run is resumed by the WORKLOAD (`__itt_resume()`), and with one vtune-lite
 * ignores that call, so injecting a name would take away the mechanism the user turned this off to
 * use. See `sessionControlSupported`.
 */
export function sessionEnabled(): boolean {
  return getConfig().get<boolean>("session.enabled", true);
}

/**
 * Whether the launcher ticks `--capture-assembly` with `-q` and `-k` (`launcherDefaults.ts`), so
 * a metric capture's chart page can open the assembly view. On by default; the flag stays a
 * checkbox the reader can untick for one launch.
 */
export function captureAssemblyEnabled(): boolean {
  return getConfig().get<boolean>("captureAssembly.enabled", true);
}

/**
 * Whether the What's New page opens on its own after an installation or an upgrade
 * (`whatsNewPanel.showWhatsNewOnStart`). The command opens it either way.
 */
export function whatsNewEnabled(): boolean {
  return getConfig().get<boolean>("whatsNew.enabled", true);
}

/**
 * Every `vtuneLite.*` setting and its value, one per line, for the log's session banner: a
 * stale absolute `path`, Docker mode left on. Effective values,
 * defaults included, since that is what the extension acted on.
 */
export function describeSettings(): string {
  return describeConfig(getConfig())
    .map((line) => `  ${SECTION}.${line}`)
    .join("\n");
}

/**
 * Run vtune-lite inside an already-running container instead of on this machine. Only the
 * capture moves: `vtuneLite.docker.path` replaces `vtuneLite.path`; the results are
 * read here either way. See `execContext.ts`.
 */
export function dockerEnabled(): boolean {
  return getConfig().get<boolean>("docker.enabled", false);
}

/** Name or id of the running container to profile in. */
export function dockerContainer(): string {
  return getConfig().get<string>("docker.container", "").trim();
}

/** The vtune-lite executable inside the container. */
export function dockerProfilerPath(): string {
  return getConfig().get<string>("docker.path", PROFILER_DEFAULT).trim();
}

/** `host:container` bind mount that carries the results back to this machine. */
export function dockerResultMount(): string {
  return getConfig().get<string>("docker.resultMount", "");
}

/**
 * Optional shell command run *inside* the container before vtune-lite, the Docker-mode
 * counterpart of {@link setupCommand}. Separate on purpose: a non-interactive exec inherits
 * none of the environment an entrypoint or `.bashrc` sets, so something is usually needed,
 * but it must name a script the *container* has. Sharing one setting made
 * a host setvars path fail there with 127, which reads as "vtune-lite not found".
 */
export function dockerSetupCommand(): string {
  return getConfig().get<string>("docker.setupCommand", "");
}
