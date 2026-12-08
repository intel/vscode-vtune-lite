/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import { InstanceSeries, PerfDrilldownModel, isModelError } from "./perfDrilldown";
import { bareKernelName, shortKernelName } from "./stallCsv";
import { detach, escapeAttr, escapeHtml, getNonce } from "./util";
import { noteRendered } from "./webviewAck";

/** What the webview asks of the panel. */
interface DrilldownMessage {
  type: "ready" | "rendered" | "select" | "openCsv" | "openAsm";
  /** `select`: the instance to chart, and the one to overlay (null clears it). */
  primary?: number;
  compare?: number | null;
  /** `openAsm`: which of the two charted instances. The panel knows which kernel that is. */
  which?: "primary" | "compare";
  /** `rendered`: the host message the webview just handled. */
  of?: string;
}

/**
 * The way from a chart to its kernel's disassembly (`perfAnalysis.asmHook`). `available`
 * decides whether the page offers it for an instance at all, so a capture without `asm/`
 * looks as it always did.
 */
export interface AsmHook {
  available(shown: InstanceSeries): Promise<boolean>;
  open(shown: InstanceSeries): Promise<void>;
}

/**
 * Which of the charted instances have a disassembly to open. Sent after the model, as its own
 * message: finding out can mean reading files, and the chart does not wait for that.
 */
interface AsmFlags {
  primary: boolean;
  compare: boolean;
}

const NO_ASM: AsmFlags = { primary: false, compare: false };

/**
 * Rebuild the model for another primary or compare instance. The CSV's index stays in memory
 * with it; the instances' rows are read from the file, hence the promise.
 */
export type ModelBuilder = (primary: number, compare: number | undefined) => Promise<PerfDrilldownModel | { error: string }>;

/**
 * A webview tab charting ONE kernel instance's metric counters from a perf capture
 * (`-k`/`-q`), opened from the kernel's per-kernel link in Perfetto or from the CSV in the
 * results tree. It replaces the `analyzeperfmetrics.py --http` server: the CSV is read in
 * the extension host, `perfDrilldown.ts` reduces it to a {@link PerfDrilldownModel}, and
 * `media/perfDrilldown/` renders that model as one SVG chart per unit group, with a
 * unit-sorted counter picker and a compare-instance picker. No
 * process, no port. When the run holds the kernel's disassembly (`--capture-assembly`), the
 * header's "Assembly" link and a compared pane's title open it in the assembly view.
 *
 * The HTML is set once; every change of selection is a `postMessage` of a new model,
 * so the webview keeps its own state (which counters are ticked) across it. One tab per
 * (run, CSV, instance the tab was opened on), so two kernels can be split side by side.
 */
export class PerfDrilldownPanel {
  private static readonly panels = new Map<string, PerfDrilldownPanel>();
  private static readonly shown = new vscode.EventEmitter<void>();
  /**
   * Fires each time a chart tab is shown, a reveal of an open one included. The Get Started
   * walkthrough ticks "How to: chart kernel metrics" on it. Static like {@link panels}, which
   * is what every path to a chart, tree icon or Perfetto link, goes through.
   */
  static readonly onDidShow = PerfDrilldownPanel.shown.event;

