/**
 * Copyright (C) 2026 Intel Corporation
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ResultsTreeProvider, ResultNode } from "./resultsTree";
import { ActiveRunsRegistry } from "./activeRuns";
import { RunningView } from "./runningView";
import { PerfettoPanel } from "./perfettoPanel";
import { mergeTraces } from "./mergeTraces";
import { clearSetupEnvCache } from "./paths";
import { mergedTracePath, scopeRunToRank, scopeRunToRankId } from "./runDiscovery";
import { isTraceFileName } from "./traceFormat";
import { LauncherPanel } from "./launcherPanel";
import { renameExperiment } from "./renameCommand";
import { runStallAnalysis } from "./stallAnalysis";
import { StallReportPanel } from "./stallReportPanel";
import { openPerfDrilldown } from "./perfAnalysis";
import { PerfDrilldownPanel } from "./perfDrilldownPanel";
import { openAsmView } from "./asmAnalysis";
import { AsmViewPanel } from "./asmViewPanel";
import { classifyMetricsCsvs } from "./metricsCsv";
import { chooseSourceFolder, openSourceRef, sourceRunOf } from "./sourceRef";
import { sanitizeAsmRef, sanitizeRunIdArg, sanitizeSourceRef, sanitizeStallRef } from "./sourceRefValidate";
import { refreshRuntimeState } from "./runtimeState";
import {
  BinaryState,
  configureStepCommand,
  shouldOpenWalkthrough,
  WALKTHROUGH_LAUNCH_STEP,
  WALKTHROUGH_METRICS_STEP,
  WALKTHROUGH_PATH_STEPS,
  WALKTHROUGH_SELECT_STEP,
  WALKTHROUGH_ID,
  WALKTHROUGH_OPEN_DELAY_MS,
  WALKTHROUGH_SHOWN_KEY,
  WALKTHROUGH_TRACE_STEP,
  WALKTHROUGH_WAITING_TWIN
} from "./runtimeStateCore";
import { createRuntimeStatusBar, showRuntimeStatusQuickPick, updateRuntimeStatusBar } from "./statusBar";
import { describeSettings } from "./settings";
import { WelcomeView } from "./welcomeView";
import { openDialogStart } from "./recentResults";
import { detach, settingQuery } from "./util";
import { metricsPicks, multiCaptureRuns, tracePicks } from "./resultPicks";
import { onDidStartRun } from "./terminalRun";
import { onRendered, RenderedListener } from "./webviewAck";
import { openChangelog, showWhatsNewOnStart, WhatsNewPanel } from "./whatsNewPanel";
import { WHATS_NEW_SHOWN_KEY } from "./whatsNew";

let output: vscode.LogOutputChannel | undefined;
let perfetto: PerfettoPanel | undefined;
let launcher: LauncherPanel | undefined;

/** Shown when a folder with more than one vtune-lite run per rank is opened. */
const MULTI_RUN_WARNING =
  "Warning: multiple VTune Lite runs in the same folder. Some views might be invalid/disabled.";
/** Shown (and used as the link hover note) when such a run's metric/stall link is used. */
const MULTI_RUN_LINK_DISABLED =
  "Warning: multiple VTune Lite runs in the same folder are not yet supported, so this link is disabled";

/**
 * Open a result file, and report whether it opened. Traces (JSON or protobuf) render in a
 * Perfetto panel, which asks which engine to use when one is too big to render in the embedded
 * one; all other files (reports, CSV metrics, run_config.json) open in a text editor. A
 * `.pftrace` is binary, so a text editor would show mojibake.
 */
async function openResultFile(uri: vscode.Uri, perfettoPanel: PerfettoPanel): Promise<boolean> {
  if (isTraceFileName(uri.path)) {
    return perfettoPanel.openTrace(uri);
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: true });
  return true;
}

/**
 * What `activate` returns in `ExtensionMode.Test`, and only then: the live registry and the live
 * `Running` view, which are otherwise locals of `activate` that nothing can reach.
 *
 * It exists for one thing an integration test cannot otherwise do: put a row in the view the
 * user actually sees, rather than in a second `RunningView` of its own (invariant 27). That makes
 * the button sequence watchable on a real display, and means a broken registry-to-view wiring or
 * a `setContext` that never fires is at least exercised rather than assumed.
 *
 * Gated on the extension mode rather than on a setting or an env var: the Extension Development
 * Host sets it, a published install never does, so there is nothing here for another extension to
 * get hold of.
 */
