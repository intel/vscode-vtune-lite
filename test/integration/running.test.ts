/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The `vtuneLite.running` view and its buttons, end to end: a click goes in, a real
 * `vtune-lite --pause <session>` child process runs, and the row comes back with a new state and a
 * different set of buttons.
 *
 * The view and the registry here are FRESH ones, the way `resultsTree.test.ts` builds a fresh
 * `ResultsTreeProvider`: neither class holds module-level state, and everything `RunningView`
 * needs arrives through its constructor. It has to be that way for the buttons: the live pair are
 * locals of `activate()` (`extension.ts`) reachable through no command, because a live run's
 * pause / resume / stop are deliberately NOT commands (ARCHITECTURE section 12), and a second
 * `RunningView` cannot register for the same viewType. The `running view (live)` suite below does
 * reach the live pair, through the test-mode seam `activate` returns, so the registry-to-view
 * wiring IS exercised -- what remains beyond any test is the *value* of `vtuneLite.hasActiveRuns`,
 * since VS Code offers no way to read a context key back (`activation.test.ts` asserts the
 * manifest's `when` clauses instead).
 *
 * A hand-built `WebviewView` is what makes the buttons reachable at all. `resolveWebviewView`
 * takes a plain object, so capturing the handler it hands to `onDidReceiveMessage` lets a test
 * post the exact payloads `media/running/running.js` posts, and capturing `postMessage` gives the
 * `{type:"state", runs:[…]}` those buttons are rendered from. The four `can*` booleans in it are
 * this view's `contextValue`: they decide which buttons exist, so they are what the assertions
 * are about.
 *
 * The outcome rule is asserted here too, because it is the thing that decides whether a row keeps
 * its buttons: a control command's EXIT STATUS is all the extension reads (section 6). So a stub
 * that says nothing at all still moves the row, and one that exits non-zero leaves it alone. The
 * classifier itself is unit-tested in `test/sessionControlCore.test.ts`; what needs a host is that
 * a real child process, a real registry and a real redraw agree with it.
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  ActiveRun,
  ActiveRunsRegistry,
  killRun,
  makeActiveRun,
  pauseRun,
  resumeRun,
  stopRun
} from "../../src/activeRuns";
import { RunningView } from "../../src/runningView";
import { runProfiler, runnableCommand } from "../../src/terminalRun";
import { loadSchema } from "../../src/flagSchema";
import { SESSION_FLAG } from "../../src/commandCompose";
import {
  closeAllEditors,
  delay,
  EXTENSION_ID,
  FakeTerminal,
  fakeTerminal,
  liveApi,
  makeRun,
  makeStubTool,
  setExtensionSetting,
  staysFalse,
  stubControlCalls,
  stubControlContext,
  waitFor
} from "./fixture";

/** One row as the view posts it: `runningView.RunView`, which is private to that module. */
interface RunRow {
  session: string;
  label: string;
  state: string;
  elapsedMs: number;
  appCommand: string;
  resultDir: string;
  terminalName: string;
  canPause: boolean;
  canResume: boolean;
  canStop: boolean;
  canKill: boolean;
}

/** What the webview would draw for a row, in the order `running.js` appends the buttons. */
function buttons(row: RunRow | undefined): string[] {
  if (!row) {
    return [];
  }
  const on: string[] = [];
  if (row.canResume) {
    on.push("resume");
  }
  if (row.canPause) {
    on.push("pause");
  }
  if (row.canStop) {
    on.push("stop");
  }
  if (row.canKill) {
    on.push("kill");
  }
  return on;
}

/**
 * Session control is offered on Linux and in Docker mode only (`sessionControlPossible`), and these
 * suites run with Docker mode off, so any other host has nothing here to exercise: on Windows --
 * where the suite can now run (invariant 23) -- the stub has no control arms and the spawn would
 * fail for want of a shell, and on macOS `runProfiler` would launch without a session, so the
 * collision suites would fail for a reason unrelated to what they assert. Skipped rather than
 * adapted, because adapting them would mean claiming a session-control path that the extension
 * deliberately does not offer.
 */
const SESSION_CONTROL_HOST = process.platform === "linux";

const SESSION = "vtunelite1770000000000001";
const APP_COMMAND = "/run/longrun/longrun 120";

