/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as http from "http";
import * as https from "https";
import * as tls from "tls";
import * as net from "net";

/**
 * A local reverse-proxy for the public Perfetto UI, used to intercept links
 * that are followed *inside* Perfetto's own UI.
 *
 * Why it is needed: Perfetto renders a URL-valued slice arg (our per-kernel
 * `metrics` link) as an `<a target="_blank">`, and following it is a new-tab
 * navigation from a cross-origin `ui.perfetto.dev` iframe — which the VS Code
 * webview sandbox blocks, and which we cannot observe or rewrite because the
 * iframe is a different origin (browser same-origin policy).
 *
 * The fix: serve Perfetto from a local origin instead. This proxy forwards every
 * request to the real `ui.perfetto.dev` verbatim — so it is still the genuine,
 * public Perfetto build (only the HTML document is rewritten) — and injects one
 * small script into the root HTML. Because that script is served from the proxy
 * origin, it runs *as part of Perfetto* and may override `window.open` / observe
 * anchor clicks, posting the intercepted URL out to the embedding webview.
 *
 * This is inherently more fragile than loading Perfetto directly (it depends on
 * how Perfetto bootstraps) and disables Perfetto's asset cache, so it re-fetches
 * the bundle each session. Perfetto is nonetheless always served through this
 * proxy so that in-UI links (e.g. a kernel's `metrics` drilldown link) can be
 * caught; on proxy-start failure the panel falls back to loading Perfetto directly.
 */
export class PerfettoProxy {
  private server: http.Server | undefined;
  private starting: Promise<number> | undefined;
  private readonly upstreamHost: string;

  /**
   * @param upstreamUrl the public Perfetto URL to proxy (its origin is used as
   *   the upstream host; path/fragment are ignored).
   * @param savedSettings reads Perfetto's own settings blob to seed. Called per document, so a
   *   change made in one tab reaches the next one (see {@link settingsSeedScript}).
   * @param embedded reads the live `perfetto.embedded` setting, also per document, so toggling it
   *   reaches the next tab without a window reload (see {@link embeddedFlagScript}).
   */
  constructor(
    upstreamUrl: string,
    private readonly savedSettings?: () => string | undefined,
    private readonly embedded?: () => boolean
  ) {
    this.upstreamHost = safeHost(upstreamUrl);
  }

