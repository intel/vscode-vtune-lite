/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import { getNonce } from "./util";
import { KernelTiming, formatTimingValue } from "./deviceTiming";
import { AsmToken, registerClass, tokenizeInstruction } from "./genAsm";
import { KernelRef, ListingRow, isSharedHost } from "./kernelAsm";
import {
  COL_ACTIVE,
  Dependency,
  STALL_TYPES,
  StallKernelId,
  StallRow,
  StallType,
  offsetValue,
  parseOffset,
  parseSourceRef,
  rowBreakdown,
  rowTotal,
  topStalledRows
} from "./stallCsv";

/**
 * One block of parsed stall data: one kernel of one device's CSV. A report has several when
 * the kernel ran on more than one device.
 */
export interface StallDeviceModel {
  /** Device index from `metrics_<N>.csv`, when the name follows the convention. */
  index?: number;
  types: StallType[];
  /** The sampled instructions: every count and share on the page is relative to these. */
  rows: StallRow[];
  /**
   * What the table lists, in offset order: the whole kernel when the capture wrote a
   * disassembly, else {@link rows} alone (see `kernelAsm.buildListing`).
   */
  listing: ListingRow[];
  /**
   * Whether the run holds this block's `.asm`, which is what the "Assembly" link opens. Not
   * the same as {@link listing} holding the whole kernel: a kernel past the report's row cap
   * is never merged, one sampled at every instruction has no unsampled row to show for it,
   * and a `.asm` that does not line up with the CSV is left out of the listing.
   */
  hasAsm: boolean;
}

/** Everything the panel needs to render one kernel's stall analysis. */
export interface StallReportModel {
  runId: string;
  /** The kernel this report is about; every row shown belongs to it. */
  kernel: string;
  devices: StallDeviceModel[];
  /** This kernel's row from `device_timing.txt`, when the run recorded one. */
  timing?: KernelTiming;
  /** The run's recorded source folder (see `sourceRef.ts`). */
  sourceRoot?: string;
  /** The shared functions this kernel calls, or, for the pseudo-kernel, holds. */
  shared?: StallSharedInfo;
}

/**
 * Where a report meets the shared (non-inlined) functions: their samples are the pseudo-kernel's
 * (`kernelAsm.SHARED_HOST_KERNEL`), never the calling kernel's, so each side says where the
 * other is.
 */
export interface StallSharedInfo {
  /** "caller": this kernel calls {@link functions}; "host": this is the pseudo-kernel holding them. */
  role: "caller" | "host";
  /** The pseudo-kernel, in this kernel's process. */
  host: KernelRef;
  /** A CSV holding the pseudo-kernel's block, which scopes the link to its rank; absent when none does. */
  csv?: string;
  functions: StallSharedFunction[];
}

/** One shared function, with the stall events sampled in it (every caller's together). */
export interface StallSharedFunction {
  name: string;
  start: number;
  end: number;
  events: number;
  /** In the pseudo-kernel's report: the sampled kernels calling it. */
  callers?: KernelRef[];
}

/** What {@link StallReportPanel.onDidActivate} reports: which report became active. */
export interface StallPanelActivation {
  runId: string;
  /** The kernel by its ids, which is how the tree's nodes know it. */
  kernel: StallKernelId;
}

/**
 * A webview tab showing ONE kernel's EU-stall analysis: its instructions in offset order
 * with disassembly, stall counts as shares of the kernel's totals, and a bar
 * splitting each row's stalls by reason. The instructions the sampler never caught
 * are listed too, muted and countless, when the capture wrote the kernel's disassembly
 * (see `kernelAsm.ts`); without one the listing is sparse and offsets jump.
 *
 * One tab per (run, kernel), so tabs can be split to compare kernels. Clicking an
 * instruction opens its stall breakdown and, when the CSV has one, the list of
 * instructions it depends on; `media/stallReport/stallReport.js` owns every reaction to a
 * click or a hover (which rows are open, which is selected, which producers and which
 * registers light up), through plain classes it toggles: there is no CSS `:has()`
 * anywhere in this panel. The CSP forbids inline `style=`, so colours and per-row
 * geometry that DO vary with the data ship as generated classes: see {@link colorClass}
 * and {@link DynamicRules}.
 */
export class StallReportPanel {
  private static readonly panels = new Map<string, StallReportPanel>();
  private static readonly activated = new vscode.EventEmitter<StallPanelActivation>();
  private static readonly shown = new vscode.EventEmitter<void>();
  /** Fires each time a stall report is rendered, or an open tab that holds one is revealed:
   *  never for a tab still loading or one whose CSV could not be read. The Get Started
   *  walkthrough ticks its "Explore kernel metrics" step on it. */
  static readonly onDidShow = StallReportPanel.shown.event;

