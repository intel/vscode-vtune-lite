/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import {
  ProfilerCaptureResult,
  describeCaptureCommand,
  runProfilerCapture,
  showProfilerNotFound
} from "./paths";
import { containerMissing, showContainerNotSet } from "./execContext";
import {
  MetricGroupChoice,
  isUsableListing,
  metricGroupChoices,
  parseDeviceList,
  parseMetricList
} from "./profilerLists";
import { detach, getNonce } from "./util";
import { noteRendered } from "./webviewAck";

/**
 * Run `--device-list` or `--metric-list` and show what it printed as a structured, searchable
 * view. One tab per flag, refreshed in place.
 *
 * Captured rather than run in a terminal so it can be laid out, through `runProfilerCapture` so
 * the setup command's own output stays off the parsed stream (invariant 8). `setup` is the
 * launcher form's field: empty means none, undefined falls back to the setting.
 *
 * Parsing is best effort. When it does not fit, the panel shows the raw text, which is also what
 * a machine with no Level Zero gets: both flags print diagnostics and exit 0.
 */
export async function showProfilerInfo(
  context: vscode.ExtensionContext,
  flagName: string,
  title: string,
  output: vscode.LogOutputChannel,
  setup?: string,
  onPick?: (flag: string, value: string, choices?: MetricGroupChoice[]) => void,
  /** What the flag already holds, so the listing opens with those rows ticked. */
  selected?: string
): Promise<void> {
  // Guard as `runProfilerCapture` does: an unset container gets the prompt that fixes it,
  // not a doomed `docker exec ""`.
  if (containerMissing()) {
    await showContainerNotSet();
    return;
  }
  const panel = InfoPanel.reveal(context, flagName, title, output, onPick, selected);
  const run = panel.beginRun();
  panel.setRunning();

  // Described by `paths` rather than rebuilt here, so the logged line is the one that ran, setup
  // wrapper included. In Docker mode that is the container's view, which is the right one.
  output.info(`[info] ${describeCaptureCommand([flagName], setup)}`);

  const res = await runProfilerCapture([flagName], setup);
  output.debug(
    `[info] ${flagName} exited ${res.code ?? res.errorCode ?? "(no code)"}, ` +
      `${res.stdout.length} bytes on stdout, ${res.stderr.length} on stderr`
  );
  // A newer click has already taken this tab, so these rows are stale and its `onPick` may belong
  // to a different launcher by now.
  if (!panel.isCurrent(run)) {
    output.debug(`[info] ${flagName} finished after a newer run took the tab, so it was dropped`);
    return;
  }
  // Before the dialog below, which blocks: a tab reading "Running…" behind a modal explains
  // nothing.
  panel.setResult(res);
  // The three signals `loadSchema` reads: Docker mode's `launchFailed`, a shell's 127, an ENOENT.
  // A flag vtune-lite ran and rejected is none of them, and its own words are shown instead.
  if (res.launchFailed || res.errorCode !== undefined || res.code === 127) {
    output.warn(
      `[info] ${flagName} could not run: ${res.stderr.trim() || res.errorCode || `exit ${res.code}`}`
    );
    await showProfilerNotFound(res.stderr.trim() || res.merged);
  }
}

/**
 * Which launcher flag each listing's selection feeds. An allowlist, and the reason
 * `LISTINGS` in `launcherPanel.ts` is one too: the value ends up in a form control that
 * a command line is composed from, so a webview must not be able to name the flag it fills.
 */
export const PICK_TARGETS: Record<string, string> = {
  "--device-list": "--devices-to-sample",
  "--metric-list": "--group"
};

/**
 * Tell every open listing its owner is gone, so it stops offering to fill a form that no longer
 * exists. Called by `LauncherPanel` on dispose; the class itself is private to this module.
 */
export function disownListings(): void {
  InfoPanel.disownAll();
}

/**
 * Host to webview. `raw` is the fallback (unparseable, or nothing listed) and carries both streams
 * so the stderr diagnostics stay visible. `pickFlag` is present only when a launcher is listening;
 * without it the webview shows no "use this" control.
 */
type InfoMessage =
  | { type: "running"; flag: string }
  | {
      type: "devices";
      flag: string;
      devices: ReturnType<typeof parseDeviceList>["entries"];
      diagnostics: string[];
      raw: string;
      code: number | undefined;
      pickFlag?: string;
      /** What the flag holds already, so the listing opens with those rows ticked. */
      selected?: string;
    }
  | {
      type: "groups";
      flag: string;
      groups: ReturnType<typeof parseMetricList>["entries"];
      diagnostics: string[];
      raw: string;
      code: number | undefined;
      pickFlag?: string;
      /** What the flag holds already, so the listing opens with those rows ticked. */
      selected?: string;
    }
  | { type: "raw"; flag: string; text: string; code: number | undefined }
  /** The launcher that owned this listing is gone: drop the "use this" controls, keep the rest. */
  | { type: "disown" };

