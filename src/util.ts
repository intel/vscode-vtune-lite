/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { randomBytes } from "crypto";

/** A random nonce suitable for a Content-Security-Policy script/style allowance. */
export function getNonce(): string {
  return randomBytes(16).toString("hex");
}

/** Escape a string for safe interpolation into HTML text. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape a string for safe interpolation into a double-quoted HTML attribute. */
export function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The origin (scheme + host) of a Perfetto UI URL, for CSP and postMessage. */
export function perfettoOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "https://ui.perfetto.dev";
  }
}

/**
 * Ensure `mode=embedded` is present in a Perfetto UI URL when embedded mode is
 * requested. Perfetto reads its parameters from the URL fragment (after `#!/`),
 * so the flag is appended to the fragment's query string.
 */
export function withEmbeddedMode(url: string, embedded: boolean): string {
  if (!embedded) {
    return url;
  }
  const hashIdx = url.indexOf("#");
  if (hashIdx < 0) {
    return url + (url.includes("?") ? "&" : "?") + "mode=embedded";
  }
  const base = url.slice(0, hashIdx);
  let frag = url.slice(hashIdx + 1);
  if (/(^|[?&])mode=embedded(&|$)/.test(frag)) {
    return url;
  }
  frag += frag.includes("?") ? "&mode=embedded" : "?mode=embedded";
  return base + "#" + frag;
}

/**
 * Append a query parameter to a Perfetto URL's hash-router fragment. Perfetto
 * routes as `<base>#!/?k=v`, so params such as `rpc_port` must live in the
 * fragment, not the main query string.
 */
export function appendFragmentParam(url: string, key: string, value: string): string {
  const param = `${key}=${encodeURIComponent(value)}`;
  const hashIdx = url.indexOf("#");
  if (hashIdx < 0) {
    return `${url}#!/?${param}`;
  }
  const base = url.slice(0, hashIdx);
  let frag = url.slice(hashIdx);
  frag += frag.includes("?") ? `&${param}` : `?${param}`;
  return base + frag;
}

/**
 * A `vscode.WorkspaceConfiguration` flattened to `dotted.key = value` lines, sorted, for the
 * log's session banner. Enumerated rather than listed by hand, so a setting added to
 * `package.json` appears here without anyone remembering to add it.
 *
 * `WorkspaceConfiguration` exposes each setting as an own property, nesting a dotted section
 * (`perfetto.embedded`) as an object, and carries its four methods alongside them: those are skipped,
 * along with anything else callable. Values are JSON-quoted, so an empty string is
 * distinguishable from a space.
 */
export function describeConfig(config: object, prefix = ""): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === "function") {
      continue;
    }
    const name = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      lines.push(...describeConfig(value, name));
    } else {
      lines.push(`${name} = ${JSON.stringify(value)}`);
    }
  }
  return lines.sort();
}

/**
 * The Settings-editor filter for every setting this extension contributes, whatever its key.
 */
export const ALL_SETTINGS_QUERY = "@ext:intel-corporation.vtune-lite";

/**
 * The Settings-editor query for `vtuneLite.openSetting`'s argument. Callers disagree on its
 * shape: the welcome page and tree pass a bare id, but a walkthrough `command:` link can hand
 * over its query still as JSON text (`["vtuneLite.path"]`, possibly percent-encoded), which the
 * Settings search then matches literally and reports "No Settings Found". Unwrap every shape
 * down to one setting id, and fall back to every setting of the extension rather than an empty
 * or nonsense search.
 */
export function settingQuery(arg: unknown, depth = 0): string {
  if (depth > 3) {
    return ALL_SETTINGS_QUERY;
  }
  if (Array.isArray(arg)) {
    return settingQuery(arg[0], depth + 1);
  }
  if (typeof arg !== "string") {
    return ALL_SETTINGS_QUERY;
  }
  let s = arg.trim();
  if (/%[0-9a-f]{2}/i.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch {
      // A lone "%" in a real query is not an encoding; keep the text as it is.
    }
  }
  if (s.startsWith("[") || s.startsWith("\"")) {
    try {
      return settingQuery(JSON.parse(s), depth + 1);
    } catch {
      // Not JSON after all; fall through to the plain-text check.
    }
  }
  return /^[\w.-]+$/.test(s) ? s : ALL_SETTINGS_QUERY;
}

/** The one method of a log channel that {@link detach} needs, so util.ts stays free of `vscode`. */
export interface ErrorLog {
  error(message: string): void;
}

/**
 * Start a promise or thenable and deliberately not wait for it, for the calls whose result
 * nobody here needs: a webview post, a notification that resolves only once dismissed, a
 * state write. It replaces `void promise;`, which Coverity reports as NO_EFFECT.
 *
 * A rejection is caught so it cannot become an unhandled one, and it goes to `log` when the
 * caller has a channel to give: the caller is past the point where it could act on a failure,
 * but someone reading the output should still find out that, say, a stall report did not open.
 * Without a `log` the rejection is dropped, so pass one wherever a channel is in reach.
 */
export function detach(work: PromiseLike<unknown> | undefined, log?: ErrorLog): void {
  work?.then(undefined, (err: unknown) => log?.error(`[detach] a background call failed: ${String(err)}`));
}
