/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The `vtuneLite.renameExperiment` command: prompt for a display name and record it.
 * Where names are stored lives in `experimentNames.ts`; this file is the UI around
 * it.
 */

import * as vscode from "vscode";
import { ResultNode, ResultsTreeProvider } from "./resultsTree";
import { validateExperimentName, writeRunName } from "./experimentNames";
import { RunModel } from "./runDiscovery";

/**
 * The run a tree node belongs to. Every node carries its owning run,
 * so F2 on any file or folder in the tree renames the run it sits in.
 */
function runOf(node: ResultNode | undefined): RunModel | undefined {
  return node?.run;
}

/**
 * Rename the experiment a run belongs to: prompt for a label and store it beside
 * the capture, so it is still there when the folder is reopened. Entering the
 * folder's own name clears the label again.
 *
 * TODO: rename in place on the tree row, the way F2 works in the file explorer,
 * once the API allows it. A TreeItem cannot host an editor today — asked for in
 * https://github.com/microsoft/vscode/issues/151829 (closed as a duplicate of the
 * richer-tree-UI tracker https://github.com/microsoft/vscode/issues/97190, still
 * open and in Backlog), so an input box is the closest available thing.
 */
export async function renameExperiment(
  node: ResultNode | undefined,
  provider: ResultsTreeProvider,
  output: vscode.LogOutputChannel
): Promise<void> {
  const run = runOf(node);
  if (!run) {
    return;
  }

  const current = run.displayName ?? run.label;
  const newName = await vscode.window.showInputBox({
    title: "Rename Experiment",
    prompt: `A name for this experiment. Enter "${run.label}" to go back to the folder's own name.`,
    value: current,
    // Preselect the name so typing replaces it, which is what a rename usually is.
    valueSelection: [0, current.length],
    validateInput: (value) => validateExperimentName(value) ?? null
  });
  if (newName === undefined) {
    return;
  }
  const name = newName.trim();
  if (name === current) {
    return;
  }

  try {
    // The folder's own name is what a run shows with no label, so asking
    // for it clears the entry instead of storing a redundant one.
    await writeRunName(run.rootDir, name === run.label ? undefined : name);
  } catch (err) {
    output.error(`could not save the experiment name for ${run.id}: ${String(err)}`);
    await vscode.window.showErrorMessage(
      `VTune Lite: could not save the experiment name: ${String(err)}`
    );
    return;
  }

  provider.add(run.rootDir);
  output.info(`renamed experiment ${run.id} to "${name}"`);
}
