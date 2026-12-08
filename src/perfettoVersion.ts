/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) comparison of the local `trace_processor`'s Perfetto release against the
 * UI's, for the large-trace path: the UI queries the trace_processor it talks to, so an old one
 * can be missing what it asks for.
 *
 * Not the RPC API version Perfetto itself checks: that moves only on protocol changes, so it
 * misses this. Both releases are read at runtime, so nothing here goes stale. ARCHITECTURE
 * section 8.
 */

export interface PerfettoVersion {
  major: number;
  minor: number;
  /** As printed, so a message can name what was found. */
  text: string;
}

/** Major releases behind the UI before it is worth saying so. One behind is normal and fine. */
export const STALE_RELEASES = 2;

/** `curl -LO https://get.perfetto.dev/trace_processor`, as Perfetto's own dialog advises. */
export const UPDATE_HINT = "curl -LO https://get.perfetto.dev/trace_processor";

/** The `vMAJOR.MINOR` a Perfetto version string carries, as either side spells it. */
export function parseVersion(text: string): PerfettoVersion | undefined {
  const m = /\bv(\d+)\.(\d+)[-.\w]*/.exec(text);
  if (!m) {
    return undefined;
  }
  return { major: Number(m[1]), minor: Number(m[2]), text: m[0] };
}

/**
 * The UI's stable release, off the `data-perfetto_version` attribute on its `<body>`. Stable is
 * the channel the extension loads, so it is the one compared against.
 */
export function parseUiVersion(html: string): PerfettoVersion | undefined {
  const attr = /data-perfetto_version\s*=\s*(['"])([\s\S]*?)\1/.exec(html);
  if (!attr) {
    return undefined;
  }
  try {
    const stable = (JSON.parse(attr[2]) as { stable?: string }).stable;
    return stable ? parseVersion(stable) : undefined;
  } catch {
    // Unknown beats guessed: a pinned build leaves this attribute a placeholder.
    return undefined;
  }
}

/**
 * Why `tool` is too old for `ui`, or undefined when it is close enough. Majors only, since that is
 * Perfetto's release train: a point release apart is not a skew. A newer binary is fine too, as
 * the UI only asks for what it knows.
 */
export function describeStaleTool(
  tool: PerfettoVersion,
  ui: PerfettoVersion
): string | undefined {
  const behind = ui.major - tool.major;
  if (behind < STALE_RELEASES) {
    return undefined;
  }
  return (
    `the trace_processor found is ${tool.text}, ${behind} Perfetto releases behind the current ` +
    `UI (${ui.text}), so the trace opens in that older UI to match it. Update the binary with: ` +
    UPDATE_HINT
  );
}