  /** Start the proxy on a free loopback port (idempotent). Returns the port. */
  start(log: (m: string) => void): Promise<number> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === "object") {
        return Promise.resolve(addr.port);
      }
    }
    // Guard against a concurrent start: `this.server` is only set in the async
    // `listen` callback, so two traces opened in quick succession could each bind
    // a second http.Server and leak one. Reuse the in-flight promise instead.
    if (this.starting) {
      return this.starting;
    }
    this.starting = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handle(req, res, log));
      srv.on("error", reject);
      // Port 0 lets the OS pick a free port; bind to loopback only.
      srv.listen(0, "127.0.0.1", () => {
        this.server = srv;
        const addr = srv.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        log(`[proxy] serving ${this.upstreamHost} on 127.0.0.1:${port}`);
        resolve(port);
      });
    });
    this.starting.finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = undefined;
    }
    this.starting = undefined;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, log: (m: string) => void): void {
    const rawPath = req.url || "/";
    const pathname = rawPath.split("#")[0].split("?")[0];

    // Neutralize Perfetto's service worker: otherwise it could serve cached,
    // un-injected HTML and our script would never run.
    if (pathname === "/service_worker.js" || pathname.endsWith("/service_worker.js")) {
      res.writeHead(200, { "content-type": "application/javascript", "cache-control": "no-store" });
      res.end("/* neutralized by VTune Lite: Perfetto service worker disabled for link interception */\n");
      return;
    }

    const isRoot = isUiDocumentPath(pathname);
    // A document is fetched from its own directory, so a pinned build gets its own, not the root.
    const docPath = pathname.replace(/index\.html$/, "");
    const headers: http.OutgoingHttpHeaders = {
      host: this.upstreamHost,
      "user-agent": req.headers["user-agent"] || "vtune-lite-perfetto-proxy",
      accept: req.headers["accept"] || "*/*"
    };
    // The root document must be rewritten, so ask for it un-compressed; other
    // assets are streamed through with whatever encoding the client accepts.
    if (isRoot) {
      headers["accept-encoding"] = "identity";
    } else if (req.headers["accept-encoding"]) {
      headers["accept-encoding"] = req.headers["accept-encoding"] as string;
    }

    const onError = (err: Error): void => {
      log(`[proxy] upstream error: ${String(err)}`);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end(`VTune Lite Perfetto proxy upstream error: ${String(err)}`);
    };

    upstreamGet(this.upstreamHost, isRoot ? docPath : rawPath, headers, (up) => {
      const out = sanitizeHeaders(up.headers);
      if (!isRoot) {
        // Transparent pass-through for the JS bundle, WASM, fonts, CSS, etc.
        res.writeHead(up.statusCode || 200, out);
        up.pipe(res);
        return;
      }
      // Root HTML: buffer, splice our script in before </body>, then send.
      const chunks: Buffer[] = [];
      up.on("data", (c: Buffer) => chunks.push(c));
      up.on("end", () => {
        const html = injectScript(Buffer.concat(chunks).toString("utf8"), this.savedSettings?.(), this.embedded?.());
        delete out["content-length"]; // length changed after injection
        delete out["content-encoding"];
        out["content-type"] = "text/html; charset=utf-8";
        out["cache-control"] = "no-store";
        res.writeHead(up.statusCode || 200, out);
        res.end(html);
      });
      up.on("error", () => res.end());
    }, onError);
  }
}

/** The host (no scheme/port) of a URL, defaulting to the public Perfetto host. */
function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "ui.perfetto.dev";
  }
}

/**
 * Route logic for the "Back to timeline" control, as plain ES5 source so one copy serves both the
 * injected script (which inlines it) and the unit tests (which evaluate it). `vtuneLiteBackTarget`
 * takes the page's `location.hash` and whether a trace has been seen on the timeline, and returns
 * `{ loaded, back }`: `loaded` is the updated flag (a `local_cache_key` in the query counts as loaded, so a reload on an info route still offers the way back), `back` the hash that returns to the timeline,
 * or null when no control is wanted (on the timeline itself, at the empty boot route, or before a
 * trace has loaded). The route's query (`local_cache_key`, `mode=embedded`, ...) is kept so the
 * trace stays loaded and the embedded layout stays on.
 */
export const BACK_TO_TIMELINE_SOURCE = `
function vtuneLiteBackTarget(hash, loaded) {
  var route = String(hash || "").replace(/^#!?/, "");
  var q = route.indexOf("?");
  var path = q < 0 ? route : route.slice(0, q);
  var query = q < 0 ? "" : route.slice(q + 1);
  var page = path.split("/").filter(function (p) { return p; })[0] || "";
  if (page === "viewer") { return { loaded: true, back: null }; }
  if (page === "") { return { loaded: !!loaded, back: null }; }
  // A reload restores an info route with the trace's cache key, so that key stands in for "loaded".
  if (!loaded && !/(^|&)local_cache_key=/.test(query)) { return { loaded: false, back: null }; }
  return { loaded: true, back: "#!/viewer" + (query ? "?" + query : "") };
}
`;

/**
 * Source of vtuneLiteIsInPageRoute(href, loc): whether a link only changes Perfetto's own
 * "#!/..." route within the page that is already loaded (same origin, path and query), such as
 * the Overview / Import Errors / Metadata / Statistics tabs. Those must reach Perfetto's router
 * untouched; relaying them would open the local proxy page in the external browser.
 */
export const IN_PAGE_ROUTE_SOURCE = `
function vtuneLiteIsInPageRoute(href, loc) {
  var m = /^([a-z][a-z0-9+.-]*:\\/\\/[^\\/?#]*)([^?#]*)(\\?[^#]*)?#!\\//i.exec(String(href));
  if (!m) { return false; }
  return m[1].toLowerCase() === String(loc.origin).toLowerCase() &&
    m[2] === loc.pathname && (m[3] || "") === (loc.search || "");
}
`;

