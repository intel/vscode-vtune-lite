/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// The Get Started walkthrough is manifest-only, so nothing fails at compile time when it
// drifts: a missing nls key renders as the raw "%key%", a missing media file as a blank pane,
// and a renamed command leaves a button that silently does nothing. These checks read the
// manifest the way the workbench does and catch all three.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  configureStepCommand,
  shouldOpenWalkthrough,
  WALKTHROUGH_ID,
  WALKTHROUGH_LAUNCH_STEP,
  WALKTHROUGH_METRICS_STEP,
  WALKTHROUGH_PATH_STEPS,
  WALKTHROUGH_SELECT_STEP,
  WALKTHROUGH_TRACE_STEP,
  WALKTHROUGH_WAITING_TWIN
} from "../src/runtimeStateCore";

// out-test/test/ at run time, so the repo root is two levels up.
const ROOT = path.resolve(__dirname, "..", "..");

interface Step {
  id: string;
  title: string;
  description: string;
  media: { markdown?: string; svg?: string; image?: string; altText?: string };
  completionEvents?: string[];
}

interface Walkthrough {
  id: string;
  title: string;
  description: string;
  steps: Step[];
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const nls: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.nls.json"), "utf8")
);
const walkthroughs: Walkthrough[] = manifest.contributes.walkthroughs ?? [];
const ourCommands = new Set<string>(
  manifest.contributes.commands.map((c: { command: string }) => c.command)
);

// Workbench commands a step may link to: they are not ours, so contributes.commands cannot
// vouch for them. Keep this list short and explicit.
const WORKBENCH_COMMANDS = new Set(["workbench.view.extension.vtuneLite"]);

// The context keys extension.ts and runtimeState.ts set. An onContext event naming anything
// else never fires, so its step could never be ticked.
const CONTEXT_KEYS = new Set([
  "vtuneLite.binary",
  "vtuneLite.binaryOk",
  "vtuneLite.hasResults",
  "vtuneLite.hasActiveRuns"
]);

function resolve(value: string): string {
  const m = /^%(.+)%$/.exec(value);
  assert.ok(m, `"${value}" is not a %key% reference; the text belongs in package.nls.json`);
  const text = nls[m[1]];
  assert.ok(text, `package.nls.json has no "${m[1]}"`);
  return text;
}

test("exactly one walkthrough is contributed", () => {
  assert.equal(walkthroughs.length, 1);
  assert.equal(walkthroughs[0].id, "vtuneLite.getStarted");
});

test("every walkthrough string resolves through package.nls.json", () => {
  for (const w of walkthroughs) {
    resolve(w.title);
    resolve(w.description);
    for (const s of w.steps) {
      resolve(s.title);
      resolve(s.description);
    }
  }
});

