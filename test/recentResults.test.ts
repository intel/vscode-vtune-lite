/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Tests for the recent-results list the welcome view shows: what survives being read back
// out of globalState, the one-entry-per-folder ordering, and how an age reads.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  RECENT_LIMIT,
  RecentResult,
  describeAge,
  forgetRecentResult,
  openDialogStart,
  parseRecentResults,
  touchRecentResult
} from "../src/recentResults";

const T0 = Date.UTC(2026, 8, 2, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function entry(dir: string, openedAt: number, name?: string): RecentResult {
  return { dir, openedAt, name };
}

test("parseRecentResults: reads a stored list newest first", () => {
  const list = parseRecentResults([entry("/a", T0 - HOUR), entry("/b", T0, "baseline")]);
  assert.deepEqual(
    list.map((e) => e.dir),
    ["/b", "/a"]
  );
  assert.equal(list[0].name, "baseline");
});

test("parseRecentResults: drops anything it cannot use, rather than throwing", () => {
  assert.deepEqual(parseRecentResults(undefined), []);
  assert.deepEqual(parseRecentResults("not a list"), []);
  assert.deepEqual(parseRecentResults([null, 7, {}, { dir: "" }, { dir: "/a" }]), []);
  // A non-finite timestamp cannot be ordered or described.
  assert.deepEqual(parseRecentResults([{ dir: "/a", openedAt: Number.NaN }]), []);
  // Nor can one outside the range a Date accepts: describing it throws or prints year -271821.
  assert.deepEqual(parseRecentResults([{ dir: "/a", openedAt: -1e20 }]), []);
  assert.deepEqual(parseRecentResults([{ dir: "/a", openedAt: 1e20 }]), []);
  // A name of the wrong type is dropped, but the entry survives: it is only a label.
  const list = parseRecentResults([{ dir: "/a", openedAt: T0, name: 42 }]);
  assert.deepEqual(list, [{ dir: "/a", openedAt: T0, name: undefined }]);
});

test("parseRecentResults: keeps one entry per folder", () => {
  const list = parseRecentResults([entry("/a", T0), entry("/a", T0 - DAY)]);
  assert.deepEqual(list, [entry("/a", T0)]);
});

test("touchRecentResult: reopening moves a folder to the top instead of doubling it", () => {
  let list = touchRecentResult([], "/a", undefined, T0 - HOUR);
  list = touchRecentResult(list, "/b", undefined, T0 - MINUTE);
  list = touchRecentResult(list, "/a", "baseline", T0);
  assert.deepEqual(
    list.map((e) => e.dir),
    ["/a", "/b"]
  );
  assert.equal(list[0].name, "baseline");
});

test("touchRecentResult: the list is capped, oldest first off the end", () => {
  let list: RecentResult[] = [];
  for (let i = 0; i <= RECENT_LIMIT; i++) {
    list = touchRecentResult(list, `/dir${i}`, undefined, T0 + i * MINUTE);
  }
  assert.equal(list.length, RECENT_LIMIT);
  assert.equal(list[0].dir, `/dir${RECENT_LIMIT}`);
  assert.ok(!list.some((e) => e.dir === "/dir0"));
});

test("forgetRecentResult: removes just that folder", () => {
  const list = [entry("/a", T0), entry("/b", T0 - HOUR)];
  assert.deepEqual(forgetRecentResult(list, "/a"), [entry("/b", T0 - HOUR)]);
  assert.deepEqual(forgetRecentResult(list, "/missing"), list);
});

test("describeAge: coarse while recent, then the date", () => {
  assert.equal(describeAge(T0, T0), "just now");
  // A timestamp from the future (another window's clock) still reads sanely.
  assert.equal(describeAge(T0 + HOUR, T0), "just now");
  assert.equal(describeAge(T0 - 5 * MINUTE, T0), "5 min ago");
  assert.equal(describeAge(T0 - HOUR, T0), "1 hour ago");
  assert.equal(describeAge(T0 - 3 * HOUR, T0), "3 hours ago");
  assert.equal(describeAge(T0 - 30 * HOUR, T0), "yesterday");
  assert.equal(describeAge(T0 - 3 * DAY, T0), "3 days ago");
  assert.equal(describeAge(Date.UTC(2026, 7, 1, 9, 30), T0), "2026-08-01");
});

test("openDialogStart: the parent of the newest result whose parent still exists", () => {
  const list = [entry("/old/run", T0 - DAY), entry("/gone/run", T0), entry("/mid/run", T0 - HOUR)];
  const onDisk = new Set(["/old", "/mid", "/ws", "/home"]);
  const exists = (dir: string): boolean => onDisk.has(dir);
  // Newest is /gone/run, whose parent is missing, so the next newest wins.
  assert.equal(openDialogStart(list, ["/ws", "/home"], exists), "/mid");
});

test("openDialogStart: with no usable recent entry, the first existing fallback", () => {
  const exists = (dir: string): boolean => dir === "/home";
  assert.equal(openDialogStart([], ["/ws", "/home"], () => true), "/ws");
  assert.equal(openDialogStart([entry("/gone/run", T0)], [undefined, "", "/ws", "/home"], exists), "/home");
  assert.equal(openDialogStart([], [undefined], exists), undefined);
});

test("openDialogStart: skips an entry that is not an absolute path on this host", () => {
  // Stands in for a Windows path read in a Linux window: dirname gives ".", which exists.
  const list = [entry("results/run", T0)];
  assert.equal(openDialogStart(list, ["/ws"], () => true), "/ws");
});