  /**
   * Focus the panel for one kernel of one run, creating it if there is none. Keyed by run AND
   * kernel (its device, pid and kernel id, never its name), so a second kernel adds a tab rather than
   * replacing the first, two kernels of one name included. `kernel` is what the header shows
   * until {@link rename} knows better.
   *
   * `rendered` is true when the panel already holds this kernel's listing, so the caller
   * can skip re-reading the CSV and leave the reader's scroll position and open expanders
   * alone. {@link invalidateAll} clears it when the capture may have changed on disk.
   */
  static reveal(
    context: vscode.ExtensionContext,
    runId: string,
    id: StallKernelId,
    kernel: string,
    title: string
  ): { panel: StallReportPanel; rendered: boolean } {
    const key = panelKey(runId, id);
    const existing = StallReportPanel.panels.get(key);
    if (existing) {
      // Its own column: revealing must not yank a tab out of the reader's split group.
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active);
      // A tab that already shows a report counts as one shown; a new or failed one waits for
      // setResult, so an unreadable CSV never completes the walkthrough step.
      if (existing.model !== undefined) {
        StallReportPanel.shown.fire();
      }
      return { panel: existing, rendered: existing.model !== undefined };
    }
    const created = new StallReportPanel(context, runId, key, id, kernel, title);
    StallReportPanel.panels.set(key, created);
    return { panel: created, rendered: false };
  }

  /** Fires as a stall tab becomes active, so the results tree can follow it. */
  static readonly onDidActivate = StallReportPanel.activated.event;

  /**
   * Mark every open report as needing a re-read, so the next reveal re-renders it from
   * disk. Called when the results tree re-reads a capture: a re-run into the same path
   * changes the CSV under an already-open tab, which would otherwise keep showing the
   * previous run's numbers.
   */
  static invalidateAll(): void {
    for (const panel of StallReportPanel.panels.values()) {
      panel.model = undefined;
    }
  }

  /**
   * Re-render the open reports of the capture at `rootDir` with a new source root, as a theme
   * change does. The root is per folder, so every rank's report of a distributed capture
   * (`panel.runId` is `<rootDir>#rank_N`) redraws.
   */
  static setSourceRoot(rootDir: string, sourceRoot: string | undefined): void {
    for (const panel of StallReportPanel.panels.values()) {
      if (panel.runId.replace(/#rank_\d+$/, "") === rootDir && panel.model) {
        panel.setResult({ ...panel.model, sourceRoot });
      }
    }
  }

  /** Close the report tabs where `owned(runFolder)` is true,
   * i.e. the tabs are part of the set of files being closed. */
  static disposeWhere(owned: (rootDir: string) => boolean): void {
    for (const panel of [...StallReportPanel.panels.values()]) {
      // Strip the rank suffix: `/tmp/run#rank_1` is the folder `/tmp/run`.
      if (owned(panel.runId.replace(/#rank_\d+$/, ""))) {
        panel.panel.dispose();
      }
    }
  }

  /** Close every open report panel (extension deactivate). */
  static disposeAll(): void {
    for (const panel of [...StallReportPanel.panels.values()]) {
      panel.panel.dispose();
    }
    StallReportPanel.panels.clear();
    StallReportPanel.activated.dispose();
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly styleUri: vscode.Uri;
  private readonly scriptUri: vscode.Uri;
  private readonly disposables: vscode.Disposable[] = [];
  /** Last rendered model, so a theme change can repaint with the new steps. */
  private model: StallReportModel | undefined;

  private constructor(
    context: vscode.ExtensionContext,
    private readonly runId: string,
    private readonly key: string,
    private readonly id: StallKernelId,
    private kernel: string,
    title: string
  ) {
    this.panel = vscode.window.createWebviewPanel(
      "vtuneLite.stallReport",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        // Scripts drive selection (see media/stallReport/stallReport.js): which
        // instruction is open, which is selected, and which producer rows are lit for it.
        // The script is one delegated click handler that adds and removes classes: it
        // reads no input and makes no requests, and the CSP allows nothing but that one
        // nonce'd file.
        enableScripts: true,
        enableCommandUris: [
          "vtuneLite.openSourceRef",
          "vtuneLite.chooseSourceFolder",
          "vtuneLite.openAsm",
          // The links between a kernel and its shared functions; the handler rebuilds the argument.
          "vtuneLite.stallAnalysis"
        ],
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")]
      }
    );
    this.styleUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "media", "stallReport", "stallReport.css")
    );
    this.scriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "media", "stallReport", "stallReport.js")
    );
    // Mark colors are baked into the HTML at render time (see markColor), so a
    // theme switch has to repaint an already-open panel.
    this.disposables.push(
      vscode.window.onDidChangeActiveColorTheme(() => {
        if (this.model) {
          this.setResult(this.model);
        }
      })
    );
    // Only when ACTIVE: a tab merely becoming visible (the other pane of a split) must
    // not move the tree's selection out from under the tab in use.
    this.disposables.push(
      this.panel.onDidChangeViewState((e) => {
        if (e.webviewPanel.active) {
          StallReportPanel.activated.fire({ runId: this.runId, kernel: this.id });
        }
      })
    );
    this.panel.onDidDispose(() => {
      while (this.disposables.length) {
        this.disposables.pop()?.dispose();
      }
      StallReportPanel.panels.delete(this.key);
    });
  }

  /** Show a placeholder while the CSVs are read. */
  setRunning(): void {
    this.panel.webview.html = this.page("<p class=\"note\">Reading stall data…</p>");
  }

  /** Name the kernel once the CSV has said what it is: a trace link names it by id alone. */
  rename(kernel: string, title: string): void {
    this.kernel = kernel;
    this.panel.title = title;
  }

  /**
   * Show an explanatory message in place of a listing (no data, no samples, …). `shared` keeps the
   * shared-function note: a kernel with no samples of its own may still have them there.
   */
  setMessage(message: string, note?: string, shared?: StallSharedInfo): void {
    this.panel.webview.html = this.page(
      `<p class="message">${escapeHtml(message)}</p>` + renderShared(this.runId, shared, this.id),
      note
    );
  }

  /** Render the stall listing. Recording `model` also marks the panel as rendered. */
  setResult(model: StallReportModel): void {
    this.model = model;
    StallReportPanel.shown.fire();
    this.render(model);
  }

  private render(model: StallReportModel): void {
    // Body FIRST: it registers the per-row bar geometry that page() then emits into
    // the nonce'd <style> block.
    const rules = new DynamicRules();
    const body = renderShared(model.runId, model.shared, this.id) + renderBody(model, rules, this.id);
    this.panel.webview.html = this.page(body, summaryNote(model), rules, renderAsmLinks(model, this.id) + renderSourceRoot(model));
  }

  /** The header's name: the pseudo-kernel's says nothing to the reader, so it is named by what it holds. */
  private title(): string {
    return isSharedHost(this.kernel) ? "Shared functions" : this.kernel;
  }

  private page(body: string, note?: string, rules?: DynamicRules, headerExtra = ""): string {
    const nonce = getNonce();
    // The stylesheet is a webview resource; only the per-row bar geometry is generated,
    // and that needs the nonce. `script-src` names the nonce alone, so the one selection
    // script is the only code that can run: no inline handler, and nothing fetched from
    // anywhere.
    const csp = [
      "default-src 'none'",
      `style-src ${this.panel.webview.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${this.styleUri}" nonce="${nonce}" />
  <style nonce="${nonce}">${typeColorRules()}
${rules ? rules.toCss() : ""}</style>
</head>
<body>
  <header>
    <h1>EU Stall <code class="kname"><span class="kname-text">${escapeHtml(this.title())}</span><span
      class="kname-full">${escapeHtml(this.kernel)}</span></code></h1>
    ${note ? `<span class="note" title="${escapeAttr(NOTE_TOOLTIP)}">${escapeHtml(note)}</span>` : ""}
    ${headerExtra}
  </header>
  <main>${body}</main>
  <script nonce="${nonce}" src="${this.scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * The header's source-folder control. The button is an anchor on a `command:` URI, like the
 * rows' links, so it needs no script; the path is clipped from the left (its tail is what says anything).
 */
function renderSourceRoot(model: StallReportModel): string {
  const args = encodeURIComponent(JSON.stringify([{ runId: model.runId }]));
  const where = model.sourceRoot
    ? `<code class="srcroot-path" title="${escapeAttr(model.sourceRoot)}"><bdi>${escapeHtml(model.sourceRoot)}</bdi></code>`
    : "<span class=\"srcroot-path muted\">not set</span>";
  return (
    "<span class=\"srcroot\"><span>Sources</span>" +
    where +
    `<a class="btn" href="command:vtuneLite.chooseSourceFolder?${args}" title="${escapeAttr(SOURCE_ROOT_TOOLTIP)}">` +
    `${model.sourceRoot ? "Change..." : "Choose folder..."}</a></span>`
  );
}

/**
 * The "Assembly" link, shown when the run holds this kernel's `.asm`: the whole kernel in the
 * assembly view, addressed by (device, pid, kernel id) as invariant 12 wants, never by name.
 * A report is one kernel on one device, so there is one link. A `command:` URI like the source
 * links, so no script is involved.
 */
function renderAsmLinks(model: StallReportModel, id: StallKernelId): string {
  if (!model.devices.some((d) => d.hasAsm)) {
    return "";
  }
  const args = encodeURIComponent(
    JSON.stringify([{ runId: model.runId, kernel: model.kernel, device: id.device, pid: id.pid, kernelId: id.kernelId }])
  );
  return `<a class="btn asm-link" href="command:vtuneLite.openAsm?${args}" title="${escapeAttr(ASM_LINK_TOOLTIP)}">Assembly</a>`;
}

/**
 * The note tying a kernel to its shared functions. A caller's samples inside a shared function
 * are not in its own block: the CSV puts them in the pseudo-kernel's, summed over every caller,
 * and without this the hottest code of the kernel would be missing from its report unannounced.
 * The pseudo-kernel's report lists its functions with their counts and their callers instead.
 */
function renderShared(runId: string, shared: StallSharedInfo | undefined, id: StallKernelId): string {
  if (!shared) {
    return "";
  }
  const link = (kernel: KernelRef, label: string): string => {
    const args = encodeURIComponent(
      JSON.stringify([{ runId, device: id.device, pid: id.pid, kernelId: kernel.kernelId, csv: shared.csv }])
    );
    return `<a href="command:vtuneLite.stallAnalysis?${args}" title="${escapeAttr(
      `Open the stall report of ${kernel.kernel} (kernel id ${kernel.kernelId})`
    )}">${escapeHtml(label)}</a>`;
  };
  const range = (f: StallSharedFunction): string => `[0x${f.start.toString(16)}-0x${f.end.toString(16)})`;
  const events = (f: StallSharedFunction): string => plural(f.events, "stall event");
  if (shared.role === "caller") {
    const items = shared.functions
      .map((f) => `<li><code>${escapeHtml(f.name)}</code> <span class="muted">${range(f)}</span>: ${events(f)}</li>`)
      .join("");
    // Linked only when the CSV has the pseudo-kernel's block: otherwise there is no report to open.
    const where = shared.csv ? link(shared.host, "Shared functions") : "Shared functions";
    return (
      "<section class=\"shared-note\"><p>This kernel calls shared functions the compiler did not " +
      `inline. Their samples are not in this report: they are under ${where}, summed over every ` +
      `kernel that calls them.</p><ul>${items}</ul></section>`
    );
  }
  const items = shared.functions
    .map((f) => {
      const callers = f.callers && f.callers.length > 0
        ? f.callers.map((c) => link(c, c.kernel)).join(", ")
        : "no sampled kernel";
      return `<li><code>${escapeHtml(f.name)}</code> <span class="muted">${range(f)}</span>: ${events(f)}, called by ${callers}</li>`;
    })
    .join("");
  return (
    "<section class=\"shared-note\"><p>Functions the compiler did not inline, shared by the kernels that " +
    `call them (<code>${escapeHtml(shared.host.kernel)}</code>). A sample in one is counted here, ` +
    "whichever kernel called it, and not in that kernel's report.</p>" +
    (items ? `<ul>${items}</ul>` : "") +
    "</section>"
  );
}

