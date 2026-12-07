/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  START_PAUSED_FLAGS,
  activeRunLabel,
  canControl,
  canPause,
  canResume,
  canStop,
  classifyControlOutcome,
  controlAcknowledged,
  controlArgs,
  controlFailureReason,
  lastToolLine,
  initialSessionState,
  newSessionName,
  nextState,
  sessionControlPossible,
  sessionControlSupported,
  startsPaused,
  validSessionName,
  canKill
} from "../src/sessionControlCore";

/** The exact lines vtune-lite's own control commands print (unicontrol.h, shared_memory.h). */
const PAUSED = "[INFO] Session vtunelite1770000000000001 is paused\n";
const RESUMED = "[INFO] Session vtunelite1770000000000001 is resumed\n";
const STOPPED =
  "[INFO] Session vtunelite1770000000000001 is stopped and can no longer be paused or resumed\n";
/** What a control command says when there is no such session, exiting 0 all the same. */
const NO_SESSION = "[WARNING] Session vtunelite1770000000000001 is already stopped\n";

test("controlArgs is the flag plus the session name", () => {
  assert.deepEqual(controlArgs("pause", "s1"), ["--pause", "s1"]);
  assert.deepEqual(controlArgs("resume", "s1"), ["--resume", "s1"]);
  assert.deepEqual(controlArgs("stop", "s1"), ["--stop", "s1"]);
});

test("validSessionName is vtune-lite's own rule, and the launcher's gate", () => {
  // `IsAlphanumericString` (`src/vtune_lite.cc` in the profiler): every character `isalnum`, nothing else.
  // Enforced in `flagValidate` so a typed name cannot kill a run on the first argument.
  assert.ok(validSessionName("mysession"));
  assert.ok(validSessionName("Run2"));
  assert.ok(validSessionName("42"));
  assert.ok(!validSessionName("my_session"));
  assert.ok(!validSessionName("my-session"));
  assert.ok(!validSessionName("run.1"));
  assert.ok(!validSessionName("two words"));
  assert.ok(!validSessionName("sesión"), "isalnum is ASCII here, so an accent is out");
  // Empty is the absence of a name, not a valid one. vtune-lite accepts it (`std::all_of` is
  // vacuously true) and this deliberately does not, leaving every caller to read an empty
  // `--session` the way the rest of the extension does: as no session typed.
  assert.ok(!validSessionName(""));
  assert.ok(!validSessionName("   "));
});

test("a generated session name is what vtune-lite accepts", () => {
  // vtune-lite rejects a name that is not alphanumeric, which rules out the '-' every result
  // directory name in this extension carries. Asserted as a shape rather than through a
  // validator of our own: duplicating vtune-lite's rule here would be a copy that can drift.
  const name = newSessionName(1770000000000);
  assert.match(name, /^vtunelite1770000000000[a-z0-9]+$/);
  // And it passes the rule the form is held to, which is the property that matters: the two paths
  // into a `--session` value must agree about what vtune-lite will take.
  assert.ok(validSessionName(name));
  assert.notEqual(newSessionName(1770000000000), newSessionName(1770000000000));
});

test("session control needs the setting, the flag in the schema, and Linux or a container", () => {
  const withFlag = ["--session", "--start-paused"];
  assert.ok(sessionControlSupported(withFlag, "linux", false, true));
  // Docker mode: the container is Linux whatever the host is.
  assert.ok(sessionControlSupported(withFlag, "win32", true, true));
  assert.ok(!sessionControlSupported(withFlag, "win32", false, true));
  assert.ok(!sessionControlSupported(withFlag, "darwin", false, true));
  // An older vtune-lite has no --session, so there is nothing to inject or control.
  assert.ok(!sessionControlSupported(["--start-paused"], "linux", false, true));
  // `vtuneLite.session.enabled` off means no name is ADDED: a run is then launched exactly as
  // it was before the feature, with nothing to inject and no Running view to draw.
  assert.ok(!sessionControlSupported(withFlag, "linux", false, false));
  assert.ok(!sessionControlSupported(withFlag, "win32", true, false));
  // The capability underneath is unaffected by the setting, which is what lets a `--session`
  // typed into the form still be honoured (and still be controlled) with it off.
  assert.ok(sessionControlPossible(withFlag, "linux", false));
  assert.ok(sessionControlPossible(withFlag, "win32", true));
  assert.ok(!sessionControlPossible(withFlag, "win32", false));
  assert.ok(!sessionControlPossible(["--start-paused"], "linux", false));
});

