/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as path from "path";
import { AsmListing, AsmViewState, isLinkedKernel, linkedFunction, viewStateOf } from "./asmListing";
import {
  PaneSource,
  SourceRun,
  chooseSourceFile,
  chooseSourceFolder,
  confirmSourceForPane,
  openSourceRef,
  readSourceForPane
} from "./sourceRef";
import { loadKernelDebugInfo } from "./kernelDebugInfo";
import { sanitizeSourceRef } from "./sourceRefValidate";
import { shortKernelName } from "./stallCsv";
import { StallReportPanel } from "./stallReportPanel";
import { detach, escapeAttr, escapeHtml, getNonce } from "./util";
import { noteRendered } from "./webviewAck";
import { NavHistory } from "./navHistory";

/** What the webview asks of the panel. */
interface AsmViewMessage {
  type:
    | "ready"
    | "rendered"
    | "readSource"
    | "chooseSourceFile"
    | "chooseSourceFolder"
    | "confirmSource"
    | "openSource"
    | "openAsmFile"
    | "openKernelAsm"
    | "navigate";
  /** `rendered`: the host message the webview just handled. */
  of?: string;
  /**
   * `readSource`, `chooseSourceFile`, `chooseSourceFolder`, `confirmSource`: the file as the
   * listing names it.
   */
  file?: string;
  /** `openSource`: a `{ file, line, column? }`, checked before use. */
  ref?: unknown;
  /** `openKernelAsm`: another kernel of this listing's process, one the listing names. */
  kernelId?: unknown;
  /** `openKernelAsm`: the shared function the link sits under, to show in the opened listing. */
  fn?: unknown;
  /** `navigate`: "back" or "forward". */
  dir?: unknown;
  /** `openKernelAsm`, `navigate`: what the tab shows as the reader leaves it, checked before use. */
  view?: unknown;
}

/** A place in the views' history: which listing, and the shared function it was showing. */
interface AsmNavEntry {
  key: string;
  runId: string;
  /** The `.asm` read: reopening passes it as `csv`, which keeps a multi-rank run's rank scope. */
  asmPath: string;
  device: number;
  pid: number;
  kernelId: number;
  fn?: string;
  /** The tab as it was left: restored when a step returns to it while it is still open. */
  view?: AsmViewState;
}

/**
 * A webview tab showing ONE kernel's disassembly from the `.asm` vtune-lite wrote, beside the
 * source it was compiled from: every instruction, its registers, its producers and its source
 * location, with rows and source lines sharing a colour per source line. Opened from a kernel
 * node in the results tree, from the EU-stall report's header, or by `vtuneLite.openAsm`.
 *
 * The host does all the reading and parsing (`asmAnalysis.ts`, `asmListing.ts`) and posts an
 * {@link AsmListing}; the page (`media/asmView/`) only draws it and asks for source text by
 * file name. That split is what lets the same page serve the standalone viewer later: there
 * a browser-side parser builds the listing and an HTTP host answers the same messages.
 *
 * The HTML is set once; the listing and each source file are `postMessage`s, so the page
 * keeps its own state (selection, the hidden pane) across them. One tab per (run, `.asm`).
 */
export class AsmViewPanel {
  private static readonly panels = new Map<string, AsmViewPanel>();
  /**
   * One history for every assembly tab, like the editor's Go Back: a link opens another kernel's
   * tab, so a per-tab history could never step back across it. Kept after a tab closes; stepping
   * to a closed one reopens it.
   */
  private static readonly history = new NavHistory<AsmNavEntry>((a, b) => a.key === b.key);
  /** Set while Back or Forward opens a listing, which must not be recorded as a new step. */
  private static navigating = false;