const ASM_LINK_TOOLTIP =
  "Open the kernel's whole disassembly beside its source, with every instruction and not " +
  "only the sampled ones.";

const SOURCE_ROOT_TOOLTIP =
  "Folder to search for this capture's kernel sources when a file is not beside the profiled " +
  "application.";

/** What the header count means; both plausible misreadings of it are wrong. */
const NOTE_TOOLTIP =
  "Instructions this kernel has stall data for: the ones the sampler caught at least " +
  "once. Sampling is periodic, so an instruction that ran may never have been caught; " +
  "those are listed without counts when the capture holds the kernel's disassembly, and " +
  "absent otherwise. Not a count of samples (see the legend) and not the kernel's length.";

/** One tab per kernel per run, the kernel by device, pid and kernel id. The separator is a NUL, which no directory name holds. */
function panelKey(runId: string, id: StallKernelId): string {
  return `${runId}\u0000${id.device}\u0000${id.pid}\u0000${id.kernelId}`;
}

/**
 * Title-bar summary. "instructions sampled", not "sampled instructions": the number is
 * the table's row count — distinct instructions the sampler ever caught — NOT a count of
 * samples (the legend's "N samples") and not the kernel's length.
 */
function summaryNote(model: StallReportModel): string {
  let instructions = 0;
  for (const device of model.devices) {
    instructions += device.rows.length;
  }
  return `${instructions.toLocaleString("en-US")} instruction${
    instructions === 1 ? "" : "s"
  } sampled`;
}

/**
 * This kernel's `device_timing.txt` row as a header block. It answers "is this kernel
 * worth tuning", which the stall counts cannot: they are only ever relative to the
 * kernel's own samples. Absent when the capture did not ask for `-d`.
 */
function renderTiming(timing: KernelTiming): string {
  // Whatever columns the report carried, labelled as it labelled them: a metric added
  // upstream lands here with no change, so this names none of them.
  return (
    "<div class=\"ktiming\">" +
    timing.columns
      .map(
        (column) =>
          "<span class=\"kt\">" +
          `<span class="kt-label">${escapeHtml(column.label)}</span>` +
          `<span class="kt-value">${escapeHtml(formatTimingValue(column.value))}</span></span>`
      )
      .join("") +
    "</div>"
  );
}

function plural(n: number, noun: string): string {
  return `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * `1,234 (12%)` — a count with its share of `total`. A non-zero count below 0.5%
 * shows as `<1%`, since `0%` would read as "no data"; a true zero stays `0%`.
 */
function withShare(count: number, total: number): string {
  const share = total > 0 ? (count / total) * 100 : 0;
  const pct = count > 0 && share < 0.5 ? "&lt;1" : String(Math.round(share));
  return `${count.toLocaleString("en-US")} <span class="pct">(${pct}%)</span>`;
}

/**
 * What a source link carries besides the location: the run, and the kernel by (device, pid,
 * kernel id), whose binary names the file's full path (`sourceRef.kernelAsmPath`).
 */
type SourceLinkScope = { runId: string } & Partial<StallKernelId>;

function renderBody(model: StallReportModel, rules: DynamicRules, id: StallKernelId): string {
  const parts: string[] = [];
  if (model.timing) {
    parts.push(renderTiming(model.timing));
  }
  // Sections are labelled only when there is more than one: one kernel, one block per device.
  const multiDevice = model.devices.length > 1;
  // The device's position, not its `index`: the register scopes only have to be
  // distinct within this render, and `index` is optional.
  model.devices.forEach((device, ordinal) => {
    // Table before legend: what the legend may advertise comes back from rendering the
    // table, which is the only place that knows which rows survived MAX_ROWS and whether
    // any register repeats. The legend must not offer an interaction that is not there
    // (a capture IGA could not decode is all `unknown`).
    // A device block's own index: its listing (and binary) is that device's. Without one, the
    // device is left out and the triple matches only when one device holds the kernel.
    const scope: SourceLinkScope = { runId: model.runId, device: device.index, pid: id.pid, kernelId: id.kernelId };
    const { html: table, facts } = renderTable(device, ordinal, scope, rules);
    const heading = multiDevice ? `<h2>Device #${device.index ?? "?"}: ${describeCoverage(facts)}</h2>` : "";
    // One container per device: it keeps a device's legend with its table, and it is what the
    // listing toggle's selector targets. The toggle itself is panel-wide, so a multi-device
    // report moves every table at once (see `media/stallReport/stallReport.js`).
    parts.push(
      "<section class=\"device\">" +
        `${heading}${renderTotals(device.types, device.rows, facts)}\n` +
        `${renderHotspots(device, ordinal, facts, rules)}\n${table}</section>`
    );
  });
  return parts.join("\n");
}