export interface ExtensionTestApi {
  activeRuns: ActiveRunsRegistry;
  running: RunningView;
  /**
   * Fires with a walkthrough step's id each time the extension ticks it. A test cannot read a
   * step's tick (VS Code exposes none), so this is how the completion wiring of the code-driven
   * steps is observed (walkthroughTicks.test.ts).
   */
  onWalkthroughTick: vscode.Event<string>;
  /**
   * Reports each acknowledgement a webview sends after handling a host message (`webviewAck.ts`),
   * which is how a test sees that a message got past the view's origin check. The panels live in
   * this module copy, not the test's (invariant 17), so this is the only way to hear them.
   */
  onWebviewRendered: (listener: RenderedListener) => () => void;
  /**
   * The What's New page's start-up check, which activation skips in the test host (an unasked
   * tab would land in the middle of other tests), and the stored version it compares against.
   * `onStart` runs the real check as a start outside the test host would, globalState and the
   * setting included, and resolves to whether the page opened.
   */
  whatsNew: {
    onStart: () => Promise<boolean>;
    lastShown: () => unknown;
    setLastShown: (version: string | undefined) => Thenable<void>;
  };
}

/**
 * Make the Get Started walkthrough's first step (both versions of it, see
 * WALKTHROUGH_PATH_STEPS) ticked exactly when vtune-lite is usable. Called
 * after every probe (activation, which opening the walkthrough triggers through
 * `onWalkthrough:`, and every vtuneLite.* settings change) and on the runtime status check.
 * Best effort: the `welcome.*` commands are workbench internals, so a VS Code without them
 * costs the tick, not the probe.
 */
async function syncWalkthroughTick(binary: BinaryState): Promise<void> {
  for (const step of WALKTHROUGH_PATH_STEPS) {
    await markWalkthroughStep(configureStepCommand(binary), step);
  }
}

const walkthroughTicked = new vscode.EventEmitter<string>();

/**
 * True in the integration-test host. VS Code keeps walkthrough progress in the user's profile,
 * which a local test run can share with the developer's own Extension Development Host, so a
 * test that opens a trace would leave "View a trace in Perfetto" ticked there for good. In the
 * test host the ticks are only reported (`ExtensionTestApi.onWalkthroughTick`), never stored.
 */
let inTestHost = false;

/**
 * Set or clear one walkthrough step's tick. Best effort: the `welcome.*` commands are workbench
 * internals, so a VS Code without them costs the tick, nothing else.
 */
async function markWalkthroughStep(
  command: "welcome.markStepComplete" | "welcome.markStepIncomplete",
  step: string
): Promise<void> {
  if (inTestHost) {
    return;
  }
  try {
    await vscode.commands.executeCommand(command, step);
  } catch (e) {
    output?.debug(`walkthrough tick not updated: ${e}`);
  }
}

/** Tick one walkthrough step (and its waiting twin, if it has one), and report it to the test API. */
function tickWalkthroughStep(step: string): void {
  walkthroughTicked.fire(step);
  detach(markWalkthroughStep("welcome.markStepComplete", step), output);
  const twin = WALKTHROUGH_WAITING_TWIN[step];
  if (twin) {
    detach(markWalkthroughStep("welcome.markStepComplete", twin), output);
  }
}

/** The stall CSV a kernel node's report reads, relative to its run, for the picker's detail line. */
function stallCsvOf(node: ResultNode, provider: ResultsTreeProvider): string | undefined {
  const arg = node.command?.arguments?.[0] as { runId?: string; csv?: string } | undefined;
  const run = provider.findRunById(arg?.runId);
  return arg?.csv && run ? path.relative(run.rootDir, arg.csv) : arg?.csv;
}

