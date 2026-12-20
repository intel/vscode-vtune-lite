/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import { FlagSchema, loadMetricGroups, loadSchema } from "./flagSchema";
import { FlagValues, parseFlagValues, quoteCommandLine } from "./commandCompose";
import { resultDirPreview, runProfiler, runnableCommand } from "./terminalRun";
import { PICK_TARGETS, disownListings, showProfilerInfo } from "./infoPanel";
import { RunModel } from "./runDiscovery";
import {
  activeSetupCommand,
  containerMissing,
  inDocker,
  showContainerNotSet,
  showResultMountNotSet
} from "./execContext";
import { FlagProblem, validateCommandLine, validateFlagValues } from "./flagValidate";
import { MetricGroupChoice, collectableGroups } from "./profilerLists";
import { detach, getNonce } from "./util";
import { noteRendered } from "./webviewAck";
import { captureAssemblyEnabled, sessionEnabled } from "./settings";
import { tickedWithFlags } from "./launcherDefaults";
import { LAST_LAUNCH_KEY, LauncherSeed, seedFromStored, storedFromLaunch } from "./launcherMemory";
import { ActiveRunsRegistry } from "./activeRuns";
import { sessionControlPossible } from "./sessionControlCore";

/**
 * Stands in for the folder name a run picks when it starts, inside the preview's
 * --result-dir. The launcher styles exactly this text as a placeholder, so both sides
 * have to agree on it.
 */
const RESULT_DIR_PLACEHOLDER = "<timestamp>";

/**
 * The action flags the form can run: each one's tab title, and the label of the link shown beside
 * the flag it fills. Which flag that is comes from `PICK_TARGETS`, so a listing is described once.
 */
export const LISTINGS: Record<string, { title: string; link: string }> = {
  "--device-list": { title: "VTune Lite Devices", link: "List devices" },
  "--metric-list": { title: "VTune Lite Metric Groups", link: "List metric groups" }
};

/** Derived from `PICK_TARGETS` rather than written out again, so the two cannot drift. */
const PICKABLE_FLAGS = new Set(Object.values(PICK_TARGETS));

/** The one flag with domains, and so the one a posted pick is held to the domain rule for. */
const GROUP_FLAG = PICK_TARGETS["--metric-list"];

/**
 * Per flag, the listing that can fill it and the link's label. Sent with the schema, so the form
 * needs no flag name of its own.
 */
function listingLinks(): Record<string, { action: string; label: string }> {
  const links: Record<string, { action: string; label: string }> = {};
  for (const [action, flag] of Object.entries(PICK_TARGETS)) {
    const listing = LISTINGS[action];
    if (listing) {
      links[flag] = { action, label: listing.link };
    }
  }
  return links;
}

interface LauncherMessage {
  type?: string;
  flag?: string;
  pathKind?: "file" | "directory";
  name?: string;
  /** `action`: whether the flag this listing fills can currently take a value. */
  pickable?: boolean;
  /** `action` and `setFlag`: the value a control holds, or the one to put in it. */
  value?: string;
  appCommand?: string;
  /** The form's setup-command field, which overrides the setting for this launch. */
  setupCommand?: string;
  flags?: FlagValues;
  text?: string;
  /** `rendered`: the host message the webview just handled. */
  of?: string;
}

/** The parts of a `run` or `copyCommand` message, once validated. */
interface FormInput {
  flags: FlagValues;
  appCommand: string;
  /** Empty means "no setup command", undefined means "use the setting". */
  setup: string | undefined;
}

export type { LauncherSeed };

/** Singleton webview that builds a vtune-lite command from a schema-driven form. */
export class LauncherPanel {
  private panel: vscode.WebviewPanel | undefined;
  private schema: FlagSchema | undefined;
  private seed: LauncherSeed | undefined;
  /** What was sent to the form's `-g` control, kept so `applyPick` can read the domains back. */
  private groupChoices: MetricGroupChoice[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
    private readonly onResults: (dir: string) => void,
    /** Where a launch lists itself while it runs, so it can be paused and stopped. */
    private readonly activeRuns: ActiveRunsRegistry
  ) {}