/**
 * Script injected into Perfetto's root HTML. It is served from the proxy origin,
 * so it runs inside Perfetto and can observe navigations the embedder cannot. It
 * relays each intercepted URL to the parent (the webview document) which forwards
 * it to the extension host.
 */
export const INJECTED_SCRIPT = `
<script>
(function () {
  // Pre-enable Perfetto's "Relax Content Security Policy for 127.0.0.1:*" flag
  // (id "cspAllowAnyWebsocketPort") BEFORE the async frontend bundle boots and
  // reads it. Perfetto persists feature-flag overrides in localStorage under
  // "perfettoFeatureFlags" as a JSON map of id -> "OVERRIDE_TRUE"/"OVERRIDE_FALSE",
  // and loads them once at startup. Without this flag, connecting the UI to a
  // trace_processor RPC server on a non-9001 port pops a blocking "Using a
  // different port requires a flag change" dialog and the CSP forbids the RPC.
  // We can't rely on the user toggling it because we bind a NEW random proxy
  // port each session, and localStorage is per-origin — so last session's flag
  // never applies. Seeding it here makes it always-on, regardless of the port.
  try {
    var K = "perfettoFeatureFlags";
    var cur = {};
    try { cur = JSON.parse(localStorage.getItem(K) || "{}") || {}; } catch (e) { cur = {}; }
    if (typeof cur !== "object" || cur === null) { cur = {}; }
    if (cur.cspAllowAnyWebsocketPort !== "OVERRIDE_TRUE") {
      cur.cspAllowAnyWebsocketPort = "OVERRIDE_TRUE";
      localStorage.setItem(K, JSON.stringify(cur));
    }
  } catch (e) { /* ignore: worst case, the dialog appears */ }
  // Pre-trust the embedding webview's origin so Perfetto's own "Open trace? /
  // Do you trust the origin" confirmation dialog never appears. Perfetto checks
  // localStorage["trustedOrigins"] (a JSON array) before accepting a
  // postMessage-loaded trace; our webview origin is a one-off
  // "vscode-webview://..." host, never in that list. We can't rely on the user
  // clicking "Always trust" because that origin changes across VS Code
  // restarts (fresh webview instance ids). Listening here in the CAPTURE phase
  // and adding it synchronously (before the async frontend bundle boots and
  // attaches its own listener) means this runs first for the very first
  // trace-load message, seeding the origin before Perfetto's handler checks it.
  // Only the parent (our webview) is trusted
  try {
    window.addEventListener("message", function (evt) {
      try {
        if (evt.source === window.parent && evt.data && typeof evt.data === "object" && evt.data.perfetto && evt.origin) {
          var K = "trustedOrigins";
          var origins = [];
          try { origins = JSON.parse(localStorage.getItem(K) || "[]") || []; } catch (e) { origins = []; }
          if (!Array.isArray(origins)) { origins = []; }
          if (origins.indexOf(evt.origin) === -1) {
            origins.push(evt.origin);
            localStorage.setItem(K, JSON.stringify(origins));
          }
        }
      } catch (e) { /* ignore: worst case, the dialog appears */ }
    }, true);
  } catch (e) { /* ignore */ }
  // Relay Perfetto's own settings (the theme, above all) to the embedder as it writes them, so
  // they can be seeded back into the next session's origin. localStorage is per-origin and we
  // bind a new proxy port each session, so a theme pinned to dark otherwise came back light in
  // every new window. Patched on the prototype: assigning to localStorage.setItem would store a
  // key of that name instead of replacing the method.
  try {
    var SK = "perfettoSettings";
    var setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      setItem.call(this, k, v);
      try {
        if (k === SK && this === window.localStorage) {
          parent.postMessage({ vtuneLitePerfettoSettings: String(v) }, "*");
        }
      } catch (e) { /* ignore */ }
    };
  } catch (e) { /* ignore: worst case, the settings stop following the user */ }
  function relay(url) {
    if (!url) { return; }
    try { parent.postMessage({ vtuneLitePerfettoLink: String(url) }, "*"); } catch (e) { /* ignore */ }
  }
  // A hover note for disabled metric/stall links (set by the embedder when the trace's
  // folder holds several vtune-lite runs). When set, show it as the title of those links.
  var linkNote = null;
  function isDisabledLink(href) {
    return /^https?:\\/\\/(localhost|127\\.0\\.0\\.1):\\d+\\//i.test(href);
  }
  try {
    window.addEventListener("message", function (evt) {
      try {
        if (evt.data && typeof evt.data === "object" && typeof evt.data.vtuneLiteLinkNote === "string") {
          // An empty string clears the note (the folder no longer holds several runs).
          linkNote = evt.data.vtuneLiteLinkNote || null;
          // Reconcile links already on the page: set the title, or drop the one we set.
          var links = document.querySelectorAll("a[href]");
          for (var i = 0; i < links.length; i++) {
            if (isDisabledLink(links[i].href)) {
              if (linkNote) { links[i].title = linkNote; } else { links[i].removeAttribute("title"); }
            }
          }
        }
      } catch (e) { /* ignore */ }
    }, true);
    // Perfetto renders the details panel (where these links live) on demand, so also set
    // the title just before the browser shows its tooltip, for links added after the note.
    document.addEventListener("mouseover", function (evt) {
      if (!linkNote) { return; }
      try {
        var a = evt.target && evt.target.closest ? evt.target.closest("a[href]") : null;
        if (a && a.href && isDisabledLink(a.href) && a.title !== linkNote) { a.title = linkNote; }
      } catch (e) { /* ignore */ }
    }, true);
  } catch (e) { /* ignore: hover note is best-effort */ }
  // crops long kernel names and shows the full one in its hover tooltip
  try {
    // create a <style> element to hold the CSS rules for clipping long kernel names and bounding tooltips
    // .pf-tree-right > .pf-anchor[ref=trigger] is the Name value in the Details panel -
    // force the Name value to be clipped with an ellipsis if it overflows its container.
    var css = document.createElement("style");
    css.textContent =
      ".pf-track__tooltip{max-width:min(60vw,720px);white-space:normal;overflow-wrap:anywhere}" +
      ".pf-tree-right>.pf-anchor[ref=trigger]{display:inline-block;max-width:100%;overflow:hidden;" +
      "text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}";
    (document.head || document.documentElement).appendChild(css);
    document.addEventListener("mouseover", function (evt) {
      // when the user's mouse is hovering over kernel names, and kernel name is clipped,
      // show a tooltip with the full name
      try {
        var el = evt.target && evt.target.closest
          ? evt.target.closest(".pf-tree-right>.pf-anchor[ref=trigger],.pf-header-description")
          : null;
        // Perfetto reuses the element for the next kernel, so only a title this handler set
        // (recorded in the data attribute) is refreshed or removed; Perfetto's own are left alone.
        if (el && (!el.title || el.title === el.getAttribute("data-vtune-lite-kernel-title"))) {
          if (el.scrollWidth > el.clientWidth) {
            el.title = el.textContent || "";
            el.setAttribute("data-vtune-lite-kernel-title", el.title);
          } else {
            el.removeAttribute("title");
            el.removeAttribute("data-vtune-lite-kernel-title");
          }
        }
      } catch (e) { /* ignore */ }
    }, true);
  } catch (e) { /* ignore: cosmetic, the names are still there in full */ }
  // Perfetto's embedded mode hides its sidebar, whose "Timeline" entry is the only in-UI way back
  // from a page like Import Errors (reached by an in-page route change, not a link we see). Show
  // a small control on any non-timeline route once a trace has been on the timeline.
  try {
    ${BACK_TO_TIMELINE_SOURCE}
    var seenTimeline = false;
    var backBtn = null;
    var BACK_ID = "vtune-lite-back-to-timeline";
    // Whether embedded mode is on. Perfetto lays itself out from mode=embedded in the URL it was
    // loaded with, so that is authoritative: it is read when this script starts (Perfetto drops it
    // from the route as it navigates) and latched for this page load, which holds even if the
    // setting was turned off since (turned off, then F5 in this tab). The embedder's flag
    // (window.vtuneLiteEmbedded, set by a script the proxy injects ahead of this one from the live
    // setting) adds the other case, where the URL has lost it. The flag alone cannot say "not
    // embedded" for a page that loaded with mode=embedded, but a page without it in the URL and a
    // flag that is off (a new tab after turning the setting off) shows no button. Without the
    // flag script, the URL is all there is.
    var urlSaysEmbedded = function () { return /(^|[?&#])mode=embedded(&|$)/.test(location.hash + location.search); };
    var embeddedSeen = urlSaysEmbedded();
    var isEmbedded = function () {
      if (window.parent === window) { return false; }
      if (!embeddedSeen && urlSaysEmbedded()) { embeddedSeen = true; }
      if (typeof window.vtuneLiteEmbedded === "boolean") { return window.vtuneLiteEmbedded || embeddedSeen; }
      return embeddedSeen;
    };
    var ensureBackStyle = function () {
      if (document.getElementById(BACK_ID + "-style")) { return; }
      var st = document.createElement("style");
      st.id = BACK_ID + "-style";
      st.textContent =
        // Perfetto's own filled primary button (pf-button--filled pf-intent-primary): radius 2px,
        // padding 4px 8px, Roboto Condensed 14px, #3d5688 with light text (light theme) and #598bed with #222 text (dark theme; Perfetto uses #333, which is 3.8:1, so it is darkened to reach AA).
        // The classes themselves are not reused, so a Perfetto upgrade cannot break the look. Dark is
        // read from Perfetto's theme provider class. The 1px transparent border shows in forced colours.
        // It is the first item of Perfetto's top bar (a flex row), so it takes layout space at the
        // left and the search box, centred in the rest, can never sit under it. If the top bar is
        // not found it falls back to floating below the bar (data-float).
        "#" + BACK_ID + "{flex:none;align-self:center;margin:0 8px;padding:4px 8px;" +
        "font-family:var(--pf-font-compact,'Roboto Condensed',sans-serif);font-size:14px;line-height:1;" +
        "cursor:pointer;color:#fff;background:#3d5688;border:1px solid transparent;border-radius:2px}" +
        "#" + BACK_ID + "[data-float]{position:fixed;top:58px;left:12px;z-index:1000;margin:0}" +
        ".pf-topbar > #" + BACK_ID + "+*{margin-left:auto;margin-right:auto}" +
        "#" + BACK_ID + ":hover{background:color-mix(in srgb,#3d5688,#000 8%)}" +
        "#" + BACK_ID + ":focus-visible{outline:2px solid #fff;outline-offset:2px;box-shadow:0 0 0 4px #1a2b4d}" +
        ":root:has(.pf-theme-provider--dark) #" + BACK_ID + "{color:#222;background:#598bed}" +
        ":root:has(.pf-theme-provider--dark) #" + BACK_ID + ":hover{background:color-mix(in srgb,#598bed,#fff 8%)}" +
        ":root:has(.pf-theme-provider--dark) #" + BACK_ID + ":focus-visible{box-shadow:0 0 0 4px #598bed}" +
        // Narrow panels: arrow only (the aria-label and title keep the name).
        "@media (max-width:600px){#" + BACK_ID + " .vtune-lite-back-text{display:none}}";
      (document.head || document.documentElement).appendChild(st);
    };
    var focusAfterBack = function () {
      try {
        var box = document.querySelector("input[type=text],input:not([type])");
        if (box && box.focus) { box.focus(); return; }
        var body = document.body;
        if (body) { body.setAttribute("tabindex", "-1"); body.focus(); }
      } catch (e) { /* ignore */ }
    };
    var backObserver = null;
    // Put the button where it belongs: first in Perfetto's top bar, else first in body.
    var placeBack = function () {
      var bar = document.querySelector(".pf-topbar");
      var host = bar || document.body || document.documentElement;
      if (bar) { backBtn.removeAttribute("data-float"); } else { backBtn.setAttribute("data-float", ""); }
      if (backBtn.parentNode !== host || host.firstChild !== backBtn) { host.insertBefore(backBtn, host.firstChild); }
    };
    var syncBack = function () {
      try {
        var r = isEmbedded() ? vtuneLiteBackTarget(location.hash, seenTimeline) : { loaded: seenTimeline, back: null };
        seenTimeline = r.loaded;
        if (!r.back) {
          // No target: take the button and the observer away, so nothing is left behind.
          if (backObserver) { backObserver.disconnect(); backObserver = null; }
          if (backBtn && backBtn.parentNode) { backBtn.parentNode.removeChild(backBtn); }
          return;
        }
        ensureBackStyle();
        if (!backBtn) {
          backBtn = document.createElement("button");
          backBtn.id = BACK_ID;
          backBtn.type = "button";
          backBtn.setAttribute("aria-label", "Back to timeline");
          var arrow = document.createElement("span");
          arrow.setAttribute("aria-hidden", "true");
          arrow.textContent = "\\u2190 ";
          backBtn.appendChild(arrow);
          var label = document.createElement("span");
          label.className = "vtune-lite-back-text";
          label.textContent = "Back to timeline";
          backBtn.appendChild(label);
          backBtn.title = "Back to timeline";
          var goBack = function () {
            var r2 = vtuneLiteBackTarget(location.hash, seenTimeline);
            if (r2.back) { location.hash = r2.back; setTimeout(focusAfterBack, 50); }
          };
          backBtn.addEventListener("click", goBack);
          // Perfetto's hotkeys can swallow Enter/Space before the native click fires: handle them here.
          backBtn.addEventListener("keydown", function (evt) {
            if (evt.key === "Enter" || evt.key === " ") { evt.preventDefault(); evt.stopPropagation(); goBack(); }
          });
        }
        placeBack();
        // Perfetto redraws its top bar (and may drop foreign children) without a route change, so
        // while a back target is active a redraw puts the button back.
        if (!backObserver && window.MutationObserver && document.body) {
          backObserver = new MutationObserver(function () {
            try {
              var bar = document.querySelector(".pf-topbar");
              var host = bar || document.body;
              if (backBtn.parentNode !== host || host.firstChild !== backBtn) { placeBack(); }
            } catch (e) { /* ignore */ }
          });
          backObserver.observe(document.body, { childList: true, subtree: true });
        }
      } catch (e) { /* ignore */ }
    };
    window.addEventListener("hashchange", syncBack);
    window.addEventListener("popstate", syncBack);
    if (document.readyState === "loading") { document.addEventListener("DOMContentLoaded", syncBack); } else { syncBack(); }
  } catch (e) { /* ignore: cosmetic, history back still works */ }
  // Let the embedder confirm the injection actually loaded (diagnostics).
  try { parent.postMessage({ vtuneLitePerfettoInjected: true }, "*"); } catch (e) { /* ignore */ }
  // Catch programmatic opens.
  window.open = function (url) { relay(url); return null; };
  ${IN_PAGE_ROUTE_SOURCE}
  // Catch anchor navigations (capture phase, before Perfetto handles the click);
  // auxclick covers middle-click, and closest() covers clicks on nested nodes.
  function onClick(evt) {
    var a = evt.target && evt.target.closest ? evt.target.closest("a[href]") : null;
    if (a && a.href && /^https?:/i.test(a.href) && vtuneLiteIsInPageRoute(a.href, location)) {
      // Perfetto's own route (an info tab): a plain left click is Perfetto's router's to handle.
      // A middle click, or a ctrl/cmd/shift/alt click (a click event with a modifier), has no
      // in-page meaning, so stop the webview from opening it in a new tab or window.
      if (evt.type === "auxclick" || evt.ctrlKey || evt.metaKey || evt.shiftKey || evt.altKey) {
        evt.preventDefault();
      }
      return;
    }
    if (a && a.href && /^https?:/i.test(a.href)) {
      evt.preventDefault();
      evt.stopPropagation();
      relay(a.href);
    }
  }
  document.addEventListener("click", onClick, true);
  document.addEventListener("auxclick", onClick, true);
})();
</script>
`;