suite("running view", function () {
  if (!SESSION_CONTROL_HOST) {
    return;
  }

  let stub: string;
  let registry: ActiveRunsRegistry;
  let output: vscode.LogOutputChannel;
  let term: FakeTerminal;
  /** Where a stop would open its results. A real capture folder, though nothing opens it: the
   *  spy below stands in for `extension.ts`'s `openResults`, so the tree is never touched and
   *  this file needs no `closeRun` in teardown. */
  let resultDir: string;
  let opened: string[];

  /** The last `{type:"state"}` payload, the render count, and the pieces of the webview the
   *  hygiene assertions read. */
  let rows: () => RunRow[];
  let renders: () => number;
  let html: () => string;
  let options: () => vscode.WebviewOptions | undefined;
  /** Post what a button posts. Fire-and-forget, exactly as the real one is: `resolveWebviewView`
   *  wraps the handler in `void this.onMessage(msg)`, so the effect has to be waited for. */
  let click: (msg: { type: string; session?: string }) => void;
  /** Drive `onDidChangeVisibility`, which a real view fires when the side bar comes back. */
  let setVisible: (visible: boolean) => void;

  suiteSetup(async () => {
    stub = makeStubTool();
    // The control commands are real child processes: `activeRuns.control` spawns
    // `<vtuneLite.path> --pause <session>` through `bash -lc`. Invariant 20 forbids a real tool,
    // and the stub answers all three.
    await setExtensionSetting("path", stub);
    resultDir = makeRun();

    registry = new ActiveRunsRegistry();
    output = vscode.window.createOutputChannel("vtune-lite (running test)", { log: true });
    opened = [];
    const view = new RunningView(
      // Only `extensionUri` is read, for the media URIs.
      { extensionUri: vscode.extensions.getExtension(EXTENSION_ID)?.extensionUri } as
        unknown as vscode.ExtensionContext,
      output,
      registry,
      (dir: string) => opened.push(dir)
    );

    let posted: { type?: string; runs?: RunRow[] }[] = [];
    let handler: (msg: unknown) => void = () => undefined;
    let visibility: () => void = () => undefined;
    let currentHtml = "";
    let currentOptions: vscode.WebviewOptions | undefined;
    let visible = true;
    const webviewView = {
      get visible() {
        return visible;
      },
      onDidDispose: () => ({ dispose: () => undefined }),
      onDidChangeVisibility: (listener: () => void) => {
        visibility = listener;
        return { dispose: () => undefined };
      },
      webview: {
        // `asWebviewUri` gets a scheme of its own so the assertions can tell a URI that went
        // through it from a raw filesystem path, which a real webview would refuse to load.
        asWebviewUri: (uri: vscode.Uri) => uri.with({ scheme: "vscode-webview-test" }),
        cspSource: "vscode-webview-test:",
        onDidReceiveMessage: (listener: (msg: unknown) => void) => {
          handler = listener;
          return { dispose: () => undefined };
        },
        postMessage: (msg: { type?: string; runs?: RunRow[] }) => {
          posted.push(msg);
          return Promise.resolve(true);
        },
        get options() {
          return currentOptions;
        },
        set options(next: vscode.WebviewOptions | undefined) {
          currentOptions = next;
        },
        get html() {
          return currentHtml;
        },
        set html(next: string) {
          currentHtml = next;
        }
      }
    } as unknown as vscode.WebviewView;

    rows = () => posted.filter((m) => m.type === "state").slice(-1)[0]?.runs ?? [];
    renders = () => posted.filter((m) => m.type === "state").length;
    html = () => currentHtml;
    options = () => currentOptions;
    click = (msg) => handler(msg);
    setVisible = (next) => {
      visible = next;
      visibility();
    };

    view.resolveWebviewView(webviewView);
    // Exactly what `extension.ts` subscribes, so a state change redraws the row. The wiring
    // itself is the live extension's and is not what this asserts.
    registry.onDidChange(() => view.refresh());
    // Nothing is live yet, so the resolve pushed an empty list; drop it from the count.
    posted = [];

    term = fakeTerminal("vtune-lite");
    registry.register(
      makeActiveRun({
        session: SESSION,
        appCommand: APP_COMMAND,
        resultDir,
        openDir: resultDir,
        // Empty, not undefined: `runProfilerCapture` falls back to `vtuneLite.setupCommand` on
        // undefined, and a leaked setting would then prefix every control command.
        control: stubControlContext(stub),
        terminal: term.terminal,
        state: "running"
      })
    );
  });

  suiteTeardown(async () => {
    registry.unregister(SESSION);
    registry.dispose();
    output.dispose();
    // `.vscode-test/user-data` outlives the run, and the stub sits under a /tmp root that is
    // about to be removed, so a stale absolute path here would poison the next file.
    await setExtensionSetting("path", undefined);
    await closeAllEditors();
  });

  test("the view resolves with a locked-down webview", () => {
    const shell = html();
    assert.match(shell, /default-src 'none'/);
    // One nonce, on the script and on both stylesheets, and nothing inline: the webview
    // rules, which nothing else in either suite asserts.
    const nonce = /script-src 'nonce-([A-Za-z0-9]+)'/.exec(shell)?.[1];
    assert.ok(nonce, "the CSP should carry a script nonce");
    assert.match(shell, new RegExp(`<script nonce="${nonce}" src="`));
    assert.equal(shell.match(new RegExp(`nonce="${nonce}"`, "g"))?.length, 3);
    assert.doesNotMatch(shell, /<script nonce="[^"]*">[^<]/, "no inline script");
    assert.doesNotMatch(shell, /<style/, "no inline style");
    // Both assets went through `asWebviewUri`, and no filesystem path leaked into the document.
    assert.match(shell, /src="vscode-webview-test:[^"]*running\.js"/);
    assert.match(shell, /href="vscode-webview-test:[^"]*running\.css"/);
    assert.doesNotMatch(shell, /file:\/\//);
    // Scripts on, and reachable files limited to `media/`.
    assert.equal(options()?.enableScripts, true);
    const roots = options()?.localResourceRoots ?? [];
    assert.equal(roots.length, 1);
    assert.equal(roots[0]?.path.split("/").pop(), "media");
  });

  test("a live run offers the three collection buttons", () => {
    const row = rows()[0];
    assert.equal(rows().length, 1);
    assert.equal(row.session, SESSION);
    assert.equal(row.state, "running");
    // Only the executable is shortened to its base name; the arguments stay, because they are
    // what tells two runs of the same binary apart.
    assert.equal(row.label, "longrun 120");
    assert.equal(row.appCommand, APP_COMMAND);
    assert.equal(row.resultDir, resultDir);
    assert.equal(row.terminalName, "vtune-lite");
    // A DURATION, not a timestamp: the host owns the elapsed time because it owns the clock the
    // run was launched by, and a webview on another machine could not interpret an epoch value.
    assert.ok(row.elapsedMs >= 0, "the row carries how long the run has been going");
    assert.ok(row.elapsedMs < 60_000, "and it is a duration, not an epoch timestamp");
    assert.deepEqual(buttons(row), ["pause", "stop"]);
  });

  test("a run launched paused offers Resume in place of Pause", () => {
    // What `--start-paused` produces: `initialSessionState` returns `paused`, and the row comes
    // up with the one button such a run needs, since it collects nothing until it is resumed.
    const paused = makeActiveRun({
      session: "vtunelite1770000000000002",
      appCommand: APP_COMMAND,
      resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "paused"
    });
    registry.register(paused);
    try {
      assert.deepEqual(buttons(rows().find((r) => r.session === paused.session)), [
        "resume",
        "stop"
      ]);
    } finally {
      // Every later test counts on one row, so this one takes its own away.
      registry.unregister(paused.session);
    }
  });

  test("Pause runs the control command and moves the row", async () => {
    click({ type: "pause", session: SESSION });
    await waitFor(() => registry.get(SESSION)?.state === "paused", "the row to turn paused");
    // The child process really ran, with the argv vtune-lite documents.
    assert.deepEqual(stubControlCalls(stub), [`--pause ${SESSION}`]);
    // And the redraw swapped Pause for Resume rather than offering both.
    assert.deepEqual(buttons(rows()[0]), ["resume", "stop"]);
  });

  test("Resume returns it to running", async () => {
    click({ type: "resume", session: SESSION });
    await waitFor(() => registry.get(SESSION)?.state === "running", "the row to turn running");
    assert.deepEqual(stubControlCalls(stub), [`--pause ${SESSION}`, `--resume ${SESSION}`]);
    assert.deepEqual(buttons(rows()[0]), ["pause", "stop"]);
  });

  test("a control command already in flight declines the next one", async () => {
    // What a double click hits: the two would race to write the same shared-memory word. The claim
    // is taken for the RUN, not the name, so this also stands in for the identity the registry now
    // keeps: `release` below frees this claim and no other.
    const live = registry.get(SESSION);
    assert.ok(live, "the suite's run should be registered");
    assert.equal(registry.claim(live), true);
    try {
      const before = stubControlCalls(stub).length;
      click({ type: "pause", session: SESSION });
      await staysFalse(() => stubControlCalls(stub).length > before, "a second control command");
      assert.equal(registry.get(SESSION)?.state, "running");
    } finally {
      registry.release(live);
    }
  });

  test("Stop ends the session, and its results open without a second click", async () => {
    click({ type: "stop", session: SESSION });
    await waitFor(() => registry.get(SESSION)?.state === "stopped", "the row to turn stopped");
    assert.deepEqual(stubControlCalls(stub).slice(-1), [`--stop ${SESSION}`]);
    // The point of stopping early is to look at what was collected, so it is not behind a button.
    // Awaited rather than asserted outright: a stop now polls for the flush before scanning, and
    // this run's folder is already populated so it opens on the first attempt.
    await waitFor(() => opened.length === 1, "the results to open");
    assert.deepEqual(opened, [resultDir]);
  });

  test("a stop whose results never appear still opens the folder", async () => {
    // The flush is vtune-lite's, done after the control command returns, so a stop polls the folder
    // before scanning it. When the window expires the folder is opened anyway -- it is where the
    // results will appear, and `openResults` offers a Refresh for exactly this. Called directly
    // rather than through the view so the window can be short; the default is ten seconds.
    const late = path.join(resultDir, "..", "late-output");
    fs.mkdirSync(late, { recursive: true });
    const session = "vtunelitelate1";
    const run = makeActiveRun({
      session,
      appCommand: APP_COMMAND,
      resultDir,
      openDir: late,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(run);
    const seen: string[] = [];
    try {
      const started = Date.now();
      await stopRun(run, registry, output, (dir) => seen.push(dir), 400);
      assert.deepEqual(seen, [late], "the folder is opened even with nothing in it");
      assert.ok(Date.now() - started >= 250, "and only after waiting for the flush");
      assert.equal(registry.get(session)?.state, "stopped");
    } finally {
      registry.unregister(session);
    }
  });

  test("a stopped row swaps its three buttons for Kill", () => {
    // `canKill` is true in exactly the state where none of the three is, which is what makes the
    // row's controls swap rather than pile up.
    assert.deepEqual(buttons(rows()[0]), ["kill"]);
    assert.equal(rows()[0].state, "stopped");
  });

  test("Kill closes the terminal and asks vtune-lite nothing", async () => {
    const before = stubControlCalls(stub).length;
    click({ type: "kill", session: SESSION });
    // No dialog on this path, and that is load-bearing for the whole suite: the Stop above ran a
    // real `stopRun`, whose wait watched this populated fixture folder and saw it stop changing, so
    // `outputSettled` is set and Kill acts at once. A future edit that stopped this row some other
    // way would raise the confirmation instead and this `waitFor` would time out (see the test
    // below for that path, driven deliberately).
    await waitFor(() => term.disposed() === 1, "the terminal to be disposed");
    // There is no session left to talk to: disposing the terminal is the whole of it.
    assert.equal(stubControlCalls(stub).length, before);
    // In the live extension the row then goes away through `onDidCloseTerminal`, which a fake
    // terminal cannot fire, so the row is still here.
    assert.equal(rows().length, 1);
  });

  test("Kill asks when no stop watched the results settle", async () => {
    // A stop only means the control command exited; vtune-lite flushes afterwards, and closing the
    // terminal mid-flush truncates the results. So Kill goes ahead unasked in one case only -- the
    // stop's own wait saw the output stop changing -- and this row reached `stopped` without one,
    // which is what Kill pressed during that wait looks like.
    //
    // Its folder is the POPULATED fixture on purpose. That is the regression: the first version
    // looked at the directory instead, so files being there was enough, and a `--metric-sampling`
    // capture that had been writing its CSV since before the stop waved straight through mid-flush.
    const quiet = fakeTerminal("vtune-lite");
    const session = "vtuneliteunwritten1";
    registry.register(
      makeActiveRun({
        session,
        appCommand: APP_COMMAND,
        resultDir,
        openDir: resultDir,
        control: stubControlContext(stub),
        terminal: quiet.terminal,
        state: "stopped"
      })
    );
    try {
      // NOT awaited, and it cannot be: a buttoned notification never resolves in a headless host
      // (invariant 18). What is asserted is the safety property -- the workload is left alone
      // until someone answers -- and the affirmative branch stays untested for that reason.
      click({ type: "kill", session });
      await staysFalse(() => quiet.disposed() > 0, "the terminal to be disposed unasked", 800);
    } finally {
      registry.unregister(session);
      await vscode.commands.executeCommand("notifications.clearAll");
    }
  });

  test("a kill click on a row that is still collecting is ignored", async () => {
    // The webview draws Kill only for a stopped session, so this message can only arrive from a row
    // redrawn between the mousedown and the post. Acting on it would dispose the terminal of a live
    // capture, and the confirmation would not save it: with results already on disk from an earlier
    // stop, or a metrics CSV growing as it collects, nothing about the folder says "still running".
    const live = fakeTerminal("vtune-lite");
    const session = "vtunelitestillgoing1";
    registry.register(
      makeActiveRun({
        session,
        appCommand: APP_COMMAND,
        resultDir,
        openDir: resultDir,
        control: stubControlContext(stub),
        terminal: live.terminal,
        state: "running"
      })
    );
    try {
      click({ type: "kill", session });
      await staysFalse(() => live.disposed() > 0, "the terminal of a running row to be disposed", 500);
      // Still live, and still offering the three collection controls rather than Kill.
      assert.deepEqual(buttons(rows().find((r) => r.session === session)), ["pause", "stop"]);
    } finally {
      registry.unregister(session, registry.get(session));
    }
  });

  test("the run's name shows its terminal", async () => {
    const before = stubControlCalls(stub).length;
    click({ type: "showTerminal", session: SESSION });
    await waitFor(() => term.shown() === 1, "the terminal to be shown");
    assert.equal(stubControlCalls(stub).length, before);
  });

  test("coming back into view re-pushes the rows", () => {
    // A webview view is torn down when hidden and resolved again on the way back, and runs may
    // have ended or changed state while it was away.
    const before = renders();
    setVisible(false);
    assert.equal(renders(), before, "a hidden view is not worth drawing");
    setVisible(true);
    assert.equal(renders(), before + 1);
    assert.equal(rows().length, 1);
  });

  test("a click on a row whose run has ended is re-pushed, not acted on", async () => {
    const run = registry.get(SESSION) as ActiveRun;
    const beforeCalls = stubControlCalls(stub).length;
    // The unregister itself redraws, so the count is taken after it: what the click has to add
    // is a redraw of its own.
    registry.unregister(SESSION);
    const beforeRenders = renders();
    click({ type: "pause", session: SESSION });
    // The row went away between the render and the click. The view re-pushes rather than acting
    // on a stale row, and that extra push is the assertion: without it this test would pass on a
    // handler that simply threw, since the state is already empty.
    await waitFor(() => renders() === beforeRenders + 1, "the view to be re-pushed");
    assert.equal(stubControlCalls(stub).length, beforeCalls, "nothing was asked of vtune-lite");
    assert.deepEqual(rows(), []);
    registry.register(run);
  });

  test("a control command that says nothing still moves the row, and says so", async () => {
    // vtune-lite answers a session whose segment is present but already stopped by printing nothing
    // at all, and exiting 0. Reading that silence as "the session is gone" is what used to cost a
    // healthy capture every one of its buttons; the exit status is all that is read now. The
    // silence is still REPORTED, by an unbuttoned warning this test clears at the end.
    const silent = "vtunelitesilent1";
    const run = makeActiveRun({
      session: silent,
      appCommand: APP_COMMAND,
      resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(run);
    try {
      click({ type: "pause", session: silent });
      await waitFor(() => registry.get(silent)?.state === "paused", "the row to turn paused");
      assert.deepEqual(stubControlCalls(stub).slice(-1), [`--pause ${silent}`]);
      const row = rows().find((r) => r.session === silent);
      assert.deepEqual(buttons(row), ["resume", "stop"], "the row keeps its controls");
    } finally {
      registry.unregister(silent);
      // `reportUnconfirmed` raised one: unbuttoned, so it resolves on its own, but invariant 18
      // says clear it rather than leave it for a later file.
      await vscode.commands.executeCommand("notifications.clearAll");
    }
  });

  test("a control command that fails leaves the row where it was", async () => {
    // A non-zero exit is the one answer that means something went wrong: a mapping vtune-lite could
    // not open, a setup command, docker refusing. The row must not move on it.
    const boom = "vtuneliteboom1";
    const run = makeActiveRun({
      session: boom,
      appCommand: APP_COMMAND,
      resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(run);
    try {
      click({ type: "pause", session: boom });
      await waitFor(
        () => stubControlCalls(stub).slice(-1)[0] === `--pause ${boom}`,
        "the control command to run"
      );
      // The state is asserted after the spawn is known to have happened, so this is not just
      // reading it before anything could have changed.
      await staysFalse(() => registry.get(boom)?.state !== "running", "the row to move", 500);
      assert.deepEqual(buttons(rows().find((r) => r.session === boom)), ["pause", "stop"]);
    } finally {
      registry.unregister(boom);
      // `control` reports a failure with an unbuttoned error notification, which resolves on its
      // own but stays on screen: invariant 18 says clear it rather than leak it into a later file.
      await vscode.commands.executeCommand("notifications.clearAll");
    }
  });

  test("a settings change cannot reroute a run that is already going", async () => {
    // The defect this guards: the buttons used to re-derive where to send the command from the
    // settings, so changing `vtuneLite.path` (or Docker mode) mid-capture aimed the next Pause
    // somewhere the session was not -- silently, since vtune-lite exits 0 when it finds no segment.
    // The exec context is recorded on the run at launch, so this must go to the stub regardless.
    const pinned = "vtunelitepinned1";
    const run = makeActiveRun({
      session: pinned,
      appCommand: APP_COMMAND,
      resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(run);
    const before = stubControlCalls(stub).length;
    try {
      await setExtensionSetting("path", "/nonexistent/vtune-lite");
      click({ type: "pause", session: pinned });
      await waitFor(() => registry.get(pinned)?.state === "paused", "the row to turn paused");
      // The stub logged it, so the recorded binary ran and not the newly configured one -- which
      // would have failed to spawn, leaving the row where it was.
      assert.deepEqual(stubControlCalls(stub).slice(before), [`--pause ${pinned}`]);
    } finally {
      registry.unregister(pinned);
      await setExtensionSetting("path", stub);
    }
  });
});

/**
 * The same sequence against the LIVE view: the one in the side bar, wired by `activate`.
 *
 * `activate` returns its registry and view in `ExtensionMode.Test` (`ExtensionTestApi`), which is
 * the only way to reach them: a second `RunningView` cannot be registered for the same viewType,
 * and the suite above therefore drives one that VS Code knows nothing about and never draws.
 *
 * What this adds over that suite is mostly not assertions, and it is worth being straight about
 * which is which. It ASSERTS that a fully wired extension survives the whole sequence: that
 * `activate` returns the API at all, that registering a row does not throw through
 * `publishHasActiveRuns` and `running.refresh`, and that the live registry moves state as each
 * control command lands. What it BUYS beyond that is that the sequence is now watchable: run it on
 * a real display with `VTUNE_LITE_TEST_SHOW_MS` set and the row appears in the side bar, turns
 * paused, turns running, turns stopped, and swaps its three buttons for Kill.
 *
 * Still unasserted, because only the view's own message handler reaches it: the live `openResults`
 * a stop calls. A spy is passed instead, which also keeps the run out of the live tree.
 */
suite("running view (live)", function () {
  if (!SESSION_CONTROL_HOST) {
    return;
  }

  /**
   * How long to hold each step. The point of this suite is that the sequence can be *watched* on a
   * real display, and every step is otherwise instantaneous: a `setState` and a redraw, six of them
   * inside a second, which looks like nothing happening at all.
   *
   * So it is paced by default, and only in CI is it not: there the six pauses would be sleeping
   * nobody sees (GitHub Actions sets `CI`; `xvfb-run` does not, which is why the display is not
   * what decides). `VTUNE_LITE_TEST_SHOW_MS` overrides either way -- `0` to run it flat out,
   * `9000` to read every label as it changes.
   */
  const DEFAULT_SHOW_MS = 1500;
  const SHOW_MS =
    process.env.VTUNE_LITE_TEST_SHOW_MS !== undefined
      ? Number(process.env.VTUNE_LITE_TEST_SHOW_MS) || 0
      : process.env.CI
        ? 0
        : DEFAULT_SHOW_MS;
  const LIVE_SESSION = "vtunelite1770000000000009";

  let api: Awaited<ReturnType<typeof liveApi>>;
  let stub: string;
  let output: vscode.LogOutputChannel;
  let resultDir: string;
  let term: FakeTerminal;
  /** The row every step below acts on, built by the first of them. */
  let run: ActiveRun;

  const beat = async (): Promise<void> => {
    if (SHOW_MS) {
      await delay(SHOW_MS);
    }
  };

  suiteSetup(async () => {
    api = await liveApi();
    stub = makeStubTool();
    await setExtensionSetting("path", stub);
    resultDir = makeRun();
    output = vscode.window.createOutputChannel("vtune-lite (running live test)", { log: true });
  });

  suiteTeardown(async () => {
    // This is the live extension's own state, so it outlives the file if left behind: a stray row
    // would keep `vtuneLite.hasActiveRuns` true and hide the welcome view for every later test.
    api.activeRuns.unregister(LIVE_SESSION);
    output.dispose();
    await setExtensionSetting("path", undefined);
  });

  // One step per test, and one `beat` each: six pauses in a single test would push a generous
  // VTUNE_LITE_TEST_SHOW_MS past mocha's 20s timeout. The steps share the run, as the suite above
  // does, so they run in order.
  test("a live run puts a row in the side bar", async () => {
    term = fakeTerminal("vtune-lite");
    run = makeActiveRun({
      session: LIVE_SESSION,
      appCommand: APP_COMMAND,
      resultDir,
      openDir: resultDir,
      control: stubControlContext(stub),
      terminal: term.terminal,
      state: "running"
    });
    api.activeRuns.register(run);
    assert.equal(api.activeRuns.hasActive(), true);
    // Showing the container is what makes the workbench resolve the registered provider, so this
    // is both the moment a row becomes visible and the only exercise of the LIVE
    // `resolveWebviewView`. Both commands are workbench-generated for a contributed view.
    await vscode.commands.executeCommand("workbench.view.extension.vtuneLite");
    await vscode.commands.executeCommand("vtuneLite.running.focus");
    await beat();
  });

  test("Pause turns the live row paused", async () => {
    // The control functions take the registry as a parameter, so the `out-test` copies drive the
    // live one through its public methods alone. Each `setState` fires the live `onDidChange`,
    // which is what redraws the row on screen.
    await pauseRun(run, api.activeRuns, output);
    assert.equal(api.activeRuns.get(LIVE_SESSION)?.state, "paused");
    await beat();
  });

  test("Resume turns it running again", async () => {
    await resumeRun(run, api.activeRuns, output);
    assert.equal(api.activeRuns.get(LIVE_SESSION)?.state, "running");
    await beat();
  });

  test("Stop ends the session and hands over the results", async () => {
    const opened: string[] = [];
    await stopRun(run, api.activeRuns, output, (dir) => opened.push(dir));
    assert.equal(api.activeRuns.get(LIVE_SESSION)?.state, "stopped");
    assert.deepEqual(opened, [resultDir]);
    // Three control commands reached the stub, in order.
    assert.deepEqual(stubControlCalls(stub), [
      `--pause ${LIVE_SESSION}`,
      `--resume ${LIVE_SESSION}`,
      `--stop ${LIVE_SESSION}`
    ]);
    await beat();
  });

  test("Kill closes the terminal of the stopped run", async () => {
    // The row is showing a single Kill by now, since the session is over. Awaited because Kill can
    // ask before it acts -- not here, since this run's `openDir` is a populated fixture, so
    // `holdsRunOutput` is true and it goes straight through.
    await killRun(run, output);
    assert.equal(term.disposed(), 1);
    await beat();
  });

  test("the row goes away with the run", async () => {
    // A real Kill removes it through `onDidCloseTerminal`, which a fake terminal cannot fire, so
    // the row is taken away here: that is what makes the view disappear from the side bar again.
    api.activeRuns.unregister(LIVE_SESSION);
    assert.equal(api.activeRuns.hasActive(), false);
    await beat();
  });
});

/**
 * The one session name the extension does not invent is the one that can collide: a generated name
 * carries a random suffix, but `--session foo` typed into the launcher is used as typed, and
 * pressing Run twice would put two captures on one shared-memory segment. So the second launch is
 * refused, and this drives `runProfiler` itself -- the only test that does -- because the refusal
 * happens before the terminal is created, which is what makes the launch path reachable headless
 * at all.
 *
 * What it does NOT establish is that the same form would have got through with a free name: that
 * needs a terminal, shell integration and a workload, none of which a test has. The
 * `runnableCommand` assertion below is the stand-in -- the same flags compose a complete line, so
 * the schema, the binary and the result directory were all in order and the collision is what
 * stopped it.
 */
suite("a colliding session name is refused", function () {
  if (!SESSION_CONTROL_HOST) {
    return;
  }

  /** Alphanumeric, because vtune-lite's own `IsAlphanumericString` rejects anything else. */
  const TAKEN = "mysession";
  let stub: string;
  let registry: ActiveRunsRegistry;
  let output: vscode.LogOutputChannel;
  let resultDir: string;
  let first: ActiveRun;

  suiteSetup(async () => {
    stub = makeStubTool();
    // Read by `profilerCommand()` inside the launch, and by `loadSchema()` for the schema the
    // guard needs: `--session` has to be in it or no session is resolved at all.
    await setExtensionSetting("path", stub);
    resultDir = makeRun();
    registry = new ActiveRunsRegistry();
    output = vscode.window.createOutputChannel("vtune-lite (collision test)", { log: true });
    first = makeActiveRun({
      session: TAKEN,
      appCommand: APP_COMMAND,
      resultDir,
      openDir: resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(first);
  });

  suiteTeardown(async () => {
    registry.dispose();
    output.dispose();
    await setExtensionSetting("path", undefined);
    // Belt and braces: the test clears the refusal's notification itself, and this catches any
    // other that a failing assertion left behind before it got there (invariant 18).
    await vscode.commands.executeCommand("notifications.clearAll");
  });

  test("a name stays reserved while its last control command drains", async () => {
    // The sequence the review found: a control command is a child process, so a terminal closed
    // mid-click unregisters the run while that child is still running. Freeing the name then let a
    // second launch take it, and the first command's own completion -- a `setState` and a `release`
    // keyed by the name -- landed on the second run's row.
    //
    // Its own name, not the suite's: this test deliberately unregisters what it registers, and the
    // test below asserts on the row `suiteSetup` put under TAKEN.
    const draining = "drainsession";
    const first = makeActiveRun({
      session: draining,
      appCommand: APP_COMMAND,
      resultDir,
      openDir: resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(first);
    assert.equal(registry.claim(first), true, "a control command is now in flight for it");
    // The row goes, as `onDidCloseTerminal` would take it mid-command.
    assert.equal(registry.unregister(draining, first), true);
    assert.equal(registry.get(draining), undefined, "the row is gone");
    assert.equal(registry.claimed(draining), true, "but the claim outlives it, so the name is held");

    // So a launch under that name is refused, though no row holds it.
    const schema = await loadSchema();
    const terminals = vscode.window.terminals.length;
    const opened: string[] = [];
    void runProfiler(
      { [SESSION_FLAG]: draining, "--device-timing": true },
      APP_COMMAND, schema, "", output, (dir) => opened.push(dir), registry
    );
    await vscode.commands.executeCommand("notifications.clearAll");
    await staysFalse(
      () => registry.get(draining) !== undefined || vscode.window.terminals.length > terminals,
      "a launch under the draining name",
      500
    );
    assert.deepEqual(opened, []);

    // And when the name is taken later, the draining command's completion is a no-op rather than
    // moving that row or freeing its claim: both halves are identity-checked.
    const later = makeActiveRun({
      session: draining,
      appCommand: APP_COMMAND,
      resultDir,
      openDir: resultDir,
      control: stubControlContext(stub),
      terminal: fakeTerminal("vtune-lite").terminal,
      state: "running"
    });
    registry.register(later);
    registry.setState(first, "stopped");
    assert.equal(later.state, "running", "an earlier run's state change must not move a later row");
    registry.release(first);
    assert.equal(registry.claimed(draining), false, "releasing its own claim frees its own claim");
    // The name is claimable again, by the row that holds it now. A stale reference releasing a
    // second time -- the shape the review described -- must not take that claim with it.
    assert.equal(registry.claim(later), true);
    registry.release(first);
    assert.equal(registry.claimed(draining), true, "a stale release must not free the later claim");
    registry.release(later);
    assert.equal(registry.claimed(draining), false);
    registry.unregister(draining, later);
    assert.equal(registry.get(TAKEN)?.session, TAKEN, "the suite's own row is untouched");
  });

  test("a second launch during the first one's startup is refused", async () => {
    // THE window this suite exists for, and the one a row-based check could not see: a launch is
    // seconds of setup, pre-flight and submission before `registerActiveRun`, so two launches under
    // one typed name both passed the old guard and both reached vtune-lite. The reservation is taken in
    // the same turn as the check, so the second is refused while the first is still starting.
    const contended = "contendedsession";
    const schema = await loadSchema();
    const flags = { [SESSION_FLAG]: contended, "--device-timing": true };
    const terminals = vscode.window.terminals.length;
    const opened: string[] = [];
    // The first launch really runs: it creates a terminal and drives the stub, which exits 2 for a
    // capture, so it ends on a buttoned notification. Neither call is awaited (the refusal ends on
    // one too), and both are cleared below.
    void runProfiler(flags, APP_COMMAND, schema, "", output, (dir) => opened.push(dir), registry);
    try {
      // Reserved synchronously by the call above, so this holds before any turn of the loop passes.
      await waitFor(() => registry.nameInUse(contended), "the name to be reserved");
      assert.equal(registry.whyInUse(contended), "starting", "reserved, with no row yet");
      assert.equal(registry.get(contended), undefined, "and no row: this is the window");

      const before = vscode.window.terminals.length;
      void runProfiler(flags, APP_COMMAND, schema, "", output, (dir) => opened.push(dir), registry);
      await staysFalse(
        () => vscode.window.terminals.length > before,
        "a second terminal for the refused launch",
        700
      );
    } finally {
      await vscode.commands.executeCommand("notifications.clearAll");
      // The first launch's terminal is real, so it is disposed here rather than left for the next
      // file (invariant 19). Its row, if it got one, goes with it.
      for (const t of vscode.window.terminals.slice(terminals)) {
        t.dispose();
      }
      registry.unregister(contended, registry.get(contended));
    }
  });

  test("the second launch starts nothing and leaves the first row alone", async () => {
    const schema = await loadSchema();
    // Padded, as a pasted value arrives: the guard has to compare the name `resolveSession`
    // trimmed, or a space would be enough to get a second run onto the same segment.
    const flags = { [SESSION_FLAG]: ` ${TAKEN} `, "--device-timing": true };
    const line = runnableCommand(flags, APP_COMMAND, schema, "");
    assert.ok(line?.includes(`${SESSION_FLAG} ${TAKEN}`), `a full command line was composable:\n${line}`);

    const terminals = vscode.window.terminals.length;
    const opened: string[] = [];
    // NOT awaited: the refusal ends on an error notification, and nothing dismisses one in a
    // headless host, so awaiting the call would hang the test rather than the extension (the
    // launcher's panel is already disposed by then, so a pending promise there costs nothing).
    void runProfiler(flags, APP_COMMAND, schema, "", output, (dir) => opened.push(dir), registry);
    await vscode.commands.executeCommand("notifications.clearAll");

    // Held over a window, because everything asserted here is an ABSENCE: a launch that got
    // through would create its terminal and its row a few turns in, not instantly.
    await staysFalse(
      () => registry.list().length > 1 || vscode.window.terminals.length > terminals,
      "a second run",
      500
    );
    // The same OBJECT, not merely a row under that name: `register` overwrites by key, so a row
    // with the right session is exactly what the defect produced.
    assert.equal(registry.get(TAKEN), first);
    assert.deepEqual(opened, [], "and no results opened");
  });
});
