/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Mocha's root setup and teardown, loaded through `mocha.preload` and so `require`d before
 * any test file.
 *
 * `mochaGlobalTeardown` is NOT run when a test fails: test-cli's runner awaits `mocha.run`,
 * which rejects, and only then loops over the teardowns. So nothing that must happen is left
 * to it alone. `vtuneLite.path` is cleared in SETUP too, since it persists in
 * `.vscode-test/user-data` and a run that died holding a deleted `/tmp` path must not poison
 * the next one; and the temp roots also go from a `process.on("exit")` hook, which does run.
 */

import * as vscode from "vscode";
import { activateExtension, closeAllEditors, EXTENSION_ID, removeTempRoots, setExtensionSetting } from "./fixture";

/** The settings the suite writes. Cleared on the way in and on the way out. */
const OWNED_SETTINGS = ["path", "setupCommand", "whatsNew.enabled"];

async function clearOwnedSettings(): Promise<void> {
  for (const key of OWNED_SETTINGS) {
    await setExtensionSetting(key, undefined);
  }
}

export async function mochaGlobalSetup(): Promise<void> {
  // Last resort: `exit` fires for a failed run, an uncaught throw and a normal one alike.
  process.once("exit", removeTempRoots);

  // Activate first: clearing a setting re-probes through `vtuneLite.refreshRuntime`, which
  // does not exist until then. Once here rather than per file also keeps a failure to activate
  // legible, instead of every test failing on a missing command.
  await activateExtension();
  if (!vscode.extensions.getExtension(EXTENSION_ID)?.isActive) {
    throw new Error(`${EXTENSION_ID} did not activate; see the Extension Host log`);
  }
  await clearOwnedSettings();
}

export async function mochaGlobalTeardown(): Promise<void> {
  await clearOwnedSettings();
  await closeAllEditors();
  removeTempRoots();
}