export function activate(context: vscode.ExtensionContext): ExtensionTestApi | undefined {
  inTestHost = context.extensionMode === vscode.ExtensionMode.Test;
  try {
    // `log: true` for a channel VS Code stamps, levels and persists to disk
    output = vscode.window.createOutputChannel("VTune Lite", { log: true });
    context.subscriptions.push(output);
    // First, so the log opens with what produced the rest of it. The settings are the only
    // thing activation reads out of `settings.ts`, and only to print them (ARCHITECTURE 5).
    output.info(
      `VTune Lite extension ${context.extension.packageJSON.version} activated: ` +
        `VS Code ${vscode.version}, ${process.platform}-${process.arch}, ` +
        `Node ${process.versions.node}`
    );
    output.debug(`settings:\n${describeSettings()}`);

    const provider = new ResultsTreeProvider();
    const treeView = vscode.window.createTreeView("vtuneLite.results", {
      treeDataProvider: provider
    });
    context.subscriptions.push(treeView);

    // The live runs. They are drawn by the `Running` view rather than by the tree, which
    // stays a mirror of what is on disk (see runningView.ts).
    const activeRuns = new ActiveRunsRegistry();
    context.subscriptions.push({ dispose: () => activeRuns.dispose() });

    // A re-capture into the same result directory rewrites the CSVs an open report was
    // rendered from, so those reports must re-read rather than keep showing stale numbers.
    context.subscriptions.push(provider.onDidReread(() => StallReportPanel.invalidateAll()));

    /**
      * Select a node in the Results tree without taking focus — the reader is in the
      * editor, and moving focus on every tab switch would break typing there. Rejections
      * are swallowed: reveal throws when the view is not ready or the node has left the
      * tree, and a failed selection is not worth surfacing.
      */
    const selectInTree = (node: ResultNode | undefined): void => {
      if (!node) {
        return;
      }
      treeView.reveal(node, { select: true, focus: false, expand: true }).then(
        () => undefined,
        () => undefined
      );
    };

    /** Point the tree at the file the active editor is showing, if the tree holds it. */
    const syncActiveEditor = (): void => {
      const uri = vscode.window.activeTextEditor?.document.uri;
      if (uri) {
        selectInTree(provider.findFileNode(uri.fsPath));
      }
    };

    // The tree's selection follows whatever the editor shows, so it always says where the
    // open thing came from.
    context.subscriptions.push(
      StallReportPanel.onDidActivate(({ runId, kernel }) => {
        // No node until the owning CSV has been expanded: a tab opened from a trace's
        // per-kernel link has nothing to select, and revealing would have to parse the CSV.
        selectInTree(provider.findKernelNode(runId, kernel));
      }),
      vscode.window.onDidChangeActiveTextEditor(() => syncActiveEditor())
    );
    // On a window reload a result file can already be open, and no event will fire for it.
    syncActiveEditor();

    perfetto = new PerfettoPanel(context, output);
    context.subscriptions.push({ dispose: () => perfetto?.dispose() });
    // A trace lives in a webview, which the text-editor event never sees.
    context.subscriptions.push(
      perfetto.onDidActivate((tracePath) => selectInTree(provider.findFileNode(tracePath)))
    );
    // A rescan can flip a folder's multipleRuns, so re-push the disabled-link hover note
    // to every open trace to keep it consistent with the (always-current) click blocking.
    context.subscriptions.push(provider.onDidReread(() => perfetto?.refreshLinkNotes()));

    // More than one vtune-lite control folder per rank is several runs dumped into one
    // directory, show warn on open, user must acknowledge warning before continuing.
    const warnIfMultipleRuns = (dir: string): void => {
      if (provider.findRunById(dir)?.multipleRuns) {
        detach(vscode.window.showWarningMessage(MULTI_RUN_WARNING, { modal: true }, "OK"), output);
      }
    };

    // The Results view is contributed with `when: vtuneLite.hasResults` and the welcome view
    // with its negation, so exactly one of them is up: the welcome page takes the place the
    // tree's static `viewsWelcome` text used to have.
    // The same key swaps the walkthrough's waiting steps for the ones with buttons. The
    // "Select a result folder" step ticks the first time a folder is open and stays ticked, like
    // the steps after it ("done once"); the swap above is what shows whether one is open now.
    const publishHasResults = (): Thenable<unknown> => {
      const has = provider.hasRuns();
      if (has) {
        detach(markWalkthroughStep("welcome.markStepComplete", WALKTHROUGH_SELECT_STEP), output);
      }
      if (has) {
        walkthroughTicked.fire(WALKTHROUGH_SELECT_STEP);
      }
      return vscode.commands.executeCommand("setContext", "vtuneLite.hasResults", has);
    };
    detach(publishHasResults(), output);

    // The `Running` view is contributed with `when: vtuneLite.hasActiveRuns`, so it appears
    // only while a capture is going and takes no room otherwise. The welcome view is gated on
    // the negation of this key as well, so a first run *replaces* the welcome page instead of
    // pushing it down: with no results yet the two would otherwise be up together, and the
    // live run is the thing worth looking at.
    const publishHasActiveRuns = (): Thenable<unknown> =>
      vscode.commands.executeCommand("setContext", "vtuneLite.hasActiveRuns", activeRuns.hasActive());
    detach(publishHasActiveRuns(), output);

    const welcome = new WelcomeView(context, output);
    context.subscriptions.push(welcome.register());

    // A run/replay adds (does not replace) a run so it opens alongside the
    // ones already shown, then focuses the Results view.
    const openResults = (dir: string): void => {
      const count = provider.add(dir);
      output?.info(`opened ${dir}: ${count} run(s) found`);
      if (count === 0) {
        // Nothing to focus, and saying nothing at all reads as the view being broken.
        detach(reportNoRuns(dir), output);
        return;
      }
      // Only a folder that held something is worth offering again.
      welcome.record(dir);
      warnIfMultipleRuns(dir);
      // The Results view is gated on `vtuneLite.hasResults`, so it is not there to be focused
      // until that key has been applied. `provider.add` above published it already; this waits
      // for the same publish rather than trusting two queued commands to arrive in order.
      detach(publishHasResults().then(() =>
        vscode.commands.executeCommand("vtuneLite.results.focus")
      ), output);
      // A file of the new run may already be open (a re-capture into the same path).
      syncActiveEditor();
    };

    // The two views trade places as the tree fills and empties, and a re-scan may have
    // picked up the rename that changed a recent entry's label.
    context.subscriptions.push(
      provider.onDidReread(() => {
        detach(publishHasResults(), output);
        welcome.refresh();
      })
    );

    // The live runs' own view: it draws the rows and their always-visible buttons, and calls
    // straight into `activeRuns.ts` for pause/resume/stop, as the launcher calls runProfiler.
    const running = new RunningView(context, output, activeRuns, openResults);
    context.subscriptions.push(running.register());
    // A run appearing, ending or moving state is the only thing the view needs pushed: it
    // holds each run's startedAt and ticks its own clock.
    context.subscriptions.push(
      activeRuns.onDidChange(() => {
        detach(publishHasActiveRuns(), output);
        running.refresh();
      })
    );

    launcher = new LauncherPanel(context, output, openResults, activeRuns);
    context.subscriptions.push({ dispose: () => launcher?.dispose() });

    // A kernel's per-kernel link inside a trace, answered in the editor from the run's own
    // CSV: the stall report for an EU-stall run, the metrics drilldown for a perf run.
    perfetto.setMetricsLinkHandler((tracePath, link) => {
      const run = provider.findRunByTrace(tracePath);
      if (!output) {
        return;
      }
      if (!run) {
        // Its folder was closed, or the trace was opened from outside the tree: no CSV to read.
        output.warn(`[metrics] no opened run contains ${tracePath}, so its links cannot be answered`);
        detach(vscode.window.showInformationMessage(
          "VTune Lite: this trace's folder is not open in the results tree, so its kernel links have no data to show."
        ), output);
        return;
      }
      if (run.multipleRuns) {
        // Several runs in one folder: the stall report and drilldown cannot attribute
        // this link yet, so disable it.
        detach(vscode.window.showWarningMessage(MULTI_RUN_LINK_DISABLED), output);
        return;
      }
      // Scope to the clicked trace's rank, so a distributed capture's report reads
      // that rank's CSV instead of every rank's.
      const scoped = scopeRunToRank(run, tracePath);
      if (scoped.files.metricsCsv.length === 0) {
        detach(vscode.window.showInformationMessage("VTune Lite: this run has no metrics CSV, so the kernel's link has nothing to show."), output);
        return;
      }
      if (classifyMetricsCsvs(scoped.files.metricsCsv, scoped.profilerArgs) === "stall") {
        detach(runStallAnalysis(context, scoped, output, link), output);
      } else {
        detach(openPerfDrilldown(context, scoped, output, link), output);
      }
    });

    // A hover note on a trace's in-trace metric/stall links when its folder holds several
    // vtune-lite runs, matching the "disabled" popup those links show when clicked.
    perfetto.setLinkNoteResolver((tracePath) =>
      provider.findRunByTrace(tracePath)?.multipleRuns ? MULTI_RUN_LINK_DISABLED : undefined
    );

    createRuntimeStatusBar(context);

    // Publish the runtime prerequisite state (the binary) as
    // context keys + the status-bar item, now and whenever the vtuneLite.* settings
    // change.
    // The walkthrough steps that tick on what really happened rather than on a click.
    context.subscriptions.push(
      onDidStartRun(() => tickWalkthroughStep(WALKTHROUGH_LAUNCH_STEP)),
      perfetto.onDidOpenTrace(() => tickWalkthroughStep(WALKTHROUGH_TRACE_STEP)),
      PerfDrilldownPanel.onDidShow(() => tickWalkthroughStep(WALKTHROUGH_METRICS_STEP)),
      StallReportPanel.onDidShow(() => tickWalkthroughStep(WALKTHROUGH_METRICS_STEP))
    );

    // The walkthrough's buttons for what is in the opened results. Each opens its file directly
    // when there is one, asks when there are several, and says what is missing when there is none.
    const pickAndRun = async (
      picks: { label: string; description: string; detail?: string; run: () => Thenable<unknown> }[],
      title: string,
      placeHolder: string,
      none: string,
      skipsMultiCapture = false
    ): Promise<void> => {
      if (picks.length === 0) {
        // Said at the top of the window, where the runtime status list opens and where the eye already
        // is after clicking a walkthrough button, rather than in a toast in the corner. Say why
        // when the only candidates were in a folder holding several captures, rather than claiming
        // the data is not there; and offer the one thing that can change the answer.
        const mixed = skipsMultiCapture ? multiCaptureRuns(provider.runs()) : [];
        const why =
          mixed.length > 0
            ? `${mixed.map((r) => r.displayName ?? r.label).join(", ")} holds several captures in one ` +
              "folder, which charts and stall reports cannot tell apart yet. Open one capture's folder on its own."
            : none;
        // The reason as a list item, not the input's placeholder, which is cut at the box's width.
        const [headline, ...rest] = why.split(/(?<=\.) /);
        const OPEN = "Open Result Folder…";
        const choice = await vscode.window.showQuickPick(
          [
            { label: `$(info) ${headline}`, detail: rest.join(" ") || undefined },
            { label: OPEN, description: "pick a folder with the right kind of run" }
          ],
          { title: `VTune Lite: ${title}`, placeHolder: "Nothing to open" }
        );
        if (choice?.label === OPEN) {
          await vscode.commands.executeCommand("vtuneLite.openResult");
        }
        return;
      }
      const chosen =
        picks.length === 1 ? picks[0] : await vscode.window.showQuickPick(picks, { title: `VTune Lite: ${title}`, placeHolder });
      await chosen?.run();
    };
    context.subscriptions.push(
      vscode.commands.registerCommand("vtuneLite.openTrace", () =>
        pickAndRun(
          tracePicks(provider.runs()).map((p) => ({
            ...p,
            run: () => vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(p.fsPath))
          })),
          "Open Trace",
          "Choose a trace to open in Perfetto",
          "None of the open results has a trace. Launch a run with --chrome-kernel-logging."
        )
      ),
      vscode.commands.registerCommand("vtuneLite.openMetrics", () =>
        pickAndRun(
          metricsPicks(provider.runs()).map((p) => ({
            ...p,
            run: () => vscode.commands.executeCommand("vtuneLite.perfDrilldown", { runId: p.runId, csv: p.fsPath })
          })),
          "Chart Metrics",
          "Choose a metrics file to chart",
          "None of the open results has metrics. Launch a run with -k (metric sampling) or -q (metric query).",
          true
        )
      ),
      vscode.commands.registerCommand("vtuneLite.openStallReport", () =>
        pickAndRun(
          provider.stallKernels().map((node) => ({
            label: typeof node.label === "string" ? node.label : node.label?.label ?? "kernel",
            // The tree's own description (pid, kernel id, instruction count) tells same-named
            // kernels of different processes apart, and the CSV's path names the rank.
            description: [typeof node.description === "string" ? node.description : "", node.run.displayName ?? node.run.label]
              .filter((part) => part)
              .join(" · "),
            detail: stallCsvOf(node, provider),
            run: () =>
              node.command
                ? vscode.commands.executeCommand(node.command.command, ...(node.command.arguments ?? []))
                : Promise.resolve()
          })),
          "Show EU Stalls",
          "Choose a kernel for its EU-stall report",
          "None of the open results has EU-stall data. Launch a run with --stall-sampling.",
          true
        )
      )
    );

    const refreshRuntime = async (): Promise<void> => {
      const state = await refreshRuntimeState();
      updateRuntimeStatusBar();
      // The welcome page's checklist is the same state, rendered rather than gated.
      welcome.refresh();
      output?.info(`runtime: binary=${state.binary}`);
      await syncWalkthroughTick(state.binary);
    };

    context.subscriptions.push(
      vscode.commands.registerCommand("vtuneLite.openResult", async () => {
        const start = openDialogStart(
          welcome.recent(),
          [vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, os.homedir()],
          (dir) => fs.existsSync(dir)
        );
        output?.info(`open result: dialog starts at ${start ?? "(VS Code default)"}`);
        const picked = await vscode.window.showOpenDialog({
          defaultUri: start ? vscode.Uri.file(start) : undefined,
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Open VTune Lite Result"
        });
        if (!picked || picked.length === 0) {
          return;
        }
        openResults(picked[0].fsPath);
      }),
      // The two halves of the welcome page's recent list. Both carry the folder as their
      // argument, so neither is offered in the palette (see package.json's commandPalette).
      vscode.commands.registerCommand("vtuneLite.openRecentResult", async (dir?: string) => {
        if (typeof dir === "string" && (await welcome.confirmStillOnDisk(dir))) {
          openResults(dir);
        }
      }),
      vscode.commands.registerCommand("vtuneLite.forgetRecentResult", (dir?: string) => {
        if (typeof dir === "string") {
          welcome.forget(dir);
        }
      }),
      vscode.commands.registerCommand("vtuneLite.openFile", async (uri: vscode.Uri) => {
        if (perfetto) {
          await openResultFile(uri, perfetto);
        }
      }),
      vscode.commands.registerCommand(
        "vtuneLite.openLargeTrace",
        async (arg?: vscode.Uri | { resourceUri?: vscode.Uri }) => {
          const uri = arg instanceof vscode.Uri ? arg : arg?.resourceUri;
          if (uri && isTraceFileName(uri.path) && perfetto) {
            await perfetto.openLargeTrace(uri);
          }
        }
      ),
      vscode.commands.registerCommand("vtuneLite.mergeTraces", async (node?: ResultNode) => {
        // Inline icon on the run's root folder (hidden with fewer than 2
        // traces, see package.json's `when`) — merge every trace under the folder
        // into vtune-lite-merged/chrome_trace.*, which then shows in the tree like any
        // other file. Deterministic path, so a repeat merge reuses it.
        const run = node?.run;
        if (!perfetto || !output || !run || run.files.traces.length < 2) {
          return;
        }
        const outPath = mergedTracePath(run.rootDir, run.files.traces);
        await mergeTraces(run.files.traces, outPath, perfetto, output, () => {
          provider.add(run.rootDir);
        });
      }),
      vscode.commands.registerCommand("vtuneLite.renameExperiment", async (node?: ResultNode) => {
        // A context-menu click passes the node it was invoked on; the F2 keybinding
        // passes nothing, so fall back to whatever the view has selected.
        if (output) {
          await renameExperiment(node ?? treeView.selection[0], provider, output);
        }
      }),
      vscode.commands.registerCommand("vtuneLite.copyPath", async (node?: ResultNode) => {
        // A tree tooltip cannot be selected, so the menu is the only way to get a run's
        // folder out of the view. Falls back to the selection like Rename does.
        const fsPath = (node ?? treeView.selection[0])?.fsPath;
        if (fsPath) {
          await vscode.env.clipboard.writeText(fsPath);
        }
      }),
      vscode.commands.registerCommand("vtuneLite.removeExperiment", async (node?: ResultNode) => {
        // One run per opened folder, so removing it drops that folder from the view and
        // closes every tab opened from it. Nothing on disk is touched.
        const rootDir = node?.run?.rootDir;
        if (!rootDir) {
          return;
        }
        // Asked before the remove, while the tree still knows the run. Longest root wins, so
        // a run opened inside this folder keeps its own tabs.
        const owns = (p: string): boolean => provider.findRunByTrace(p)?.rootDir === rootDir;
        perfetto?.disposeWhere(owns);
        StallReportPanel.disposeWhere(owns);
        PerfDrilldownPanel.disposeWhere(owns);
        // Plain files too: a report, run_config.json, a CSV opened from "Open CSV", or a
        // compare tab with one of them on either side.
        const files = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => {
          const input = tab.input;
          const uris =
            input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom
              ? [input.uri]
              : input instanceof vscode.TabInputTextDiff
                ? [input.original, input.modified]
                : [];
          // A file with unsaved edits stays open: closing it would stop on a save prompt.
          return !tab.isDirty && uris.some((uri) => uri.scheme === "file" && owns(uri.fsPath));
        });
        provider.remove(rootDir);
        if (files.length > 0) {
          await vscode.window.tabGroups.close(files);
        }
      }),
      vscode.commands.registerCommand("vtuneLite.launch", async () => {
        await launcher?.open();
      }),
      vscode.commands.registerCommand("vtuneLite.replayRun", async (node?: ResultNode) => {
        // Replay opens the launcher pre-filled with the run's flags + command
        // so it can be reviewed/tweaked before launching, rather than running blind.
        if (node?.run && launcher) {
          await launcher.openReplay(node.run);
        }
      }),
      vscode.commands.registerCommand(
        "vtuneLite.stallAnalysis",
        async (arg?: unknown) => {
          // Invoked by a kernel node in the tree, which names the kernel by its device, pid and
          // kernel id and passes the CSV it lives under, and by the stall report's links between a
          // kernel and the shared functions it calls: a `command:` URI, so rebuilt field by field.
          const request = sanitizeStallRef(arg);
          if (!output || !request) {
            return;
          }
          const run = provider.findRunById(request.runId);
          if (run) {
            // Scope to the CSV's rank, so a kernel under a distributed capture's
            // rank_N folder reports that rank rather than every rank.
            const scoped = request.csv ? scopeRunToRank(run, request.csv) : run;
            await runStallAnalysis(context, scoped, output, {
              device: request.device,
              pid: request.pid,
              kernelId: request.kernelId
            });
          }
        }
      ),
      vscode.commands.registerCommand(
        "vtuneLite.perfDrilldown",
        async (arg?: ResultNode | { runId?: string; csv?: string }) => {
          // The inline icon of a perf run's `metrics_<N>.csv` node passes the node; the panel's
          // own callers pass the run id and CSV.
          if (!output) {
            return;
          }
          const csv = arg instanceof ResultNode ? arg.fsPath : arg?.csv;
          const run = arg instanceof ResultNode ? arg.run : provider.findRunById(arg?.runId);
          if (run && csv) {
            await openPerfDrilldown(context, scopeRunToRank(run, csv), output, { csv });
          }
        }
      ),
      vscode.commands.registerCommand("vtuneLite.openAsm", async (arg?: unknown) => {
        // The inline icon of a kernel node passes the node, which names its kernel by pid and
        // kernel id and carries the CSV it was listed from (the device); the stall report's
        // header link and the panel's own callers pass `{ runId, kernel?, csv?, device?, pid?,
        // kernelId? }`, rebuilt field by field since a `command:` URI can carry anything.
        const request =
          arg instanceof ResultNode
            ? arg.kind === "kernel" && arg.kernel
              ? { runId: arg.run.id, device: arg.kernel.device, pid: arg.kernel.pid, kernelId: arg.kernel.kernelId, csv: arg.fsPath }
              : undefined
            : sanitizeAsmRef(arg);
        if (!output) {
          return;
        }
        if (!request) {
          output.warn(`[asm] ignored a malformed request: ${JSON.stringify(arg)}`);
          return;
        }
        const run = provider.findRunById(request.runId);
        if (!run) {
          output.warn(`[asm] no open run for ${request.runId}`);
          return;
        }
        const scoped = request.csv ? scopeRunToRank(run, request.csv) : run;
        await openAsmView(context, scoped, output, request);
      }),
      vscode.commands.registerCommand("vtuneLite.openSourceRef", async (arg?: unknown) => {
        // Invoked by a `command:` link in the stall report webview, carrying the
        // source location of a stalled instruction. Rebuilt field by field rather
        // than trusted: the values were parsed out of a capture, and the command is
        // callable by anything that can form a URI.
        const request = sanitizeSourceRef(arg);
        if (!output) {
          return;
        }
        if (!request) {
          // Logged, or a dead link in a report would do nothing and say nothing.
          output.warn(`[sourceRef] ignored a malformed request: ${JSON.stringify(arg)}`);
          return;
        }
        const found = request.runId ? provider.findRunById(request.runId) : undefined;
        // A rank-scoped report's links carry `<rootDir>#rank_N`: match the kernel within that
        // rank, or two ranks with the same device, pid and kernel id leave it ambiguous.
        const run = found && request.runId ? scopeRunToRankId(found, request.runId) : found;
        await openSourceRef(
          request,
          run && sourceRunOf(run),
          output,
          StallReportPanel.setSourceRoot
        );
      }),
      vscode.commands.registerCommand("vtuneLite.chooseSourceFolder", async (arg?: unknown) => {
        // From the stall report's header link; checked like openSourceRef's argument.
        const runId = sanitizeRunIdArg(arg);
        const run = runId ? provider.findRunById(runId) : undefined;
        if (!output || !run) {
          output?.warn(`[sourceRef] chooseSourceFolder: no open run for ${JSON.stringify(arg)}`);
          return;
        }
        await chooseSourceFolder(
          sourceRunOf(run),
          output,
          StallReportPanel.setSourceRoot
        );
      }),
      vscode.commands.registerCommand("vtuneLite.refresh", () => {
        provider.refresh();
        detach(refreshRuntime(), output);
      }),
      vscode.commands.registerCommand("vtuneLite.refreshRuntime", () => refreshRuntime()),
      vscode.commands.registerCommand("vtuneLite.showRuntimeStatus", async () => {
        // Probe again rather than show the cached state: vtune-lite may have been installed or
        // replaced at the configured path, or its container started, with no setting changing.
        // refreshRuntime also puts the walkthrough's tick back to what it found, which a user
        // may have clicked by hand.
        await refreshRuntime();
        await showRuntimeStatusQuickPick();
      }),
      vscode.commands.registerCommand("vtuneLite.showLog", () => output?.show()),
      vscode.commands.registerCommand("vtuneLite.showWhatsNew", () =>
        output ? WhatsNewPanel.show(context, output) : undefined
      ),
      vscode.commands.registerCommand("vtuneLite.openChangelog", () =>
        output ? openChangelog(context, output) : undefined
      ),
      // Open a specific vtune-lite setting (used by the welcome-view "gear" links,
      // which pass the setting id as a string).
      vscode.commands.registerCommand("vtuneLite.openSetting", (arg?: unknown) => {
        const query = settingQuery(arg);
        // The argument's shape depends on the caller (see settingQuery); log the raw form so
        // a link that opens the wrong page can be traced back to what it actually passed.
        // Every vtuneLite.* path setting is machine-scoped, and in a remote window (Remote-SSH,
        // WSL, a dev container) the User tab hides machine-scoped settings: the search finds
        // nothing. They live on the Remote tab, so open that one when there is a remote.
        const remote = vscode.env.remoteName !== undefined;
        output?.debug(`openSetting: ${JSON.stringify(arg)} -> ${query}${remote ? " (remote tab)" : ""}`);
        return remote
          ? vscode.commands.executeCommand("workbench.action.openRemoteSettings", { query })
          : vscode.commands.executeCommand("workbench.action.openSettings", query);
      })
    );

    // Initial probe, plus a re-probe whenever the vtuneLite.* settings change.
    detach(refreshRuntime(), output);

    // The two first-start pages: What's New on the first start of a new version (see
    // shouldShowWhatsNew), the walkthrough on the first start in this profile (see
    // shouldOpenWalkthrough). Delayed: activation can come while the window is still starting, and
    // VS Code's own startup Welcome page opens into the same editor, replacing a page that opened
    // first. One timer running them in turn, not one each, because on equal timers which one ends
    // up in front is a race. The walkthrough is awaited first, so after a first installation What's
    // New opens over it and is the page in front, its "Get Started" link bringing the walkthrough
    // forward. Each records itself only once its open has run, so an open that never happened is
    // tried again on the next start.
    const openWalkthrough = shouldOpenWalkthrough({
      shownBefore: context.globalState.get<boolean>(WALKTHROUGH_SHOWN_KEY) === true,
      openOnInstall:
        vscode.workspace.getConfiguration("workbench.welcomePage").get<boolean>("walkthroughs.openOnInstall") !== false,
      testHost: inTestHost
    });
    if (!inTestHost) {
      const timer = setTimeout(() => {
        detach((async () => {
          if (openWalkthrough) {
            try {
              await vscode.commands.executeCommand(
                "workbench.action.openWalkthrough", `${context.extension.id}#${WALKTHROUGH_ID}`, false
              );
              await context.globalState.update(WALKTHROUGH_SHOWN_KEY, true);
            } catch (e) {
              output?.debug(`walkthrough not opened: ${e}`);
            }
          }
          if (output) {
            try {
              await showWhatsNewOnStart(context, output, inTestHost);
            } catch (e) {
              output.warn(`[whatsNew] not opened: ${e}`);
            }
          }
        })(), output);
      }, WALKTHROUGH_OPEN_DELAY_MS);
      context.subscriptions.push({ dispose: () => clearTimeout(timer) });
    }
    // Installing or removing an extension is what the PDF-viewer row asks for and changes no
    // setting, so without this the page would still say "not installed" afterwards.
    context.subscriptions.push(vscode.extensions.onDidChange(() => void refreshRuntime()));
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("vtuneLite")) {
          // Before the re-probe, which is one of the things that reads it: a captured setup
          // environment describes the settings that were in force when it was taken, and
          // `vtuneLite.setupCommand` is only the most obvious of them.
          clearSetupEnvCache();
          detach(refreshRuntime(), output);
        }
        if (e.affectsConfiguration("vtuneLite.docker")) {
          launcher?.dispose();
        }
        if (e.affectsConfiguration("vtuneLite.session")) {
          // Not a dispose, unlike Docker mode above: only the preview's `--session` depends on
          // this, and the form is worth more than the line it would cost to rebuild
          // (`notifySessionSetting`). The run itself already reads the setting at click time.
          detach(launcher?.notifySessionSetting(), output);
        }
        if (e.affectsConfiguration("vtuneLite.captureAssembly")) {
          detach(launcher?.notifyLauncherDefaults(), output);
        }
      })
    );

    // Last, so a test that holds this holds a fully wired extension. Undefined everywhere but a
    // test host: see ExtensionTestApi.
    return context.extensionMode === vscode.ExtensionMode.Test
      ? {
        activeRuns,
        running,
        onWalkthroughTick: walkthroughTicked.event,
        onWebviewRendered: onRendered,
        whatsNew: {
          onStart: () => (output ? showWhatsNewOnStart(context, output, false) : Promise.resolve(false)),
          lastShown: () => context.globalState.get<unknown>(WHATS_NEW_SHOWN_KEY),
          setLastShown: (version) => context.globalState.update(WHATS_NEW_SHOWN_KEY, version)
        }
      }
      : undefined;
  } catch (err) {
    output?.error(`activation failed: ${String(err)}`);
    detach(vscode.window.showErrorMessage(
      "VTune Lite: the extension failed to activate. See the VTune Lite output channel for details."
    ), output);
    // Re-throw so VS Code marks activation as failed instead of leaving a half-live extension.
    throw err;
  }
}

