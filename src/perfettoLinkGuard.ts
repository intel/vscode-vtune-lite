/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Pure (no `vscode`) predicates and parsing for the per-kernel links vtune-lite writes into
 * a trace, so `perfettoPanel.ts` can tell them from the URLs it hands to the OS.
 */

/**
 * The port vtune-lite bakes into every kernel slice's per-kernel link (`MetricsLink` in
 * `chromelogger.h`). It named the `analyzeperfmetrics.py --http` server the link was written
 * for; nothing listens there now, and the extension answers the link from the run's CSV. It
 * is what recognizes a per-kernel link among the URLs a trace can carry.
 */
export const METRICS_LINK_PORT = 8000;

/**
 * True when `parsed` is a per-kernel link: a loopback host on {@link METRICS_LINK_PORT},
 * over http or https. vtune-lite wrote `http://` links until it moved to `https://`, and both
 * kinds of recording stay in use; the scheme carries no meaning here because nothing is
 * fetched. Such a link is answered in the editor from the run's own files; every
 * other URL is handed to the OS handler (vscode.env.openExternal), which prompts. The
 * intercepted URLs come from URL-valued slice args in an untrusted trace file, and nothing
 * is fetched from any of them, so this predicate decides only which ones the extension
 * interprets rather than passes on.
 *
 * `parsed` must be a `URL` (or an already-validated equivalent): the WHATWG URL
 * parser is what defeats `@`-userinfo spoofs like
 * `http://127.0.0.1@evil.com` — there `hostname` is `evil.com`, not the loopback
 * userinfo, so it is correctly rejected. `port` is the empty string for a URL
 * with no explicit port, so a metricsPort match is always explicit.
 */
export function isMetricsOrigin(parsed: { protocol: string; hostname: string; port: string }, metricsPort: number): boolean {
  // `URL.hostname` keeps the brackets on an IPv6 literal, so ::1 arrives as "[::1]".
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  const web = parsed.protocol === "http:" || parsed.protocol === "https:";
  return web && loopback && Number(parsed.port) === metricsPort;
}

/** Parse `rawUrl` and test {@link isMetricsOrigin}; false on an unparseable URL. */
export function isMetricsUrl(rawUrl: string, metricsPort: number): boolean {
  try {
    return isMetricsOrigin(new URL(rawUrl), metricsPort);
  } catch {
    return false;
  }
}

/** The parts of a per-kernel link the stall report and the drilldown need. vtune-lite writes
 * `https://localhost:8000/<host>/<device>/<pid>/<kernel id>/<instance>` into every kernel slice
 * (`http://` in older recordings).
 */
export interface MetricsLink {
  /** vtune-lite's GlobalInstanceId: one per kernel launch, the launch the perf drilldown shows. */
  instance: number;
  /** Device index, e.g. 0 for metrics_0.csv. */
  device: number;
  pid: number;
  kernelId: number;
}

/**
 * Parse a per-kernel link: a host segment, then exactly four numbers. Undefined when the URL
 * does not parse or has any other link format, including older link formats - no backward compatibility.
 */
export function parseMetricsLink(rawUrl: string): MetricsLink | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  if (segments.length !== 5) {
    return undefined;
  }
  const [, device, pid, kernelId, instance] = segments.map((s) => (/^\d+$/.test(s) ? Number(s) : undefined));
  if (device === undefined || pid === undefined || kernelId === undefined || instance === undefined) {
    return undefined;
  }
  return { instance, device, pid, kernelId };
}
