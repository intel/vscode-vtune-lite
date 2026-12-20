/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The "What's New" tab (`vtuneLite.whatsNew`): this version's notes from the shipped
 * `CHANGELOG.md`, how to start, and the way to the full change log. It opens on its own once per
 * new version (`showWhatsNewOnStart`) and on demand from `vtuneLite.showWhatsNew`. The logic
 * (which start is a new version's first, which section is whose, the HTML) is in `whatsNew.ts`.
 *
 * One tab at a time, revealed again rather than duplicated. No script of ours: the page is text
 * and allowlisted `command:` links, as the welcome view is.
 */

import * as vscode from "vscode";
import { whatsNewEnabled } from "./settings";
import { detach, getNonce } from "./util";
import { WALKTHROUGH_ID } from "./runtimeStateCore";
import {
  WHATS_NEW_SHOWN_KEY,
  releaseNotesFor,
  renderWhatsNewBody,
  shouldShowWhatsNew
} from "./whatsNew";

/** The commands the page's links may invoke, and nothing else. */
const LINK_COMMANDS = [
  "workbench.action.openWalkthrough",
  "workbench.view.extension.vtuneLite",
  "vtuneLite.openChangelog",
  "vtuneLite.openSetting"
];

/** The setting that turns the automatic opening off. */
export const WHATS_NEW_SETTING = "vtuneLite.whatsNew.enabled";

/** Arguments, encoded for a `command:` URI's query. */
function args(...values: unknown[]): string {
  return encodeURIComponent(JSON.stringify(values));
}

/** This extension's version, as the manifest declares it. Empty if it somehow has none. */
function versionOf(context: vscode.ExtensionContext): string {
  const manifest = context.extension.packageJSON as { version?: unknown };
  return typeof manifest.version === "string" ? manifest.version : "";
}

/**
 * The change log shipped in the VSIX. `vsce package` stores it as lowercase `changelog.md`, and an
 * installed extension on Linux keeps that case, so `CHANGELOG.md` is only the name in a checkout
 * (the Extension Development Host). Both are tried, the installed name first.
 */
async function changelogUri(context: vscode.ExtensionContext): Promise<vscode.Uri | undefined> {
  for (const name of ["changelog.md", "CHANGELOG.md"]) {
    const uri = vscode.Uri.joinPath(context.extensionUri, name);
    try {
      await vscode.workspace.fs.stat(uri);
      return uri;
    } catch {
      // Not under this name; try the next.
    }
  }
  return undefined;
}

export class WhatsNewPanel {
  static readonly viewType = "vtuneLite.whatsNew";

  private static current: WhatsNewPanel | undefined;

  private constructor(private readonly panel: vscode.WebviewPanel) {
    panel.onDidDispose(() => {
      if (WhatsNewPanel.current === this) {
        WhatsNewPanel.current = undefined;
      }
    });
  }

  /**
   * Open the page, or bring the open one forward. `preserveFocus` for the automatic opening, so
   * the tab shows without taking the keyboard from wherever the user is typing.
   */
  static async show(
    context: vscode.ExtensionContext,
    output: vscode.LogOutputChannel,
    preserveFocus = false
  ): Promise<void> {
    const version = versionOf(context);
    let changelog = "";
    try {
      const uri = await changelogUri(context);
      if (!uri) {
        throw new Error("not in the extension folder");
      }
      changelog = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch (e) {
      // The page still says how to start; it says too that it found no notes.
      output.warn(`[whatsNew] CHANGELOG.md not read: ${e}`);
    }
    const notes = releaseNotesFor(changelog, version);
    output.info(`[whatsNew] showing ${version}${notes ? "" : " (no change log section for it)"}`);

    const title = `What's New in VTune Lite ${version}`;
    let page = WhatsNewPanel.current;
    if (page) {
      try {
        page.panel.title = title;
        page.panel.reveal(undefined, preserveFocus);
      } catch {
        // Closed by the user, its `onDidDispose` not delivered yet: a disposed panel throws.
        page = undefined;
      }
    }
    if (!page) {
      const panel = vscode.window.createWebviewPanel(
        WhatsNewPanel.viewType,
        title,
        { viewColumn: vscode.ViewColumn.Active, preserveFocus },
        {
          enableScripts: false,
          enableCommandUris: LINK_COMMANDS,
          localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")]
        }
      );
      page = new WhatsNewPanel(panel);
      WhatsNewPanel.current = page;
    }

    const webview = page.panel.webview;
    const nonce = getNonce();
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, "media", "whatsNew", "whatsNew.css")
    );
    const csp = ["default-src 'none'", `style-src ${webview.cspSource} 'nonce-${nonce}'`].join("; ");
    const body = renderWhatsNewBody(version, notes, {
      tutorial: `command:workbench.action.openWalkthrough?${args(`${context.extension.id}#${WALKTHROUGH_ID}`, false)}`,
      sideBar: "command:workbench.view.extension.vtuneLite",
      changelog: "command:vtuneLite.openChangelog",
      setting: `command:vtuneLite.openSetting?${args(WHATS_NEW_SETTING)}`
    });
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <title>What's New in VTune Lite</title>
</head>
<body>
${body}
</body>
</html>`;
  }

  static disposeAll(): void {
    WhatsNewPanel.current?.panel.dispose();
    WhatsNewPanel.current = undefined;
  }
}

/**
 * Open the page if this start is the first of a new version (`shouldShowWhatsNew`), and record
 * the version once it has opened, so an open that failed is tried again on the next start.
 * Resolves to whether it opened.
 */
export async function showWhatsNewOnStart(
  context: vscode.ExtensionContext,
  output: vscode.LogOutputChannel,
  testHost: boolean
): Promise<boolean> {
  const current = versionOf(context);
  const lastShown = context.globalState.get<unknown>(WHATS_NEW_SHOWN_KEY);
  const open = shouldShowWhatsNew({ lastShown, current, enabled: whatsNewEnabled(), testHost });
  output.debug(`[whatsNew] last shown ${JSON.stringify(lastShown)}, running ${current}: ${open ? "open" : "skip"}`);
  if (!open) {
    return false;
  }
  await WhatsNewPanel.show(context, output, true);
  await context.globalState.update(WHATS_NEW_SHOWN_KEY, current);
  return true;
}

/** Open the shipped `CHANGELOG.md` rendered, or as text if the markdown preview is unavailable. */
export async function openChangelog(context: vscode.ExtensionContext, output: vscode.LogOutputChannel): Promise<void> {
  const uri = await changelogUri(context);
  if (!uri) {
    output.warn("[whatsNew] CHANGELOG.md not found in the extension folder");
    return;
  }
  try {
    await vscode.commands.executeCommand("markdown.showPreview", uri);
  } catch (e) {
    output.debug(`[whatsNew] markdown preview unavailable, opening as text: ${e}`);
    detach(vscode.window.showTextDocument(uri, { preview: true }), output);
  }
}
