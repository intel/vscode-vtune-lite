/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Host-to-webview delivery, in a real VS Code host, for the views whose script drops any message
 * that does not come from its own origin (the Coverity UNCHECKED_ORIGIN guard in
 * `media/<view>/<view>.js`).
 *
 * Why this needs a test of its own: `postMessage` resolves the same whether the script handled
 * the message or discarded it, and a webview's DOM is not reachable from here, so a wrong guard
 * leaves a blank view that no other test notices. So each script posts `{type:"rendered", of}`
 * after it handled a message (`webviewAck.ts`) and these tests wait for it. An ack proves the
 * message crossed the frame boundary, passed the origin check and ran the handler, which is
 * exactly what the guard could break. It does not prove the pixels: the screenshots taken when
 * the guard went in did that once.
 *
 * Not covered here: the launcher (`launcher.test.ts`, which owns the schema cache, invariant 19)
 * and the Perfetto panel, whose listener checks an iframe's origin and was not changed.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { makeActiveRun } from "../../src/activeRuns";
import { showProfilerInfo } from "../../src/infoPanel";
import {
  APP_PID,
  ASM_VIEW,
  closeAllEditors,
  closeRun,
  delay,
  EXTENSION_ID,
  fakeTerminal,
  GEMM_KERNEL_ID,
  INFO_VIEW,
  liveApi,
  makeRun,
  makeStubTool,
  metricsCsvOf,
  openRun,
  PERF_VIEW,
  setExtensionSetting,
  stubControlContext,
  waitFor,
  watchRendered,
  webviewTabs
} from "./fixture";

suite("webview delivery", () => {
  teardown(closeAllEditors);

  test("the assembly view handles the listing the host posts", async () => {
    const rendered = await watchRendered();
    const dir = makeRun();
    try {
      await openRun(dir);
      await vscode.commands.executeCommand("vtuneLite.openAsm", {
        runId: dir,
        pid: APP_PID,
        kernelId: GEMM_KERNEL_ID,
        csv: metricsCsvOf(dir)[0]
      });
      await waitFor(() => webviewTabs(ASM_VIEW).length === 1, "the assembly view tab");
      await waitFor(() => rendered.saw("asmView", "listing"), "the assembly view to handle its listing", 15000);
    } finally {
      rendered.dispose();
      await closeRun(dir);
    }
  });

  test("the metrics drilldown handles the model the host posts", async () => {
    const rendered = await watchRendered();
    const dir = makeRun({ mode: "perf" });
    try {
      await openRun(dir);
      await vscode.commands.executeCommand("vtuneLite.perfDrilldown", { runId: dir, csv: metricsCsvOf(dir)[0] });
      await waitFor(() => webviewTabs(PERF_VIEW).length === 1, "the drilldown tab");
      await waitFor(() => rendered.saw("perfDrilldown", "model"), "the drilldown to handle its model", 15000);
    } finally {
      rendered.dispose();
      await closeRun(dir);
    }
  });

  test("the listing view handles the device list the host posts", async () => {
    const stub = makeStubTool();
    await setExtensionSetting("path", stub);
    // Opened right after the setting is written, so whatever throws below still clears it: the
    // stub path would otherwise leak into every later suite in this host.
    let rendered: Awaited<ReturnType<typeof watchRendered>> | undefined;
    let output: vscode.LogOutputChannel | undefined;
    let listing: Promise<void> | undefined;
    try {
      rendered = await watchRendered();
      // The test copy of InfoPanel, so it reports through the test copy of webviewAck (invariant 17,
      // and launcher.test.ts does the same: the listing panel holds no server or port).
      const extension = vscode.extensions.getExtension(EXTENSION_ID);
      assert.ok(extension, "the extension under development should be present");
      const context = { extensionUri: extension.extensionUri } as vscode.ExtensionContext;
      output = vscode.window.createOutputChannel("VTune Lite (delivery test)", { log: true });
      // Not awaited here, as launcher.test.ts does: the panel is revealed before the capture runs.
      // Kept, and awaited below, so a rejection after the panel is disposed has a handler.
      listing = showProfilerInfo(context, "--device-list", "VTune Lite Devices", output, "");
      const seen = rendered;
      await waitFor(() => webviewTabs(INFO_VIEW).length === 1, "the device listing tab");
      await waitFor(() => seen.saw("info", "devices"), "the listing to handle its devices", 15000);
    } finally {
      rendered?.dispose();
      await closeAllEditors();
      // Bounded: a capture that never ends must not hold the suite, only a rejection needs the handler.
      await Promise.race([listing?.catch(() => undefined), delay(5000)]);
      output?.dispose();
      await setExtensionSetting("path", undefined);
    }
  });

  test("the running view handles the state the host posts", async () => {
    const api = await liveApi();
    const stub = makeStubTool();
    await setExtensionSetting("path", stub);
    // Opened right after the setting is written: see the listing test.
    const session = "vtunelite1770000000000077";
    let rendered: Awaited<ReturnType<typeof watchRendered>> | undefined;
    let dir: string | undefined;
    try {
      rendered = await watchRendered();
      dir = makeRun();
      const term = fakeTerminal("vtune-lite");
      api.activeRuns.register(
        makeActiveRun({
          session,
          appCommand: "/run/longrun/longrun 120",
          resultDir: dir,
          openDir: dir,
          control: stubControlContext(stub),
          terminal: term.terminal,
          state: "running"
        })
      );
      // Showing the container is what makes the workbench resolve the view (running.test.ts).
      await vscode.commands.executeCommand("workbench.view.extension.vtuneLite");
      await vscode.commands.executeCommand("vtuneLite.running.focus");
      const seen = rendered;
      await waitFor(() => seen.saw("running", "state"), "the running view to handle its state", 15000);
    } finally {
      // The live extension's own state: a stray row would keep vtuneLite.hasActiveRuns true.
      api.activeRuns.unregister(session);
      rendered?.dispose();
      if (dir) {
        await closeRun(dir);
      }
      await setExtensionSetting("path", undefined);
    }
  });
});
