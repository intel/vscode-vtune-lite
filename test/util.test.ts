/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The pure helpers in util.ts: Perfetto URL/fragment manipulation, attribute escaping, and
// the configuration flattening the log's banner prints.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  ALL_SETTINGS_QUERY,
  appendFragmentParam,
  describeConfig,
  detach,
  escapeAttr,
  perfettoOrigin,
  settingQuery,
  withEmbeddedMode
} from "../src/util";

test("escapeAttr escapes the HTML attribute metacharacters", () => {
  assert.equal(escapeAttr(`a"b&c<d>`), "a&quot;b&amp;c&lt;d&gt;");
  assert.equal(escapeAttr("plain"), "plain");
});

test("perfettoOrigin returns scheme+host, or the public default on garbage", () => {
  assert.equal(perfettoOrigin("https://ui.perfetto.dev/#!/"), "https://ui.perfetto.dev");
  assert.equal(perfettoOrigin("http://127.0.0.1:1234/#!/"), "http://127.0.0.1:1234");
  assert.equal(perfettoOrigin("not a url"), "https://ui.perfetto.dev");
});

test("withEmbeddedMode adds mode=embedded into the fragment, once, only when enabled", () => {
  assert.equal(withEmbeddedMode("https://x/#!/", false), "https://x/#!/");
  assert.equal(withEmbeddedMode("https://x/#!/", true), "https://x/#!/?mode=embedded");
  // Existing fragment query -> appended with &.
  assert.equal(withEmbeddedMode("https://x/#!/?a=b", true), "https://x/#!/?a=b&mode=embedded");
  // No hash at all -> falls back to a plain query.
  assert.equal(withEmbeddedMode("https://x/", true), "https://x/?mode=embedded");
  // Idempotent: never doubles the flag.
  assert.equal(withEmbeddedMode("https://x/#!/?mode=embedded", true), "https://x/#!/?mode=embedded");
});

test("appendFragmentParam puts the param in the hash-router fragment", () => {
  assert.equal(appendFragmentParam("https://x/#!/", "rpc_port", "1234"), "https://x/#!/?rpc_port=1234");
  assert.equal(appendFragmentParam("https://x/#!/?a=b", "rpc_port", "1234"), "https://x/#!/?a=b&rpc_port=1234");
  // No hash -> a fragment is created.
  assert.equal(appendFragmentParam("https://x/", "rpc_port", "1234"), "https://x/#!/?rpc_port=1234");
  // Value is URL-encoded.
  assert.equal(appendFragmentParam("https://x/#!/", "k", "a b"), "https://x/#!/?k=a%20b");
});

test("describeConfig flattens a configuration into sorted dotted lines", () => {
  // Shaped like vscode.WorkspaceConfiguration: a dotted section nests as an object, and the
  // four methods sit alongside the settings.
  const config = {
    path: "vtune-lite",
    defaultResultDir: "",
    log: { level: "info", captureConsole: true },
    perfetto: { embedded: true },
    get: () => undefined,
    has: () => false,
    inspect: () => undefined,
    update: () => Promise.resolve()
  };
  assert.deepEqual(describeConfig(config), [
    "defaultResultDir = \"\"",
    "log.captureConsole = true",
    "log.level = \"info\"",
    "path = \"vtune-lite\"",
    "perfetto.embedded = true"
  ]);
});

test("describeConfig quotes strings, so an empty value is visible", () => {
  assert.deepEqual(describeConfig({ a: "", b: " ", c: null, d: ["x"] }), [
    "a = \"\"",
    "b = \" \"",
    "c = null",
    "d = [\"x\"]"
  ]);
});

test("settingQuery unwraps every shape a caller passes", () => {
  assert.equal(settingQuery("vtuneLite.path"), "vtuneLite.path");
  assert.equal(settingQuery(["vtuneLite.path"]), "vtuneLite.path");
  assert.equal(settingQuery("[\"vtuneLite.path\"]"), "vtuneLite.path");
  assert.equal(settingQuery("%5B%22vtuneLite.path%22%5D"), "vtuneLite.path");
  assert.equal(settingQuery("\"vtuneLite.docker\""), "vtuneLite.docker");
});

test("settingQuery falls back to every setting of the extension", () => {
  assert.equal(settingQuery(undefined), ALL_SETTINGS_QUERY);
  assert.equal(settingQuery(42), ALL_SETTINGS_QUERY);
  assert.equal(settingQuery(""), ALL_SETTINGS_QUERY);
  assert.equal(settingQuery("[not json"), ALL_SETTINGS_QUERY);
  assert.equal(settingQuery("%"), ALL_SETTINGS_QUERY);
});

test("the fallback filter is this extension's own id", () => {
  // The extension's own id, so the filter keeps up with any setting the manifest adds.
  const manifest = JSON.parse(
    require("node:fs").readFileSync(require("node:path").resolve(__dirname, "..", "..", "package.json"), "utf8")
  );
  assert.equal(ALL_SETTINGS_QUERY, `@ext:${manifest.publisher}.${manifest.name}`);
});

test("detach starts nothing twice and tolerates an absent promise", () => {
  detach(undefined);
  let thens = 0;
  detach({ then: () => { thens++; return Promise.resolve(); } } as PromiseLike<unknown>);
  assert.equal(thens, 1);
});

test("detach swallows a rejection instead of leaving it unhandled", async () => {
  const seen: unknown[] = [];
  const onUnhandled = (e: unknown): void => { seen.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    detach(Promise.reject(new Error("nobody is waiting")));
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(seen, []);
});

test("detach reports a rejection to the logger it was given", async () => {
  const logged: string[] = [];
  detach(Promise.reject(new Error("the CSV could not be read")), { error: (m) => logged.push(m) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /the CSV could not be read/);
});

test("detach logs nothing when the work succeeds", async () => {
  const logged: string[] = [];
  detach(Promise.resolve("done"), { error: (m) => logged.push(m) });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(logged, []);
});