test("the setting wins over a start-paused run, which is how in-application control is reached", () => {
  const withFlag = ["--session", "--start-paused", "--conditional-collection"];
  // An earlier version injected a name here anyway, reasoning that a start-paused run can only be
  // resumed by a control command. It cannot be resumed by one INSTEAD: with a session,
  // `unicontrol.h` never consults `__itt_resume()` or `PTI_ENABLE_COLLECTION`, so injecting took
  // away the only mechanism a user who turned the setting off had left.
  assert.ok(!sessionControlSupported(withFlag, "linux", false, false));
  assert.ok(!sessionControlSupported(withFlag, "win32", true, false));
  // With the setting on, every launch gets one -- start-paused runs included, which is where their
  // Resume button comes from. The flag never enters into it.
  assert.ok(sessionControlSupported(withFlag, "linux", false, true));

  // `startsPaused` is still read, by the row's initial state and by the log line that explains an
  // empty capture (`terminalRun.resolveSession`).
  assert.ok(startsPaused({ "--start-paused": true }));
  assert.ok(startsPaused({ "--conditional-collection": true }));
  assert.ok(!startsPaused({ "--start-paused": false }));
  assert.ok(!startsPaused({}));
  assert.deepEqual(START_PAUSED_FLAGS, ["--start-paused", "--conditional-collection"]);
});

test("--start-paused (or the deprecated flag) means the run starts paused", () => {
  assert.equal(initialSessionState({}), "running");
  assert.equal(initialSessionState({ "--chrome-kernel-logging": true }), "running");
  assert.equal(initialSessionState({ "--start-paused": true }), "paused");
  assert.equal(initialSessionState({ "--conditional-collection": true }), "paused");
  // An unchecked box arrives as false, not as absent.
  assert.equal(initialSessionState({ "--start-paused": false }), "running");
});

test("the state machine allows only what vtune-lite allows", () => {
  assert.ok(canPause("running") && !canPause("paused") && !canPause("stopped"));
  assert.ok(canResume("paused") && !canResume("running") && !canResume("stopped"));
  assert.ok(canStop("running") && canStop("paused") && !canStop("stopped"));

  assert.equal(nextState("running", "pause"), "paused");
  assert.equal(nextState("paused", "resume"), "running");
  assert.equal(nextState("running", "stop"), "stopped");
  assert.equal(nextState("paused", "stop"), "stopped");
  // A stopped session released its shared memory: nothing moves it again.
  for (const action of ["pause", "resume", "stop"] as const) {
    assert.equal(nextState("stopped", action), "stopped");
    assert.ok(!canControl("stopped", action));
  }
  // An illegal request is a no-op rather than a silent state flip.
  assert.equal(nextState("paused", "pause"), "paused");
  assert.equal(nextState("running", "resume"), "running");
});

test("classifyControlOutcome reads the exit status and nothing else", () => {
  assert.equal(classifyControlOutcome({ code: 0 }), "ok");
  // A non-zero exit is a real failure: a failed mapping, a setup command, docker refusing.
  assert.equal(classifyControlOutcome({ code: 255 }), "failed");
  assert.equal(classifyControlOutcome({ code: 1 }), "failed");
  assert.equal(classifyControlOutcome({ code: undefined, errorCode: "ENOENT" }), "failed");
  assert.equal(classifyControlOutcome({ code: 125, launchFailed: true }), "failed");
});

test("what vtune-lite printed does not change the outcome", () => {
  // The whole point of the rule: the extension relays what vtune-lite RETURNED and infers nothing
  // from what it said. These three answers are what profiler 2.4.0 gives for, in order: a session
  // it acted on, a session whose shared memory is absent (never created, or stopped and unlinked
  // -- `shm_open` cannot tell those apart), and a segment that is present but already stopped,
  // which it answers with silence. All three exit 0, so all three are `ok` and the row shows what
  // was asked for.
  for (const stderr of [PAUSED, NO_SESSION, ""]) {
    // Bound to a const, not passed as a literal: `stderr` is no longer part of the parameter
    // type, and that is the assertion.
    const res = { code: 0, stderr };
    assert.equal(classifyControlOutcome(res), "ok");
  }
  // And an acknowledgement cannot rescue a non-zero exit either.
  const failed = { code: 3, stderr: STOPPED };
  assert.equal(classifyControlOutcome(failed), "failed");
});

