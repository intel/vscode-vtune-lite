/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) core of Docker mode: argv assembly and mount arithmetic, split out
 * of `execContext.ts` so both can be unit-tested with plain Node.
 *
 * vtune-lite is a launcher, so profiling a containerized workload means running vtune-lite in
 * that container, which the extension enters with `docker exec`. That can add neither a
 * mount nor a port, so results travel through a mount the container already has
 * ({@link parseMountSpec}). The container is assumed Linux: POSIX paths, bash.
 */

import * as os from "os";
import * as path from "path";
import { quoteCommandLine } from "./commandCompose";

/** One bind mount: a host path visible inside the container. */
export interface Mount {
  host: string;
  container: string;
}

/**
 * Assemble the `docker exec` argv that runs `tokens` inside `container`. No `-w`, so the
 * container's own working directory is used, as with `docker exec -it`.
 *
 * `tty` is correctness: without it Ctrl-C kills only the local docker client and orphans the
 * container-side process. Not sufficient either, since the interrupt then reaches vtune-lite
 * too, which exits without waiting for the application to flush.
 */
export function dockerExecArgv(
  container: string,
  tokens: string[],
  opts: { tty?: boolean } = {}
): string[] {
  return ["docker", "exec", ...(opts.tty ? ["-i", "-t"] : []), container, ...tokens];
}

/**
 * The in-container shell. `bash`, not `sh`: `/bin/sh` is dash on the oneAPI and framework
 * images and has no `source`, so the `source …/setvars.sh` these containers need would
 * exit 127, which every caller reads as "vtune-lite is not there".
 */
const CONTAINER_SHELL = "bash";

/**
 * In-container tokens for a *run*: the composed line as the body of `bash -lc`, setup
 * command first. Always a shell, because `command` is the launcher's free-form line, with
 * its own quoting, redirections or `VAR=value`, as in local mode.
 *
 * The setup is not polish: a non-interactive exec inherits the image's `Config.Env` only,
 * so a container whose oneAPI variables come from an entrypoint has none of them.
 */
export function containerShellTokens(setup: string, command: string): string[] {
  const trimmed = setup.trim();
  return [CONTAINER_SHELL, "-lc", trimmed ? `${trimmed} && ${command}` : command];
}

/**
 * In-container tokens for a command whose *stdout is parsed* (the schema dump,
 * `--version`, `--device-list`). No setup means no shell in between; with one, its output
 * goes to stderr so a chatty setvars cannot prepend banner text to what the caller parses
 * (`paths.ts:spawnForOutput` does the same host-side). POSIX-quoted: the container is Linux.
 */
export function containerIntrospectTokens(setup: string, tokens: string[]): string[] {
  const trimmed = setup.trim();
  if (!trimmed) {
    return tokens;
  }
  return [CONTAINER_SHELL, "-lc", `{ ${trimmed} ; } 1>&2 && ${quoteCommandLine(tokens, "linux")}`];
}

/**
 * Everything a control command needs in order to reach the run it belongs to, **recorded at
 * launch and never re-read**.
 *
 * A control command is the one invocation that does not describe the present: it reaches a
 * shared-memory segment created by one particular process, so it has to run in that process's
 * namespace (this machine, or that one container) under a vtune-lite that knows the name, and those
 * facts were fixed when the run started. Re-reading them from the settings aimed the next Pause at a
 * container that never held the session, silently. A snapshot rather than a preference to reconcile,
 * because newer settings are never the right ones for an older run: ARCHITECTURE section 6, "The
 * Docker fork", has the six settings involved and what each one broke.
 */
export interface ControlContext {
  /** Whether the run was launched through `docker exec`. */
  docker: boolean;
  /** The container the run is in; empty when `docker` is false. */
  container: string;
  /** The vtune-lite invocation as resolved at launch: the in-container path in Docker mode. */
  profilerPath: string;
  /**
   * The setup command, resolved to a string. **Never optional**: an absent one used to fall
   * through `??` to `vtuneLite.setupCommand` at click time, so the field that exists to pin the
   * environment only pinned it when it happened to be non-empty.
   */
  setup: string;
}