/** Webview to host. */
interface InfoWebviewMessage {
  type?: string;
  /** `pick`: the flag to fill. Checked against {@link PICK_TARGETS}, never trusted. */
  flag?: string;
  value?: string;
  text?: string;
  /** `rendered`: the host message the webview just handled. */
  of?: string;
}

/** One reusable webview tab per info kind (keyed by flag name). */
class InfoPanel {
  private static readonly panels = new Map<string, InfoPanel>();

  static reveal(
    context: vscode.ExtensionContext,
    flagName: string,
    title: string,
    output: vscode.LogOutputChannel,
    onPick?: (flag: string, value: string, choices?: MetricGroupChoice[]) => void,
    selected?: string
  ): InfoPanel {
    const existing = InfoPanel.panels.get(flagName);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      existing.title = title;
      // A later run may come from a different launcher, or from none: whoever asked for this
      // refresh owns the selection from now on.
      existing.onPick = onPick;
      existing.selected = selected;
      return existing;
    }
    const created = new InfoPanel(context, flagName, title, output, onPick, selected);
    InfoPanel.panels.set(flagName, created);
    return created;
  }

  /**
   * Take the "Use" controls off every open listing, so none posts a pick into the void. Called when
   * the launcher is disposed, which Run does like a dialog: the panel outlives it, `onPick` would
   * still be held here, and `applyPick` would take the value and drop it for want of a form.
   */
  static disownAll(): void {
    for (const panel of InfoPanel.panels.values()) {
      panel.disown();
    }
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  /** Replayed on `ready`: the capture can finish before `info.js` loads, and a post before then
   *  is dropped. */
  private last: InfoMessage | undefined;
  private ready = false;
  /** Bumped per capture, so only the newest one may paint this reusable tab (see {@link isCurrent}). */
  private run = 0;
  /**
   * The groups THIS capture listed, parsed here rather than taken from the webview. Handed to
   * `onPick` so the domain rule is enforced with the domains the reader actually picked from: the
   * launcher's own copy was loaded earlier, with the setting rather than the form's setup override,
   * and may be empty or describe another machine.
   */
  private listed: MetricGroupChoice[] = [];

  private constructor(
    context: vscode.ExtensionContext,
    private readonly flagName: string,
    private title: string,
    private readonly output: vscode.LogOutputChannel,
    private onPick?: (flag: string, value: string, choices?: MetricGroupChoice[]) => void,
    private selected?: string
  ) {
    this.panel = vscode.window.createWebviewPanel(
      "vtuneLite.info",
      title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")]
      }
    );
    this.panel.webview.html = this.html(context, this.panel.webview);
    this.panel.webview.onDidReceiveMessage(
      (m: InfoWebviewMessage) => this.onMessage(m),
      undefined,
      this.disposables
    );
    this.panel.onDidDispose(() => {
      while (this.disposables.length) {
        this.disposables.pop()?.dispose();
      }
      InfoPanel.panels.delete(this.flagName);
    });
  }

  setRunning(): void {
    this.panel.title = this.title;
    this.post({ type: "running", flag: this.flagName });
  }

  /**
   * A token for the capture about to run. The tab is reusable, so a second click starts a second
   * capture against it: without this the slower one paints last whatever the order, and an older run
   * could hand its stale rows to a launcher that has since been reopened.
   */
  beginRun(): number {
    this.run += 1;
    return this.run;
  }

  /** False once a later {@link beginRun} has superseded this one. */
  isCurrent(run: number): boolean {
    return this.run === run;
  }

  /** Drop the owner and take the "Use" controls off the view; see {@link InfoPanel.disownAll}. */
  private disown(): void {
    if (!this.onPick) {
      return;
    }
    this.onPick = undefined;
    // Its own message, not a re-post of the last one, which would reset the reader's search and
    // expansions. `last` keeps the result itself, minus `pickFlag`, or a restore offers picks again.
    if (this.last && (this.last.type === "devices" || this.last.type === "groups")) {
      this.last = { ...this.last, pickFlag: undefined };
    }
    detach(this.panel.webview.postMessage({ type: "disown" } satisfies InfoMessage), this.output);
  }

  /** Parse what vtune-lite printed, or hand the webview the raw text to show instead. */
  setResult(res: ProfilerCaptureResult): void {
    // A listing comes from stdout; the fallback shows `merged`, half the diagnostics being on
    // stderr.
    const raw = res.merged.trimEnd() || "(no output)";
    const pickFlag = this.onPick ? PICK_TARGETS[this.flagName] : undefined;
    if (this.flagName === "--device-list") {
      const parsed = parseDeviceList(res.stdout, res.stderr);
      if (isUsableListing(parsed)) {
        this.post({
          type: "devices",
          flag: this.flagName,
          devices: parsed.entries,
          diagnostics: parsed.diagnostics,
          raw,
          code: res.code,
          pickFlag,
          selected: this.selected
        });
        return;
      }
      this.logFallback(parsed.complete, parsed.entries.length);
    } else if (this.flagName === "--metric-list") {
      const parsed = parseMetricList(res.stdout, res.stderr);
      if (isUsableListing(parsed)) {
        this.listed = metricGroupChoices(parsed);
        this.post({
          type: "groups",
          flag: this.flagName,
          groups: parsed.entries,
          diagnostics: parsed.diagnostics,
          raw,
          code: res.code,
          pickFlag,
          selected: this.selected
        });
        return;
      }
      this.logFallback(parsed.complete, parsed.entries.length);
    }
    this.post({ type: "raw", flag: this.flagName, text: raw, code: res.code });
  }

  private logFallback(complete: boolean, entries: number): void {
    this.output.info(
      `[info] ${this.flagName}: showing the raw output ` +
        `(${complete ? `${entries} entries parsed` : "a line did not parse"})`
    );
  }

  private post(msg: InfoMessage): void {
    this.last = msg;
    if (this.ready) {
      detach(this.panel.webview.postMessage(msg), this.output);
    }
  }

  private onMessage(msg: InfoWebviewMessage): void {
    // A webview can post anything, including nothing: the type says otherwise, the wire does not.
    if (!msg) {
      return;
    }
    switch (msg.type) {
      case "rendered":
        noteRendered("info", msg.of);
        break;
      case "ready":
        this.ready = true;
        if (this.last) {
          detach(this.panel.webview.postMessage(this.last), this.output);
        }
        break;
      case "pick": {
        // This listing feeds exactly one flag, and `launcherPanel.applyPick` still validates the
        // value: neither side trusts the webview.
        const target = PICK_TARGETS[this.flagName];
        if (!this.onPick || !target || msg.flag !== target || typeof msg.value !== "string") {
          this.output.error(
            `[info] ignored a selection for ${JSON.stringify(msg.flag)} from ${this.flagName}`
          );
          break;
        }
        this.onPick(target, msg.value, this.listed);
        break;
      }
      case "copy":
        if (typeof msg.text === "string") {
          detach(vscode.env.clipboard.writeText(msg.text), this.output);
        }
        break;
      default:
        break;
    }
  }

  private html(context: vscode.ExtensionContext, webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "media", "info", "info.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "media", "info", "info.css")
    );
    // Nothing is fetched, and the renderer builds every row with DOM calls, so no captured
    // string is ever parsed as HTML.
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <title>${escapeHtml(this.title)}</title>
</head>
<body>
  <!-- No flag name beside the title: the title says what this lists, and the command that ran is in
       the VTune Lite output channel. The status span still names it while it runs. -->
  <header>
    <h1>${escapeHtml(this.title)}</h1>
    <span id="status" class="status"></span>
    <span class="grow"></span>
    <button id="raw-toggle" class="hidden" type="button">Show raw output</button>
  </header>
  <!-- One sticky block, so the chips row can grow without recomputing the offsets below it. -->
  <div class="sticky">
    <div id="picks" class="picks hidden"></div>
    <div id="tools" class="tools hidden">
      <!-- An accessible name too, since the placeholder goes on the first keystroke. info.js rewords
           both for the listing in hand. -->
      <input id="search" type="search" aria-label="Search the listing" placeholder="Search"
        autocomplete="off" spellcheck="false" />
      <button id="domain-filter" class="hidden" type="button" aria-pressed="false"></button>
      <span id="count" class="count"></span>
      <span class="grow"></span>
      <button id="copy" type="button">Copy</button>
    </div>
  </div>
  <p id="note" class="note hidden"></p>
  <ul id="diagnostics" class="diagnostics hidden"></ul>
  <main id="body"></main>
  <pre id="raw" class="hidden"></pre>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * For element text only, which is all `html()` above interpolates. It does not escape quotes, so
 * building an attribute from it would not be safe: `stallReportPanel.ts` pairs its identical copy
 * with an `escapeAttr` for that reason.
 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
