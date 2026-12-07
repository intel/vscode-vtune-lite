/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) resolution of the native Perfetto `trace_processor` that the large-trace
 * (local RPC server) path runs. The user installs it and points the extension at it, exactly as
 * with the vtune-lite binary: nothing here downloads anything.
 */

import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * Default for `vtuneLite.perfetto.traceProcessorPath`: a bare name, so `$PATH` answers. Named
 * after the launcher script `get.perfetto.dev/trace_processor` installs.
 */
export const TRACE_PROCESSOR_DEFAULT = "trace_processor";

/**
 * Probed alongside the default, never instead of it: Perfetto publishes no `trace_processor`
 * launcher for Windows, only `trace_processor_shell.exe`, so the default could never resolve
 * there. A source build produces this name anywhere, so both are tried on every platform.
 */
export const TRACE_PROCESSOR_ALT = "trace_processor_shell";

/**
 * The binary `configured` names, or undefined when there is none. An absolute path has to be
 * runnable; a bare name is looked up on `$PATH` as the shell would, since the default is one,
 * and the untouched default also matches {@link TRACE_PROCESSOR_ALT}. Unlike vtune-lite, this
 * binary is spawned directly rather than through a shell, so the `$PATH` walk is ours to do
 * (vtune-lite runs through a shell, which does its own) and the execute bit is worth
 * testing. Only `.exe` is probed on Windows: Perfetto ships no `.bat`/`.cmd`, and
 * `child_process.spawn` cannot run one without a shell anyway.
 */
export function resolveTraceProcessor(
  configured: string,
  pathEnv = process.env.PATH ?? "",
  platform = process.platform
): string | undefined {
  const bin = configured.trim() || TRACE_PROCESSOR_DEFAULT;
  const suffixed = (name: string): string[] =>
    platform === "win32" && !/\.exe$/i.test(name) ? [name + ".exe", name] : [name];
  if (path.isAbsolute(bin)) {
    // Taken as given: the other name would resolve a different file than the setting names.
    return suffixed(bin).find(isRunnableBinary);
  }
  const names =
    bin === TRACE_PROCESSOR_DEFAULT
      ? [...suffixed(bin), ...suffixed(TRACE_PROCESSOR_ALT)]
      : suffixed(bin);
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isRunnableBinary(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * What `binary --version` prints, both streams since builds differ on which they use. Falls back to
 * the spawn error when it printed nothing, so ENOENT or EACCES is diagnosable instead of reading as
 * a silent binary; undefined only when there is neither. Bounded, so a hung binary cannot hold up
 * an open, and a non-zero exit with output still counts.
 */
export function readToolVersion(binary: string, timeoutMs = 3000): Promise<string | undefined> {
  return new Promise((resolve) => {
    cp.execFile(binary, ["--version"], { timeout: timeoutMs }, (err, stdout, stderr) => {
      const out = `${stdout}\n${stderr}`.trim();
      resolve(out || (err ? String(err.message) : undefined));
    });
  });
}

/**
 * Whether `p` is something that could actually be executed: an existing *file* with the execute
 * bit. Existence alone is not enough, and answers wrongly in the way a reader notices: a setting
 * pointing at a directory would otherwise report a trace_processor that is here and then fail
 * when it is spawned.
 */
export function isRunnableBinary(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) {
      // A directory passes an X_OK check too, so the file test has to come first.
      return false;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
