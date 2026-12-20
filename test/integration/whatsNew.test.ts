/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The What's New page's wiring: the command, and the start-up check against the extension's own
 * globalState and the `vtuneLite.whatsNew.enabled` setting. Activation skips that check in the
 * test host, so the live extension hands it over through `ExtensionTestApi.whatsNew` and these
 * tests stand in for the starts (first installation, upgrade, restart, downgrade) by setting the
 * stored version first. Which version is newer, and the page's text, are unit-tested
 * (whatsNew.test.ts); here only a tab can be observed, and its title carries the version.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { closeAllEditors, delay, EXTENSION_ID, liveApi, setExtensionSetting, waitFor, webviewTabs } from "./fixture";

const VIEW_TYPE = "vtuneLite.whatsNew";

/**
 * How long a globalState write takes to settle. The extension host keeps its own copy of the
 * stored value and the main process echoes every flushed write back into it, so a second write
 * made within a few milliseconds of a first can be overwritten for a moment by the first one's
 * echo. A real start writes once and never meets this; a test that stores a version and then
 * starts twice does, and saw the version it had just recorded read back as nothing.
 */
const SETTLE_MS = 300;

type WhatsNewApi = Awaited<ReturnType<typeof liveApi>>["whatsNew"];

/** Store `version` as the last one shown, as an earlier start would have, and let it settle. */
async function storeLastShown(api: WhatsNewApi, version: string | undefined): Promise<void> {
  await api.setLastShown(version);
  await delay(SETTLE_MS);
}

/** One start-up check, its own write (if it opened the page) settled before the next start. */
async function start(api: WhatsNewApi): Promise<boolean> {
  const opened = await api.onStart();
  await delay(SETTLE_MS);
  return opened;
}

suite("What's New", () => {
  let version: string;
  let stored: unknown;

  suiteSetup(async () => {
    const api = (await liveApi()).whatsNew;
    version = vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON.version as string;
    // The live extension's globalState persists in the test user-data: put it back afterwards.
    stored = api.lastShown();
  });

  teardown(async () => {
    await closeAllEditors();
    await setExtensionSetting("whatsNew.enabled", undefined);
  });

  suiteTeardown(async () => {
    const api = (await liveApi()).whatsNew;
    await storeLastShown(api, typeof stored === "string" ? stored : undefined);
  });

  test("the command opens one tab with the running version, and reveals it again", async () => {
    await vscode.commands.executeCommand("vtuneLite.showWhatsNew");
    await waitFor(() => webviewTabs(VIEW_TYPE).length === 1, "the What's New tab");
    assert.equal(webviewTabs(VIEW_TYPE)[0].label, `What's New in VTune Lite ${version}`);
    await vscode.commands.executeCommand("vtuneLite.showWhatsNew");
    assert.equal(webviewTabs(VIEW_TYPE).length, 1, "revealed, not duplicated");
  });

  test("a first installation opens it once, and a restart does not open it again", async () => {
    const api = (await liveApi()).whatsNew;
    await storeLastShown(api, undefined);
    assert.equal(await start(api), true);
    await waitFor(() => webviewTabs(VIEW_TYPE).length === 1, "the What's New tab");
    assert.equal(webviewTabs(VIEW_TYPE)[0].label, `What's New in VTune Lite ${version}`);
    assert.equal(api.lastShown(), version, "the version is recorded once shown");
    await closeAllEditors();
    assert.equal(await start(api), false, "restart");
    assert.equal(webviewTabs(VIEW_TYPE).length, 0);
  });

  test("an upgrade opens it, a downgrade does not", async () => {
    const api = (await liveApi()).whatsNew;
    await storeLastShown(api, "0.0.1");
    assert.equal(await start(api), true, "upgrade");
    await waitFor(() => webviewTabs(VIEW_TYPE).length === 1, "the What's New tab");
    assert.equal(api.lastShown(), version);
    await closeAllEditors();
    await storeLastShown(api, "999.0.0");
    assert.equal(await start(api), false, "downgrade");
    assert.equal(webviewTabs(VIEW_TYPE).length, 0);
    assert.equal(api.lastShown(), "999.0.0", "a downgrade records nothing");
  });

  test("the setting turns the automatic opening off, not the command", async () => {
    const api = (await liveApi()).whatsNew;
    await setExtensionSetting("whatsNew.enabled", false);
    await storeLastShown(api, undefined);
    assert.equal(await start(api), false);
    assert.equal(webviewTabs(VIEW_TYPE).length, 0);
    await vscode.commands.executeCommand("vtuneLite.showWhatsNew");
    await waitFor(() => webviewTabs(VIEW_TYPE).length === 1, "the What's New tab");
  });
});
