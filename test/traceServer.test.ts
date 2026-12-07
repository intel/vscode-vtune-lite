/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import { TraceServer, findFreePort, waitForHttpStatus, waitForPort } from "../src/traceServer";

// Each test waits on a port that may never open, so each carries its own timeout: node's runner
// has no default one, and a regression in the waits would hang the suite instead of failing it.
const TIMEOUT = { timeout: 20000 };

test("start gives up on a binary that cannot be spawned, rather than waiting on the port", TIMEOUT, async () => {
  // The trap in an open-ended wait: `spawn` reports ENOENT asynchronously, past the catch, and a
  // failed spawn never emits `exit`, only `error` and `close`. Miss those and this polls forever.
  const port = await findFreePort();
  const server = new TraceServer();
  const started = Date.now();
  const ok = await server.start(
    "vtune_lite_no_such_binary",
    port,
    "/nonexistent/trace.json",
    () => undefined,
    undefined,
    () => false
  );
  assert.equal(ok, false);
  assert.ok(Date.now() - started < 5000, "should fail on the spawn error, not poll on");
});

test("waitForPort keeps polling past a refused connection until the port opens", TIMEOUT, async () => {
  // trace_processor parses the whole trace before it binds, with no deadline on that, so a long
  // stretch of refused connections must not end the poll.
  const port = await findFreePort();
  let server: http.Server | undefined;
  let listenFailed = "";
  setTimeout(() => {
    server = http.createServer(() => undefined);
    // Without this a lost bind (the port taken since findFreePort released it) would surface as
    // an unhandled `error` event killing the whole run, not as this test failing.
    server.on("error", (err) => (listenFailed = err.message));
    server.listen(port, "127.0.0.1");
  }, 800);
  try {
    assert.equal(await waitForPort(port, () => listenFailed !== ""), true, listenFailed);
  } finally {
    server?.close();
  }
});

test("waitForPort returns false as soon as giveUp says to stop", TIMEOUT, async () => {
  // The only way out of that wait: the child died, or the user cancelled.
  const port = await findFreePort();
  let done = false;
  setTimeout(() => (done = true), 300);
  const started = Date.now();
  assert.equal(await waitForPort(port, () => done), false);
  assert.ok(Date.now() - started < 5000, "should return on the predicate, not hang");
});

test("waitForHttpStatus resolves true once the server answers POST /status", async () => {
  const port = await findFreePort();
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  try {
    const ok = await waitForHttpStatus(port, 5000);
    assert.equal(ok, true);
  } finally {
    server.close();
  }
});

test("waitForHttpStatus resolves false on timeout when nothing is listening", async () => {
  const port = await findFreePort();
  const ok = await waitForHttpStatus(port, 500);
  assert.equal(ok, false);
});

test("waitForHttpStatus retries past an initial refused connection (the race this guards against)", async () => {
  // Reproduces the real bug: trace_processor accepts a bare TCP connection
  // before its HTTP layer is actually up, so a probe that fires immediately
  // after the TCP check would get ECONNREFUSED. waitForHttpStatus must keep
  // retrying rather than giving up on the first failure.
  const port = await findFreePort();
  let server: http.Server | undefined;
  const delayMs = 300;
  setTimeout(() => {
    server = http.createServer((req, res) => {
      res.writeHead(200);
      res.end();
    });
    server.listen(port, "127.0.0.1");
  }, delayMs);
  try {
    const ok = await waitForHttpStatus(port, 5000);
    assert.equal(ok, true);
  } finally {
    server?.close();
  }
});
