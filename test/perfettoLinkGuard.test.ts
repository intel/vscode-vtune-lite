/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Tests for the SSRF boundary (perfettoLinkGuard.isMetricsOrigin / isMetricsUrl).
// This is the single most security-critical predicate in the extension: it
// decides which URLs coming out of an untrusted trace file are fetched and opened
// in-editor. Table-driven across loopback vs external, http vs https, port
// match/mismatch, ::1/localhost, and @-userinfo spoofs.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { isMetricsUrl, parseMetricsLink } from "../src/perfettoLinkGuard";

const PORT = 8000;

const allowed: string[] = [
  "http://localhost:8000/kernel/34/5",
  "http://127.0.0.1:8000/kernel/34/5",
  "http://[::1]:8000/kernel/34/5",
  "http://localhost:8000/", // trailing slash
  // What current vtune-lite writes, transcribed from a real capture (host renamed).
  "https://localhost:8000/gpunode01/0/5573/10/13",
  "https://127.0.0.1:8000/kernel/34/5",
  "https://[::1]:8000/kernel/34/5",
];

const rejected: Array<[string, string]> = [
  ["http://localhost:9001/x", "wrong port"],
  ["https://localhost:9001/x", "https on the wrong port"],
  ["https://localhost/x", "https with no explicit port (443) != metricsPort"],
  ["https://evil.com:8000/x", "https to an external host"],
  ["https://127.0.0.1@evil.com:8000/x", "https userinfo spoof: real host is evil.com"],
  ["http://localhost/x", "no explicit port != metricsPort"],
  ["http://evil.com:8000/x", "external host"],
  ["http://127.0.0.1@evil.com:8000/x", "userinfo spoof: real host is evil.com"],
  ["http://localhost:8000.evil.com:8000/x", "host is a subdomain of evil, not loopback"],
  ["http://0.0.0.0:8000/x", "0.0.0.0 is not a loopback literal we accept"],
  ["ftp://localhost:8000/x", "non-http scheme"],
  ["file:///etc/passwd", "file scheme"],
  ["not a url", "unparseable"],
];

test("isMetricsUrl accepts the local metrics origin", () => {
  for (const url of allowed) {
    assert.equal(isMetricsUrl(url, PORT), true, `should allow ${url}`);
  }
});

test("isMetricsUrl rejects everything else (SSRF boundary)", () => {
  for (const [url, why] of rejected) {
    assert.equal(isMetricsUrl(url, PORT), false, `should reject ${url} (${why})`);
  }
});

test("isMetricsUrl follows the configured port", () => {
  assert.equal(isMetricsUrl("http://127.0.0.1:9100/x", 9100), true);
  assert.equal(isMetricsUrl("http://127.0.0.1:8000/x", 9100), false);
});

test("parseMetricsLink reads the id link: device, pid, kernel id and instance", () => {
  // `MetricsLink` in vtune-lite's chromelogger.h since it switched to ids. The host is not read.
  assert.deepEqual(parseMetricsLink("http://localhost:8000/host/0/7/3/9"), { instance: 9, device: 0, pid: 7, kernelId: 3 });
  assert.deepEqual(parseMetricsLink("https://localhost:8000/host/0/7/3/9"), { instance: 9, device: 0, pid: 7, kernelId: 3 });
  assert.deepEqual(parseMetricsLink("http://localhost:8000/host.example.com/1/41/120/124139"), {
    instance: 124139,
    device: 1,
    pid: 41,
    kernelId: 120
  });
  // A device vtune-lite did not know is written as UINT32_MAX, which no CSV is named after.
  assert.equal(parseMetricsLink("http://localhost:8000/host/4294967295/7/3/9")?.device, 4294967295);
  // Five segments that are not four ids after a host is neither shape, as is any other count.
  assert.equal(parseMetricsLink("http://localhost:8000/host/0/7/x/9"), undefined);
  assert.equal(parseMetricsLink("http://localhost:8000/host/0/7/3"), undefined);
  assert.equal(parseMetricsLink("http://localhost:8000/host/0/7/3/9/extra"), undefined);
});

test("parseMetricsLink does not read a link from before the ids", () => {
  // `/<EncodeURI(kname)>/<instance>[/<device>]`, as vtune-lite wrote it before the ids. A
  // name cannot address a kernel reliably, so the trace is to be recaptured, not guessed at.
  assert.equal(parseMetricsLink("http://localhost:8000/%22GEMM%22/4/1"), undefined);
  assert.equal(parseMetricsLink("http://localhost:8000/%22GEMM%5BSIMD32%20%7B4%3B%204%3B%201%7D%5D%22/1/0"), undefined);
  assert.equal(parseMetricsLink("http://localhost:8000/%22GEMM%22/4"), undefined);
  assert.equal(parseMetricsLink("http://localhost:8000/"), undefined);
  assert.equal(parseMetricsLink("not a url"), undefined);
});