  async open(seed?: LauncherSeed): Promise<void> {
    this.seed = seed;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      // Panel already up: push the new seed straight to the form.
      if (seed) {
        await this.sendSeed();
      }
      return;
    }
    // The launcher is hosted in an editor tab (the same surface the VS Code
    // Settings UI uses). A true modal/floating overlay webview is not yet
    // possible; revisit once microsoft/vscode#307835 ("floating/overlay
    // webview panels") lands and move this panel into a modal overlay.
    const panel = vscode.window.createWebviewPanel(
      "vtuneLite.launcher",
      "VTune Lite Launcher",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")]
      }
    );
    panel.webview.html = this.getHtml(panel.webview);
    panel.webview.onDidReceiveMessage((m: LauncherMessage) => this.onMessage(m), undefined, this.disposables);
    panel.onDidDispose(() => this.onDispose(), undefined, this.disposables);
    this.panel = panel;
  }

  /**
   * Open the launcher pre-filled from a previously discovered run: its vtune-lite
   * flags are reverse-parsed into form values (output-destination flags dropped
   * so a fresh result dir is used) and its application command reconstructed.
   * The user reviews/edits and presses Run, rather than the run firing
   * immediately.
   */
  async openReplay(run: RunModel): Promise<void> {
    if (!this.schema) {
      // loadSchema prompts (set vtuneLite.path) and throws when vtune-lite is
      // missing; fail gracefully rather than letting the rejection escape the
      // command handler as a noisy "command failed".
      try {
        this.schema = await loadSchema();
      } catch (err) {
        this.output.error(`[launcher] cannot replay, schema unavailable: ${String(err)}`);
        return;
      }
    }
    const flags = parseFlagValues(run.profilerArgs ?? [], this.schema);
    const app = run.config?.app;
    const appCommand = app ? quoteCommandLine([app, ...(run.appArgs ?? [])]) : "";
    await this.open({ flags, appCommand, setupCommand: activeSetupCommand() });
  }

  dispose(): void {
    this.panel?.dispose();
    this.onDispose();
  }

  private async onMessage(msg: LauncherMessage): Promise<void> {
    // A webview can post anything, including nothing: the type says otherwise, the wire does not.
    if (!msg) {
      return;
    }
    switch (msg.type) {
      case "rendered":
        noteRendered("launcher", msg.of);
        break;
      case "ready":
        await this.sendSchema();
        break;
      case "pickPath":
        await this.pickPath(msg.flag, msg.pathKind);
        break;
      case "run":
        if (this.schema) {
          // Undefined when a value was rejected; formInput has already said which.
          const input = this.formInput(msg, this.schema);
          if (!input) {
            break;
          }
          const schema = this.schema;
          // Remembered before the run, which may fail to start: what was typed is worth keeping either way.
          this.rememberLaunch(input);
          // Dismiss the launcher like a dialog; the run then takes over focus
          // (terminal while executing, Results view when it finishes).
          this.panel?.dispose();
          try {
            await runProfiler(
              input.flags,
              input.appCommand,
              schema,
              input.setup,
              this.output,
              this.onResults,
              this.activeRuns
            );
          } catch (err) {
            // The form is gone by now, so a rejection here would otherwise be invisible:
            // no terminal feedback, no results, nothing said.
            this.output.error(`[launch] failed: ${String(err)}`);
            detach(vscode.window.showErrorMessage(`VTune Lite: the run could not be started: ${String(err)}`), this.output);
          }
        }
        break;
      case "action":
        if (msg.name) {
          // An allowlist, not a lookup with a default title: the name becomes a flag on
          // a vtune-lite command line, so any string would let the webview pick what
          // vtune-lite does.
          if (!Object.prototype.hasOwnProperty.call(LISTINGS, msg.name)) {
            this.output.error(`[launcher] ignored an unknown action: ${JSON.stringify(msg.name)}`);
            break;
          }
          const setup = validateCommandLine(msg.setupCommand);
          if ("reason" in setup) {
            this.reject([{ flag: "setup command", reason: setup.reason }]);
            break;
          }
          // `pickable` is the form's answer about the control this listing fills: while it is disabled
          // or pinned a pick would be cleared by `updateAll` on arrival, so the panel opens read-only.
          // Untrusted like any webview claim, and harmless if wrong: `applyPick` validates.
          await showProfilerInfo(
            this.context,
            msg.name,
            LISTINGS[msg.name].title,
            this.output,
            setup.value,
            msg.pickable ? (flag, value, choices) => void this.applyPick(flag, value, choices) : undefined,
            // Pre-ticked from what the field holds, so adding one entry does not replace the rest.
            // Held to the domain rule first, or a clashing replay would open already over the limit.
            this.selectedFor(msg.name, msg.value)
          );
        }
        break;
      case "copy":
        if (msg.text) {
          await vscode.env.clipboard.writeText(msg.text);
        }
        break;
      case "copyCommand":
        // Composed here rather than copied out of the preview: the preview carries a
        // `<timestamp>` placeholder, and pasting that would not run.
        if (this.schema) {
          // Guard as Run and List Devices do: with no container named, the line would carry
          // an empty one and docker would reject it on paste.
          if (containerMissing()) {
            await showContainerNotSet();
            break;
          }
          // Checked as strictly as a run: the copied line is one paste away from being one.
          const input = this.formInput(msg, this.schema);
          if (!input) {
            break;
          }
          const line = runnableCommand(input.flags, input.appCommand, this.schema, input.setup);
          // Undefined when Docker mode has no usable result mount: copying a line whose
          // result directory the container cannot see would only look like it works, so
          // this refuses for the same reason Run does.
          if (!line) {
            await showResultMountNotSet();
            break;
          }
          await vscode.env.clipboard.writeText(line);
          vscode.window.setStatusBarMessage("VTune Lite: command copied.", 3000);
        }
        break;
      default:
        break;
    }
  }

  /**
   * Fill one form control from a listing panel's selection. Guarded rather than assumed: Run
   * disposes the panel like a dialog.
   *
   * Held to the checks Run and Copy Command apply, and it lands in a control rather than on a
   * command line, so `updateAll` still re-applies `requires`, `conflictsWith` and the `-g` pin.
   *
   * Arrives on every tick, untick and chip removal now that listings have no "Use" button: an EMPTY
   * value clears the control, and the form is not revealed, or each click would steal focus back.
   */
  private async applyPick(flag: string, value: string, listed?: MetricGroupChoice[]): Promise<void> {
    if (!this.panel || !this.schema) {
      return;
    }
    if (!PICKABLE_FLAGS.has(flag)) {
      this.output.error(`[launcher] ignored a selection for an unexpected flag: ${JSON.stringify(flag)}`);
      return;
    }
    const { flags, problems } = validateFlagValues({ [flag]: value }, this.schema);
    if (problems.length) {
      this.reject(problems);
      return;
    }
    // `validateFlagValues` coerces "" to `false`, its "not set": both mean clear the control.
    const checked = flags[flag];
    let text = typeof checked === "string" ? checked : "";
    // The domain rule, enforced where the value crosses out of a webview. Both listing and form grey
    // what cannot be collected, but a greyed option is decoration in either component, so a clashing
    // pair can still be posted. Only `-g` has domains; every other flag passes through untouched.
    if (text && flag === GROUP_FLAG) {
      // The listing's own groups when it parsed any, since `this.groupChoices` was loaded earlier with
      // the SETTING rather than the form's setup override, and may be empty or from another machine.
      // Judging a pick by those would bucket every group as unknown and drop a legitimate second one.
      const choices = listed?.length ? listed : this.groupChoices;
      const collectable = collectableGroups(choices, text).join(",");
      if (collectable !== text) {
        this.output.warn(`[launcher] dropped metric groups sharing a domain: ${text} -> ${collectable}`);
        text = collectable;
      }
    }
    this.output.info(`[launcher] ${flag} ${text ? `set to ${text}` : "cleared"} from a listing panel`);
    await this.panel.webview.postMessage({ type: "setFlag", flag, value: text });
  }

  /**
   * What a listing should open with already ticked, from the value the form says its control holds.
   * A webview claim, so it is only ever used to pre-mark rows; anything it leads to comes back
   * through {@link applyPick}. `-g` is held to the domain rule here too, since a value replayed from
   * a tool that allowed a clashing pair would otherwise open the listing already over the limit.
   */
  private selectedFor(action: string, value: unknown): string {
    // Typed `string?` on the message, but a webview can post anything, and a truthy non-string would
    // reach `.split` and throw out of the message handler rather than just pre-ticking nothing.
    if (typeof value !== "string" || value === "") {
      return "";
    }
    return PICK_TARGETS[action] === GROUP_FLAG ? collectableGroups(this.groupChoices, value).join(",") : value;
  }

  /**
   * Takes a `run` or `copyCommand` message and checks the three fields that end up on
   * the command line: the flag values against `schema`, then the application and setup
   * commands. Returns them, or undefined if any of them was rejected.
   *
   * Undefined rather than the values that passed, because running the rest would
   * compose a command the form never showed. `reject` logs each reason and notifies
   * once.
   */
  private formInput(msg: LauncherMessage, schema: FlagSchema): FormInput | undefined {
    const { flags, problems } = validateFlagValues(msg.flags, schema);
    const commandField = (raw: string | undefined, label: string): string | undefined => {
      const res = validateCommandLine(raw);
      if ("reason" in res) {
        problems.push({ flag: label, reason: res.reason });
        return undefined;
      }
      return res.value;
    };
    const appCommand = commandField(msg.appCommand, "application command");
    const setup = commandField(msg.setupCommand, "setup command");
    if (problems.length) {
      this.reject(problems);
      return undefined;
    }
    return { flags, appCommand: appCommand ?? "", setup };
  }

  /** Log every rejected value, and tell the user once, naming the first. */
  private reject(problems: FlagProblem[]): void {
    for (const problem of problems) {
      this.output.error(`[launcher] rejected ${problem.flag || "the form"}: ${problem.reason}`);
    }
    const first = problems[0];
    const what = first.flag ? `the value for ${first.flag} is not valid (${first.reason})` : first.reason;
    detach(vscode.window.showErrorMessage(`VTune Lite: ${what}. See the VTune Lite output for details.`), this.output);
  }

  private async sendSchema(): Promise<void> {
    if (!this.schema) {
      // loadSchema prompts (set vtuneLite.path) and throws when vtune-lite is
      // missing. Catch it so the rejection doesn't escape the webview message
      // handler as an unhandled rejection; close the (blank) launcher since it
      // has nothing to render.
      try {
        this.schema = await loadSchema();
      } catch (err) {
        this.output.error(`[launcher] cannot load flag schema: ${String(err)}`);
        this.panel?.dispose();
        return;
      }
    }
    this.output.debug(
      `[launcher] schema: ${this.schema.flags.length} flag(s), ` +
        `result dir preview ${resultDirPreview(RESULT_DIR_PLACEHOLDER)}`
    );
    await this.panel?.webview.postMessage({
      type: "schema",
      schema: this.schema,
      // The *active* mode's setup command, so the field shows what would really run.
      setupCommand: activeSetupCommand(),
      // The directory a run will be written under, with only the folder name that is
      // chosen at launch left as a placeholder. Joined by terminalRun so the separator
      // suits the side that holds it, and the webview does no path arithmetic.
      resultDirPreview: resultDirPreview(RESULT_DIR_PLACEHOLDER),
      // Which flags get a link onto the listing that can fill them.
      listingLinks: listingLinks(),
      // The two halves of "will Run inject a `--session`", so the preview shows the flag the
      // run will really carry: the capability (the schema, the platform, Docker mode) and the
      // setting. Both are decided here; nothing in the form moves either, so the webview just
      // ANDs them, mirroring sessionControlSupported the way it already mirrors composeArgs to
      // build the preview at all.
      sessionPossible: sessionControlPossible(
        this.schema.flags.map((f) => f.name),
        process.platform,
        inDocker()
      ),
      sessionEnabled: sessionEnabled(),
      // Flags the form ticks along with their prerequisite (`--capture-assembly`), by setting.
      tickedWith: tickedWithFlags(this.schema, { captureAssembly: captureAssemblyEnabled() })
    });
    // A fresh form (not a replay) starts from the last launch rather than empty.
    this.seed ??= this.lastLaunch(this.schema);
    // Apply any pending seed once the form has the schema to render into.
    if (this.seed) {
      await this.sendSeed();
    }
    // Not awaited: that is a second capture, and the form is usable without it. Awaiting would put
    // ~300ms of `--metric-list` in front of the first paint.
    detach(this.sendMetricGroups(), this.output);
  }

  /**
   * Ask the tool which metric groups its GPU has, and hand them to the `-g` control. Once per
   * panel. A failure is not reported as one: the form says so on the control and stays usable.
   */
  private async sendMetricGroups(): Promise<void> {
    const groupFlag = this.schema?.flags.find((f) => f.choicesFrom === "metric-groups");
    if (!this.panel || !groupFlag) {
      return;
    }
    // An older vtune-lite would reject the flag, which is not a machine problem; the form's wording
    // covers both and the log tells them apart.
    const listable = this.schema?.flags.some((f) => f.name === "--metric-list") ?? false;
    if (!listable) {
      this.output.info("[launcher] this profiler has no --metric-list, so -g offers free entry only");
      // The static choice, as a choice object: no domain, so it shares the null bucket.
      this.groupChoices = (groupFlag.choices ?? []).map((name) => ({ name }));
      await this.panel.webview.postMessage({
        type: "metricGroups",
        flag: groupFlag.name,
        groups: this.groupChoices,
        failed: true
      });
      return;
    }
    // The setting, not the form's field: this runs before the reader can have edited it. The
    // listing panel does honor an edited field, which is how to re-ask after changing it.
    const list = await loadMetricGroups();
    this.output.info(
      list.failed
        ? `[launcher] could not list metric groups: ${list.detail ?? "the profiler reported none"}`
        : `[launcher] ${list.groups.length} metric group(s) reported for ${groupFlag.name}` +
            (list.domainsReported ? ", with domains, so several may be collected together" : "")
    );
    // Domains travel with the names: the form greys an option whose domain is claimed, and with none
    // reported all groups share the null bucket, so one is the most a shipped build accepts.
    this.groupChoices = list.groups;
    // The panel may have gone while the capture ran (Run disposes it like a dialog).
    await this.panel?.webview.postMessage({
      type: "metricGroups",
      flag: groupFlag.name,
      groups: list.groups,
      failed: list.failed,
      detail: list.detail
    });
  }

  /**
   * Tell an open form that `vtuneLite.session.enabled` changed, so its preview stops showing a
   * `--session` the launch will not add, or hiding one it will.
   *
   * A message rather than a dispose, which is what a `vtuneLite.docker` change does: Docker mode
   * changes what every field MEANS (paths resolve in the container, the setup command comes from
   * another setting, the application runs elsewhere), so a form composed under the old meaning is
   * not worth keeping. This setting changes one injected flag, and throwing away a half-composed
   * command for it would cost the reader more than the stale preview did. Re-sending the schema
   * would be no better than disposing: the webview's `schema` handler calls `render()`, which
   * rebuilds every control from scratch.
   *
   * The capability half (`sessionPossible`) is not re-sent, because nothing that decides it can
   * change under an open panel: the schema is loaded once, and a Docker-mode change disposes.
   */
  async notifySessionSetting(): Promise<void> {
    if (!this.panel) {
      return;
    }
    await this.panel.webview.postMessage({ type: "sessionEnabled", enabled: sessionEnabled() });
  }

  /**
   * `vtuneLite.captureAssembly.enabled` changed under an open form: tell it which flags it now
   * ticks for the reader. Its own message for the reason {@link notifySessionSetting} has one.
   */
  async notifyLauncherDefaults(): Promise<void> {
    if (!this.panel || !this.schema) {
      return;
    }
    await this.panel.webview.postMessage({
      type: "tickedWith",
      tickedWith: tickedWithFlags(this.schema, { captureAssembly: captureAssemblyEnabled() })
    });
  }

  /** Keep `input` as the next fresh form's seed (`launcherMemory.ts`). */
  private rememberLaunch(input: FormInput): void {
    const stored = storedFromLaunch(input, activeSetupCommand(), inDocker());
    detach(this.context.workspaceState.update(LAST_LAUNCH_KEY, stored), this.output);
  }

  /** The last launch as a seed for `schema`, or undefined when there is none to restore. */
  private lastLaunch(schema: FlagSchema): LauncherSeed | undefined {
    const raw = this.context.workspaceState.get<unknown>(LAST_LAUNCH_KEY);
    const { seed, dropped } = seedFromStored(raw, schema, activeSetupCommand(), inDocker());
    for (const problem of dropped) {
      this.output.warn(`[launcher] not restoring ${problem.flag || "the flags"} from the last launch: ${problem.reason}`);
    }
    return seed;
  }

  /** Push the current seed (pre-filled flags + app command) into the form. */
  private async sendSeed(): Promise<void> {
    if (!this.seed) {
      return;
    }
    await this.panel?.webview.postMessage({
      type: "seed",
      flags: this.seed.flags,
      appCommand: this.seed.appCommand,
      setupCommand: this.seed.setupCommand
    });
  }

  private async pickPath(flag?: string, pathKind?: "file" | "directory"): Promise<void> {
    if (!flag) {
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: pathKind !== "directory",
      canSelectFolders: pathKind === "directory",
      canSelectMany: false,
      openLabel: "Select"
    });
    if (picked && picked[0]) {
      await this.panel?.webview.postMessage({ type: "pathPicked", flag, value: picked[0].fsPath });
    }
  }

  private onDispose(): void {
    this.panel = undefined;
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
    // A listing panel outlives the form that opened it (Run disposes this one like a dialog) and
    // holds `applyPick`, so without this a click reaches a callback that can only drop the value.
    disownListings();
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "launcher", "launcher.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "launcher", "launcher.css")
    );
    const elementsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "vendor", "vscode-elements.js")
    );
    const codiconUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "vendor", "codicon.css")
    );
    // Docker mode moves the frame of reference: both commands, and every path in the
    // flags below, are resolved by the container rather than by this machine, which
    // nothing else in the form would show. On the field titles rather than a description
    // line, to spend no height on it.
    const inContainer = inDocker() ? " (in the container)" : "";
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link id="vscode-codicon-stylesheet" rel="stylesheet" href="${codiconUri}" nonce="${nonce}" />
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}" />
  <title>VTune Lite Launcher</title>
