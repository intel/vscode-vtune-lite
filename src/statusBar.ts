/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Status-bar summary of the runtime prerequisites. A single item shows an
 * at-a-glance icon; clicking it opens a QuickPick listing each prerequisite with
 * its state, where choosing a not-satisfied one jumps to the setting that fixes
 * it. What the prerequisites are, and what to say about each, is
 * `runtimeStateCore.prerequisiteRows`, shared with the welcome view.
 */

import * as vscode from "vscode";
import { PrerequisiteFix, PrerequisiteLevel, prerequisiteRows, runtimeState } from "./runtimeState";

let item: vscode.StatusBarItem | undefined;

/** Create the status-bar item (idempotent) and render the current state. */
export function createRuntimeStatusBar(context: vscode.ExtensionContext): vscode.StatusBarItem {
  if (!item) {
    item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    item.command = "vtuneLite.showRuntimeStatus";
    context.subscriptions.push(item);
  }
  updateRuntimeStatusBar();
  item.show();
  return item;
}

/** Refresh the status-bar item's icon/tooltip from the cached runtime state. */
export function updateRuntimeStatusBar(): void {
  if (!item) {
    return;
  }
  // Whatever the rows report, so a prerequisite added there is reflected here without a second
  // list of what matters.
  const allGood = prerequisiteRows(runtimeState()).every((row) => row.level === "ok");
  // A warning triangle when anything needs attention, else a clean check.
  item.text = `$(${LEVEL_ICON[allGood ? "ok" : "warn"].codicon}) VTune Lite`;
  item.tooltip = "VTune Lite runtime status: click for details";
  item.backgroundColor = allGood
    ? undefined
    : new vscode.ThemeColor("statusBarItem.warningBackground");
}

/**
 * How each level reads in the two places this file draws it.
 *
 * `codicon` is for the status-bar item, which colours its own foreground. `mark` is for the
 * QuickPick, where a coloured icon is not on offer: a `$(...)` codicon in a label renders
 * monochrome, and the `ThemeColor` of a `ThemeIcon` passed as `iconPath` is ignored there (VS
 * Code 1.125), so the only way to carry the level in colour is a glyph that brings its own.
 */
const LEVEL_ICON: Record<PrerequisiteLevel, { codicon: string; mark: string }> = {
  ok: { codicon: "pass", mark: "✅" },
  warn: { codicon: "warning", mark: "⚠️" }
};

/**
 * Show the runtime-status QuickPick. Each prerequisite is a row with its state
 * and an explanation; picking a not-satisfied row opens the setting that fixes
 * it. Backing the status-bar item's click.
 */
export async function showRuntimeStatusQuickPick(): Promise<void> {
  const items: (vscode.QuickPickItem & { fix?: PrerequisiteFix })[] = prerequisiteRows(
    runtimeState()
  ).map((r) => ({
    label: `${LEVEL_ICON[r.level].mark} ${r.label}`,
    description: r.fix ? "click to fix" : "",
    detail: r.detail,
    fix: r.fix
  }));
  const pick = await vscode.window.showQuickPick(items, {
    title: "VTune Lite runtime status",
    placeHolder: "Prerequisites for launching a run"
  });
  if (pick?.fix) {
    await vscode.commands.executeCommand(pick.fix.command, pick.fix.arg);
  }
}