  /** Focus the panel for `key`, creating it if there is none. `fresh` is true when created. */
  static reveal(
    context: vscode.ExtensionContext,
    key: string,
    title: string,
    output: vscode.LogOutputChannel
  ): { panel: PerfDrilldownPanel; fresh: boolean } {
    PerfDrilldownPanel.shown.fire();
    const existing = PerfDrilldownPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active);
      return { panel: existing, fresh: false };
    }
    const created = new PerfDrilldownPanel(context, key, title, output);
    PerfDrilldownPanel.panels.set(key, created);
    return { panel: created, fresh: true };
  }

  /** Close the drilldown tabs where `owned(csvPath)` is true,
   * i.e. if the CSV is part of the set of files being closed. */
  static disposeWhere(owned: (csvPath: string) => boolean): void {
    for (const panel of [...PerfDrilldownPanel.panels.values()]) {
      if (panel.csvPath !== undefined && owned(panel.csvPath)) {
        panel.panel.dispose();
      }
    }
  }

  /** Close every open drilldown (extension deactivate). */
  static disposeAll(): void {
    for (const panel of [...PerfDrilldownPanel.panels.values()]) {
      panel.panel.dispose();
    }
    PerfDrilldownPanel.panels.clear();
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private model: PerfDrilldownModel | undefined;
  private build: ModelBuilder | undefined;
  private csvPath: string | undefined;
  private asm: AsmHook | undefined;
  private asmFlags: AsmFlags = NO_ASM;
  private webviewReady = false;
  /** Bumped by every new result, so a build that finishes after a later pick is dropped. */
  private generation = 0;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly key: string,
    title: string,
    private readonly output: vscode.LogOutputChannel
  ) {
    this.panel = vscode.window.createWebviewPanel(
      "vtuneLite.perfDrilldown",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")]
      }
    );
    this.panel.webview.onDidReceiveMessage((m: DrilldownMessage) => this.onMessage(m), undefined, this.disposables);
    this.panel.onDidDispose(() => {
      while (this.disposables.length) {
        this.disposables.pop()?.dispose();
      }
      PerfDrilldownPanel.panels.delete(this.key);
    });
    this.panel.webview.html = this.page();
  }

  /**
   * Chart `model`; `build` answers the pickers, `csvPath` the "Open CSV" link, `asm` the
   * "Assembly" one (absent when the run holds no disassembly).
   */
  setResult(model: PerfDrilldownModel, build: ModelBuilder, csvPath: string, asm?: AsmHook): void {
    const generation = ++this.generation;
    this.build = build;
    this.csvPath = csvPath;
    this.asm = asm;
    detach(this.show(model, generation), this.output);
  }

  /**
   * Post `model` at once, then its assembly flags when they are known, unless a later result
   * overtook the lookup. The chart never waits for `asm/`: the links simply appear a moment
   * after it on a run where finding them takes one.
   */
  private async show(model: PerfDrilldownModel, generation: number): Promise<void> {
    this.model = model;
    this.asmFlags = NO_ASM;
    this.panel.title = panelTitle(model);
    await this.post({ type: "model", model, csvPath: this.csvPath, asm: NO_ASM });
    if (!this.asm) {
      return;
    }
    const flags = await this.flagsFor(model);
    if (generation !== this.generation) {
      return;
    }
    this.asmFlags = flags;
    if (flags.primary || flags.compare) {
      await this.post({ type: "asm", asm: flags });
    }
  }

  private async flagsFor(model: PerfDrilldownModel): Promise<AsmFlags> {
    const asm = this.asm;
    if (!asm) {
      return NO_ASM;
    }
    try {
      return {
        primary: await asm.available(model.primary),
        compare: model.compare ? await asm.available(model.compare) : false
      };
    } catch {
      return NO_ASM; // an unreadable asm/ only costs the links
    }
  }

  private onMessage(m: DrilldownMessage): void {
    switch (m.type) {
      case "rendered":
        noteRendered("perfDrilldown", m.of);
        break;
      case "ready":
        // The script loaded after the first setResult, or the webview was restored: replay.
        this.webviewReady = true;
        if (this.model && this.csvPath) {
          detach(this.post({ type: "model", model: this.model, csvPath: this.csvPath, asm: this.asmFlags }), this.output);
        }
        break;
      case "select": {
        if (!this.build || typeof m.primary !== "number") {
          return;
        }
        const compare = typeof m.compare === "number" ? m.compare : undefined;
        detach(this.select(m.primary, compare), this.output);
        break;
      }
      case "openCsv":
        if (this.csvPath) {
          detach(vscode.commands.executeCommand("vscode.open", vscode.Uri.file(this.csvPath)), this.output);
        }
        break;
      case "openAsm": {
        // The page says only which chart was meant; the kernel is the panel's own model's.
        const shown = m.which === "compare" ? this.model?.compare : this.model?.primary;
        if (shown && this.asm) {
          detach(this.asm.open(shown), this.output);
        }
        break;
      }
      default:
        break;
    }
  }

  /** Answer a picker: the build reads the instances' rows from disk, so it may be overtaken. */
  private async select(primary: number, compare: number | undefined): Promise<void> {
    const build = this.build;
    if (!build) {
      return;
    }
    const generation = ++this.generation;
    const next = await build(primary, compare);
    if (generation !== this.generation) {
      return;
    }
    if (isModelError(next)) {
      detach(this.post({ type: "message", text: next.error }), this.output);
    } else {
      await this.show(next, generation);
    }
  }

  private async post(message: unknown): Promise<void> {
    if (!this.webviewReady) {
      return; // the model is replayed on "ready"; nothing else is posted before it
    }
    await this.panel.webview.postMessage(message);
  }

  private page(): string {
    const webview = this.panel.webview;
    const nonce = getNonce();
    const media = (...segments: string[]): vscode.Uri =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", ...segments));
    // Two nonce'd scripts and nothing else: the chart (plain script, exposes one global) and the
    // panel (module, drives the controls). No inline handler, nothing fetched.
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
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${media("vendor", "codicon.css")}" />
  <link rel="stylesheet" href="${media("perfDrilldown", "perfDrilldown.css")}" />
  <title>${escapeHtml(this.panel.title)}</title>
</head>
<body>
  <header>
    <h1>Metrics <code id="kernel" class="kname"></code></h1>
    <span id="badges" class="badges"></span>
    <a id="open-asm" class="hidden" href="#" title="${escapeAttr("Open this kernel's disassembly beside its source")}">Assembly</a>
    <a id="open-csv" href="#" title="${escapeAttr("Open the metrics CSV this chart was read from")}">Open CSV</a>
  </header>
  <section class="controls">
    <label class="control"><span>Kernel instance</span><vscode-single-select id="primary" combobox></vscode-single-select></label>
    <label class="control"><span>Compare with</span><vscode-single-select id="compare" combobox></vscode-single-select></label>
    <label class="control grow"><span>Counters</span><vscode-multi-select id="counters"></vscode-multi-select></label>
    <span class="control-buttons">
      <vscode-button id="all" secondary>All</vscode-button>
      <vscode-button id="none" secondary>None</vscode-button>
    </span>
    <span id="layout" class="control-buttons hidden" title="${escapeAttr("Draw both instances on one chart, the compare instance dashed, instead of side by side")}">
      <vscode-checkbox id="overlay" label="Overlay"></vscode-checkbox>
    </span>
  </section>
  <p id="candidates-note" class="candidates-note hidden"></p>
  <p id="message" class="message hidden"></p>
  <div id="chart" class="charts"></div>
  <script nonce="${nonce}" src="${media("perfDrilldown", "chart.js")}"></script>
  <script type="module" nonce="${nonce}" src="${media("vendor", "vscode-elements.js")}"></script>
  <script type="module" nonce="${nonce}" src="${media("perfDrilldown", "perfDrilldown.js")}"></script>
</body>
</html>`;
  }
}

/** Tab title: the kernel, without its launch shape and shortened, and its instance. */
export function panelTitle(model: PerfDrilldownModel): string {
  return `Metrics: ${shortKernelName(bareKernelName(model.primary.kernel))} #${model.primary.globalInstanceId}`;
}