/**
 * Whether `pathname` names a Perfetto UI *document*, the thing worth buffering and injecting into:
 * the root one, or a pinned build's, which the large-trace path loads. Matches the directory only,
 * since a build's assets sit under it and must stream through untouched.
 */
export function isUiDocumentPath(pathname: string): boolean {
  return /^\/(?:v\d+\.\d+[-.\w]*\/)?(?:index\.html)?$/.test(pathname);
}

/** The localStorage key Perfetto keeps its settings under (`SettingsManagerImpl`'s store). */
const PERFETTO_SETTINGS_KEY = "perfettoSettings";

/** Ceiling on a seeded settings blob: it holds a handful of scalars, nothing more. */
const MAX_SETTINGS_CHARS = 64 * 1024;

/**
 * A settings blob fit to seed, canonicalized, or undefined for anything else. Perfetto's own
 * store treats a non-object as empty, so this rejects the same shapes it would discard.
 */
export function sanitizePerfettoSettings(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > MAX_SETTINGS_CHARS) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return JSON.stringify(parsed);
}

/**
 * Script that restores Perfetto's settings (the theme, above all) into this origin's
 * localStorage before the frontend bundle boots and reads them. Empty when there is nothing
 * saved, so Perfetto starts on its own defaults.
 */
export function settingsSeedScript(saved: string | undefined): string {
  const json = sanitizePerfettoSettings(saved);
  if (!json) {
    return "";
  }
  return `
<script>
(function () {
  try {
    var K = "${PERFETTO_SETTINGS_KEY}";
    var seed = ${jsStringLiteral(json)};
    if (localStorage.getItem(K) !== seed) { localStorage.setItem(K, seed); }
  } catch (e) { /* ignore: worst case, Perfetto starts on its defaults */ }
})();
</script>
`;
}

