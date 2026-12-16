/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { appendFragmentParam, detach, escapeAttr, getNonce, perfettoOrigin, withEmbeddedMode } from "./util";
import { showTraceProcessorNotFound, traceProcessorBinary } from "./paths";
import { PERFETTO_URL, perfettoEmbedded } from "./settings";
import { TraceServer, findFreePort } from "./traceServer";
import { PerfettoProxy, fetchUpstreamText, sanitizePerfettoSettings } from "./perfettoProxy";
import { readToolVersion } from "./traceProcessor";
import { PerfettoVersion, describeStaleTool, parseUiVersion, parseVersion } from "./perfettoVersion";
import { METRICS_LINK_PORT, MetricsLink, isMetricsUrl, parseMetricsLink } from "./perfettoLinkGuard";

/**
 * Trace size, in MB, past which opening asks first: where the embedded engine stops being
 * reliable, not a hard limit. A constant rather than a setting, so the prompt is what decides.
 * ARCHITECTURE.md section 8.
 */
const EMBEDDED_LIMIT_MB = 512;

/**
 * Where Perfetto's own settings blob is kept. `globalState`, so the theme a user pinned holds
 * across windows: the proxy's port, and with it the origin owning Perfetto's localStorage, is
 * new every session.
 */
const SETTINGS_STATE_KEY = "perfetto.settings";

interface WebviewMessage {
  type?: string;
  title?: string;
  text?: string;
  url?: string;
  json?: string;
}

/**
 * Given a kernel's per-kernel link clicked inside a trace, along with the trace it came
 * from. The handler owns the click: an EU-stall run opens the stall report, a perf run the
 * metrics drilldown, both in the editor from the run's own CSV. See `extension.ts`.
 */
export type MetricsLinkHandler = (tracePath: string, link: MetricsLink) => void;

/**
 * A hover note for `tracePath`'s in-trace metric/stall links, or undefined to leave them
 * alone. Used to mark them disabled when the trace's folder holds several vtune-lite runs.
 */
export type LinkNoteResolver = (tracePath: string) => string | undefined;

/**
 * A single Perfetto tab (webview panel). Each opened trace gets its own
 * instance so traces open in separate tabs instead of replacing one another.
 */
class TracePanel {
  readonly panel: vscode.WebviewPanel;
  private ready: Promise<void>;
  private resolveReady: (() => void) | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private loadedOnce = false;