/** "43 of 75 instructions sampled", or just "43 instructions sampled" without a listing. */
function describeCoverage(facts: ListingFacts): string {
  const sampled = facts.sampled.toLocaleString("en-US");
  const shown = facts.shown.toLocaleString("en-US");
  return facts.full
    ? `${sampled} of ${shown} instructions sampled`
    : `${plural(facts.sampled, "instruction")} sampled`;
}

/**
 * The top stalled instructions as horizontal bars, most stalled on top: the
 * listing is in offset order, so this is where the reader sees what to optimize first.
 * Bar length is the row's stall count against the worst row's, and each bar is split by
 * stall type in the legend's colours. Clicking an offset opens that row in the listing
 * below (`media/stallReport/stallReport.js`); a row the cap dropped gets no link.
 * Absent with fewer than two stalled rows, where a ranking says nothing.
 */
function renderHotspots(
  device: StallDeviceModel,
  deviceOrdinal: number,
  facts: ListingFacts,
  rules: DynamicRules
): string {
  const top = topStalledRows(device.rows, device.types);
  if (top.length < 2) {
    return "";
  }
  const max = rowTotal(top[0], device.types);
  const bars = top
    .map((row) => {
      const stalls = rowTotal(row, device.types);
      const offset = offsetValue(row.offset);
      const label = escapeHtml(row.offset.trim());
      const link =
        offset !== undefined && facts.rendered.has(offset)
          ? `<button type="button" class="hot-offset" data-jump="${rowKey(deviceOrdinal, offset)}" ` +
            `title="${escapeAttr(`Show ${row.offset.trim()} in the listing`)}">${label}</button>`
          : `<span class="hot-offset">${label}</span>`;
      const width = rules.add(`width:${Math.max((stalls / max) * 100, 0.5).toFixed(1)}%`);
      return (
        `<div class="hot-row" title="${escapeAttr(row.instruction)}">${link}` +
        `<span class="hot-bar"><span class="hot-fill ${width}">${renderMixBar(row, device.types, rules)}</span></span>` +
        `<span class="hot-count">${stalls.toLocaleString("en-US")}</span></div>`
      );
    })
    .join("");
  return (
    "<details class=\"hotspots\" open><summary>" +
    `Top ${top.length} stalled instructions</summary>` +
    `<div class="hot-chart">${bars}</div></details>`
  );
}

/**
 * This kernel's totals on two lines, so every percentage on a line shares one
 * denominator: the stalled share of all samples, then each type's share of the
 * stalls. Also the colour legend. The Active share is not shown: the count
 * misleads, since an instruction never sampled is more active than any sampled one.
 *
 * `facts.hasRegisters` adds the register-highlighting hint. Off when this device's listing
 * has nothing to hover, so the legend never describes an interaction the reader
 * cannot find.
 */
function renderTotals(types: StallType[], rows: StallRow[], facts: ListingFacts): string {
  const totals = new Map<string, number>();
  let stalls = 0;
  let active = 0;
  for (const row of rows) {
    active += row.events[COL_ACTIVE] ?? 0;
    for (const entry of rowBreakdown(row, types)) {
      totals.set(entry.type.key, (totals.get(entry.type.key) ?? 0) + entry.count);
      stalls += entry.count;
    }
  }
  const samples = active + stalls;
  const present = types
    .filter((t) => (totals.get(t.key) ?? 0) > 0)
    .sort((a, b) => (totals.get(b.key) ?? 0) - (totals.get(a.key) ?? 0));

  const split =
    "<div class=\"totals-line\">" +
    `<span class="totals-label">${samples.toLocaleString("en-US")} samples</span>` +
    "<span class=\"key\" title=\"Samples where an EU was stalled, for any reason\">" +
    `<i class="swatch stalled"></i>Stalled <b>${withShare(stalls, samples)}</b></span>` +
    "</div>";

  const hint =
    renderListingToggle(facts) +
    (facts.hasRegisters ? regHint(facts.full) : "") +
    (facts.hasDependencies ? DEP_HINT : "");
  if (present.length === 0) {
    return `<div class="legend">${split}${hint}</div>`;
  }
  const breakdown =
    "<div class=\"totals-line\">" +
    `<span class="totals-label">of ${stalls.toLocaleString("en-US")} stalls</span>` +
    present.map((t) => key(t, totals.get(t.key) ?? 0, stalls)).join("") +
    "</div>";
  return `<div class="legend">${split}${breakdown}${hint}</div>`;
}

/**
 * The control that hides the instructions the sampler never caught. Absent when there are
 * none to hide. A real checkbox, so it is reachable and announced for free;
 * `media/stallReport/stallReport.js` mirrors it onto the table's class.
 */
function renderListingToggle(facts: ListingFacts): string {
  if (!facts.full) {
    return "";
  }
  return (
    "<div class=\"totals-line legend-hint\"><span class=\"totals-label\">listing</span>" +
    "<label class=\"toggle\"><input type=\"checkbox\" class=\"show-unsampled\" checked /> " +
    "Show the instructions that were never sampled</label>" +
    `<span class="key">${escapeHtml(describeCoverage(facts))}</span></div>`
  );
}

/**
 * How to use the register highlighting. Hovering is not a discoverable affordance on
 * its own — the operands carry no decoration at rest, by design (see `.reg` in the
 * stylesheet), so the legend says it outright, and says its reach: the rows the listing
 * holds, which is the whole kernel only when there was a disassembly to read.
 */
function regHint(full: boolean): string {
  return (
    "<div class=\"totals-line legend-hint\"><span class=\"totals-label\">registers</span>" +
    "<span class=\"key\">Hover a register to light its other " +
    `${full ? "" : "sampled "}occurrences in this kernel.</span></div>`
  );
}

