/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The acknowledgement registry the integration suite listens on (src/webviewAck.ts).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { noteRendered, onRendered } from "../src/webviewAck";

test("a listener hears the view and the message it acknowledged, until it unsubscribes", () => {
  const heard: string[] = [];
  const stop = onRendered((kind, of) => heard.push(`${kind}:${of}`));
  noteRendered("info", "devices");
  noteRendered("asmView", "listing");
  stop();
  noteRendered("running", "state");
  assert.deepEqual(heard, ["info:devices", "asmView:listing"]);
});

test("what the webview sends is checked: only a short, non-empty string counts", () => {
  const heard: string[] = [];
  const stop = onRendered((kind, of) => heard.push(`${kind}:${of}`));
  noteRendered("launcher", undefined);
  noteRendered("launcher", 7);
  noteRendered("launcher", {});
  noteRendered("launcher", "");
  noteRendered("launcher", "x".repeat(65));
  noteRendered("launcher", "schema");
  stop();
  assert.deepEqual(heard, ["launcher:schema"]);
});

test("a listener that unsubscribes while being called does not skip the next one", () => {
  const heard: string[] = [];
  const stopFirst = onRendered(() => {
    heard.push("first");
    stopFirst();
  });
  const stopSecond = onRendered(() => heard.push("second"));
  noteRendered("running", "state");
  stopSecond();
  assert.deepEqual(heard, ["first", "second"]);
});
