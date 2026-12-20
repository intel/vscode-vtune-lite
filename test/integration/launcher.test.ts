/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The launcher panel, against a stub `vtune-lite`.
 *
 * Runs LAST, for two reasons: it is the only file that writes a setting, and `LauncherPanel`
 * caches its schema on the instance with no way to invalidate it, so the first launcher
 * interaction in the host decides what the panel keeps for its lifetime. Hence `suiteSetup`
 * points `vtuneLite.path` at the stub BEFORE any launcher command: otherwise `loadSchema`
 * awaits a buttoned dialog and the schema stays unloaded even once the setting is corrected.
 *
 * Not covered: the form's `run` and `copyCommand` messages, and the listing panels' `pick`,
 * which all arrive from inside a webview and a test cannot post as. What a pick then reaches
 * is asserted through the two host-side steps it goes through instead, `validateFlagValues`
 * and the composed command line.
 */

import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { scanRun } from "../../src/runDiscovery";
import { loadMetricGroups, loadSchema } from "../../src/flagSchema";
import { parseFlagValues } from "../../src/commandCompose";
import { validateFlagValues } from "../../src/flagValidate";
import { runnableCommand } from "../../src/terminalRun";
import { captureSetupEnv, runProfilerCapture } from "../../src/paths";
import { collectableGroups, parseDeviceList, parseMetricList } from "../../src/profilerLists";
import { PICK_TARGETS, showProfilerInfo } from "../../src/infoPanel";
import { LISTINGS } from "../../src/launcherPanel";
import {
  closeAllEditors,
  closeRun,
  delay,
  EXTENSION_ID,
  INFO_VIEW,
  LAUNCHER_VIEW,
  staysFalse,
  makeRun,
  makeStubSetup,
  makeStubTool,
  openRun,
  setExtensionSetting,
  STUB_LISTED_DEVICES,
  STUB_LISTED_GROUPS,
  waitFor,
  watchRendered,
  webviewTabs
} from "./fixture";

/** Long enough for the webview to load `launcher.js`, post `ready`, and for the schema load
 *  that answers it to either arrive or dispose the panel. */
const SCHEMA_SETTLE_MS = 2500;

function launcherCount(): number {
  return webviewTabs(LAUNCHER_VIEW).length;
}

