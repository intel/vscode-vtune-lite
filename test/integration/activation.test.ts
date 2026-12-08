/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Activation and the manifest-to-code wiring, which no unit test can reach because
 * `activate()` imports every `vscode`-touching module.
 *
 * The command assertions guard drift in BOTH directions: contributed-but-unregistered is a
 * palette item that fails when clicked, registered-but-uncontributed is unreachable. One
 * deliberate asymmetry, `vtuneLite.openFile`, which only tree nodes fire.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { activateExtension, EXTENSION_ID } from "./fixture";

/**
 * Registered but deliberately NOT contributed: in the palette it would offer a command whose
 * only argument is a Uri the user cannot supply.
 */
const UNCONTRIBUTED = ["vtuneLite.openFile"];

interface ManifestCommand {
  command: string;
}

interface ManifestView {
  id: string;
  when?: string;
}

suite("activation", () => {
  let manifest: Record<string, unknown>;

  suiteSetup(async () => {
    manifest = await activateExtension();
  });

  test("the extension activates", () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `${EXTENSION_ID} should be installed in the test host`);
    // `activate()` returns void, so its resolved value says nothing: `isActive` is the
    // only honest signal, and a throw inside activate() would leave it false.
    assert.equal(ext.isActive, true);
  });

  test("every contributed command is registered", async () => {
    const contributed = manifestCommands(manifest);
    assert.ok(contributed.length > 0, "the manifest should contribute commands");
    const registered = new Set(await vscode.commands.getCommands(true));
    const missing = contributed.filter((id) => !registered.has(id));
    assert.deepEqual(missing, [], "contributed but never registered, so broken when clicked");
  });

  test("every registered vtune-lite command is contributed, apart from vtuneLite.openFile", async () => {
    const contributed = new Set([...manifestCommands(manifest), ...UNCONTRIBUTED]);
    const viewIds = manifestViews(manifest).map((v) => v.id);
    const ours = (await vscode.commands.getCommands(true)).filter((id) => id.startsWith("vtuneLite."));
    // A wrong prefix finds nothing, and an empty list passes the check below.
    assert.ok(ours.length > 0, "no registered vtuneLite.* command found");
    const generated = ours.filter((id) => isViewCommand(id, viewIds));
    const registered = ours.filter((id) => !isViewCommand(id, viewIds));
    const extra = registered.filter((id) => !contributed.has(id));
    assert.deepEqual(
      extra,
      [],
      "registered but not in contributes.commands, so unreachable from the UI. Exempted as " +
        `workbench-generated: ${generated.join(", ")}`
    );
  });

  test("every menu and keybinding names a contributed command", () => {
    // A pure manifest check, and the only direction not already covered: a menu item naming
    // a command that no longer exists renders a dead entry and fails nowhere.
    const contributed = new Set(manifestCommands(manifest));
    const referenced = manifestCommandRefs(manifest);
    assert.ok(referenced.length > 0, "the manifest should reference commands from menus");
    const dangling = [...new Set(referenced.filter((id) => !contributed.has(id)))];
    assert.deepEqual(dangling, [], "named by a menu or keybinding but not contributed");
  });

  test("the two views trade places on vtuneLite.hasResults", () => {
    const views = manifestViews(manifest);
    const byId = new Map(views.map((v) => [v.id, v]));
    // Opposed `when` clauses on one context key are what makes the side bar show the
    // welcome page until a run is opened (docs/ARCHITECTURE.md section 12).
    assert.equal(byId.get("vtuneLite.welcome")?.when, "!vtuneLite.hasResults && !vtuneLite.hasActiveRuns");
    assert.equal(byId.get("vtuneLite.results")?.when, "vtuneLite.hasResults");
    // The Running view is on its own key, and the welcome view negates that key too, so a
    // capture that has written nothing yet *replaces* the welcome page rather than sitting
    // beside it.
    assert.equal(byId.get("vtuneLite.running")?.when, "vtuneLite.hasActiveRuns");
  });

  test("vtuneLite.refreshRuntime resolves", async () => {
    // The runtime probe spawns a shell. It reports a missing vtune-lite through the status
    // bar and the welcome page rather than a dialog, so it is safe to run headless.
    await vscode.commands.executeCommand("vtuneLite.refreshRuntime");
  });
});

function manifestCommands(manifest: Record<string, unknown>): string[] {
  const contributes = manifest.contributes as { commands?: ManifestCommand[] } | undefined;
  return (contributes?.commands ?? []).map((c) => c.command);
}

/**
 * The commands the WORKBENCH generates per contributed view. They share our `vtuneLite.`
 * prefix because the view ids do, and `openResults` fires `vtuneLite.results.focus`.
 */
const GENERATED_VIEW_SUFFIXES = [
  "focus",
  "open",
  "resetViewLocation",
  "toggleVisibility",
  "removeView"
];

/**
 * viewId + one KNOWN suffix, not a bare prefix, which would also exempt a real
 * `vtuneLite.results.export` and so hide the drift this guard exists to catch. A VS Code
 * release adding a sixth generated command fails this test; that is a one-line fix, versus an
 * unreachable command shipping unnoticed.
 */
function isViewCommand(id: string, viewIds: string[]): boolean {
  return viewIds.some((viewId) =>
    GENERATED_VIEW_SUFFIXES.some((suffix) => id === `${viewId}.${suffix}`)
  );
}

/** Every command id `contributes.menus` and `contributes.keybindings` name. */
function manifestCommandRefs(manifest: Record<string, unknown>): string[] {
  const contributes = manifest.contributes as
    | {
        menus?: Record<string, ManifestCommand[]>;
        keybindings?: ManifestCommand[];
      }
    | undefined;
  const fromMenus = Object.values(contributes?.menus ?? {}).flat();
  return [...fromMenus, ...(contributes?.keybindings ?? [])]
    .map((e) => e.command)
    .filter((id) => typeof id === "string");
}

function manifestViews(manifest: Record<string, unknown>): ManifestView[] {
  const contributes = manifest.contributes as
    | { views?: Record<string, ManifestView[]> }
    | undefined;
  return Object.values(contributes?.views ?? {}).flat();
}
