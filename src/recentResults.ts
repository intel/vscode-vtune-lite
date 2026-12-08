/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The most-recently-opened result folders, which the welcome view lists so one can be
 * reopened without finding its path on disk again.
 *
 * The list is kept in `context.globalState` by `welcomeView.ts`, so it survives a window
 * reload (the opened runs themselves do not: the Results view starts empty every session).
 * It holds paths, not content, so an entry says nothing about what is on disk now: the
 * folder may have been deleted, which is what {@link RecentResult.name} is the fallback
 * label for.
 *
 * No `vscode` import (like `runDiscovery.ts`), so the list arithmetic is unit-testable
 * with plain Node.
 */

import * as path from "path";

/** One remembered result folder. */
export interface RecentResult {
  /** The opened folder, which is also the id the Results view keys its run by. */
  dir: string;
  /** Its display name when it was opened; the label left once the folder is gone. */
  name?: string;
  /** When it was last opened, in ms since the epoch. */
  openedAt: number;
}

/** How many entries are kept; the rest fall off the end. */
export const RECENT_LIMIT = 12;

/**
 * The largest magnitude a `Date` accepts. A stored timestamp beyond it is not a time at all,
 * and rendering one throws (`toISOString`) or prints a year like -271821, so it is dropped with
 * the rest of the unusable entries rather than being carried into the page.
 */
const MAX_TIME = 8.64e15;

/**
 * The stored list, validated. Anything unrecognized is dropped rather than thrown on:
 * this is a convenience list, so a globalState written by another version of the
 * extension must not keep the welcome view from rendering.
 */
export function parseRecentResults(raw: unknown): RecentResult[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const list: RecentResult[] = [];
  for (const item of raw) {
    const entry = item as Partial<RecentResult> | null;
    if (!entry || typeof entry.dir !== "string" || entry.dir.length === 0) {
      continue;
    }
    if (typeof entry.openedAt !== "number" || !Number.isFinite(entry.openedAt)) {
      continue;
    }
    if (Math.abs(entry.openedAt) > MAX_TIME) {
      continue;
    }
    if (seen.has(entry.dir)) {
      continue;
    }
    seen.add(entry.dir);
    list.push({
      dir: entry.dir,
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : undefined,
      openedAt: entry.openedAt
    });
  }
  return newestFirst(list);
}

/**
 * `list` with `dir` recorded as opened at `openedAt`. One entry per folder, so reopening
 * a remembered result moves it back to the top rather than doubling it.
 */
export function touchRecentResult(
  list: readonly RecentResult[],
  dir: string,
  name: string | undefined,
  openedAt: number
): RecentResult[] {
  return newestFirst([{ dir, name, openedAt }, ...list.filter((e) => e.dir !== dir)]);
}

/**
 * Where the "Open Result" folder picker starts: the parent of the newest remembered result
 * that is an absolute path on this host and whose parent is still on disk, so the next
 * result is usually a sibling of the last one.
 * Without one, the first of `fallbacks` that exists (the workspace folder, then home).
 *
 * Without a start folder VS Code opens the dialog wherever it last was, which can be a
 * path left over from an earlier install of the extension. `exists` is a
 * parameter so this stays pure.
 */
export function openDialogStart(
  list: readonly RecentResult[],
  fallbacks: readonly (string | undefined)[],
  exists: (dir: string) => boolean
): string | undefined {
  for (const entry of newestFirst([...list])) {
    // globalState is shared by every window, so a Remote-SSH Linux window can read an entry
    // a Windows window recorded. `path.dirname("C:\\results\\run")` is "." here, which
    // always exists and would start the picker in the extension host's working folder.
    if (!path.isAbsolute(entry.dir)) {
      continue;
    }
    const parent = path.dirname(entry.dir);
    if (exists(parent)) {
      return parent;
    }
  }
  return fallbacks.find((dir): dir is string => typeof dir === "string" && dir.length > 0 && exists(dir));
}

/** `list` without `dir`. */
export function forgetRecentResult(list: readonly RecentResult[], dir: string): RecentResult[] {
  return list.filter((e) => e.dir !== dir);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How long ago `openedAt` was, as the list shows it: coarse while it is recent enough to
 * remember, then the plain date. `now` is a parameter so this stays pure and testable.
 */
export function describeAge(openedAt: number, now: number): string {
  const ms = now - openedAt;
  if (ms < MINUTE) {
    // Also covers a timestamp from the future: another window's clock, or this one's,
    // moved back between the two.
    return "just now";
  }
  if (ms < HOUR) {
    return `${Math.floor(ms / MINUTE)} min ago`;
  }
  if (ms < DAY) {
    return plural(Math.floor(ms / HOUR), "hour") + " ago";
  }
  if (ms < 2 * DAY) {
    return "yesterday";
  }
  if (ms < 7 * DAY) {
    return `${Math.floor(ms / DAY)} days ago`;
  }
  // ISO rather than a locale format: the folders these name are timestamps too.
  return new Date(openedAt).toISOString().slice(0, 10);
}

/** Newest first, capped at {@link RECENT_LIMIT}. */
function newestFirst(list: RecentResult[]): RecentResult[] {
  return [...list].sort((a, b) => b.openedAt - a.openedAt).slice(0, RECENT_LIMIT);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
