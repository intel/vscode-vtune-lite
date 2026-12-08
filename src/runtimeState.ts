/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Tracks whether the one runtime prerequisite the extension needs is present: the vtune-lite
 * binary, and whether it is recent enough to emit the option schema the launcher requires.
 * Viewing results needs nothing beyond the result folder, so a missing binary costs launching
 * only, which is why it reads as a warning (see `runtimeStateCore.PrerequisiteLevel`).
 *
 * The state drives the welcome-view row and the status bar, and gates the launcher via
 * `setContext` keys (`vtuneLite.binary`, `vtuneLite.binaryOk`). The binary is probed by
 * actually running `vtune-lite --print-options-schema` (the same invocation the launcher uses,
 * see flagSchema.loadSchema) so "old, unsupported vtune-lite" is distinguishable from "found"
 * and "missing". In Docker mode the probe describes the vtune-lite *inside the container* (see
 * `execContext.ts`), the one that would do the profiling.
 */

import * as vscode from "vscode";
import { runProfilerCapture } from "./paths";
import { BinaryState, RuntimeState, classifyBinaryProbe } from "./runtimeStateCore";

// Re-exported so callers need only this module (ARCHITECTURE 5).
export { BinaryState, RuntimeState, PrerequisiteFix, PrerequisiteLevel, PrerequisiteRow } from "./runtimeStateCore";
export { prerequisiteRows } from "./runtimeStateCore";

/**
 * Run `vtune-lite --print-options-schema` (through the same setup-sourced shell as
 * flagSchema.loadSchema and the run terminal, so the status matches what a real
 * run would see) and classify the outcome. The shell reports command-not-found
 * as exit 127.
 */
async function probeBinaryState(): Promise<BinaryState> {
  const res = await runProfilerCapture(["--print-options-schema"]);
  let parsedJson = false;
  if (res.code === 0) {
    try {
      JSON.parse(res.stdout);
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }
  return classifyBinaryProbe({
    ok: res.code === 0,
    parsedJson,
    errorCode: res.errorCode,
    exitCode: res.code,
    launchFailed: res.launchFailed
  });
}

let cached: RuntimeState = { binary: "missing" };

/** The last computed runtime state (updated by {@link refreshRuntimeState}). */
export function runtimeState(): RuntimeState {
  return cached;
}

/**
 * Re-probe the binary, cache the result, and publish it
 * as `setContext` keys the menus / welcome view gate on:
 *   - `vtuneLite.binary`      = "ok" | "old" | "missing"
 *   - `vtuneLite.binaryOk`    = binary === "ok"  (launcher available)
 * Returns the fresh state so callers can also refresh a tree view.
 */
export async function refreshRuntimeState(): Promise<RuntimeState> {
  const binary = await probeBinaryState();
  cached = { binary };

  await vscode.commands.executeCommand("setContext", "vtuneLite.binary", binary);
  await vscode.commands.executeCommand("setContext", "vtuneLite.binaryOk", binary === "ok");
  return cached;
}