/**
 * How to read the producer lists. Says it outright because nothing in the listing marks a
 * row as clickable except the pointer cursor. Also states the limit: a producer is an
 * instruction IGA saw, while a row is one the sampler caught, so many have no row. How
 * many is a property of the capture, not of the tool, so it goes unquantified here.
 */
const DEP_HINT =
  "<div class=\"totals-line legend-hint\"><span class=\"totals-label\">waits</span>" +
  "<span class=\"key\">Click an instruction to list what it depends on and light those rows.</span></div>";

/** One legend entry: swatch, label, count and share. Hover gives the meaning. */
function key(type: StallType, count: number, total: number): string {
  return (
    `<span class="key" title="${escapeAttr(type.description)}">` +
    `<i class="swatch ${colorClass(type)}"></i>` +
    `${escapeHtml(type.label)} <b>${withShare(count, total)}</b></span>`
  );
}

/**
 * A stall type's mark colour in the current editor theme. Resolved from
 * `activeColorTheme` rather than CSS: the editor theme is independent of the OS
 * colour scheme. Each mode has its own validated steps.
 */
function markColor(type: StallType): string {
  const kind = vscode.window.activeColorTheme.kind;
  const dark =
    kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
  return dark ? type.dark : type.light;
}

/**
 * CSS class carrying a stall type's colour. Colours cannot ride inline `style=`
 * attributes: the webview CSP (`style-src 'nonce-…'`) drops them. The rules are
 * emitted into the nonce'd block by {@link typeColorRules}.
 */
function colorClass(type: StallType): string {
  return `t-${type.key.replace(/[^A-Za-z0-9_-]/g, "")}`;
}

/** Per-type color rules for the nonce'd <style> block, in the current theme. */
function typeColorRules(): string {
  return STALL_TYPES
    .map(
      (t) => `.swatch.${colorClass(t)},.track > i.${colorClass(t)}{background:${markColor(t)}}`
    )
    .join("\n");
}

/**
 * Row cap for one table. Each row emits two `<tr>`s plus a cell per stall type, and there is
 * no virtualization, so an uncapped six-figure capture would build a document hundreds of MB
 * large.
 *
 * Exported because it also bounds the work upstream of the render: `stallAnalysis` hands it to
 * `buildListing`, which then does not merge a kernel whose listing this would drop (see
 * {@link capListing}).
 */
export const MAX_ROWS = 5000;

/** Offset, Instruction, Stalls, one column per stall type, and Mix. */
function columnCount(types: StallType[]): number {
  return 3 + types.length + 1;
}

/** What the legend may say about the listing beside it, from rendering the table. */
interface ListingFacts {
  /** Rows in the table, sampled or not. */
  shown: number;
  /**
   * Instructions of the kernel the sampler caught. Not the table's count of them: past the row
   * cap it shows fewer, and what it shows is {@link cappedNote}'s to say.
   */
  sampled: number;
  /** True when the disassembly supplied the instructions the sampler missed. */
  full: boolean;
  hasRegisters: boolean;
  hasDependencies: boolean;
  /** Offsets the table has a row for, so a hotspot links only to a row that is there. */
  rendered: Set<number>;
}

function renderTable(
  device: StallDeviceModel,
  deviceOrdinal: number,
  scope: SourceLinkScope,
  rules: DynamicRules
): { html: string; facts: ListingFacts } {
  // Already in offset order (see `buildListing`), so the listing reads like the kernel's
  // instruction flow. Severity is carried by the counts and the mix bar, not by position.
  const { rows: ordered, droppedUnsampled, droppedSampled } = capListing(device.listing);
  const full = ordered.some((l) => !l.sampled);

  // Which offsets this listing actually shows, so a producer can be told from one there
  // is no row to point at. Built from `ordered`: past MAX_ROWS a producer has no row here
  // either, whatever the capture holds.
  const rendered = new Set(
    ordered
      .map((l) => offsetValue(l.row.offset))
      .filter((o): o is number => o !== undefined)
  );

  // Also from `ordered`, for the same reason the register hint is: a hint has to describe
  // the listing the reader is looking at, not rows MAX_ROWS dropped.
  const hasDependencies = ordered.some((l) => l.row.dependsOn.length > 0);

  // Shares are relative to the kernel's totals, which is what identifies the worst
  // instruction; against a row's own samples every fully-stalled instruction reads
  // 100% however small it is. An unsampled row adds nothing, so it moves no denominator.
  const totals = kernelTotals(device.rows, device.types);

  // Hidden until the header's expander is opened, so the default view stays narrow.
  const typeCols = device.types
    .map(
      (t) =>
        `<th class="typecol num" title="${escapeAttr(t.description)}">` +
        `<i class="swatch ${colorClass(t)}"></i>${escapeHtml(t.label)}</th>`
    )
    .join("");

  const { html: instructions, hasRegisters } = renderInstructions(ordered, deviceOrdinal, full);

  const deps: DependencyContext = { deviceOrdinal, rendered, full };
  const blocks = sampledBlocks(ordered);
  const colspan = columnCount(device.types);
  const body = ordered
    .map(
      (listing, i) =>
        renderLabel(listing.label, colspan, blocks[i]) +
        renderRow(listing, instructions[i], device.types, totals, scope, rules, deps)
    )
    .join("\n");

  const html = `<table>
  <thead>
    <tr>
      <th class="offset">Offset</th>
      <th class="instr">Instruction</th>
      <th class="num stalls-head">Stalls<details class="all-types"><summary title="Show a column per stall type"></summary></details></th>
      ${typeCols}
      <th class="bar-cell" title="Stall mix: each stall type's share of the row's stalls">Mix</th>
    </tr>
  </thead>
  <tbody>
${body}
  </tbody>
</table>${cappedNote(device, droppedUnsampled, droppedSampled)}`;
  return {
    html,
    facts: {
      shown: ordered.length,
      sampled: device.rows.length,
      full,
      hasRegisters,
      hasDependencies,
      rendered
    }
  };
}

/**
 * The rows one table shows, capped. Sampled rows survive first: dropping one costs numbers
 * that are nowhere else on the page, an unsampled one only context the `.asm` still holds.
 */
function capListing(listing: ListingRow[]): {
  rows: ListingRow[];
  droppedUnsampled: number;
  droppedSampled: number;
} {
  if (listing.length <= MAX_ROWS) {
    return { rows: listing, droppedUnsampled: 0, droppedSampled: 0 };
  }
  const sampled = listing.filter((l) => l.sampled);
  const droppedUnsampled = listing.length - sampled.length;
  return {
    rows: sampled.slice(0, MAX_ROWS),
    droppedUnsampled,
    droppedSampled: Math.max(sampled.length - MAX_ROWS, 0)
  };
}

