/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The Get Started walkthrough's code-driven ticks. A test cannot read a step's tick (VS Code has
 * no API for it), so the live extension reports each tick it sends through
 * `ExtensionTestApi.onWalkthroughTick`, and these tests drive the real outcomes that should send
 * one: a trace shown in Perfetto (step 3) and a metrics chart shown (step 4).
 *
 * Step 2 ticks when a launch reaches the terminal. A test cannot press Run in the live launcher's
 * webview, so it drives its own copy of `runProfiler` with the stub tool, as running.test.ts does,
 * and checks that copy's `onDidStartRun` fires (invariant 17: the copy's event is not the live
 * one, so the one line wiring the live event to the tick is the part left unexercised).
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { ActiveRunsRegistry } from "../../src/activeRuns";
import { SESSION_FLAG } from "../../src/commandCompose";
import { loadSchema } from "../../src/flagSchema";
import {
  WALKTHROUGH_METRICS_STEP,
  WALKTHROUGH_TRACE_STEP
} from "../../src/runtimeStateCore";
import { onDidStartRun, runProfiler } from "../../src/terminalRun";
import { PERFETTO_URL } from "../../src/settings";
import { perfettoOrigin } from "../../src/util";
import {
  closeAllEditors,
  closeRun,
  liveApi,
  makeRun,
  makeStubTool,
  metricsCsvOf,
  openRun,
  runFile,
  setExtensionSetting,
  waitFor
} from "./fixture";

/** The Perfetto UI the trace panel embeds, from the same constant the panel uses. */
const PERFETTO_UI = perfettoOrigin(PERFETTO_URL);

/** Whether the Perfetto UI the trace panel embeds answers with a success, within a few seconds. */
async function perfettoReachable(): Promise<boolean> {
  try {
    const res = await fetch(PERFETTO_UI, { method: "HEAD", signal: AbortSignal.timeout(3000) });
    // A success only: a proxy that blocks the site answers 403, and that UI can never load.
    return res.ok;
  } catch {
    return false;
  }
}

/** Collect every tick the live extension sends while `body` runs. */
async function ticksDuring(body: (ticks: string[]) => Promise<void>): Promise<void> {
  const api = await liveApi();
  const ticks: string[] = [];
  const sub = api.onWalkthroughTick((step) => ticks.push(step));
  try {
    await body(ticks);
  } finally {
    sub.dispose();
  }
}

suite("walkthrough ticks", () => {
  teardown(closeAllEditors);

  test("a trace shown in Perfetto ticks 'View a trace in Perfetto'", async function () {
    // The tick waits for Perfetto's own "loaded" message, which needs the Perfetto UI the panel
    // embeds. Offline, or with ui.perfetto.dev blocked, that never comes: skip, saying why,
    // rather than fail the suite on the network.
    if (!(await perfettoReachable())) {
      this.skip();
    }
    const dir = makeRun();
    await openRun(dir);
    try {
      await ticksDuring(async (ticks) => {
        await vscode.commands.executeCommand("vtuneLite.openFile", vscode.Uri.file(runFile(dir, "chrome_trace.json")));
        // On Perfetto's own "loaded" message, so only after the UI has the trace: well past the
        // tab opening, hence the long wait.
        await waitFor(() => ticks.includes(WALKTHROUGH_TRACE_STEP), "the trace step's tick", 15000);
      });
    } finally {
      await closeRun(dir);
    }
  });

  test("a metrics chart shown ticks 'How to: chart kernel metrics'", async () => {
    const dir = makeRun({ mode: "perf" });
    await openRun(dir);
    try {
      await ticksDuring(async (ticks) => {
        await vscode.commands.executeCommand("vtuneLite.perfDrilldown", { runId: dir, csv: metricsCsvOf(dir)[0] });
        await waitFor(() => ticks.includes(WALKTHROUGH_METRICS_STEP), "the metrics step's tick");
      });
    } finally {
      await closeRun(dir);
    }
  });

  test("a launch that reaches the terminal fires onDidStartRun, which ticks 'Launch your first run'", async () => {
    const stub = makeStubTool();
    await setExtensionSetting("path", stub);
    // A log that swallows everything, not a real channel: the launch is not awaited and keeps
    // logging after the test ends, and a disposed channel rejects every write ("Channel has
    // been closed") as an unhandled promise.
    const output = new Proxy({}, { get: () => () => undefined }) as unknown as vscode.LogOutputChannel;
    const terminals = vscode.window.terminals.length;
    let started = 0;
    const sub = onDidStartRun(() => started++);
    try {
      const schema = await loadSchema();
      // Not awaited: the stub exits 2 for a capture, which ends on a buttoned notification that
      // nothing dismisses headless (running.test.ts launches the same way).
      void runProfiler(
        { [SESSION_FLAG]: "walkthroughtick", "--device-timing": true },
        "/run/longrun/longrun 1",
        schema,
        "",
        output,
        () => undefined,
        new ActiveRunsRegistry()
      );
      await waitFor(() => started === 1, "onDidStartRun after the capture was submitted", 15000);
      assert.equal(started, 1, "one launch, one event");
    } finally {
      sub.dispose();
      await vscode.commands.executeCommand("notifications.clearAll");
      // The launch's terminal is real, so it is disposed here rather than left for the next file
      // (invariant 19).
      for (const t of vscode.window.terminals.slice(terminals)) {
        t.dispose();
      }
      await setExtensionSetting("path", undefined);
    }
  });
});