/**
 * Script that tells the injected script whether embedded mode is on (`window.vtuneLiteEmbedded`),
 * from the live setting at the time the document is served. Empty when the embedder does not say,
 * and the script then falls back to the URL.
 */
export function embeddedFlagScript(embedded: boolean | undefined): string {
  return typeof embedded === "boolean" ? `\n<script>window.vtuneLiteEmbedded=${embedded ? "true" : "false"};</script>\n` : "";
}

/** `s` as a JS string literal safe to inline in HTML: `<` would otherwise end the script. */
function jsStringLiteral(s: string): string {
  return JSON.stringify(s).replace(/</g, "\\u003c");
}

/**
 * Splice {@link INJECTED_SCRIPT} into an HTML document before its closing body, preceded by the
 * seed for `savedSettings` (which must run before the interception script installs its relay,
 * or seeding would echo straight back out).
 */
export function injectScript(html: string, savedSettings?: string, embedded?: boolean): string {
  const script = settingsSeedScript(savedSettings) + embeddedFlagScript(embedded) + INJECTED_SCRIPT;
  return html.includes("</body>") ? html.replace("</body>", `${script}</body>`) : html + script;
}

/** Response headers to drop: framing blockers and upstream caching/CSP/HSTS. */
const STRIP_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "strict-transport-security"
]);