/** How a control command is to be spawned: `docker exec` argv, or a line for the local shell. */
export type ControlSpawnPlan = { argv: string[] } | { shellCommand: string };

/**
 * The spawn for `args` (`["--pause", "<session>"]`) from recorded values alone.
 *
 * The two branches mirror `paths.spawnForOutput`, which is what an introspection invocation gets
 * from the *current* settings: `docker exec` with the introspection tokens, or a shell line whose
 * setup output is redirected to stderr so it cannot be mistaken for the tool's own.
 *
 * POSIX quoting throughout, with no win32 branch, because there is nowhere for one to run:
 * `sessionControlSupported` offers the controls on Linux or in Docker mode only, and a container
 * is Linux whatever the host is.
 */
export function controlSpawnPlan(ctx: ControlContext, args: string[]): ControlSpawnPlan {
  if (ctx.docker) {
    return {
      argv: dockerExecArgv(ctx.container, containerIntrospectTokens(ctx.setup, [ctx.profilerPath, ...args]))
    };
  }
  const command = quoteCommandLine([ctx.profilerPath, ...args], "linux");
  const setup = ctx.setup.trim();
  return { shellCommand: setup ? `{ ${setup} ; } 1>&2 && ${command}` : command };
}

/**
 * Parse one `host:container[:opts]` bind-mount spec, the `-v` syntax the user can copy off
 * their own `docker run` line. Undefined unless it names an absolute host path and a POSIX
 * container path: a wrong mount sends results where the extension cannot read them.
 *
 * A leading `~` is expanded, since the shell expanded it in that `-v` line. Trailing
 * options are ignored; vtune-lite's write error explains a read-only mount better.
 */
export function parseMountSpec(spec: string): Mount | undefined {
  const trimmed = spec.trim();
  if (!trimmed) {
    return undefined;
  }
  // The container path is the last POSIX-absolute segment; the host path is everything
  // before it (so a Windows `C:\data` survives), the options everything after.
  const parts = trimmed.split(":");
  let split = -1;
  for (let i = parts.length - 1; i >= 1; i--) {
    if (parts[i].startsWith("/")) {
      split = i;
      break;
    }
  }
  if (split < 1) {
    return undefined;
  }
  const host = expandHome(parts.slice(0, split).join(":"));
  if (!path.isAbsolute(host)) {
    return undefined;
  }
  return { host, container: parts[split] };
}

/** Expand a leading `~` the way a shell would (paths.ts:expandTilde, minus `vscode`). */
function expandHome(p: string): string {
  if (p === "~") {
    return os.homedir();
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * True when a `docker exec` exit code means vtune-lite never ran: 126 cannot-exec, 127
 * not-found, 1 or 125 the CLI or daemon refusing (container stopped, gone, bad name).
 *
 * `stdout` separates that 1 from an old vtune-lite's, which exits 1 rejecting an unknown
 * option and prints usage there, while docker's refusals leave stdout empty. That one must
 * stay "old", not "missing". A terminal run passes none, and its `--version` exits 0 on any
 * vtune-lite that runs.
 */
export function dockerLaunchFailed(code: number | undefined, stdout = ""): boolean {
  if (code === 126 || code === 127) {
    return true;
  }
  return (code === 1 || code === 125) && stdout.trim() === "";
}

/**
 * The host path `mount` binds `containerPath` to, or undefined when it exists only inside
 * the container. Only needed for a path the *user* named: a directory the extension picks
 * has the same leaf on both sides.
 */
export function toHostPath(mount: Mount, containerPath: string): string | undefined {
  const rel = path.posix.relative(
    path.posix.normalize(mount.container),
    path.posix.normalize(containerPath)
  );
  if (rel.startsWith("..") || path.posix.isAbsolute(rel)) {
    return undefined;
  }
  return rel === "" ? mount.host : path.join(mount.host, rel);
}