/** What the cap dropped, since a listing that says nothing reads as a complete one. */
function cappedNote(
  device: StallDeviceModel,
  droppedUnsampled: number,
  droppedSampled: number
): string {
  if (droppedUnsampled === 0 && droppedSampled === 0) {
    return "";
  }
  const cap = MAX_ROWS.toLocaleString("en-US");
  const sampled = device.rows.length.toLocaleString("en-US");
  const kernel = device.listing.length.toLocaleString("en-US");
  const note =
    droppedSampled > 0
      ? `Showing the first ${cap} of ${sampled} sampled instructions, in offset order.`
      : `Showing this kernel's ${sampled} sampled instructions: at ${kernel} instructions ` +
        "in all it is too long to list, so the ones never sampled are left out.";
  return `\n<p class="note">${note}</p>`;
}

/**
 * A basic-block label, as a row above the instruction it starts. Not a `<th>`: it names a
 * position in the kernel, and a header would appear to describe every row below it. A label
 * whose block holds nothing sampled hides with them, so it never stands over another block.
 */
function renderLabel(label: string | undefined, colspan: number, blockSampled: boolean): string {
  if (!label) {
    return "";
  }
  const className = blockSampled ? "blocklabel" : "blocklabel unsampled";
  return `    <tr class="${className}"><td colspan="${colspan}">${escapeHtml(label)}:</td></tr>\n`;
}

/**
 * For each row that starts a basic block, whether any instruction of that block was sampled.
 * Indexed like the listing; false everywhere else.
 */
function sampledBlocks(listing: ListingRow[]): boolean[] {
  const sampled = new Array<boolean>(listing.length).fill(false);
  let start = -1;
  listing.forEach((entry, i) => {
    if (entry.label) {
      start = i;
    }
    if (entry.sampled && start >= 0) {
      sampled[start] = true;
    }
  });
  return sampled;
}

/** A kernel's stall total, the denominator for a row's shares. */
interface KernelTotals {
  stalls: number;
}

function kernelTotals(rows: StallRow[], types: StallType[]): KernelTotals {
  const totals: KernelTotals = { stalls: 0 };
  for (const row of rows) {
    totals.stalls += rowTotal(row, types);
  }
  return totals;
}

/** What a row needs to render its producers and be found as one itself. */
interface DependencyContext {
  deviceOrdinal: number;
  /** Offsets this listing shows, so an unrendered producer can say so. */
  rendered: Set<number>;
  /** True when the listing holds the whole kernel, which changes why a producer is absent. */
  full: boolean;
}

function renderRow(
  listing: ListingRow,
  /** The instruction cell's HTML, from {@link renderInstructions}' pre-pass. */
  instruction: string,
  types: StallType[],
  totals: KernelTotals,
  scope: SourceLinkScope,
  rules: DynamicRules,
  deps: DependencyContext
): string {
  const row = listing.row;
  if (!listing.sampled) {
    return renderUnsampledRow(row, instruction, types, scope, deps);
  }
  const stalls = rowTotal(row, types);
  const breakdown = rowBreakdown(row, types);
  const zeroTypes = types.length - breakdown.length;

  const { key, waits } = rowIdentity(row, deps);

  // Breakdown bars carry magnitude, scaled to this row's largest type, so the
  // types are comparable with one another.
  const rowMax = breakdown.length > 0 ? breakdown[0].count : 0;
  const detail = [
    ...breakdown.map(
      (e) =>
        `<div class="entry" title="${escapeAttr(e.type.description)}">` +
        `<i class="swatch ${colorClass(e.type)}"></i>` +
        `<span class="entry-label">${escapeHtml(e.type.label)}</span>` +
        `<span class="entry-count">${withShare(e.count, stalls)}</span>` +
        `<span class="entry-bar">${renderMagnitudeBar(e, rowMax, rules)}</span></div>`
    ),
    zeroTypes > 0
      ? `<div class="entry meta">(${zeroTypes} other stall ` +
        `type${zeroTypes === 1 ? "" : "s"}: 0)</div>`
      : "",
    renderDependencies(row, scope, deps)
  ]
    .filter((s) => s.length > 0)
    .join("");

  const typeCells = types
    .map((t) => {
      const n = row.events[`${t.key}Stall[Events]`] ?? 0;
      return `<td class="typecol num">${
        n === 0 ? "<span class=\"muted\">0</span>" : withShare(n, totals.stalls)
      }</td>`;
    })
    .join("");

  // The instruction text is itself the <summary>, so clicking the line opens this row.
  // Closing whichever row was open is stallReport.js's job, not a `<details name>`
  // group's: a name is scoped to one group, and this panel can hold a table per device.
  // `aria-controls` names the dock, since the content this reveals is copied there
  // rather than living inside the <details>.
  const instrCell =
    "<td class=\"instr\"><details><summary class=\"ins\" aria-controls=\"dock\" " +
    `title="${escapeAttr(selectTitle(row))}">${instruction}</summary></details></td>`;

  const colspan = columnCount(types);
  return `    <tr class="row" data-key="${key}"${
    waits.length > 0 ? ` data-waits="${waits.join(",")}"` : ""
  }>
      <td class="offset">${renderOffset(row, scope)}</td>
      ${instrCell}
      <td class="num" title="${escapeAttr(
    `${stalls.toLocaleString("en-US")} of this kernel's ${totals.stalls.toLocaleString("en-US")} stall events`
  )}">${withShare(stalls, totals.stalls)}</td>
      ${typeCells}
      <td class="bar-cell">${renderMixBar(row, types, rules)}</td>
    </tr>
    <tr class="breakdown" hidden>
      <td colspan="${colspan}"><div class="detail">${detail}</div></td>
    </tr>`;
}

/**
 * A row's key, and the keys of the producers it can point at (only those with a row here:
 * past the cap there is nothing for the script to light). An Offset this cannot read gets a
 * key of its own rather than sharing {@link parseOffset}'s 0 with a real offset 0.
 */
function rowIdentity(row: StallRow, deps: DependencyContext): { key: string; waits: string[] } {
  const self = offsetValue(row.offset);
  return {
    key:
      self !== undefined
        ? rowKey(deps.deviceOrdinal, self)
        : `${deps.deviceOrdinal}-u${encodeURIComponent(row.offset.trim())}`,
    waits: row.dependsOn
      .map((d) => parseOffset(d.offset))
      .filter((o) => deps.rendered.has(o))
      .map((o) => rowKey(deps.deviceOrdinal, o))
  };
}

/**
 * An instruction the sampler never caught. It carries no counts at all: a `0` would claim it
 * was sampled and found idle, so the columns hold a dash. It opens like any other row when it
 * has producers to list, and is inert when it has none.
 */
function renderUnsampledRow(
  row: StallRow,
  instruction: string,
  types: StallType[],
  scope: SourceLinkScope,
  deps: DependencyContext
): string {
  const { key, waits } = rowIdentity(row, deps);
  const colspan = columnCount(types);
  // A bare dash: the row's own class mutes it, and one tooltip on the row says what a
  // tooltip per cell used to. At the row cap those spans ran to megabytes of HTML.
  const typeCells = types.map(() => "<td class=\"typecol num\">-</td>").join("");
  const depsTitle = `Show the ${plural(row.dependsOn.length, "instruction")} it depends on`;
  const instrCell = row.dependsOn.length
    ? "<td class=\"instr\"><details><summary class=\"ins\" aria-controls=\"dock\" " +
      `title="${escapeAttr(depsTitle)}">${instruction}</summary></details></td>`
    : `<td class="instr"><span class="ins">${instruction}</span></td>`;
  const detail = renderDependencies(row, scope, deps);
  const breakdown = detail
    ? `\n    <tr class="breakdown" hidden>
      <td colspan="${colspan}"><div class="detail">${detail}</div></td>
    </tr>`
    : "";
  return `    <tr class="row unsampled" title="Never sampled" data-key="${key}"${
    waits.length > 0 ? ` data-waits="${waits.join(",")}"` : ""
  }>
      <td class="offset">${renderOffset(row, scope)}</td>
      ${instrCell}
      <td class="num">-</td>
      ${typeCells}
      <td class="bar-cell"></td>
    </tr>${breakdown}`;
}

/**
 * The stall-mix bar: `[stall types…]`. Every bar is the same length, so
 * the proportions are comparable row to row; magnitude lives in the numeric
 * columns.
 */
function renderMixBar(row: StallRow, types: StallType[], rules: DynamicRules): string {
  const entries = rowBreakdown(row, types);
  if (entries.length === 0) {
    return "";
  }
  const stalls = entries.reduce((sum, e) => sum + e.count, 0);
  // Flex ratios are per-row data, so they cannot be static classes — and cannot be
  // inline styles either (the CSP drops those, see colorClass). Each gets a
  // generated class in the nonce'd <style> block.
  const segments = entries
    .map(
      (e) =>
        `<i class="${colorClass(e.type)} ${rules.add(`flex:${e.count}`)}" ` +
        `title="${escapeAttr(
          `${e.type.label} ${e.count.toLocaleString("en-US")} of ${stalls.toLocaleString("en-US")} stalls ` +
            `(${Math.round((e.count / stalls) * 100)}%)`
        )}"></i>`
    )
    .join("");
  return `<span class="track">${segments}</span>`;
}

