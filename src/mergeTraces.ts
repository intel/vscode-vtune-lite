/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { PerfettoPanel } from "./perfettoPanel";
import { mergeTraceFiles } from "./mergeTraceCore";

/**
 * Merge two or more traces of one run into `outPath`, then open the result in Perfetto.
 * The work is `mergeTraceCore.mergeTraceFiles`, in this process: no helper script, no
 * interpreter. `outPath` follows `runDiscovery.ts:mergedTracePath` (a stable
 * `vtune-lite-merged/` folder inside the experiment, not an OS temp dir) so the merge
 * persists across sessions, appears in the tree like any other file, and a repeat merge
 * reuses it. `onMerged`, when given, is called once the file is ready either way so the
 * caller can refresh the tree.
 */
export async function mergeTraces(
  tracePaths: string[],
  outPath: string,
  perfetto: PerfettoPanel,
  output: vscode.LogOutputChannel,
  onMerged?: () => void
): Promise<void> {
  if (tracePaths.length < 2) {
    await vscode.window.showInformationMessage("Select at least two traces to merge.");
    return;
  }
  if (fs.existsSync(outPath)) {
    output.info(`[merge] reusing existing merge: ${outPath}`);
    onMerged?.();
    await perfetto.openTrace(vscode.Uri.file(outPath));
    return;
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Merging traces…" },
    async () => {
      await fs.promises.mkdir(path.dirname(outPath), { recursive: true, mode: 0o700 });
      output.info(`[merge] ${tracePaths.length} traces -> ${outPath}`);
      try {
        const report = await mergeTraceFiles(tracePaths, outPath);
        if (report.files.every((f) => f.copied === 0)) {
          // A valid but empty trace would be reused as a finished merge on every later click.
          await fs.promises.rm(outPath, { force: true });
          output.error("[merge] every input was empty or cut short before its first event; nothing merged");
          await vscode.window.showErrorMessage(
            "Trace merge produced nothing: every trace was empty or cut short. See the VTune Lite output for details."
          );
          return;
        }
        for (const file of report.files) {
          if (file.skipped) {
            output.warn(`[merge] skipped ${file.path}: ${file.skipped === "empty" ? "empty file" : "no traceEvents array"}`);
          } else if (file.truncated) {
            output.warn(`[merge] ${file.path} is truncated; merged its ${file.copied} complete events`);
          } else {
            output.debug(`[merge] ${file.path}: ${file.copied} ${path.extname(file.path) === ".pftrace" ? "bytes" : "events"}`);
          }
        }
      } catch (err) {
        // A half-written output would be reused as a finished merge next time.
        await fs.promises.rm(outPath, { force: true });
        output.error(`[merge] failed: ${String(err)}`);
        await vscode.window.showErrorMessage(`Trace merge failed: ${String(err)}. See the VTune Lite output for details.`);
        return;
      }
      onMerged?.();
      // A merge of every rank is the one output that routinely lands past the embedded
      // engine's reach, so it goes through the same size check as any other open.
      await perfetto.openTrace(vscode.Uri.file(outPath));
    }
  );
}
