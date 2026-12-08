/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Flags the launcher no longer offers, though an installed vtune-lite may still list them.
 *
 * `--capture-source` copied the kernels' sources into the result folder. The profiler now copies
 * each kernel's binary with its DWARF instead, and the extension finds the
 * sources through it (`kernelDebugInfo.ts`), so the copies are never read. A vtune-lite from
 * before that change still prints the flag in its schema, and ticking it would only put the
 * user's sources into a folder that gets shared.
 *
 * A retired flag is marked `hidden`, which both the form and `commandCompose.composeArgs`
 * already skip, rather than dropped: the schema stays the tool's own.
 *
 * No `vscode` dependency, so `test/retiredFlags.test.ts` runs it under plain Node.
 */

import type { FlagSchema } from "./flagSchema";

export const RETIRED_FLAGS: readonly string[] = ["--capture-source"];

/** Mark every {@link RETIRED_FLAGS} entry of `schema` hidden, in place; returns `schema`. */
export function hideRetiredFlags(schema: FlagSchema): FlagSchema {
  for (const flag of schema.flags) {
    if (RETIRED_FLAGS.includes(flag.name)) {
      flag.hidden = true;
    }
  }
  return schema;
}