/**
 * A single-type bar whose LENGTH carries magnitude, used inside a row's expanded
 * breakdown where the types are being compared with one another. `max` is the
 * row's largest type, so the dominant one fills the track.
 */
function renderMagnitudeBar(
  entry: { type: StallType; count: number },
  max: number,
  rules: DynamicRules
): string {
  if (max <= 0) {
    return "";
  }
  // Sized by flex-basis as a flex child, so it does not fight the full-width
  // `.track` rule the mix bars rely on.
  const pct = Math.max((entry.count / max) * 100, 1);
  return (
    "<span class=\"track\">" +
    `<i class="${colorClass(entry.type)} ${rules.add(`flex:0 0 ${pct.toFixed(1)}%`)}"></i>` +
    "</span>"
  );
}

/**
 * Collects the rules for per-row geometry (bar widths, segment flex ratios) during
 * one render, to be emitted into that render's nonce'd <style> block. Identical
 * declarations share a class, so a long listing adds a handful of rules rather than
 * one per element.
 *
 * Render-local rather than module state: a shared map would leak rules between the
 * panels of different runs and between successive renders of one panel.
 */
class DynamicRules {
  private readonly byDeclaration = new Map<string, string>();

  /** Class name for a CSS declaration, registering it for this render. */
  add(declaration: string): string {
    const existing = this.byDeclaration.get(declaration);
    if (existing) {
      return existing;
    }
    const name = `d${this.byDeclaration.size}`;
    this.byDeclaration.set(declaration, name);
    return name;
  }

  toCss(): string {
    return [...this.byDeclaration].map(([decl, name]) => `.${name}{${decl}}`).join("\n");
  }
}

/** The instruction line's tooltip: what clicking it will do. */
function selectTitle(row: StallRow): string {
  const n = row.dependsOn.length;
  if (n === 0) {
    return "Show this instruction's stall breakdown";
  }
  return (
    "Show this instruction's stall breakdown and the " +
    `${n} instruction${n === 1 ? "" : "s"} it depends on`
  );
}

/**
 * The key a row is known by in `data-key`, and the key a producer names it with in
 * `data-waits` (see {@link renderRow}). Scoped per device, the same way a register's
 * class is (see `registerClass` in `src/genAsm.ts`): offsets are kernel-relative, so
 * the same offset in two devices' listings is two different instructions.
 */
function rowKey(deviceOrdinal: number, offset: number): string {
  return `${deviceOrdinal}-${offset.toString(16)}`;
}

/**
 * How many of the listed instructions mention each register. Counted per instruction, not
 * per operand, so the `r127` of `add r127 r127 0x0` counts once: the number answers "how
 * many other rows will light up".
 */
type RegisterCounts = Map<string, number>;

/**
 * The instruction column for a device's rows, tokenized once. A register's group is
 * defined by its OTHER occurrences, so the counts have to be gathered over the whole
 * listing before any row can be rendered.
 *
 * `hasRegisters` says whether any register in this device's listing qualifies (mentioned
 * more than once), for the legend's hint (see {@link renderTotals}). The highlighting
 * itself is `media/stallReport/stallReport.js` reading the `reg`/`dN-rX` classes
 * {@link renderInstruction} already emits, not anything generated here.
 *
 * `full` only changes the wording of a register's tooltip, since with the disassembly read
 * the count covers the kernel rather than the sample.
 */
function renderInstructions(
  listing: ListingRow[],
  deviceOrdinal: number,
  full: boolean
): { html: string[]; hasRegisters: boolean } {
  const scope = `d${deviceOrdinal}`;
  const tokens = listing.map((l) => tokenizeInstruction(l.row.instruction));

  const counts: RegisterCounts = new Map();
  for (const rowTokens of tokens) {
    const seen = new Set<string>();
    for (const token of rowTokens) {
      if (token.reg !== undefined && !seen.has(token.reg)) {
        seen.add(token.reg);
        counts.set(token.reg, (counts.get(token.reg) ?? 0) + 1);
      }
    }
  }
  const hasRegisters = [...counts.values()].some((n) => n > 1);

  return {
    html: tokens.map((rowTokens) => renderInstruction(rowTokens, scope, counts, full)),
    hasRegisters
  };
}

/**
 * One instruction's cell: plain text escaped, register operands wrapped in a `dN-rX`
 * class so `stallReport.js` can find every other occurrence of the same register and
 * light them on hover. The tokens cover the input completely, so an instruction the
 * tokenizer makes no sense of still renders unchanged (`unknown` stays `unknown`).
 */