test("every step's media file exists and ships", () => {
  for (const s of walkthroughs.flatMap((w) => w.steps)) {
    const { altText, ...paths } = s.media;
    const files = Object.values(paths).filter((f): f is string => typeof f === "string");
    assert.equal(files.length, 1, `step ${s.id} needs exactly one media file`);
    for (const f of files) {
      assert.ok(f.startsWith("media/"), `${f} is outside media/, which .vscodeignore ships`);
      assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} does not exist`);
    }
    // VS Code requires altText for svg and image media; a screen reader gets nothing else.
    if (paths.svg || paths.image) {
      assert.ok(altText, `step ${s.id} has an image but no altText`);
      resolve(altText);
    }
  }
});

/** The steps shown while no result folder is open, in place of the ones whose buttons need one. */
const WAITING_STEPS = new Set(["openResultWaiting", "metricsWaiting"]);

test("every command: link names a command that exists", () => {
  for (const s of walkthroughs.flatMap((w) => w.steps)) {
    const links = [...resolve(s.description).matchAll(/\(command:([\w.]+)/g)].map((m) => m[1]);
    // Every step links to the relevant command or setting, a learning step included.
    // The waiting versions are the exception by design: a walkthrough button cannot be disabled,
    // so "select a result folder first" is shown with no button at all.
    // A link alone on its line is drawn as a button; one inside a sentence stays a link.
    const buttons = resolve(s.description)
      .split("\n")
      .filter((line) => /^\[[^\]]+\]\(command:[^)]+\)$/.test(line.trim()));
    if (WAITING_STEPS.has(s.id)) {
      assert.equal(buttons.length, 0, `waiting step ${s.id} must offer no button`);
      assert.ok(links.includes("vtuneLite.openResult"), `waiting step ${s.id} must link to Open Result Folder`);
    } else {
      assert.ok(buttons.length > 0, `step ${s.id} has no button`);
    }
    for (const id of links) {
      assert.ok(
        ourCommands.has(id) || WORKBENCH_COMMANDS.has(id),
        `step ${s.id} links to unknown command ${id}`
      );
    }
  }
});

test("every completion event can fire", () => {
  for (const s of walkthroughs.flatMap((w) => w.steps)) {
    assert.ok(s.completionEvents?.length, `step ${s.id} has no completionEvents`);
    for (const e of s.completionEvents) {
      const [kind, arg] = e.split(/:(.*)/s);
      if (kind === "onStepSelected") {
        continue;
      }
      if (kind === "onCommand") {
        assert.ok(ourCommands.has(arg), `step ${s.id}: no command ${arg}`);
      } else if (kind === "onEvent") {
        // The code-driven step: nothing fires this, it only stops VS Code from inventing a
        // default (tick on select). extension.ts sets the tick instead (configureStepCommand).
        assert.ok(["configure", "connected", "launch", "selectResult", "openResult", "metrics", ...WAITING_STEPS].includes(s.id), `step ${s.id}: onEvent is reserved for the code-driven steps`);
      } else if (kind === "onContext") {
        assert.ok(CONTEXT_KEYS.has(arg), `step ${s.id}: no context key ${arg}`);
      } else {
        assert.fail(`step ${s.id}: unexpected completion event ${e}`);
      }
    }
  }
});

test("the code-driven step ids match the manifest", () => {
  const w = walkthroughs[0];
  const ids = w.steps
    .filter((s) => s.id === "configure" || s.id === "connected")
    .map((s) => `${manifest.publisher}.${manifest.name}#${w.id}#${s.id}`);
  assert.deepEqual(WALKTHROUGH_PATH_STEPS, ids);
  assert.ok(w.steps.some((s) => s.id === "launch"), "no launch step");
  assert.equal(WALKTHROUGH_LAUNCH_STEP, `${manifest.publisher}.${manifest.name}#${w.id}#launch`);
  assert.ok(w.steps.some((s) => s.id === "openResult"), "no openResult step");
  assert.equal(WALKTHROUGH_TRACE_STEP, `${manifest.publisher}.${manifest.name}#${w.id}#openResult`);
  assert.ok(w.steps.some((s) => s.id === "metrics"), "no metrics step");
  assert.equal(WALKTHROUGH_METRICS_STEP, `${manifest.publisher}.${manifest.name}#${w.id}#metrics`);
  assert.ok(w.steps.some((s) => s.id === "selectResult"), "no selectResult step");
  assert.equal(WALKTHROUGH_SELECT_STEP, `${manifest.publisher}.${manifest.name}#${w.id}#selectResult`);
});

test("exactly one version of the first step shows at a time", () => {
  const when = (id: string) =>
    (walkthroughs[0].steps.find((s) => s.id === id) as Step & { when?: string }).when;
  assert.equal(when("configure"), "!vtuneLite.binaryOk");
  assert.equal(when("connected"), "vtuneLite.binaryOk");
});

test("only launching waits for vtune-lite; viewing a result never does", () => {
  // Launching runs vtune-lite, so its step shows once step 1 is done. Selecting a result folder,
  // opening a trace or a chart read files only, and a user with no Intel GPU, or with a
  // colleague's capture, must still see those steps (or their waiting versions).
  const when = (id: string) =>
    (walkthroughs[0].steps.find((s) => s.id === id) as Step & { when?: string }).when;
  assert.equal(when("launch"), "vtuneLite.binaryOk");
  assert.equal(when("selectResult"), undefined);
  for (const id of ["openResult", "openResultWaiting", "metrics", "metricsWaiting"]) {
    assert.doesNotMatch(when(id) ?? "", /binaryOk/, `${id} must not wait for the profiler`);
  }
});

test("each step with a waiting version names its twin, so a tick survives closing the folder", () => {
  const w = walkthroughs[0];
  const id = (step: string) => `${manifest.publisher}.${manifest.name}#${w.id}#${step}`;
  assert.deepEqual(WALKTHROUGH_WAITING_TWIN, {
    [id("openResult")]: id("openResultWaiting"),
    [id("metrics")]: id("metricsWaiting")
  });
  for (const twin of Object.values(WALKTHROUGH_WAITING_TWIN)) {
    assert.ok(w.steps.some((s) => id(s.id) === twin), `${twin} is not a step`);
  }
});

test("the trace and metrics steps swap with their waiting versions on vtuneLite.hasResults", () => {
  const steps = walkthroughs[0].steps as (Step & { when?: string })[];
  const index = (id: string) => steps.findIndex((s) => s.id === id);
  for (const [ready, waiting] of [["openResult", "openResultWaiting"], ["metrics", "metricsWaiting"]]) {
    assert.equal(steps[index(ready)].when, "vtuneLite.hasResults", ready);
    assert.equal(steps[index(waiting)].when, "!vtuneLite.hasResults", waiting);
    // Side by side, so whichever shows sits in the same place in the list.
    assert.equal(Math.abs(index(ready) - index(waiting)), 1, `${ready} and ${waiting} are not adjacent`);
  }
  // And the folder is selected before either.
  assert.ok(index("selectResult") < index("openResultWaiting"));
});

test("opening the walkthrough activates the extension", () => {
  assert.ok(manifest.activationEvents.includes(`onWalkthrough:${walkthroughs[0].id}`));
});

test("only a usable vtune-lite ticks the first step", () => {
  assert.equal(configureStepCommand("ok"), "welcome.markStepComplete");
  assert.equal(configureStepCommand("old"), "welcome.markStepIncomplete");
  assert.equal(configureStepCommand("missing"), "welcome.markStepIncomplete");
});

test("walkthrough SVGs carry their colors in attributes, not CSS", () => {
  // VS Code inlines an svg step image into a page whose CSP is `style-src 'nonce-…'` with its
  // own nonce (gettingStartedDetailsRenderer.renderSVG), so a <style> block or a style=""
  // attribute in the file is dropped and every shape renders black. Theme colors go in
  // presentation attributes, fill="var(--vscode-…, fallback)", as VS Code's own images do.
  for (const s of walkthroughs.flatMap((w) => w.steps)) {
    if (!s.media.svg) {
      continue;
    }
    const svg = fs.readFileSync(path.join(ROOT, s.media.svg), "utf8");
    assert.doesNotMatch(svg, /<style/, `${s.media.svg} has a <style> block`);
    assert.doesNotMatch(svg, /\sstyle=/, `${s.media.svg} has a style attribute`);
    assert.doesNotMatch(svg, /\sclass=/, `${s.media.svg} relies on classes`);
  }
});

test("the walkthrough id the first start opens is the one the manifest contributes", () => {
  assert.equal(WALKTHROUGH_ID, walkthroughs[0].id);
});

test("the walkthrough opens once, unless the user or the test host says no", () => {
  const ok = { shownBefore: false, openOnInstall: true, testHost: false };
  assert.equal(shouldOpenWalkthrough(ok), true);
  assert.equal(shouldOpenWalkthrough({ ...ok, shownBefore: true }), false, "only the first start");
  assert.equal(shouldOpenWalkthrough({ ...ok, openOnInstall: false }), false, "VS Code's own switch");
  assert.equal(shouldOpenWalkthrough({ ...ok, testHost: true }), false, "never in the test host");
});
