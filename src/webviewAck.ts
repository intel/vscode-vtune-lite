/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The webviews' "I handled that" acknowledgement, and nothing else.
//
// Every webview script drops a host message unless it came from its own origin (the Coverity
// UNCHECKED_ORIGIN guard). A guard that is wrong shows up as a view that stays blank, and nothing
// on the host side notices: `postMessage` resolves true either way. So after handling a message
// the script posts `{type:"rendered", of:<the host message's type>}` back, the panel reports it
// here, and the integration suite waits for it (test/integration/webviewDelivery.test.ts).
//
// Pure and `vscode`-free on purpose (ARCHITECTURE section 5): an `Event` from `vscode` would make
// this untestable, and a plain listener set is all the one consumer needs. The listeners hold no
// state worth cleaning: the extension's test API is the only subscriber and a production host has none.

/** The five views whose script checks the origin of what the host posts. */
export type WebviewKind = "running" | "info" | "launcher" | "perfDrilldown" | "asmView";

export type RenderedListener = (kind: WebviewKind, of: string) => void;

const listeners = new Set<RenderedListener>();

/**
 * A panel got a `rendered` message from its webview. `of` comes off the wire, so it is checked
 * rather than trusted: anything but a short string is dropped.
 */
export function noteRendered(kind: WebviewKind, of: unknown): void {
  if (typeof of !== "string" || of.length === 0 || of.length > 64) {
    return;
  }
  for (const listener of [...listeners]) {
    listener(kind, of);
  }
}

/** Subscribe to every acknowledgement. Returns the unsubscribe. */
export function onRendered(listener: RenderedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
