/* Copyright (C) 2026 Intel Corporation
   SPDX-License-Identifier: MIT

   Clean-room implementation of the public Perfetto UI deep-linking protocol
   (https://perfetto.dev/docs/visualization/deep-linking-to-perfetto-ui):
     1. Repeatedly postMessage "PING" to the embedded UI until it replies "PONG".
     2. Then postMessage { perfetto: { buffer, title } } with the raw trace bytes.
   Trace bytes are fetched from the local webview resource and never leave the
   machine (Perfetto keeps postMessage'd traces in browser memory only). */
(function () {
  "use strict";

  var vscode = acquireVsCodeApi();
  var iframe = document.getElementById("perfetto");
  if (!iframe) {
    console.error("perfetto: missing #perfetto iframe; aborting init");
    return;
  }
  var PERFETTO_ORIGIN = new URL(iframe.src).origin;
  // Where a trace may be fetched from. Taken from this script's own URL, which
  // `asWebviewUri` produced
  var RESOURCE_ORIGIN = document.currentScript ? new URL(document.currentScript.src).origin : "";
  if (!RESOURCE_ORIGIN) {
    console.error("perfetto: cannot tell which origin serves traces; none will load");
  }
  // The same host minus its first label, which is the part `asWebviewUri` varies (see
  // isResourceUrl). Empty when there is no origin to take it from.
  var RESOURCE_HOST_SUFFIX = RESOURCE_ORIGIN
    ? new URL(RESOURCE_ORIGIN).hostname.replace(/^[^.]*/, "")
    : "";

  var pending = null; // { buffer: ArrayBuffer, title: string }
  var pingTimer = null;
  var pingDeadline = 0;
  var linkNote = null; // hover note for disabled metric/stall links, or null
  var injected = false; // whether the in-iframe interception script has loaded

  // Tell the injected script (in Perfetto's origin) the current link note, once it
  // has loaded. Sent on either order of arrival (note first, or injection first). An
  // empty string is forwarded too, so a note can be cleared when the folder stops
  // holding several runs.
  function forwardLinkNote() {
    if (!injected) {
      return;
    }
    try {
      iframe.contentWindow.postMessage({ vtuneLiteLinkNote: linkNote || "" }, PERFETTO_ORIGIN);
    } catch (e) {
      /* iframe not ready yet; a later trigger will retry */
    }
  }

  function post(msg) {
    vscode.postMessage(msg);
  }

  function stopPing() {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function startPing() {
    stopPing();
    pingDeadline = Date.now() + 20000;
    pingTimer = setInterval(function () {
      if (!pending) {
        stopPing();
        return;
      }
      if (Date.now() > pingDeadline) {
        stopPing();
        pending = null;
        post({ type: "error", text: "Perfetto did not respond (PING/PONG timeout)" });
        return;
      }
      try {
        iframe.contentWindow.postMessage("PING", PERFETTO_ORIGIN);
      } catch (e) {
        /* iframe not ready yet */
      }
    }, 50);
  }

  function onPong() {
    if (!pending) {
      return;
    }
    stopPing();
    var data = pending;
    pending = null;
    iframe.contentWindow.postMessage(
      { perfetto: { buffer: data.buffer, title: data.title } },
      PERFETTO_ORIGIN
    );
    post({ type: "loaded", title: data.title });
  }

  // A trace lives in the webview's own resource origin
  // Anything else means the message did not come from the panel, refuse to fetch it.
  function isResourceUrl(url) {
    if (!RESOURCE_ORIGIN) {
      return false;
    }
    try {
      // RESOURCE_ORIGIN is used in URL() only when 'url' is a relative url
      var u = new URL(url, RESOURCE_ORIGIN);
      if (u.origin === RESOURCE_ORIGIN) {
        return true;
      }
      // A trace on a Windows share arrives from `file+server.…` while this script is on
      // `file+.…`: asWebviewUri puts the file's authority in the host's first label. What
      // follows it is the webview resource host, which serves nothing else.
      return (
        RESOURCE_HOST_SUFFIX !== "" &&
        u.protocol === "https:" &&
        u.hostname.endsWith(RESOURCE_HOST_SUFFIX)
      );
    } catch (e) {
      return false;
    }
  }

  function loadTrace(src, title) {
    if (!isResourceUrl(src)) {
      post({ type: "error", text: "refused a trace from an unexpected URL" });
      return;
    }
    post({ type: "log", text: "fetching " + title });
    fetch(src)
      .then(function (resp) {
        if (!resp.ok) {
          throw new Error("fetch failed with status " + resp.status);
        }
        return resp.arrayBuffer();
      })
      .then(function (buffer) {
        pending = { buffer: buffer, title: title };
        startPing();
      })
      .catch(function (e) {
        post({ type: "error", text: String(e && e.message ? e.message : e) });
      });
  }

  window.addEventListener("message", function (evt) {
    if (evt.source === iframe.contentWindow) {
      // Every message on this channel comes from the script we inject into Perfetto's own
      // origin, so gate the whole branch on it: the frame can only be the iframe, but which
      // document is in it is not ours to assume.
      if (evt.origin !== PERFETTO_ORIGIN) {
        return;
      }
      if (evt.data === "PONG") {
        onPong();
        return;
      }
      // When link interception is enabled, Perfetto is served through a local
      // reverse-proxy that injects a script into its own origin; that script
      // posts intercepted link URLs up to us. Relay them to the extension host.
      var d = evt.data;
      if (d && typeof d === "object") {
        if (d.vtuneLitePerfettoInjected === true) {
          injected = true;
          forwardLinkNote();
          post({ type: "injected" });
          return;
        }
        if (typeof d.vtuneLitePerfettoLink === "string") {
          post({ type: "openLink", url: d.vtuneLitePerfettoLink });
          return;
        }
        // Perfetto's own settings, as it writes them. The extension keeps them and the
        // proxy seeds them back, since this origin's localStorage dies with the session.
        if (typeof d.vtuneLitePerfettoSettings === "string") {
          post({ type: "settings", json: d.vtuneLitePerfettoSettings });
          return;
        }
      }
      return;
    }
    var msg = evt.data;
    if (msg && msg.type === "openTrace") {
      loadTrace(msg.src, msg.title);
    } else if (msg && msg.type === "linkNote") {
      linkNote = msg.note || null;
      forwardLinkNote();
    }
  });

  post({ type: "ready" });
})();
