/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Harness config for the Extension Development Host suite (`npm run test:integration`).
// The unit suite is untouched by this file: it is plain `node --test` and imports no
// `vscode` (see docs/ARCHITECTURE.md section 5).

import { defineConfig } from "@vscode/test-cli";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Where VS Code keeps this run's settings and logs. Overridable because VS Code falls back to
 * putting its IPC socket in here when `XDG_RUNTIME_DIR` is unset, as in a CI container, and a
 * unix socket path cannot exceed 107 chars. On the runner the default reaches 140 and the host
 * exits with `listen EINVAL` before any test runs, so `integration.yml` sets a short path.
 * Unset locally, where a desktop session's `XDG_RUNTIME_DIR` makes the length moot. To
 * reproduce the CI failure here: `env -u XDG_RUNTIME_DIR`.
 */
const userDataDir = process.env.VSCODE_TEST_USER_DATA_DIR;

/**
 * The one folder the host opens. `fixture.ts` creates every synthesized run inside it, because
 * a stall report's source jump asks before opening a file from outside the workspace and that
 * dialog is modal: with no folder open the suite would sit on it (invariant 18). Empty and
 * reused between runs; each run's own `mkdtemp` inside it is what keeps runs isolated.
 */
const workspaceDir = path.join(os.tmpdir(), "vtune-lite-it-workspace");
fs.mkdirSync(workspaceDir, { recursive: true });

export default defineConfig({
  label: "integration",
  // One shared extension host, so load order is load-bearing: an explicit array
  // instead of a glob, because glob(3) promises no order and the live-extension
  // files depend on which runs are already open.
  files: [
    "out-test/test/integration/activation.test.js",
    "out-test/test/integration/resultsTree.test.js",
    "out-test/test/integration/commands.test.js",
    "out-test/test/integration/stallReport.test.js",
    "out-test/test/integration/asmView.test.js",
    "out-test/test/integration/perfetto.test.js",
    // Opens and closes its own tabs, and puts back the What's New version and setting it changes.
    "out-test/test/integration/whatsNew.test.js",
    // Opens each webview view in the live extension and waits for the script's own acknowledgement
    // of a host message, so a wrong origin guard fails here. Writes vtuneLite.path (a stub, for the
    // listing and the running row) and clears it again; the launcher's own case is in launcher.test.js.
    "out-test/test/integration/webviewDelivery.test.js",
    // Opens a trace and a chart in the live extension, and launches once with the stub tool, which
    // it points vtuneLite.path at and clears again; before running.test.js, which does the same.
    "out-test/test/integration/walkthroughTicks.test.js",
    // After the files that count tabs, because it opens none, and before the launcher:
    // it writes vtuneLite.path too, and clears it again in teardown.
    "out-test/test/integration/running.test.js",
    // Last: it writes vtuneLite.path, and the launcher caches the schema it loads
    // for the rest of the host's life (the private `schema` field on `LauncherPanel`).
    "out-test/test/integration/launcher.test.js"
  ],
  extensionDevelopmentPath: ".",
  version: process.env.VSCODE_TEST_VERSION ?? "stable",
  launchArgs: [
    ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
    workspaceDir,
    // Silences every other extension, not the one under development. Keeps
    // extensions.onDidChange quiet and the PDF-viewer probe deterministic.
    "--disable-extensions",
    "--disable-workspace-trust",
    "--disable-gpu",
    // Chromium's setuid sandbox cannot start as root in a container.
    "--no-sandbox",
    "--disable-updates",
    "--skip-welcome",
    "--skip-release-notes"
  ],
  mocha: {
    ui: "tdd",
    // Must exceed PerfettoPanel.waitForReady's 5s cap, which is paid in full
    // offline (`PerfettoPanel.waitForReady`).
    timeout: 20000,
    slow: 5000,
    // `preload` is marked deprecated in favour of `require`, but only `preload` is
    // resolved against this file's directory (test-cli's desktop.mjs); a relative
    // `require` would be resolved from inside node_modules and not be found.
    preload: "./out-test/test/integration/hooks.js"
  }
});