/** Remove headers that would block framing the proxied page inside the webview. */
export function sanitizeHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!STRIP_HEADERS.has(k.toLowerCase()) && v !== undefined) {
      out[k.toLowerCase()] = v;
    }
  }
  return out;
}

/**
 * Read an HTTPS proxy from the environment (corporate networks often require
 * one), honoring NO_PROXY for the upstream host.
 */
function envProxy(upstreamHost: string): { host: string; port: number } | undefined {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  const bypass = noProxy
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .some((entry) => entry && upstreamHost.includes(entry.replace(/^\./, "")));
  if (bypass) {
    return undefined;
  }
  const proxyUrl =
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!proxyUrl) {
    return undefined;
  }
  try {
    const u = new URL(proxyUrl);
    return { host: u.hostname, port: Number(u.port) || 80 };
  } catch {
    return undefined;
  }
}

/** Ceiling on a {@link fetchUpstreamText} body: it only ever asks for HTML documents. */
const MAX_UPSTREAM_TEXT = 4 * 1024 * 1024;

/**
 * GET `host``path` as text through the same TLS 1.3 (and env-proxy CONNECT) path the proxy uses,
 * so a new caller cannot quietly weaken either. Undefined on failure, non-2xx or timeout: callers
 * ask this whether something is there, so a 404 body must not read as an answer.
 */
