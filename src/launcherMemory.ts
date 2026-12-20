/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The launcher's memory of its last run: the application command, the flags and the setup
 * command the form held when Run was pressed, so the next launch starts from them instead of
 * an empty form. Most launches change one or two values, and the rest took typing.
 *
 * Kept by `launcherPanel.ts` in `workspaceState`, so it can be written by another version of the
 * extension and read back against another vtune-lite. That is why nothing stored is trusted:
 * every value goes back through `validateFlagValues` against the schema the form is about to
 * draw, and one that no longer passes is dropped alone rather than costing the rest.
 *
 * No `vscode` dependency, so `test/launcherMemory.test.ts` runs it under plain Node.
 */

import { FlagSchema } from "./flagSchema";
import { FlagValues, INJECTED_FLAGS } from "./commandCompose";
import { FlagProblem, validateCommandLine, validateFlagValues } from "./flagValidate";

/** The `workspaceState` key. */
export const LAST_LAUNCH_KEY = "vtuneLite.launcher.lastLaunch";

/** Pre-filled form state used to seed the launcher (a replay, or the last launch). */
export interface LauncherSeed {
  flags: FlagValues;
  appCommand: string;
  setupCommand: string;
}

/** What is stored. Only ever read through {@link seedFromStored}. */
export interface StoredLaunch {
  flags: FlagValues;
  appCommand: string;
  /**
   * The setup field, only when it differed from the setting at Run time. Otherwise the setting
   * is read again at the next open, so changing it is not overridden by a stale copy.
   */
  setupOverride?: string;
  /**
   * Docker mode at Run time. Docker mode changes what every field means (paths and both commands
   * resolve in the container), which is why a mode change disposes an open form; a launch from
   * the other mode is not restored for the same reason.
   */
  docker: boolean;
}

/** A launch the host accepted, as `launcherPanel.formInput` returns it. */
export interface AcceptedLaunch {
  flags: FlagValues;
  appCommand: string;
  /** Empty means "no setup command", undefined means "use the setting". */
  setup: string | undefined;
}

/**
 * The record to store for `launch`. Only the flags that are set: the form sends every control it
 * rendered, switched-off ones as `false`, and the seed ticks whatever it names. The flags a launch
 * supplies for itself are dropped, as a replay drops them: a remembered `--result-dir` would write
 * every later run into one folder, and a remembered `--session` would give a still-live run and its
 * successor one control channel.
 */
export function storedFromLaunch(launch: AcceptedLaunch, activeSetup: string, docker: boolean): StoredLaunch {
  const stored: StoredLaunch = { flags: keptFlags(launch.flags), appCommand: launch.appCommand, docker };
  if (launch.setup !== undefined && launch.setup !== activeSetup) {
    stored.setupOverride = launch.setup;
  }
  return stored;
}

/**
 * The seed for a fresh form from what {@link storedFromLaunch} wrote, or undefined when there is
 * nothing to restore: no record, a malformed one, or one from the other Docker mode. `dropped`
 * names each stored flag the current schema refuses (a vtune-lite upgrade removed it, say), so the
 * caller can log it; the rest is restored.
 */
export function seedFromStored(
  raw: unknown,
  schema: FlagSchema,
  activeSetup: string,
  docker: boolean
): { seed?: LauncherSeed; dropped: FlagProblem[] } {
  if (!isRecord(raw) || raw.docker !== docker) {
    return { dropped: [] };
  }
  const app = validateCommandLine(raw.appCommand);
  const setup = validateCommandLine(raw.setupOverride);
  if ("reason" in app || "reason" in setup) {
    return { dropped: [] };
  }
  // An undeclared flag passes `validateFlagValues` (forward compatibility for a run), but the form
  // has no control to put it in, so here it is one the profiler no longer offers.
  const declared = new Set(schema.flags.flatMap((f) => (f.alias ? [f.name, f.alias] : [f.name])));
  const candidates: Record<string, unknown> = {};
  const dropped: FlagProblem[] = [];
  for (const [name, value] of Object.entries(isRecord(raw.flags) ? raw.flags : {})) {
    if (declared.has(name)) {
      candidates[name] = value;
    } else {
      dropped.push({ flag: name, reason: "not a flag this profiler declares" });
    }
  }
  // A run refuses the whole set on one problem; a restore keeps what passed, which is exactly the
  // `flags` half, refused values never being copied into it.
  const { flags, problems } = validateFlagValues(candidates, schema);
  return {
    seed: { flags: keptFlags(flags), appCommand: app.value ?? "", setupCommand: setup.value ?? activeSetup },
    dropped: [...dropped, ...problems]
  };
}

function keptFlags(flags: FlagValues): FlagValues {
  const kept: FlagValues = {};
  for (const [name, value] of Object.entries(flags)) {
    if (value !== false && value !== "" && !INJECTED_FLAGS.includes(name)) {
      kept[name] = value;
    }
  }
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
