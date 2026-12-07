/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The `vtuneLite.running` webview view: one row per capture that is going, with its state, a
 * clock, and buttons: pause / resume / stop while there is a session to control, and a single
 * Kill once there is not.
 *
 * A webview rather than part of the Results tree because **the buttons have to be visible without
 * hovering**, which a tree's inline actions cannot be, and because the tree is a mirror of what is
 * on disk while a live run has no path to mirror (ARCHITECTURE sections 7 and 11).
 *
 * It carries a script of ours and talks to it, where `welcomeView.ts` re-renders its HTML: doing
 * that once a second to move a clock would reload the document. The division of labour:
 *
 *   host -> webview   `{type:"state", runs:[…]}` when a run appears, ends or changes state
 *   webview -> host   `{type:"pause"|"resume"|"stop"|"kill"|"showTerminal"|"ready", session}`
 *
 * The elapsed times TICK in the webview while the host owns their value (`elapsedMs`, a duration;
 * invariant 26 has why neither half is negotiable), so nothing here fires once a second. Rows are
 * built in the DOM from the posted state, so no run-controlled string is interpolated into HTML.
 */

import * as vscode from "vscode";
import { ActiveRun, ActiveRunsRegistry, killRun, pauseRun, resumeRun, stopRun } from "./activeRuns";
import { activeRunLabel, canKill, canPause, canResume, canStop } from "./sessionControlCore";
import { detach, getNonce } from "./util";
import { noteRendered } from "./webviewAck";

/** What the view sends back. `session` names the run every action but `ready` acts on. */
interface RunningMessage {
  type?: "ready" | "rendered" | "pause" | "resume" | "stop" | "kill" | "showTerminal";
  session?: string;
  /** `rendered`: the host message the webview just handled. */
  of?: string;
}

/** One run as the webview needs it: state to draw, plus which buttons are legal. */
interface RunView {
  session: string;
  label: string;
  state: string;
  /**
   * How long the run has been going, in ms, **as a duration and not a timestamp**.
   *
   * The elapsed time is the extension's own bookkeeping -- wall clock since it launched the run,
   * which vtune-lite has no notion of and cannot be asked for -- so it must come from the host's
   * clock alone. An earlier version posted `startedAt` as epoch ms and let the webview subtract it
   * from `Date.now()`, which mixes two clocks: the webview runs where the UI runs, and under
   * Remote-SSH, WSL, a dev container or Codespaces that is a different machine. Skew showed as a
   * wrong elapsed time, and a host ahead of the client pinned every row at `00:00` for the length
   * of the lead, because the difference went negative and the webview clamps at zero.
   *
   * A duration needs no shared reference, so nothing crosses this boundary that the receiver
   * cannot interpret on its own. The webview anchors it against its own clock on arrival and adds
   * its own increments, re-anchoring on every post, so drift is bounded by the gap between posts.
   */
  elapsedMs: number;
  appCommand: string;
  resultDir: string;
  terminalName: string;
  canPause: boolean;
  canResume: boolean;
  canStop: boolean;
  /** Mutually exclusive with the three above: the session is over, the workload is not. */
  canKill: boolean;
}

export class RunningView implements vscode.WebviewViewProvider {
  static readonly viewType = "vtuneLite.running";

  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
    private readonly activeRuns: ActiveRunsRegistry,
    /** Opens a result folder in the Results view: what a stop calls once it has flushed. */
    private readonly onResults: (dir: string) => void
  ) {}

  register(): vscode.Disposable {
    return vscode.window.registerWebviewViewProvider(RunningView.viewType, this);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")]
    };
    view.webview.onDidReceiveMessage((msg: RunningMessage) => void this.onMessage(msg));
    view.onDidDispose(() => {
      this.view = undefined;
    });
    // A webview view is torn down when hidden and resolved again on the way back, so the
    // state has to be pushed afresh: while it was away runs may have ended or been paused.
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.refresh();
      }
    });
    view.webview.html = this.html(view.webview);
    this.refresh();
  }

  /** Push the current runs, if the view is up. The webview owns the clock, so this is only
   *  called when something actually changed. */
  refresh(): void {
    detach(this.view?.webview.postMessage({ type: "state", runs: this.runViews() }), this.output);
  }

  private runViews(): RunView[] {
    // One reading for the whole payload, so two rows posted together cannot disagree by a
    // millisecond about when "now" was.
    const now = Date.now();
    return this.activeRuns.list().map((run: ActiveRun) => ({
      session: run.session,
      label: run.label || activeRunLabel(run.appCommand, run.session),
      state: run.state,
      elapsedMs: Math.max(0, now - run.startedAt),
      appCommand: run.appCommand,
      resultDir: run.resultDir,
      terminalName: run.terminal.name,
      canPause: canPause(run.state),
      canResume: canResume(run.state),
      canStop: canStop(run.state),
      canKill: canKill(run.state)
    }));
  }

  private async onMessage(msg: RunningMessage): Promise<void> {
    if (msg?.type === "ready") {
      this.refresh();
      return;
    }
    if (msg?.type === "rendered") {
      noteRendered("running", msg.of);
      return;
    }
    if (!msg?.session) {
      return;
    }
    const run = this.activeRuns.get(msg.session);
    if (!run) {
      // The run ended between the render and the click. Re-push rather than act on a stale
      // row, so the view stops offering what is no longer there.
      this.output.debug(`[session] ${msg.type} ignored: ${msg.session} is no longer live`);
      this.refresh();
      return;
    }
    switch (msg.type) {
      case "pause":
        await pauseRun(run, this.activeRuns, this.output);
        break;
      case "resume":
        await resumeRun(run, this.activeRuns, this.output);
        break;
      case "stop":
        await stopRun(run, this.activeRuns, this.output, this.onResults);
        break;
      case "kill":
        // Re-checked like the three above, and for the same reason: a row redrawn between the
        // mousedown and this message would otherwise dispose the terminal of a run that is still
        // collecting, which is not something Kill can ever be asked for.
        if (!canKill(run.state)) {
          this.output.debug(`[session] kill ignored: ${run.session} is ${run.state}`);
          this.refresh();
          break;
        }
        // Awaited: it may ask before it acts (`killRun`), and an unawaited promise would drop
        // both the question and the answer.
        await killRun(run, this.output);
        break;
      case "showTerminal":
        run.terminal.show();
        break;
      default:
        break;
    }
  }

  /**
   * The shell the script fills in. Static: everything that varies arrives by `postMessage`,
   * which is also what keeps every run-controlled string out of this HTML.
   */
  private html(webview: vscode.Webview): string {
    const nonce = getNonce();
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "running", "running.css")
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "running", "running.js")
    );
    const codiconUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "vendor", "codicon.css")
    );
    const csp = [
      "default-src 'none'",
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${codiconUri}" nonce="${nonce}" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <title>Running</title>
</head>
<body>
  <div id="runs"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