export function fetchUpstreamText(
  host: string,
  path: string,
  timeoutMs = 5000
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let response: http.IncomingMessage | undefined;
    // Destroys the response, so a timeout drops the socket instead of leaving it reading.
    const finish = (value?: string): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        response?.destroy();
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    upstreamGet(
      host,
      path,
      { host, accept: "text/html" },
      (res) => {
        // Already given up: the timeout fires before the response exists, so this is where a late
        // one gets dropped rather than read to completion on a socket nobody is waiting for.
        if (settled) {
          res.destroy();
          return;
        }
        response = res;
        const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (c: Buffer) => {
          length += c.length;
          // A document, so anything this big is not what was asked for.
          if (length > MAX_UPSTREAM_TEXT) {
            finish(undefined);
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => finish(ok ? Buffer.concat(chunks).toString("utf8") : undefined));
        res.on("error", () => finish(undefined));
      },
      () => finish(undefined)
    );
  });
}

/**
 * Test-only struct for {@link upstreamGet}, letting a test aim the fetch at a local
 * HTTPS fixture and trust that fixture's throwaway Certificate Authority.

 */
export interface UpstreamTestOverrides {
  /** Connect here instead of 443. */
  port?: number;
  /** Trust anchor for the fixture's CA. Node *replaces* the default store with this. */
  ca?: string | Buffer | Array<string | Buffer>;
}

