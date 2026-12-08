/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The single place that decides *how* a vtune-lite command runs: on the extension host (the
 * default) or inside a running Docker container (`vtuneLite.docker.enabled`), one the
 * extension enters with `docker exec` rather than creates, so it needs only that
 * container's name and the vtune-lite path inside it.
 *
 * Post-processing stays local in both modes: `docker exec` publishes no port, so an
 * in-container drilldown server would be unreachable, and the mount makes the results
 * host-visible anyway.
 */

import * as fs from "fs";
import * as vscode from "vscode";
import {
  Mount,
  containerIntrospectTokens,
  containerShellTokens,
  dockerExecArgv,
  parseMountSpec,
  toHostPath as toHostPathCore
} from "./execContextCore";
import { quoteCommandLine } from "./commandCompose";
import {
  dockerContainer,
  dockerEnabled,
  dockerResultMount,
  dockerSetupCommand,
  dockerProfilerPath,
  setupCommand
} from "./settings";

export { dockerLaunchFailed } from "./execContextCore";

/** True when the launcher should run vtune-lite inside a container. */
export function inDocker(): boolean {
  return dockerEnabled();
}

/**
 * The active mode's setup command: in-container `vtuneLite.docker.setupCommand`, else the
 * host `vtuneLite.setupCommand`. Seeds the launcher field so it shows what would really
 * run; the host one names host paths and never goes into the container.
 */
export function activeSetupCommand(): string {
  return inDocker() ? dockerSetupCommand() : setupCommand();
}

/**
 * The bind mount results travel through, or undefined when unusable: unset, unparseable,
 * or naming a host directory that does not exist (a typo there would otherwise send a run
 * to the real mount and open the typo). `docker exec` cannot create it, so it has to be one
 * the container was started with.
 */
export function resultMount(): Mount | undefined {
  const mount = parseMountSpec(dockerResultMount());
  return mount && fs.existsSync(mount.host) ? mount : undefined;
}

/**
 * Where a container path lands on this machine, or undefined when it lands nowhere: what
 * decides whether the Results view can open an output flag's directory.
 */
export function toHostPath(containerPath: string): string | undefined {
  const mount = resultMount();
  return mount && toHostPathCore(mount, containerPath);
}

/**
 * Wrap a composed command line for the run terminal: unchanged locally (the terminal
 * sources the setup itself), a `docker exec -i -t <c> bash -lc "<command>"` line in Docker
 * mode, with the setup inside that shell, where vtune-lite and the application run. `setup`
 * is the launcher field; empty means none, undefined falls back to the setting.
 */
export function wrapShellCommand(command: string, setup?: string): string {
  if (!inDocker()) {
    return command;
  }
  const tokens = containerShellTokens(setup ?? dockerSetupCommand(), command);
  const argv = dockerExecArgv(dockerContainer(), tokens, { tty: true });
  // Quoted for the *host* shell that the run terminal is running.
  return quoteCommandLine(argv);
}

/**
 * Argv that runs the in-container vtune-lite for its *output* (the schema, `--version`,
 * `--device-list`). No TTY: the caller reads a pipe. The setup command applies inside, so
 * the answer describes the vtune-lite, and the environment, a real run would get.
 */
export function profilerIntrospectArgv(args: string[], setup?: string): string[] {
  const tokens = containerIntrospectTokens(setup ?? dockerSetupCommand(), [
    dockerProfilerPath(),
    ...args
  ]);
  return dockerExecArgv(dockerContainer(), tokens);
}

/** True when Docker mode is on but unusable because no container is configured. */
export function containerMissing(): boolean {
  return inDocker() && dockerContainer() === "";
}

/**
 * Show a "container not configured" error with a shortcut to the setting: Docker mode's
 * equivalent of the missing binary `paths.ts:showProfilerNotFound` reports locally.
 */
export async function showContainerNotSet(): Promise<void> {
  const choice = await vscode.window.showErrorMessage(
    "VTune Lite: Docker mode is enabled but 'vtuneLite.docker.container' is not set. " +
      "Set it to the name of the running container the workload lives in.",
    "Open Settings"
  );
  if (choice === "Open Settings") {
    await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.docker.container");
  }
}

/**
 * Explain a missing or unusable `vtuneLite.docker.resultMount`: results are written inside
 * the container and `docker exec` cannot add a mount, so without one there is nowhere to
 * read them from.
 */
export async function showResultMountNotSet(): Promise<void> {
  const setting = dockerResultMount().trim();
  const parsed = parseMountSpec(setting);
  const problem = !setting
    ? "'vtuneLite.docker.resultMount' is not set."
    : !parsed
      ? `'vtuneLite.docker.resultMount' ("${setting}") is not a "host:container" pair of absolute paths.`
      : `the host side of 'vtuneLite.docker.resultMount' ("${parsed.host}") does not exist here.`;
  const choice = await vscode.window.showErrorMessage(
    `VTune Lite: ${problem} Set it to a directory the container already bind-mounts, ` +
      "e.g. \"/home/me/vtune-lite-results:/results\". That is where runs write their results " +
      "and where this machine reads them back.",
    "Open Settings"
  );
  if (choice === "Open Settings") {
    await vscode.commands.executeCommand("vtuneLite.openSetting", "vtuneLite.docker.resultMount");
  }
}