</head>
<body>
  <!-- No listing buttons here: each listing opens from the link beside the flag it fills (see
       listingLinks), which is where a reader after a group or a device already is. -->
  <header class="target">
    <div class="target-head">
      <div class="target-title">Application command${inContainer}</div>
    </div>
    <vscode-textfield id="app-command" class="target-input" placeholder="./my_app arg1 arg2"></vscode-textfield>
    <div class="target-title setup-title">Setup command${inContainer}</div>
    <vscode-textfield id="setup-command" class="target-input"
      placeholder="source /opt/intel/oneapi/setvars.sh"></vscode-textfield>
  </header>

  <div class="searchbar">
    <vscode-textfield id="search" placeholder="Search flags">
      <vscode-icon slot="content-before" name="search"></vscode-icon>
    </vscode-textfield>
  </div>

  <div class="subbar">
    <span id="count" class="count">No flags set</span>
    <vscode-button id="reset-all" secondary class="hidden">Reset all</vscode-button>
  </div>

  <div class="main">
    <nav id="toc" class="toc"></nav>
    <div id="groups" class="list"></div>
  </div>

  <div class="bottom">
    <pre id="preview" class="preview"></pre>
    <vscode-icon id="copy-command" name="copy" action-icon
      label="Copy the command" title="Copy the command"></vscode-icon>
    <vscode-button id="run">Run</vscode-button>
  </div>

  <script type="module" nonce="${nonce}" src="${elementsUri}"></script>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