function renderInstruction(
  tokens: AsmToken[],
  scope: string,
  counts: RegisterCounts,
  full: boolean
): string {
  return tokens
    .map((token) => {
      if (token.reg === undefined) {
        return escapeHtml(token.text);
      }
      const group = (counts.get(token.reg) ?? 0) > 1 ? ` ${registerClass(scope, token.reg)}` : "";
      return (
        `<span class="reg${group}" ` +
        `title="${escapeAttr(registerTitle(token.reg, counts, full))}">${escapeHtml(token.text)}</span>`
      );
    })
    .join("");
}

/**
 * A register's tooltip: how much of the kernel lights up with it. Counted over the rows
 * listed, so it covers the kernel once the disassembly has been read and only the sampled
 * instructions without it. Still not a live range either way: it says which instructions
 * name the register, not where its value is live.
 */
function registerTitle(reg: string, counts: RegisterCounts, full: boolean): string {
  const n = counts.get(reg) ?? 1;
  if (full) {
    return n > 1
      ? `${reg} · ${n} instructions in this kernel mention it`
      : `${reg} · the only instruction in this kernel that mentions it`;
  }
  return n > 1
    ? `${reg} · ${n} of this kernel's sampled instructions mention it`
    : `${reg} · the only sampled instruction in this kernel that mentions it`;
}

/**
 * The offset cell. The source location rides it as a tooltip and, when usable, as a
 * link that opens the file at that line. "NA", "unknown" and DWARF line 0 render as
 * plain text rather than a link to nowhere.
 */
function renderOffset(row: StallRow, scope: SourceLinkScope): string {
  const offset = escapeHtml(row.offset);
  const link = sourceLink(row.source, row.kernel, scope, offset, row.source);
  if (link) {
    return link;
  }
  const known = row.source && row.source !== "NA" && row.source !== "unknown";
  return `<span title="${escapeAttr(known ? row.source : "No source information")}">${offset}</span>`;
}

/**
 * `label` as a link opening `source`'s file at its line, or undefined when the location
 * is not one that can be opened (see {@link parseSourceRef}).
 *
 * Opening a file is the one thing this webview asks the extension to do, and an
 * allowlisted `command:` URI is how (see `enableCommandUris` above).
 */
function sourceLink(
  source: string,
  kernel: string,
  scope: SourceLinkScope,
  label: string,
  title: string
): string | undefined {
  const ref = parseSourceRef(source);
  if (!ref) {
    return undefined;
  }
  const args = encodeURIComponent(
    JSON.stringify([{ file: ref.file, line: ref.line, column: ref.column, kernel, ...scope }])
  );
  return `<a href="command:vtuneLite.openSourceRef?${args}" title="${escapeAttr(
    title
  )}">${label}</a>`;
}

/**
 * The producers a row depends on, as the last group in its breakdown.
 *
 * Each producer shows where it is, its source line and its text, so the list reads on its
 * own; with only the CSV to go on, about half had no row in the listing to point at, and
 * with the disassembly read they nearly all do (`.dep-unsampled` marks the rest, which
 * only the row cap can now produce).
 */
function renderDependencies(row: StallRow, scope: SourceLinkScope, deps: DependencyContext): string {
  if (row.dependsOn.length === 0) {
    return "";
  }
  // Undefined when the CSV's Offset is not hex: `parseOffset` would answer 0, which
  // would put every producer after this instruction and mark them all loop-carried.
  const self = offsetValue(row.offset);
  const entries = row.dependsOn
    .map((dep) => renderDependency(dep, self, row.kernel, scope, deps))
    .join("");
  const n = row.dependsOn.length;
  return (
    "<div class=\"entry meta deps\" title=\"Instructions producing values this one reads, " +
    "from IGA's def-use analysis: the first candidates when it stalled waiting\">" +
    `Depends on <b>${n}</b> instruction${n === 1 ? "" : "s"}</div>` +
    entries
  );
}

/**
 * One producer: direction, offset, source line and text. `self` is the consuming
 * instruction's offset, or undefined when its own Offset field was unreadable, in which
 * case there is nothing to compare against and the direction is left unstated.
 */
function renderDependency(
  dep: Dependency,
  self: number | undefined,
  kernel: string,
  scope: SourceLinkScope,
  deps: DependencyContext
): string {
  const offset = parseOffset(dep.offset);
  const lit = deps.rendered.has(offset);

  // Producers almost always sit earlier in the kernel. One that sits later is reached
  // through a loop's back edge, which is worth seeing: it is a dependency carried across
  // iterations, not one satisfied on the way down.
  const dir =
    self === undefined
      ? "<span class=\"dep-dir\" title=\"This instruction's own offset could not be " +
        "read, so its position relative to this producer is unknown\">&#183;</span>"
      : offset > self
        ? "<span class=\"dep-dir\" title=\"Later in the kernel: a dependency carried " +
          "across a loop iteration\">&#8635;</span>"
        : "<span class=\"dep-dir\" title=\"Earlier in the kernel\">&#8593;</span>";

  const label = escapeHtml(dep.offset);
  // With the whole kernel listed the row cap cannot be the reason (it drops the unsampled
  // rows first, which would make `full` false), so what is left is a producer offset the
  // disassembly does not hold.
  const absent = deps.full
    ? "not among this kernel's instructions, so it has no row here"
    : "not among this kernel's sampled instructions, so it has no row here";
  const title = lit
    ? `${dep.offset} · lit in the listing while this instruction is selected`
    : `${dep.offset} · ${absent}`;
  const link = dep.source
    ? sourceLink(dep.source, kernel, scope, label, `${dep.source} · open this line`)
    : undefined;

  const where = dep.source
    ? `<span class="dep-src" title="${escapeAttr(dep.source)}">${escapeHtml(
      shortSource(dep.source)
    )}</span>`
    : "<span class=\"dep-src muted\">no source</span>";
  const what = dep.text
    ? `<span class="dep-text">${escapeHtml(dep.text)}</span>`
    : "<span class=\"dep-text muted\">not disassembled</span>";

  const className = lit ? "" : " dep-unsampled";
  return (
    `<div class="entry dep${className}">${dir}` +
    `<span class="dep-offset" title="${escapeAttr(title)}">${link ?? label}</span>` +
    `${where}${what}</div>`
  );
}

/**
 * A producer's source location, shortened to basename:line:col. The full path rides the
 * tooltip: these sit in a 4-column grid inside the breakdown, and a SYCL header path
 * runs long enough to push the instruction text out of view entirely.
 */
function shortSource(source: string): string {
  const ref = parseSourceRef(source);
  if (!ref) {
    return source;
  }
  const base = ref.file.split(/[/\\]/).pop() || ref.file;
  return `${base}:${ref.line}${ref.column !== undefined ? `:${ref.column}` : ""}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}