  /** Whether Perfetto has reported this tab's trace loaded, at least once. */
  get hasLoaded(): boolean {
    return this.loadedOnce;
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
    url: string,
    title: string,
    resourceDir: string,
    onDispose: () => void,
    /** The trace this tab shows, so a metrics link can be traced to its run. */
    readonly tracePath: string,
    private readonly onMetricsLink: MetricsLinkHandler | undefined,
    private readonly onLinkNote: LinkNoteResolver | undefined,
    private readonly onSettings: (json: string) => void,
    /** Called each time Perfetto reports the trace loaded, which a failed fetch never does. */
    private readonly onLoaded: () => void
  ) {
    this.ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.panel = vscode.window.createWebviewPanel(
      "vtuneLite.perfetto",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, "media"),
          vscode.Uri.file(resourceDir)
        ]
      }
    );
    this.panel.webview.html = this.getHtml(this.panel.webview, url);
    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewMessage) => this.onMessage(msg),
      undefined,
      this.disposables
    );
    this.panel.onDidDispose(
      () => {
        while (this.disposables.length) {
          this.disposables.pop()?.dispose();
        }
        onDispose();
      },
      undefined,
      this.disposables
    );
  }

  track(d: vscode.Disposable): void {
    this.disposables.push(d);
  }

  reveal(): void {
    this.panel.reveal(vscode.ViewColumn.Active, false);
  }

  dispose(): void {
    this.panel.dispose();
  }

  /** Stream a trace into the embedded (WASM) engine via postMessage. */
  async postTrace(uri: vscode.Uri): Promise<void> {
    const src = this.panel.webview.asWebviewUri(uri).toString();
    const title = path.basename(uri.fsPath);
    await this.waitForReady();
    await this.panel.webview.postMessage({ type: "openTrace", src, title });
  }

  /**
   * Send the hover note for this trace's in-trace metric/stall links, so the
   * injected script can mark them disabled. Works for both the WASM and the
   * large-trace (server) paths — the webview forwards it once the in-iframe
   * script has loaded. A falsy note leaves the links untouched.
   */
  async sendLinkNote(): Promise<void> {
    const note = this.onLinkNote?.(this.tracePath);
    await this.waitForReady();
    await this.panel.webview.postMessage({ type: "linkNote", note });
  }

  private waitForReady(): Promise<void> {
    return Promise.race([
      this.ready,
      new Promise<void>((resolve) => setTimeout(resolve, 5000))
    ]);
  }

  private onMessage(msg: WebviewMessage): void {
    // A webview can post anything, including nothing: the type says otherwise, the wire does not.
    if (!msg) {
      return;
    }
    switch (msg.type) {
      case "ready":
        this.resolveReady?.();
        this.output.debug("[perfetto] webview ready");
        break;
      case "loaded":
        this.output.info(`[perfetto] trace loaded: ${msg.title ?? ""}`);
        this.loadedOnce = true;
        this.onLoaded();
        break;
      case "log":
        this.output.debug(`[perfetto] ${msg.text ?? ""}`);
        break;
      case "error":
        this.output.error(`[perfetto] ${msg.text ?? "failed to load trace"}`);
        detach(vscode.window.showErrorMessage(`Perfetto: ${msg.text ?? "failed to load trace"}`), this.output);
        break;
      case "openLink":
        // A link was intercepted inside Perfetto's UI (link-interception proxy).
        if (msg.url) {
          const url = msg.url;
          this.output.debug(`[perfetto] link intercepted: ${url}`);
          // Stall and perf captures carry the same per-kernel link, so the handler decides
          // by the run's flags. Nothing at that address is ever fetched: the link is only a
          // name for a kernel instance, and the answer comes from the run's CSV.
          if (isMetricsUrl(url, METRICS_LINK_PORT)) {
            const link = parseMetricsLink(url);
            if (!link) {
              this.output.warn(`[perfetto] per-kernel link without the kernel's ids (an older profiler): ${url}`);
            } else if (!this.onMetricsLink) {
              this.output.warn(`[perfetto] no handler for per-kernel links yet: ${url}`);
            } else {
              this.onMetricsLink(this.tracePath, link);
            }
            break;
          }
          // Every other URL is handed to the OS handler, which prompts. A security boundary:
          // the intercepted URLs come from URL-valued slice args in an untrusted trace file, so
          // nothing is fetched or framed in-editor, and Perfetto's own links (docs, Share, ...)
          // behave normally.
          try {
            const external = vscode.Uri.parse(url, true);
            this.output.info(`[link] external URL, opening via OS handler: ${url}`);
            detach(vscode.env.openExternal(external), this.output);
          } catch {
            this.output.warn(`[link] ignoring invalid URL: ${url}`);
          }
        }
        break;
      case "injected":
        this.output.debug("[perfetto] link-interception script loaded in iframe");
        break;
      case "settings":
        if (msg.json) {
          this.onSettings(msg.json);
        }
        break;
      default:
        break;
    }
  }

  private getHtml(webview: vscode.Webview, url: string): string {
    const nonce = getNonce();
    const origin = perfettoOrigin(url);
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "perfetto", "perfetto.js")
    );
    const csp = [
      "default-src 'none'",
      `frame-src ${origin}`,
      `connect-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} data:`
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Perfetto</title>
  <style nonce="${nonce}">
    html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
    iframe { border: 0; width: 100%; height: 100vh; display: block; }
  </style>
</head>
<body>
  <iframe id="perfetto" src="${escapeAttr(url)}" allow="fullscreen"></iframe>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * Manages Perfetto tabs. Each distinct trace opens in its own tab; re-opening a
 * trace that is already open just focuses its existing tab. Each large-trace
 * (RPC) tab gets its OWN `trace_processor` server on its own OS-assigned port, so
 * multiple large traces run concurrently; a tab's server is stopped when that tab
 * closes. Perfetto is always loaded through the link-interception proxy.
 */
export class PerfettoPanel {
  private readonly panels = new Map<string, TracePanel>();
  private readonly servers = new Map<string, TraceServer>();
  /** Set by {@link dispose}, so a trace still loading when the window went away stops there. */
  private disposed = false;
  private proxy: PerfettoProxy | undefined;
  /** The UI's release, looked up at most once per session. */
  private uiVersionPromise: Promise<PerfettoVersion | undefined> | undefined;
  /** Whether a given Perfetto build is hosted, by version code, cached for the session. */
  private readonly uiBuilds = new Map<string, Promise<boolean>>();
  /** Large-trace loads in flight, by panel key. See {@link openLargeTrace}. */
  private readonly loading = new Map<string, Promise<boolean>>();
  /** Large traces whose run was removed from the tree mid-parse: they stop and open no tab. */
  private readonly dropped = new Set<string>();
  /**
   * Fires when a trace is really shown: an embedded tab once Perfetto reports it loaded (a
   * failed fetch or a handshake timeout never does), a trace_processor tab once its load
   * succeeded, and a reveal of a tab that got that far. The Get Started walkthrough ticks
   * "View a trace in Perfetto" on it.
   */
  private readonly traceOpened = new vscode.EventEmitter<void>();
  readonly onDidOpenTrace = this.traceOpened.event;
  /** Tool versions already warned about, so the popup is once per session, not once per open. */
  private readonly warnedStale = new Set<string>();
  private readonly activated = new vscode.EventEmitter<string>();

  /**
   * Fires with the trace path of a Perfetto tab as it becomes the active one, so the
   * results tree can select the trace being viewed. A trace opens in a webview, not a
   * text editor, so `onDidChangeActiveTextEditor` never sees it.
   */
  readonly onDidActivate = this.activated.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel
  ) {}

  /** Route a kernel's per-kernel link to its report or drilldown. Set once at activation. */
  private onMetricsLink: MetricsLinkHandler | undefined;

  setMetricsLinkHandler(handler: MetricsLinkHandler): void {
    this.onMetricsLink = handler;
  }

  /** See {@link LinkNoteResolver}. Set once at activation, like the handler above. */
  private onLinkNote: LinkNoteResolver | undefined;

  setLinkNoteResolver(resolver: LinkNoteResolver): void {
    this.onLinkNote = resolver;
  }

  /**
   * Re-push every open tab's link note. Called after a rescan (see `onDidReread`),
   * since a folder gaining or losing a second run changes whether its links are
   * disabled, and an already-open tab would otherwise keep its stale note.
   */
  refreshLinkNotes(): void {
    for (const panel of this.panels.values()) {
      detach(panel.sendLinkNote(), this.output);
    }
  }

  /**
   * Open `uri`, asking which engine to use when it is too big for the embedded one. Returns
   * whether a tab was opened, so a caller can skip what only makes sense for an open trace.
   */
  async openTrace(uri: vscode.Uri): Promise<boolean> {
    return this.openTraceAnyWay(uri);
  }

  /** Focus an open tab, counting it as a shown trace only if its trace did load. */
  private revealLoaded(panel: TracePanel): void {
    panel.reveal();
    detach(panel.sendLinkNote(), this.output);
    if (panel.hasLoaded) {
      this.traceOpened.fire();
    }
  }

  /** Pass a result through, firing {@link onDidOpenTrace} when it says a trace is shown. */
  private reportOpened(opened: boolean): boolean {
    if (opened) {
      this.traceOpened.fire();
    }
    return opened;
  }

  private async openTraceAnyWay(uri: vscode.Uri): Promise<boolean> {
    // Both engines' keys, and before the prompt: reopening must focus, not ask again.
    const existing =
      this.panels.get(`server:${uri.fsPath}`) ?? this.panels.get(`wasm:${uri.fsPath}`);
    if (existing) {
      this.revealLoaded(existing);
      return true;
    }
    // Already loading through the server: join it instead of asking the question again.
    const loading = this.loading.get(`server:${uri.fsPath}`);
    if (loading) {
      return loading;
    }
    const sizeBytes = uri.scheme === "file" ? traceSizeBytes(uri.fsPath) : 0;
    if (sizeBytes <= EMBEDDED_LIMIT_MB * 1024 * 1024) {
      await this.openEmbedded(uri);
      return true;
    }
    return this.openOversized(uri, Math.round(sizeBytes / (1024 * 1024)));
  }

  /**
   * Ask how to open a trace past {@link EMBEDDED_LIMIT_MB} and do it. Modal because the click
   * must not appear to do nothing, and because only the user can weigh trying it anyway.
   */
  private async openOversized(uri: vscode.Uri, sizeMB: number): Promise<boolean> {
    const title = path.basename(uri.fsPath);
    const useServer = "Use trace_processor";
    const anyway = "Open anyway";
    const detail =
      "A local trace_processor server reads it natively, and is the recommended way to open a " +
      "trace this size. The built-in engine holds the whole trace in browser memory and will " +
      "likely fail or hang." +
      (traceProcessorBinary()
        ? ""
        : " No trace_processor is configured yet, so that choice will offer the setting.");
    const choice = await vscode.window.showWarningMessage(
      `VTune Lite: ${title} is ${sizeMB} MB, larger than Perfetto's built-in engine can reliably load.`,
      { modal: true, detail },
      useServer,
      anyway
    );
    if (choice === useServer) {
      // openLargeTrace already reports a missing binary, and its answer is ours: a load that
      // was cancelled or never started must not read back as an opened trace.
      return this.openLargeTrace(uri);
    }
    if (choice === anyway) {
      // Warn: a renderer that dies on this has a breadcrumb saying it was asked to.
      this.output.warn(`[perfetto] opening ${title} (${sizeMB} MB) in the embedded engine anyway`);
      await this.openEmbedded(uri);
      return true;
    }
    this.output.info(`[perfetto] ${title} (${sizeMB} MB) not opened`);
    return false;
  }

  /** Open `uri` in the embedded (WASM) engine, or focus its tab if already open. */
  private async openEmbedded(uri: vscode.Uri): Promise<void> {
    const key = `wasm:${uri.fsPath}`;
    const existing = this.panels.get(key);
    if (existing) {
      // Reopening returns early, so refresh the note in case multipleRuns changed.
      this.revealLoaded(existing);
      return;
    }
    const url = withEmbeddedMode(await this.embeddedBaseUrl(), perfettoEmbedded());
    const title = path.basename(uri.fsPath);
    const panel = this.newPanel(key, url, `Perfetto: ${title}`, path.dirname(uri.fsPath), uri.fsPath);
    panel.reveal();
    await panel.postTrace(uri);
    detach(panel.sendLinkNote(), this.output);
    this.output.info(`[perfetto] opening ${title}`);
  }

  /**
   * Open `uri` in a NEW tab backed by a local `trace_processor server http`
   * instance (native acceleration for traces beyond the browser memory limit).
   * Requires a trace_processor binary the user has installed and named. Returns whether a tab
   * is now showing the trace, so a caller can tell an opened trace from one that never loaded.
   */
  async openLargeTrace(uri: vscode.Uri): Promise<boolean> {
    return this.reportOpened(await this.openLargeTraceAnyWay(uri));
  }

  private async openLargeTraceAnyWay(uri: vscode.Uri): Promise<boolean> {
    if (uri.scheme !== "file") {
      detach(vscode.window.showErrorMessage(
        "VTune Lite: the local trace_processor server can only serve on-disk files."
      ), this.output);
      return false;
    }
    const key = `server:${uri.fsPath}`;
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal();
      // Reopening returns early, so refresh the note in case multipleRuns changed.
      detach(existing.sendLinkNote(), this.output);
      return true;
    }
    // A load shows no tab until the parse finishes, which is exactly when the trace gets clicked
    // again. Join the one in flight: the panel check above cannot see it, so a second call would
    // otherwise spawn a second trace_processor on a second port and orphan the first.
    const inFlight = this.loading.get(key);
    if (inFlight) {
      this.output.info(`[perfetto] ${path.basename(uri.fsPath)} is already loading`);
      return inFlight;
    }
    const load = this.loadLargeTrace(uri, key);
    this.loading.set(key, load);
    try {
      return await load;
    } finally {
      this.loading.delete(key);
      this.dropped.delete(key);
    }
  }

  /** The body of {@link openLargeTrace}, once no tab and no load exist for `key`. */
  private async loadLargeTrace(uri: vscode.Uri, key: string): Promise<boolean> {
    const binary = await this.resolveBinary();
    if (!binary) {
      return false;
    }
    const title = path.basename(uri.fsPath);
    // Awaited, because the URL below needs the build. Whether it is also too old is separate.
    const tool = await this.toolVersion(binary);
    const matchedBuild = await this.matchedUiVersion(tool);
    if (tool) {
      detach(this.warnIfStale(tool).catch((err: unknown) =>
        this.output.debug(`[tp] version check failed: ${String(err)}`)
      ), this.output);
    }

    // Each large trace gets its OWN server on an OS-assigned free port, so several
    // large traces can be open at once. Because Perfetto is always loaded through
    // the proxy (which strips CSP), a non-9001 rpc_port needs no "Relax CSP" flag.
    let port: number;
    try {
      port = await findFreePort();
    } catch (err) {
      detach(vscode.window.showErrorMessage(
        `VTune Lite: could not allocate a port for trace_processor: ${String(err)}`
      ), this.output);
      return false;
    }

    // Load the large trace's UI through the proxy too (so in-Perfetto metrics/
    // source links are caught on large traces), and allowlist the proxy origin on
    // the RPC server so its calls aren't 403'd by trace_processor's origin check.
    const base = await this.resolvePerfettoBase(matchedBuild);

    // Cancellable, and that is the whole time limit on the load (see `TraceServer.start`).
    // Registered BEFORE the await, so `dispose()` can reach a server still parsing: a window
    // reload mid-parse would otherwise orphan the child for as long as the parse runs.
    const server = new TraceServer();
    this.servers.set(key, server);
    let cancelled = false;
    const started = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `VTune Lite: loading ${title} in trace_processor\u2026`,
        cancellable: true
      },
      (progress, token) => {
        token.onCancellationRequested(() => (cancelled = true));
        return server.start(
          binary,
          port,
          uri.fsPath,
          (m) => {
            this.output.info(m);
            // Relay the `Loading trace: N MB` trace_processor prints (CR-separated, so several
            // land in one chunk), or a long load looks stuck. The colon is optional: the binary
            // carries more than one spelling of the line.
            const loaded = [...m.matchAll(/Loading trace:? ([\d.]+ MB)/g)].pop();
            if (loaded) {
              progress.report({ message: loaded[1] });
            }
          },
          base.corsOrigin,
          () => cancelled || this.dropped.has(key)
        );
      }
    );
    if (this.disposed || this.dropped.has(key)) {
      // The window went away, or the run was removed, mid-parse. Nothing to open.
      this.servers.delete(key);
      server.stop();
      return false;
    }
    if (!started) {
      this.servers.delete(key);
      server.stop();
      if (cancelled) {
        this.output.info(`[perfetto] cancelled loading ${title}`);
        return false;
      }
      detach(vscode.window.showErrorMessage(
        "VTune Lite: trace_processor server did not start. See the VTune Lite output."
      ), this.output);
      return false;
    }

    // The UI connects to the RPC server by concatenating "127.0.0.1:" with the
    // bare `rpc_port` number itself (Perfetto's HttpRpcEngine.hostAndPort) —
    // NOT via the URL it was loaded from — and that connection is made from
    // wherever the Perfetto iframe's JS actually executes. Over Remote-SSH /
    // Codespaces that is the LOCAL client machine, while `port` is only bound
    // on the REMOTE host, so "127.0.0.1:<port>" resolves to nothing on the
    // client and every RPC call (starting with Perfetto's own `/status`
    // probe) gets ECONNREFUSED — confirmed live. Map `port` through
    // `asExternalUri` (same as the proxy's own port just above) so VS Code's
    // Remote port-forwarding tunnels it, and use whatever port that mapping
    // reports rather than assuming it is unchanged.
    const externalRpc = await vscode.env.asExternalUri(
      vscode.Uri.parse(`http://127.0.0.1:${port}/`)
    );
    const rpcPort = Number(new URL(externalRpc.toString()).port) || port;
    // Checked again: a remove or a window close during the await above lands after the
    // check before it, and the tab would open anyway.
    if (this.disposed || this.dropped.has(key)) {
      this.servers.delete(key);
      server.stop();
      return false;
    }

    // Honor the `perfetto.embedded` setting here too (as the WASM path does):
    // embedded mode only hides Perfetto's own sidebar, it does not suppress the
    // rpc_port probe, so embedded + rpc_port coexist. This keeps the large-trace
    // view visually consistent with the normal one instead of forcing full UI.
    const url = appendFragmentParam(
      withEmbeddedMode(base.url, perfettoEmbedded()),
      "rpc_port",
      String(rpcPort)
    );
    const panel = this.newPanel(
      key,
      url,
      `Perfetto: ${title} (server)`,
      path.dirname(uri.fsPath),
      uri.fsPath
    );
    panel.reveal();
    detach(panel.sendLinkNote(), this.output);
    this.output.info(
      rpcPort === port
        ? `[perfetto] opening ${title} via trace_processor on port ${port}`
        : `[perfetto] opening ${title} via trace_processor on port ${port} (forwarded to ${rpcPort})`
    );

    detach(vscode.window.showInformationMessage(
      "Perfetto: when the \"Trace Processor native acceleration\" dialog appears, " +
        "click \"YES\" / \"Use it\" to load the trace from the local server."
    ), this.output);
    return true;
  }

  /** Close the trace tabs where `owned(tracePath)` is true,
   * i.e. if the trace is part of the set of files being closed. */
  disposeWhere(owned: (tracePath: string) => boolean): void {
    for (const panel of [...this.panels.values()]) {
      if (owned(panel.tracePath)) {
        // Its onDispose drops the map entry and stops a large trace's server.
        panel.dispose();
      }
    }
    // A large trace still parsing has no tab yet, so mark its load to stop instead.
    for (const key of this.loading.keys()) {
      if (owned(key.slice("server:".length))) {
        this.dropped.add(key);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.traceOpened.dispose();
    for (const server of this.servers.values()) {
      server.stop();
    }
    this.servers.clear();
    this.proxy?.stop();
    this.proxy = undefined;
    for (const panel of [...this.panels.values()]) {
      panel.dispose();
    }
    this.panels.clear();
    this.activated.dispose();
  }

  /** The base Perfetto URL for the embedded (WASM) path (always proxied). */
  private async embeddedBaseUrl(): Promise<string> {
    return (await this.resolvePerfettoBase()).url;
  }

  /**
   * Resolve the Perfetto UI base URL and the origin it is loaded from. Perfetto
   * is ALWAYS served through the local reverse-proxy so links clicked inside its
   * UI (e.g. a kernel's `metrics` drilldown link) can be caught. `corsOrigin` is
   * the proxy origin, which the `trace_processor` RPC server must allowlist (via
   * `--additional-cors-origins`) for the large-trace path, else it 403s the
   * proxied UI's RPC calls. The URL is mapped through `asExternalUri` so it also
   * works over Remote-SSH / Codespaces. Falls back to the fixed public URL (no
   * `corsOrigin`, so links won't be intercepted) only if the proxy cannot start.
   */
  private async resolvePerfettoBase(
    /** A hosted Perfetto build to pin the UI to, e.g. `v58.2-add693d8b` (see `openLargeTrace`). */
    versionCode?: string
  ): Promise<{ url: string; corsOrigin?: string }> {
    const build = versionCode ? `/${versionCode}` : "";
    try {
      if (!this.proxy) {
        this.proxy = new PerfettoProxy(PERFETTO_URL, () => this.savedSettings(), () => perfettoEmbedded());
      }
      const port = await this.proxy.start((m) => this.output.debug(m));
      const local = vscode.Uri.parse(`http://127.0.0.1:${port}/`);
      const external = await vscode.env.asExternalUri(local);
      const externalStr = external.toString();
      // Perfetto uses hash routing; graft its route onto the proxy origin.
      return {
        url: externalStr.replace(/\/$/, "") + build + "/#!/",
        corsOrigin: perfettoOrigin(externalStr)
      };
    } catch (err) {
      this.output.error(`[perfetto] link-interception proxy failed to start: ${String(err)}`);
      detach(vscode.window.showWarningMessage(
        "VTune Lite: Perfetto link-interception proxy failed to start; loading Perfetto directly " +
          "(in-Perfetto metrics links will not open)."
      ), this.output);
      return { url: PERFETTO_URL.replace(/\/#!\/$/, `${build}/#!/`) };
    }
  }

  private newPanel(
    key: string,
    url: string,
    title: string,
    dir: string,
    tracePath: string
  ): TracePanel {
    const panel = new TracePanel(
      this.context,
      this.output,
      url,
      title,
      dir,
      () => {
        this.panels.delete(key);
        // Stop this tab's own trace_processor server, if it had one (large-trace
        // tabs do; WASM tabs don't).
        this.servers.get(key)?.stop();
        this.servers.delete(key);
      },
      tracePath,
      this.onMetricsLink,
      this.onLinkNote,
      (json) => this.rememberSettings(json),
      () => this.traceOpened.fire()
    );
    // Only when this tab is the ACTIVE one: the inactive pane of a split becoming
    // visible must not move the tree's selection away from the tab in use.
    panel.track(
      panel.panel.onDidChangeViewState((e) => {
        if (e.webviewPanel.active) {
          this.activated.fire(tracePath);
        }
      })
    );
    this.panels.set(key, panel);
    return panel;
  }

  /** The saved settings blob, seeded into every Perfetto document the proxy serves. */
  private savedSettings(): string | undefined {
    return sanitizePerfettoSettings(this.context.globalState.get<string>(SETTINGS_STATE_KEY));
  }

  /**
   * Keep the settings Perfetto has just written. Sanitized, because it arrives from the
   * webview, and skipped when unchanged: Perfetto rewrites the blob on every boot.
   */
  private rememberSettings(json: string): void {
    const settings = sanitizePerfettoSettings(json);
    if (!settings || settings === this.savedSettings()) {
      return;
    }
    detach(this.context.globalState.update(SETTINGS_STATE_KEY, settings), this.output);
    // The blob itself, since that is what a theme not sticking is diagnosed from, unless it is
    // far bigger than the handful of scalars Perfetto keeps there.
    const shown = settings.length > 200 ? `${settings.length} chars` : settings;
    this.output.debug(`[perfetto] settings saved: ${shown}`);
  }

  private async resolveBinary(): Promise<string | undefined> {
    const binary = traceProcessorBinary();
    if (!binary) {
      await showTraceProcessorNotFound();
      return undefined;
    }
    this.output.info(`[tp] using trace_processor: ${binary}`);
    return binary;
  }

  /** The release `binary` reports, or undefined when it printed nothing parseable. */
  private async toolVersion(binary: string): Promise<PerfettoVersion | undefined> {
    const printed = await readToolVersion(binary);
    const tool = printed ? parseVersion(printed) : undefined;
    if (!tool) {
      this.output.warn(
        `[tp] no version from ${binary}, so the UI cannot be matched to it: ` +
          `${printed?.replace(/\s+/g, " ").trim() || "printed nothing"}`
      );
    }
    return tool;
  }

  /**
   * The build to pin the UI to so it matches `tool`, or undefined to load the current one. On any
   * difference Perfetto offers a reload at the matching build, and that reload drops the fragment
   * carrying our `rpc_port`, leaving an empty tab. Matching up front stops it being asked.
   * ARCHITECTURE.md section 8.
   */
  private async matchedUiVersion(tool: PerfettoVersion | undefined): Promise<string | undefined> {
    if (!tool) {
      return undefined;
    }
    let hosted = this.uiBuilds.get(tool.text);
    if (!hosted) {
      const host = perfettoHost();
      hosted = fetchUpstreamText(host, `/${tool.text}/`).then((html) => {
        if (html === undefined) {
          // A dev build, or one no longer kept. The current UI is the best available.
          this.output.warn(
            `[tp] no Perfetto UI build ${tool.text} on ${host}, so the UI cannot be matched to it`
          );
        }
        return html !== undefined;
      });
      this.uiBuilds.set(tool.text, hosted);
    }
    return (await hosted) ? tool.text : undefined;
  }

  /**
   * Log both versions, and say so when the binary is far enough behind to matter (see
   * `perfettoVersion.ts`). Not awaited, so it never holds up the load it is describing.
   */
  private async warnIfStale(tool: PerfettoVersion): Promise<void> {
    const ui = await this.perfettoUiVersion();
    // Both, always: the interesting cases are the ones below the warning bar.
    this.output.info(`[tp] trace_processor ${tool.text}, Perfetto UI ${ui?.text ?? "unknown"}`);
    if (!ui) {
      return;
    }
    const stale = describeStaleTool(tool, ui);
    if (!stale) {
      return;
    }
    this.output.warn(`[tp] ${stale}`);
    // Once per version: opening several rank merges must not stack identical popups.
    if (!this.warnedStale.has(tool.text)) {
      this.warnedStale.add(tool.text);
      detach(vscode.window.showWarningMessage(`VTune Lite: ${stale}`), this.output);
    }
  }

  /**
   * The UI's own release, looked up once per session. The promise is cached, not the result: two
   * opens close together would otherwise have the second read a value the first has not written.
   */
  private perfettoUiVersion(): Promise<PerfettoVersion | undefined> {
    if (!this.uiVersionPromise) {
      this.uiVersionPromise = (async () => {
        const html = await fetchUpstreamText(perfettoHost(), "/");
        return html ? parseUiVersion(html) : undefined;
      })();
    }
    return this.uiVersionPromise;
  }
}

/** The Perfetto UI host to ask about versions, from the one URL that names it. */
function perfettoHost(): string {
  return perfettoOrigin(PERFETTO_URL).replace(/^https?:\/\//, "");
}

/** A trace's size in bytes, or 0 when it cannot be read (the open below reports why). */
function traceSizeBytes(tracePath: string): number {
  try {
    return fs.statSync(tracePath).size;
  } catch {
    return 0;
  }
}