  /** Focus the panel for `key`, creating it if there is none. `fresh` is true when created. */
  static reveal(context: vscode.ExtensionContext, key: string, title: string): { panel: AsmViewPanel; fresh: boolean } {
    const existing = AsmViewPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active);
      return { panel: existing, fresh: false };
    }
    const created = new AsmViewPanel(context, key, title);
    AsmViewPanel.panels.set(key, created);
    return { panel: created, fresh: true };
  }

  /** Show the previous or the next entry of the history, reopening its tab if it was closed. */
  private static async step(forward: boolean): Promise<void> {
    // One step at a time: a second click while a closed tab reopens would clear `navigating`
    // under the first, whose `setResult` would then record a visit and drop the forward entries.
    if (AsmViewPanel.navigating) {
      return;
    }
    const entry = forward ? AsmViewPanel.history.forward() : AsmViewPanel.history.back();
    if (!entry) {
      return;
    }
    AsmViewPanel.navigating = true;
    try {
      const open = AsmViewPanel.panels.get(entry.key);
      if (open?.listing) {
        open.panel.reveal(open.panel.viewColumn ?? vscode.ViewColumn.Active);
        // The tab as the reader left it, else the function the link was under. Focusing that
        // function would select its first instruction and swap the source pane to its file.
        if (entry.view) {
          detach(open.post({ type: "restore", view: entry.view }), open.output);
        } else if (entry.fn) {
          detach(open.post({ type: "focus", fn: entry.fn }), open.output);
        }
      } else {
        const { runId, asmPath, device, pid, kernelId, fn } = entry;
        await vscode.commands.executeCommand("vtuneLite.openAsm", { runId, csv: asmPath, device, pid, kernelId, fn });
      }
    } finally {
      AsmViewPanel.navigating = false;
      AsmViewPanel.postNavState();
    }
  }

  /** Enable or disable every tab's Back and Forward buttons. */
  private static postNavState(): void {
    for (const panel of AsmViewPanel.panels.values()) {
      panel.postNav();
    }
  }

  /** Close every open assembly view (extension deactivate). */
  static disposeAll(): void {
    for (const panel of [...AsmViewPanel.panels.values()]) {
      panel.panel.dispose();
    }
    AsmViewPanel.panels.clear();
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private listing: AsmListing | undefined;
  private asmPath: string | undefined;
  private run: SourceRun | undefined;
  /** The run's id, which `vtuneLite.openAsm` needs to open a kernel this listing links to. */
  private runId: string | undefined;
  /** A shared function to show with the next listing post, then dropped: a restore stays put. */
  private focus: string | undefined;
  private output: vscode.LogOutputChannel | undefined;
  private webviewReady = false;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly key: string,
    title: string
  ) {
    this.panel = vscode.window.createWebviewPanel(
      "vtuneLite.asmView",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")]
      }
    );
    this.panel.webview.onDidReceiveMessage((m: AsmViewMessage) => void this.onMessage(m), undefined, this.disposables);
    this.panel.onDidDispose(() => {
      while (this.disposables.length) {
        this.disposables.pop()?.dispose();
      }
      AsmViewPanel.panels.delete(this.key);
    });
    this.panel.webview.html = this.page();
  }

  /**
   * Show `listing`, read from `asmPath`; `run` is where its sources are looked for, and `runId`
   * the open run that holds it. `focus`, a shared function of the listing, is scrolled to and its
   * first instruction selected, as when a link of another kernel's listing opened this one.
   */
  setResult(
    listing: AsmListing,
    asmPath: string,
    run: SourceRun,
    runId: string,
    output: vscode.LogOutputChannel,
    focus?: string
  ): void {
    this.listing = listing;
    this.asmPath = asmPath;
    this.run = run;
    this.runId = runId;
    this.output = output;
    this.focus = focus;
    this.panel.title = asmPanelTitle(listing);
    this.postListing();
    detach(this.postDebugInfo(), output);
    if (!AsmViewPanel.navigating) {
      const { device, pid, kernelId } = listing;
      AsmViewPanel.history.push({ key: this.key, runId, asmPath, device, pid, kernelId, fn: focus });
    }
    AsmViewPanel.postNavState();
  }

  private postNav(): void {
    detach(this.post({ type: "nav", back: AsmViewPanel.history.canBack, forward: AsmViewPanel.history.canForward }), this.output);
  }

  /** The listing, with the pending focus if any; nothing is lost before "ready", which replays. */
  private postListing(): void {
    if (!this.webviewReady || !this.listing) {
      return;
    }
    detach(this.post({ type: "listing", listing: this.listing, focus: this.focus }), this.output);
    this.focus = undefined;
  }

  private async onMessage(m: AsmViewMessage): Promise<void> {
    switch (m.type) {
      case "rendered":
        noteRendered("asmView", m.of);
        break;
      case "ready":
        // The script loaded after the first setResult, or the webview was restored: replay.
        this.webviewReady = true;
        this.postListing();
        this.postNav();
        await this.postDebugInfo();
        break;
      case "navigate":
        if (!AsmViewPanel.navigating) {
          this.recordView(m.view);
          await AsmViewPanel.step(m.dir === "forward");
        }
        break;
      case "readSource":
        if (typeof m.file === "string" && this.output) {
          this.postSource(m.file, await readSourceForPane(m.file, this.run, this.asmPath, this.output));
        }
        break;
      case "confirmSource":
        // "Show anyway": the host looks the file up again and asks, rather than taking a path
        // from the page.
        if (typeof m.file === "string" && this.output) {
          this.postSource(m.file, await confirmSourceForPane(m.file, this.run, this.asmPath, this.output));
        }
        break;
      case "chooseSourceFile":
        // The dialog starts where the lookup led, which the host works out again rather than
        // taking a path from the page.
        if (typeof m.file === "string" && this.output) {
          const file = m.file;
          const now = await readSourceForPane(file, this.run, this.asmPath, this.output);
          if (await chooseSourceFile(file, now.path, this.run, this.output)) {
            await this.reread(file);
          } else {
            this.postSource(file, now);
          }
        }
        break;
      case "chooseSourceFolder":
        if (this.run && this.output && typeof m.file === "string") {
          const file = m.file;
          await chooseSourceFolder(this.run, this.output, (rootDir, root) => {
            StallReportPanel.setSourceRoot(rootDir, root);
            detach(this.reread(file), this.output);
          });
        }
        break;
      case "openSource": {
        // Checked like the stall report's `command:` argument: the values came out of a capture.
        const ref = sanitizeSourceRef(m.ref);
        if (ref && this.output) {
          const file = ref.file;
          await openSourceRef(ref, this.run, this.output, (rootDir, root) => {
            StallReportPanel.setSourceRoot(rootDir, root);
            detach(this.reread(file), this.output);
          }, this.asmPath);
        }
        break;
      }
      case "openKernelAsm": {
        // The page asks by id alone; device and pid are this listing's, since shared functions
        // and their callers are kernels of one module in one process.
        const listing = this.listing;
        if (listing && this.runId && isLinkedKernel(listing, m.kernelId)) {
          // Back returns here as the tab was left, or, if it gets closed, at the function whose
          // link was followed rather than the top.
          this.recordView(m.view, { fn: linkedFunction(listing, m.fn) });
          detach(vscode.commands.executeCommand("vtuneLite.openAsm", {
            runId: this.runId,
            // Any path of this rank scopes the run to it (`scopeRunToRank`): without it a
            // multi-rank run opens unscoped, as a second tab for the same `.asm`.
            csv: this.asmPath,
            device: listing.device,
            pid: listing.pid,
            kernelId: m.kernelId,
            // The function the link was under: the opened listing scrolls to its code.
            fn: linkedFunction(listing, m.fn)
          }), this.output);
        }
        break;
      }
      case "openAsmFile":
        if (this.asmPath) {
          detach(vscode.commands.executeCommand("vscode.open", vscode.Uri.file(this.asmPath)), this.output);
        }
        break;
      default:
        break;
    }
  }

  /**
   * Store what the page posted it shows into the history's current entry, when that entry is
   * Store what the page posted it shows into the history's current entry: the reader is leaving
   * this tab. When the current entry is another tab, the reader switched here by its editor tab,
   * which records nothing, so this tab is recorded as a new visit first; otherwise Back from the
   * destination would skip it. `patch` overrides other fields of the entry.
   */
  private recordView(view: unknown, patch: Partial<AsmNavEntry> = {}): void {
    if (!this.listing || !this.runId || !this.asmPath) {
      return;
    }
    if (AsmViewPanel.history.current?.key !== this.key) {
      const { device, pid, kernelId } = this.listing;
      AsmViewPanel.history.push({ key: this.key, runId: this.runId, asmPath: this.asmPath, device, pid, kernelId });
    }
    const here = AsmViewPanel.history.current;
    if (here) {
      AsmViewPanel.history.replaceCurrent({ ...here, ...patch, view: viewStateOf(this.listing, view) });
    }
  }

  /** The source folder changed under an open pane: look the file up again. */
  private async reread(file: string): Promise<void> {
    if (this.output) {
      this.postSource(file, await readSourceForPane(file, this.run, this.asmPath, this.output));
    }
  }

  /**
   * Warn when the kernel's binary is there but carries no debug information: its source cannot
   * be shown, and the reader should know that rebuilding with `-g` is the fix, not a folder to
   * choose. One that cannot be read says only that, since nothing is known about `-g`, and logs
   * why. A run with no binary at all is a vtune-lite from before they were copied, and says
   * nothing: its `.asm` alone is what there is.
   */
  private async postDebugInfo(): Promise<void> {
    const asmPath = this.asmPath;
    if (!this.webviewReady || !asmPath) {
      return;
    }
    const load = await loadKernelDebugInfo(asmPath);
    if (this.asmPath !== asmPath) {
      return;
    }
    if (load.state === "none") {
      this.output?.info(`[asm] no debug information in ${load.binPath}`);
      await this.post({ type: "noDebugInfo", bin: path.basename(load.binPath) });
    } else if (load.state === "unreadable") {
      this.output?.warn(`[asm] cannot read the debug information in ${load.binPath}: ${load.reason}`);
      await this.post({ type: "noDebugInfo", bin: path.basename(load.binPath), unreadable: true });
    }
  }

  private postSource(file: string, source: PaneSource): void {
    if (source.kind === "text") {
      detach(this.post({ type: "source", file, path: source.path, lines: source.lines, stale: source.stale, outside: source.outside }), this.output);
    } else {
      detach(this.post({ type: "sourceUnavailable", file, reason: source.reason, path: source.path }), this.output);
    }
  }

  private async post(message: unknown): Promise<void> {
    if (!this.webviewReady) {
      return; // the listing is replayed on "ready"; nothing else is asked for before it
    }
    await this.panel.webview.postMessage(message);
  }

  private page(): string {
    const webview = this.panel.webview;
    const nonce = getNonce();
    const media = (...segments: string[]): vscode.Uri =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", ...segments));
    // One nonce'd script and nothing else; no inline handler, nothing fetched. Colours come
    // from the editor theme's CSS variables, so a theme change needs no repaint from here.
    const csp = [
      "default-src 'none'",
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${media("asmView", "asmView.css")}" />
  <title>${escapeHtml(this.panel.title)}</title>
</head>
<body>
  <header>
    <h1>Assembly <code id="kernel" class="kname"></code></h1>
    <span id="badges" class="badges"></span>
    <span id="note" class="note hidden"></span>
    <span class="tools">
      <label id="file-pick" class="file-pick hidden"><span>Source file</span><select id="files"></select></label>
      <button id="nav-back" class="btn" type="button" disabled title="${escapeAttr("Go back to the previous assembly view")}">&larr; Back</button>
      <button id="nav-forward" class="btn" type="button" disabled title="${escapeAttr("Go forward to the next assembly view")}">Forward &rarr;</button>
      <button id="toggle-source" class="btn" type="button" title="${escapeAttr("Show or hide the source pane")}">Hide source</button>
      <button id="open-asm" class="btn" type="button" title="${escapeAttr("Open the .asm file vtune-lite wrote, as text")}">Open .asm</button>
    </span>
  </header>
  <p id="shared-nav" class="shared-nav hidden"></p>
  <p id="message" class="message hidden"></p>
  <main>
    <section id="source" class="pane source" aria-label="Source">
      <div class="pane-head">
        <code id="source-title" class="source-title"></code>
        <span id="source-status" class="muted"></span>
        <span id="source-outside" class="lib-tag hidden">outside the workspace</span>
        <button id="source-action" class="btn hidden" type="button"></button>
      </div>
      <ol id="source-lines" class="src-lines"></ol>
    </section>
    <section id="listing" class="pane listing" aria-label="Instructions">
      <table>
        <thead><tr><th class="offset">Offset</th><th>Instruction</th><th class="src">Source</th></tr></thead>
        <tbody id="rows"></tbody>
      </table>
    </section>
  </main>
  <script nonce="${nonce}" src="${media("asmView", "asmView.js")}"></script>
</body>
</html>`;
  }
}

/** Tab title: the kernel, without its launch shape and shortened. */
export function asmPanelTitle(listing: AsmListing): string {
  return `Assembly: ${listing.sharedHost ? "Shared functions" : shortKernelName(listing.kernel)}`;
}
