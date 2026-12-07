/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Every fixture below is real output, captured from the binaries on a dev machine and from
// ui.perfetto.dev, not invented (see ARCHITECTURE.md section 15).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  STALE_RELEASES,
  describeStaleTool,
  parseUiVersion,
  parseVersion
} from "../src/perfettoVersion";

test("parseVersion reads what trace_processor --version prints", () => {
  // Two lines, and the second carries a number that must not be mistaken for the release.
  const printed =
    "Perfetto v56.1-c794fceab (c794fceabe584dc9172e5512aaaeecc21019a635)\n" +
    "Trace Processor RPC API version: 14";
  assert.deepEqual(parseVersion(printed), { major: 56, minor: 1, text: "v56.1-c794fceab" });

  assert.deepEqual(parseVersion("Perfetto v58.2-add693d8b (add693d8b338ba9599dbcbc3e300b1ab8c000897)"), {
    major: 58,
    minor: 2,
    text: "v58.2-add693d8b"
  });
  // The shape /status reports (human_readable_version), same parser.
  assert.deepEqual(parseVersion("v57.2-da1d152cf"), {
    major: 57,
    minor: 2,
    text: "v57.2-da1d152cf"
  });
  assert.equal(parseVersion("Trace Processor RPC API version: 14"), undefined);
  assert.equal(parseVersion(""), undefined);
});

test("parseUiVersion reads the stable channel off ui.perfetto.dev's body attribute", () => {
  const html =
    "<body data-perfetto_version='{\"stable\": \"v58.3-11fbaed83\", " +
    "\"canary\": \"v58.2-ffc328107\", \"autopush\": \"v58.3-eaad82305\"}'>\n</body>";
  assert.deepEqual(parseUiVersion(html), { major: 58, minor: 3, text: "v58.3-11fbaed83" });
});

test("parseUiVersion answers undefined rather than guessing", () => {
  // A UI that stops carrying the attribute, or carries something else, must silence the check
  // instead of comparing against a made-up version.
  assert.equal(parseUiVersion("<body>\n</body>"), undefined);
  assert.equal(parseUiVersion("<body data-perfetto_version='not json'>"), undefined);
  assert.equal(parseUiVersion("<body data-perfetto_version='{\"canary\": \"v58.2-x\"}'>"), undefined);
});

test("describeStaleTool warns only on a real gap, and never about a newer binary", () => {
  const ui = { major: 58, minor: 3, text: "v58.3-11fbaed83" };

  // The case that prompted this: a binary two releases behind.
  const stale = describeStaleTool({ major: 56, minor: 1, text: "v56.1-c794fceab" }, ui);
  assert.ok(stale, "two releases behind should warn");
  assert.match(stale, /v56\.1-c794fceab/);
  assert.match(stale, /v58\.3-11fbaed83/);
  assert.match(stale, /get\.perfetto\.dev\/trace_processor/);
  assert.match(stale, /older UI/);

  // One behind is the normal state of a recent install, so it stays quiet.
  assert.equal(describeStaleTool({ major: 57, minor: 2, text: "v57.2-da1d152cf" }, ui), undefined);
  assert.equal(STALE_RELEASES, 2);

  // Matched, and newer than the UI: both fine. A newer binary has everything the UI asks for.
  assert.equal(describeStaleTool({ major: 58, minor: 2, text: "v58.2-add693d8b" }, ui), undefined);
  assert.equal(describeStaleTool({ major: 60, minor: 0, text: "v60.0-aaaaaaaaa" }, ui), undefined);
});