suite("launcher", () => {
  let dir: string;
  /** The stub binary's absolute path, which the composed command line must carry. */
  let stub: string;

  suiteSetup(async () => {
    stub = makeStubTool();
    await setExtensionSetting("path", stub);
    dir = makeRun();
    await openRun(dir);
  });

  suiteTeardown(async () => {
    // Cleared here as well as in hooks.ts: `.vscode-test/user-data` outlives the run, and
    // the stub lives under a /tmp folder that is about to be deleted.
    await setExtensionSetting("path", undefined);
    await closeRun(dir);
    await closeAllEditors();
  });

  test("launch opens the launcher, and the schema load keeps it open", async () => {
    await vscode.commands.executeCommand("vtuneLite.launch");
    await waitFor(() => launcherCount() === 1, "the launcher tab");
    assert.equal(webviewTabs(LAUNCHER_VIEW)[0].label, "VTune Lite Launcher");
    // A failed `--print-options-schema` disposes the panel rather than leaving a blank
    // form (`sendSchema`), so still being here is the schema assertion.
    await delay(SCHEMA_SETTLE_MS);
    assert.equal(launcherCount(), 1, "the launcher closed itself, so the schema did not load");
  });

  test("the launcher handles the schema the host posts, past its origin check", async () => {
    // The schema is the one message the form cannot draw without, and the origin guard in
    // launcher.js is what could drop it: `postMessage` resolves either way, so the script's own
    // `rendered` ack is the only proof it arrived (webviewDelivery.test.ts has the others).
    const rendered = await watchRendered();
    try {
      await closeAllEditors();
      await vscode.commands.executeCommand("vtuneLite.launch");
      await waitFor(() => launcherCount() === 1, "the launcher tab");
      await waitFor(() => rendered.saw("launcher", "schema"), "the launcher to handle its schema", 15000);
    } finally {
      rendered.dispose();
    }
  });

  test("replayRun reveals the one launcher, pre-filled", async () => {
    // `replayRun` reads `node.run` with no instanceof check, so a real RunModel from the
    // pure discovery module is a valid argument (see fixture.ts on the two module copies).
    const run = scanRun(dir);
    // Long form, as vtune-lite records the argv it was given, including the `--group` an older
    // launcher added beside `--stall-sampling` and the `--result-dir` the launcher injects.
    assert.deepEqual(run.profilerArgs, [
      "--host-timing",
      "--device-timing",
      "--chrome-kernel-logging",
      "--stall-sampling",
      "--group",
      "EuStallSampling",
      "--result-dir",
      dir
    ]);
    // Opened here, so this really exercises the reveal-and-seed path rather than the
    // open-from-nothing one a single invocation would take.
    await vscode.commands.executeCommand("vtuneLite.launch");
    await waitFor(() => launcherCount() === 1, "the launcher tab");
    await vscode.commands.executeCommand("vtuneLite.replayRun", { run });
    // Singleton: the seed is pushed into the open form rather than opening a second tab.
    // `staysFalse` rather than a sleep, so a second tab or a disposed one fails at the
    // moment it happens instead of after the whole wait.
    await staysFalse(() => launcherCount() !== 1, "the launcher count leaving 1", SCHEMA_SETTLE_MS);
  });

  test("launching again reveals the same tab", async () => {
    await vscode.commands.executeCommand("vtuneLite.launch");
    await waitFor(() => launcherCount() === 1, "the launcher tab");
    await vscode.commands.executeCommand("vtuneLite.launch");
    await staysFalse(() => launcherCount() !== 1, "the launcher count leaving 1", SCHEMA_SETTLE_MS);
  });

  test("toggling the session setting updates the open launcher rather than closing it", async () => {
    await vscode.commands.executeCommand("vtuneLite.launch");
    await waitFor(() => launcherCount() === 1, "the launcher tab");
    try {
      await setExtensionSetting("session.enabled", false);
      // The decision this pins: a `vtuneLite.docker` change disposes the launcher, and a
      // `vtuneLite.session` change deliberately does not -- it moves one injected flag, where Docker
      // mode changes what every field means, so rebuilding the form would cost the reader more than
      // the stale preview it fixed. The preview itself is the webview's own state and cannot be read
      // from here; what is assertable is that the panel survived to receive the update.
      await staysFalse(() => launcherCount() !== 1, "the launcher count leaving 1", SCHEMA_SETTLE_MS);
      await setExtensionSetting("session.enabled", true);
      await staysFalse(() => launcherCount() !== 1, "the launcher count leaving 1", 500);
    } finally {
      // Back to the default, or every later file runs with session control off (invariant 19).
      await setExtensionSetting("session.enabled", undefined);
    }
  });

  test("the capture-assembly setting reaches the open launcher, which keeps its form", async () => {
    // `--capture-assembly` is ticked with -q and -k by setting (launcherDefaults.ts). Turning the
    // default off under an open form must reach it as `tickedWith`, the form's own ack being the
    // only proof, as with the schema above.
    await vscode.commands.executeCommand("vtuneLite.launch");
    await waitFor(() => launcherCount() === 1, "the launcher tab");
    const rendered = await watchRendered();
    try {
      await setExtensionSetting("captureAssembly.enabled", false);
      await waitFor(() => rendered.saw("launcher", "tickedWith"), "the launcher to handle tickedWith", 15000);
      assert.equal(launcherCount(), 1);
    } finally {
      rendered.dispose();
      // Back to the default, or every later file runs with it off (invariant 19).
      await setExtensionSetting("captureAssembly.enabled", undefined);
    }
  });

  test("replayRun without a run is a no-op", async () => {
    await closeAllEditors();
    await vscode.commands.executeCommand("vtuneLite.replayRun", undefined);
    await staysFalse(() => launcherCount() !== 0, "a launcher tab", 500);
  });

  test("the metric-group flag keeps only the stall group statically, plus its lock", async () => {
    // The `out-test` COPY (invariant 17), so this says nothing about the panel's own schema,
    // which is private and has no accessor. What it proves is that the stub's `choicesFrom` flag
    // really drives `fillDynamicChoices` and `lockStallSamplingGroup`.
    const schema = await loadSchema();
    const group = schema.flags.find((f) => f.choicesFrom === "metric-groups");
    assert.ok(group, "the schema should carry a metric-group flag");
    // The real list is hardware-reported and arrives at the form separately; the only name
    // knowable without a GPU is the stall group, which is also the value the lock pins, so the
    // pin works before (and without) any capture.
    assert.deepEqual(group.choices, ["EuStallSampling"]);
    assert.equal(group.lockedValue?.whenFlag, "--stall-sampling");
    // Any other group turns stall collection off, which is why the form pins it.
    assert.equal(group.lockedValue?.value, "EuStallSampling");
    // Nothing is marked unavailable any more. The rule that did this keyed off the install's
    // `config/<hw>/*.txt` recipes, which describe what can be PLOTTED, not what the GPU can
    // collect, and which are being removed upstream.
    for (const name of ["--metric-query", "--metric-sampling", "--stall-sampling"]) {
      assert.equal(schema.flags.find((f) => f.name === name)?.unavailable, undefined, name);
    }
  });

  test("the metric groups come from the tool, in its own order", async () => {
    // The listing file the stub prints, through the capture, the parser and the choice list. Order
    // is the tool's, not sorted: a real listing ends with ~140 `Ext<n>` groups and sorting would
    // bury the named ones. The stall group is appended because the hardware did not report it.
    const list = await loadMetricGroups();
    assert.equal(list.failed, false, list.detail ?? "(no detail)");
    // Name, description and (later) domain: what the form shows as the list is browsed.
    assert.deepEqual(list.groups, [
      { name: "RenderBasic", description: "Render Metrics Basic" },
      { name: "ComputeBasic", description: "Compute Metrics Basic" },
      { name: "EuStallSampling" }
    ]);
    assert.deepEqual(list.groups.slice(0, 2).map((g) => g.name), STUB_LISTED_GROUPS);
    // A shipped vtune-lite prints no domains, so every group shares the null bucket, the form holds to
    // one group and `-g` stays a single-select.
    assert.equal(list.domainsReported, false);
  });

  test("a tool that reports domains makes -g a list", async () => {
    // The format a coming vtune-lite will print (see STUB_METRIC_LIST_DOMAINS: agreed, not captured).
    // Domains are what say which groups may be collected together, so they are also what tells the
    // form its control is a multi-select.
    await setExtensionSetting("path", makeStubTool(undefined, { domains: true }));
    try {
      const list = await loadMetricGroups();
      assert.equal(list.failed, false, list.detail ?? "(no detail)");
      assert.equal(list.domainsReported, true);
      assert.deepEqual(list.groups, [
        // Domain 0 must survive as 0: anything treating it as falsy would file it under "unknown"
        // and let it pair with every other unknown.
        { name: "RenderBasic", domain: 0, description: "Render Metrics Basic" },
        { name: "ComputeBasic", domain: 3, description: "Compute Metrics Basic" },
        // The built-in has no domain of its own, so it stays in the null bucket.
        { name: "EuStallSampling" }
      ]);
    } finally {
      await setExtensionSetting("path", stub);
    }
  });

  test("a tool that cannot list groups fails quietly, with no dialog", async () => {
    // The whole point of `loadMetricGroups` not reusing `loadSchema`'s not-found prompt: a
    // machine with no working Level Zero must still be able to compose a command. A dialog here
    // would also hang this suite rather than fail it (invariant 18), so awaiting the call IS the
    // assertion; the form turns `failed` into a note beside `-g`.
    await setExtensionSetting("path", `${stub}.does-not-exist`);
    try {
      const list = await loadMetricGroups();
      assert.equal(list.failed, true);
      // Still usable: the stall group is offered whatever happened, or `--stall-sampling` could
      // not be composed at all.
      assert.deepEqual(list.groups, [{ name: "EuStallSampling" }]);
      assert.equal(list.domainsReported, false);
    } finally {
      await setExtensionSetting("path", stub);
    }
  });

  test("the copyable command line carries the resolved binary and an injected result dir", async () => {
    // What the Copy button yields, and the only part of `terminalRun.ts` a headless test can
    // reach: no terminal in it. `composeCommand` is unit-tested; new here is it running
    // together with the resolved `vtuneLite.path` and an invented result dir.
    const schema = await loadSchema();
    const command = runnableCommand(
      // A group in the input, so the check below sees the pinned `-g` dropped rather than
      // never set: without one, `composeArgs` emitted no `--group` before the change either.
      { "--device-timing": true, "--stall-sampling": true, "--group": "ComputeBasic" },
      "/opt/test/ze_gemm 1024",
      schema,
      undefined
    );
    assert.ok(command, "a result directory should have been resolvable");
    assert.ok(command.includes(stub), `the resolved binary is missing from:\n${command}`);
    // Injected, because no flag in OUTPUT_FLAGS was set.
    assert.ok(command.includes("--result-dir"), command);
    assert.ok(command.endsWith("/opt/test/ze_gemm 1024"), command);
    // The app command is appended verbatim, so the flags all precede it.
    assert.ok(command.indexOf("--stall-sampling") < command.indexOf("/opt/test/ze_gemm"), command);
    // `--stall-sampling` selects the stall group itself, so the pinned `-g` is not emitted.
    assert.ok(!command.includes("--group"), command);
  });

  test("a setup command's environment is captured, and does not stop the schema loading", async () => {
    // The regression that broke every Windows launcher: the setup was spliced into the command
    // line whose stdout is the schema, so a setup that could not run took the schema with it.
    const setupStub = makeStubSetup();

    const captured = await captureSetupEnv(setupStub.command);
    if (process.platform === "win32") {
      assert.equal(captured.error, undefined, `the stub setup should have run: ${captured.error}`);
      assert.equal(captured.env?.[setupStub.variable], setupStub.value, "its variable is captured");
    } else {
      // POSIX sources it in place, so there is nothing to capture (`src/setupEnv.ts`).
      assert.deepEqual(captured, {});
    }

    // A stub that answers only when the captured variable reached it, so this covers the injection
    // rather than merely that a schema loads.
    const strict = makeStubTool({ name: setupStub.variable, value: setupStub.value });
    await setExtensionSetting("path", strict);
    await setExtensionSetting("setupCommand", setupStub.command);
    try {
      const schema = await loadSchema();
      assert.ok(schema.flags.length > 0, "the captured environment reached the spawned vtune-lite");
    } finally {
      await setExtensionSetting("setupCommand", undefined);
      await setExtensionSetting("path", stub);
    }
  });

  test("both listings come back from the stub and parse", async () => {
    // The whole capture path, not just the readers: `runProfilerCapture` goes through
    // cmd.exe on Windows and `bash -lc` elsewhere, each with its own quoting, and the stub
    // prints the listings from files so both shells answer with identical bytes.
    const devices = await runProfilerCapture(["--device-list"]);
    assert.equal(devices.code, 0, devices.merged);
    const listed = parseDeviceList(devices.stdout, devices.stderr);
    assert.equal(listed.complete, true, devices.stdout);
    assert.deepEqual(listed.entries.map((d) => String(d.index)), STUB_LISTED_DEVICES);
    assert.equal(listed.entries[0].address, "0000:00:02.0");

    const metrics = await runProfilerCapture(["--metric-list"]);
    assert.equal(metrics.code, 0, metrics.merged);
    const groups = parseMetricList(metrics.stdout, metrics.stderr);
    assert.equal(groups.complete, true, metrics.stdout);
    assert.deepEqual(groups.entries.map((g) => g.name), STUB_LISTED_GROUPS);
    // The TAB indent and the units glued to the name survived the shell and the file.
    assert.equal(groups.entries[0].metrics[0].name, "GpuTime");
    assert.equal(groups.entries[0].metrics[0].units, "ns");
    // `GpuBusy[%]` is why the listing is printed from a file: an `echo` of it in the cmd
    // branch would have had its `%` expanded away.
    assert.ok(
      groups.entries[0].metrics.some((m) => m.units === "%"),
      "the percent-united metric did not survive the stub"
    );
  });

  test("each listing opens its own tab, and re-running refreshes it in place", async () => {
    // The `out-test` copy of `InfoPanel`, so this is a second registry (invariant 17). Unlike
    // the panels that invariant names, one holds no server, port or proxy: it is a webview tab
    // in a private map, and closing the editors below frees it. Reached directly because the
    // only other way in is the launcher form's own button, which a test cannot press.
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, "the extension under development should be present");
    const context = { extensionUri: extension.extensionUri } as vscode.ExtensionContext;
    const output = vscode.window.createOutputChannel("VTune Lite (listing test)", { log: true });
    try {
      // `void`, not `await`: the panel is revealed before the capture is spawned, and awaiting
      // would also await a notification if the stub ever stopped answering (invariant 18).
      void showProfilerInfo(context, "--device-list", "VTune Lite Devices", output, "");
      await waitFor(() => webviewTabs(INFO_VIEW).length === 1, "the device listing tab");
      void showProfilerInfo(context, "--metric-list", "VTune Lite Metric Groups", output, "");
      await waitFor(() => webviewTabs(INFO_VIEW).length === 2, "the metric listing tab");
      // Keyed by flag name, so a second run reuses the tab rather than opening another.
      void showProfilerInfo(context, "--device-list", "VTune Lite Devices", output, "");
      await staysFalse(() => webviewTabs(INFO_VIEW).length !== 2, "the listing tab count leaving 2", 800);
    } finally {
      output.dispose();
      await closeAllEditors();
    }
  });

  test("every listing has both a tab title and the flag its selection fills", () => {
    // The form draws a "List metric groups" / "List devices" link from these two maps, so a
    // third listing added to one of them and not the other would render a link that opens
    // nothing, or a panel whose picks go nowhere. Neither is visible in a passing test
    // otherwise: no test can click the link.
    assert.deepEqual(Object.keys(LISTINGS), Object.keys(PICK_TARGETS));
    for (const [action, listing] of Object.entries(LISTINGS)) {
      assert.ok(listing.title, `${action} needs a tab title`);
      assert.ok(listing.link, `${action} needs a link label`);
      assert.ok(PICK_TARGETS[action].startsWith("--"), `${action} must fill a long-form flag`);
    }
  });

  test("a picked device and a picked group reach the command line", async () => {
    const schema = await loadSchema();
    // Exactly the check `LauncherPanel.applyPick` runs before a selection may fill a control.
    const picked = validateFlagValues(
      {
        "--devices-to-sample": STUB_LISTED_DEVICES.join(","),
        "--group": STUB_LISTED_GROUPS[0],
        "--metric-sampling": true
      },
      schema
    );
    assert.deepEqual(picked.problems, []);
    // The picked group is not in the schema's static `choices` (only the stall group is), and
    // `--group`'s `choicesFrom` is what lets it through: without that marker validation would
    // reject the very values a hardware listing exists to supply. It has to stay lenient for a
    // second reason too, unfixable here: vtune-lite's listing omits the event-based groups that
    // `--metric-query` needs, so no list the extension can build is ever complete.
    const group = schema.flags.find((f) => f.choicesFrom === "metric-groups");
    assert.equal(group?.choices?.includes(STUB_LISTED_GROUPS[0]), false);
    const command = runnableCommand(picked.flags, "/opt/test/ze_gemm 1024", schema, undefined);
    assert.ok(command, "a result directory should have been resolvable");
    assert.ok(command.includes("--devices-to-sample 0,1"), command);
    assert.ok(command.includes(`--group ${STUB_LISTED_GROUPS[0]}`), command);
  });

  test("a -g list from a domains-reporting tool is trimmed to one group per domain, then composed", async () => {
    // The two host-side steps a pick goes through, per this file's header: the domain rule that
    // `applyPick` enforces, and the command line the surviving value composes into. Driven by the
    // groups the STUB LISTING actually parsed, which is what `InfoPanel` hands to `applyPick` --
    // not a hand-built array, so a fixture whose domains stopped matching would fail here.
    await setExtensionSetting("path", makeStubTool(undefined, { domains: true }));
    try {
      const list = await loadMetricGroups();
      assert.equal(list.domainsReported, true, list.detail ?? "(no detail)");

      // Different domains (0 and 3), so both survive: this is the whole point of a list in `-g`.
      const both = collectableGroups(list.groups, STUB_LISTED_GROUPS.join(","));
      assert.deepEqual(both, STUB_LISTED_GROUPS);

      // The null bucket is one bucket. `EuStallSampling` has no domain of its own and neither does a
      // name the listing never printed, so the two collide and the FIRST claimant wins.
      assert.deepEqual(collectableGroups(list.groups, "EuStallSampling,TypedByHand"), ["EuStallSampling"]);
      assert.deepEqual(collectableGroups(list.groups, "TypedByHand,EuStallSampling"), ["TypedByHand"]);
      // Domain 0 is a domain: RenderBasic must not fall into that same bucket, or it would stop
      // pairing with anything. A truthiness test on `domain` is what this catches.
      assert.deepEqual(collectableGroups(list.groups, "RenderBasic,EuStallSampling"), [
        "RenderBasic",
        "EuStallSampling"
      ]);

      // And the list has to survive the gate every value crosses, `-g` being a single string there.
      const schema = await loadSchema();
      const picked = validateFlagValues(
        { "--group": both.join(","), "--metric-sampling": true },
        schema
      );
      assert.deepEqual(picked.problems, []);
      const command = runnableCommand(picked.flags, "/opt/test/ze_gemm 1024", schema, undefined);
      assert.ok(command, "a result directory should have been resolvable");
      assert.ok(command.includes(`--group ${STUB_LISTED_GROUPS.join(",")}`), command);
    } finally {
      await setExtensionSetting("path", stub);
    }
  });

  test("a replay drops the output flags so it writes somewhere fresh", async () => {
    // Every real capture's args carry `--result-dir`; reusing it would overwrite the run
    // being replayed (commandCompose drops OUTPUT_FLAGS for exactly this reason). Again the
    // `out-test` copies of both modules, so this is about the composer, not the panel.
    const schema = await loadSchema();
    const flags = parseFlagValues(scanRun(dir).profilerArgs ?? [], schema);
    assert.equal(flags["--result-dir"], undefined);
    assert.equal(flags["--stall-sampling"], true);
    assert.equal(flags["--group"], "EuStallSampling");
  });
});