/**
 * Report a directory that holds no run, from a finished launch or from the folder dialog. The
 * log says what the extension looked for and what the run did, so it is offered here.
 */
async function reportNoRuns(dir: string): Promise<void> {
  const refresh = "Refresh";
  const showLog = "Show Log";
  // Refresh, because "nothing here" is sometimes "nothing here YET": a stop polls for the flush
  // (`activeRuns.stopRun`) but cannot wait forever, and with no file watchers anywhere (invariant
  // 2) a folder that fills a moment later is only re-read when someone asks. The wording says
  // "found" rather than "written" for the same reason.
  const choice = await vscode.window.showWarningMessage(
    `VTune Lite: no results were found in ${dir}. A run may have written them elsewhere, ended ` +
      "before writing any, or still be writing them.",
    refresh,
    showLog
  );
  if (choice === refresh) {
    await vscode.commands.executeCommand("vtuneLite.refresh");
  } else if (choice === showLog) {
    output?.show();
  }
}

export function deactivate(): void {
  launcher?.dispose();
  launcher = undefined;
  perfetto?.dispose();
  perfetto = undefined;
  StallReportPanel.disposeAll();
  PerfDrilldownPanel.disposeAll();
  AsmViewPanel.disposeAll();
  WhatsNewPanel.disposeAll();
  // Everything above may still log while tearing down; the channel itself is disposed with
  // the rest of the subscriptions.
  output = undefined;
}
