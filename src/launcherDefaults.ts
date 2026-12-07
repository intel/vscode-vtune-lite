/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Flags the launcher ticks for the user. The profiler's schema says what a flag is, not what
 * this extension wants on: `--capture-assembly` is off in the tool, and on here for `-q` and
 * `-k` runs, because the metric chart page's "Assembly" link opens nothing without it.
 *
 * Such a flag cannot simply start ticked. The form unticks a flag whose prerequisite is off
 * (`--capture-assembly` needs `-q`, `-k` or `--stall-sampling`), and a flag sent without it is
 * refused by the tool. So the flag is ticked along with its prerequisite: each time one of the
 * flags it is ticked with is turned on, and the reader may untick it for that launch.
 *
 * No `vscode` dependency, so `test/launcherDefaults.test.ts` runs it under plain Node.
 */

import { FlagSchema } from "./flagSchema";

/** The flag that writes every kernel's assembly to the result folder's `asm/`. */
export const CAPTURE_ASSEMBLY_FLAG = "--capture-assembly";

/** A flag the launcher ticks: what it is ticked with, and what the form says beside it. */
export interface TickedWith {
  /** Any one of these turned on ticks the flag. Empty: ticked when the form opens. */
  withFlags: string[];
  /** Shown under the flag while it is ticked: a default the reader did not choose says so. */
  note: string;
}

/** The note under a ticked `--capture-assembly`. */
export const CAPTURE_ASSEMBLY_NOTE =
  "Ticked by default with -q and -k: the kernels' assembly is written to the result folder, so " +
  "the metric chart's Assembly link can open it. Untick to leave it out of this run; the " +
  "vtuneLite.captureAssembly.enabled setting turns the default off.";

/** Which of these defaults the settings ask for. */
export interface LauncherDefaults {
  /** `vtuneLite.captureAssembly.enabled`. */
  captureAssembly: boolean;
}

/**
 * Per flag to tick, the flags it is ticked with and its note ({@link TickedWith}). A flag this
 * profiler's schema does not list, hides, or does not offer as a checkbox is left out, so an
 * older tool is never sent an option it would refuse.
 *
 * `--capture-assembly` is ticked with every flag it requires but the stall one: stall sampling
 * writes the assembly anyway (the tool's help: "implied by --stall-sampling"), so the flag would
 * only add noise to that command line. Matched by name, as `flagSchema.lockStallSamplingGroup`
 * finds the same flag in `-g`'s `requires`.
 */
export function tickedWithFlags(schema: FlagSchema, defaults: LauncherDefaults): Record<string, TickedWith> {
  const out: Record<string, TickedWith> = {};
  if (defaults.captureAssembly) {
    const flag = schema.flags.find((f) => f.name === CAPTURE_ASSEMBLY_FLAG);
    if (flag && flag.type === "bool" && !flag.hidden && !flag.unavailable) {
      const requires = flag.requires ?? [];
      const withFlags = requires.filter((r) => !r.includes("stall"));
      // Required by stall sampling alone: there is no run it would add anything to.
      if (requires.length === 0 || withFlags.length > 0) {
        out[flag.name] = { withFlags, note: CAPTURE_ASSEMBLY_NOTE };
      }
    }
  }
  return out;
}