/**
 * GET `path` from the upstream Perfetto host over TLS, tunneling through an
 * environment HTTPS proxy via HTTP CONNECT when one is configured.
 */
export function upstreamGet(
  upstreamHost: string,
  path: string,
  headers: http.OutgoingHttpHeaders,
  onResponse: (res: http.IncomingMessage) => void,
  onError: (err: Error) => void,
  overrides?: UpstreamTestOverrides
): void {
  const port = overrides?.port ?? 443;
  const proxy = envProxy(upstreamHost);
  if (!proxy) {
    const r = https.request(
      { host: upstreamHost, port, path, method: "GET", headers, ca: overrides?.ca, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
      onResponse
    );
    r.on("error", onError);
    r.end();
    return;
  }
  const connectReq = http.request({
    host: proxy.host,
    port: proxy.port,
    method: "CONNECT",
    path: `${upstreamHost}:${port}`,
    headers: { host: `${upstreamHost}:${port}` }
  });
  connectReq.on("connect", (res, socket) => {
    if (res.statusCode !== 200) {
      onError(new Error(`proxy CONNECT failed: ${res.statusCode}`));
      socket.destroy();
      return;
    }
    const tlsSocket = tls.connect(
      { host: upstreamHost, socket, servername: upstreamHost, ca: overrides?.ca, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
      () => {
        const r = https.request(
          {
            host: upstreamHost,
            path,
            method: "GET",
            headers,
            createConnection: () => tlsSocket as unknown as net.Socket
          },
          onResponse
        );
        r.on("error", onError);
        r.end();
      });
    tlsSocket.on("error", onError);
  });
  connectReq.on("error", onError);
  connectReq.end();
}