test("controlAcknowledged reports, and is never the thing that decides", () => {
  // What it recognises: the past participle vtune-lite uses, for THIS action.
  assert.ok(controlAcknowledged("pause", PAUSED));
  assert.ok(controlAcknowledged("resume", RESUMED));
  assert.ok(controlAcknowledged("stop", STOPPED));
  // What it does not: another action's acknowledgement, the no-session warning, and silence.
  assert.ok(!controlAcknowledged("resume", PAUSED));
  assert.ok(!controlAcknowledged("pause", NO_SESSION));
  assert.ok(!controlAcknowledged("pause", ""));
  // The line above is exactly the ambiguity that makes this reporting-only: `false` covers a
  // session that ended, one already stopped, one not created yet, and a reworded build. The
  // outcome is unmoved by any of it -- a clean exit is `ok` whatever was printed.
  for (const stderr of [PAUSED, NO_SESSION, ""]) {
    const res = { code: 0, stderr };
    assert.equal(classifyControlOutcome(res), "ok");
  }
});

test("the row's buttons swap to Kill once the session is over, never sit beside it", () => {
  // Kill is offered in exactly the state where no collection control is, so the row's controls
  // replace each other instead of piling up: three while there is a session, one after.
  assert.ok(canKill("stopped"));
  assert.ok(!canKill("running"));
  assert.ok(!canKill("paused"));
  // The mutual exclusion is the property the view relies on to render one group or the other,
  // so assert it over every state rather than trusting the three lines above to stay in step.
  for (const state of ["running", "paused", "stopped"] as const) {
    const collecting = [canPause(state), canResume(state), canStop(state)].filter(Boolean).length;
    assert.equal(
      canKill(state),
      collecting === 0,
      `${state}: kill and the collection controls must not both be available`
    );
  }
});

test("controlFailureReason quotes the tool's last word, or nothing", () => {
  assert.equal(controlFailureReason("first line\nError: no such container\n"), "Error: no such container");
  assert.equal(controlFailureReason("  \n \n"), "");
});

test("lastToolLine quotes vtune-lite's own line, never the setup script's", () => {
  // The stderr of a control command starts with the setup's output. When vtune-lite said nothing,
  // the last line is the oneAPI banner, which a warning must not attribute to vtune-lite.
  const banner = ":: initializing oneAPI environment ...\n:: oneAPI environment initialized ::\n";
  assert.equal(lastToolLine(banner), "");
  assert.equal(
    lastToolLine(banner + "[INFO] Session s1 is paused\n:: trailing noise ::\n"),
    "[INFO] Session s1 is paused"
  );
  assert.equal(
    lastToolLine("[WARNING] one\n  [ERROR] two  \n"),
    "[ERROR] two"
  );
});

test("a row's label is the command, shortened, else the session", () => {
  assert.equal(activeRunLabel("/home/me/work/longrun 120", "s1"), "longrun 120");
  assert.equal(activeRunLabel("C:\\tools\\app.exe -n 4", "s1"), "app.exe -n 4");
  assert.equal(activeRunLabel("python3 train.py --epochs 3", "s1"), "python3 train.py --epochs 3");
  assert.equal(activeRunLabel("   ", "vtunelite17700001"), "vtunelite17700001");
  const long = activeRunLabel("app " + "x".repeat(80), "s1");
  assert.equal(long.length, 60);
  assert.ok(long.endsWith("…"));
  // Truncation counts code points, so a cut that falls inside an astral character takes the whole
  // character rather than half of it. `slice(0, n)` on UTF-16 units left a lone surrogate, which
  // renders as the replacement glyph in the row.
  const astral = activeRunLabel("app " + "\u{1F680}".repeat(40), "s1", 10);
  assert.deepEqual(
    [...astral],
    ["a", "p", "p", " ", "\u{1F680}", "\u{1F680}", "\u{1F680}", "\u{1F680}", "\u{1F680}", "…"]
  );
  assert.ok(!/[\uD800-\uDFFF]/.test(astral.replace(/\u{1F680}/gu, "")), "no half of a pair survived");
  // And the length check counts the same way: 10 code points is 16 UTF-16 units, and still fits.
  const fits = "app " + "\u{1F680}".repeat(6);
  assert.equal(activeRunLabel(fits, "s1", 10), fits);
});

// The row's wording and its clock live in `media/running/running.js`, which owns them because
// it owns the tick (invariant 26). The host-side twins those once had were deleted with the
// tree design they served.
