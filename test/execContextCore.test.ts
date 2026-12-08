/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import {
  ControlContext,
  containerIntrospectTokens,
  controlSpawnPlan,
  containerShellTokens,
  dockerExecArgv,
  dockerLaunchFailed,
  parseMountSpec,
  toHostPath
} from "../src/execContextCore";
import { quoteCommandLine } from "../src/commandCompose";

test("dockerExecArgv enters the named container, with a TTY only when asked", () => {
  assert.deepEqual(dockerExecArgv("vllm-server", ["vtune-lite", "--version"]), [
    "docker",
    "exec",
    "vllm-server",
    "vtune-lite",
    "--version"
  ]);
  // `-i -t` is what makes the run terminal's Ctrl-C reach the profiled application
  // instead of vtune-lite, so runs ask for it and piped output does not.
  assert.deepEqual(dockerExecArgv("vllm-server", ["bash", "-lc", "x"], { tty: true }), [
    "docker",
    "exec",
    "-i",
    "-t",
    "vllm-server",
    "bash",
    "-lc",
    "x"
  ]);
  // No `-w`: the container's own working directory is used, as with `docker exec -it`.
  assert.ok(!dockerExecArgv("c", ["vtune-lite"]).includes("-w"));
});

test("containerShellTokens runs the composed command through bash, after the setup", () => {
  assert.deepEqual(containerShellTokens("", "vtune-lite --version ./vecadd"), [
    "bash",
    "-lc",
    "vtune-lite --version ./vecadd"
  ]);
  // The setup command is prepended *inside* the container: a non-interactive exec
  // inherits the image's Config.Env, without the oneAPI variables an entrypoint or
  // .bashrc would have set. bash, never sh: /bin/sh is dash on these images
  // and has no `source`, so that very line would exit 127, which every caller reads as
  // "vtune-lite is not in the container".
  assert.deepEqual(
    containerShellTokens("  source /opt/intel/oneapi/setvars.sh --force  ", "vtune-lite ./app"),
    ["bash", "-lc", "source /opt/intel/oneapi/setvars.sh --force && vtune-lite ./app"]
  );
});

test("containerIntrospectTokens keeps the setup's output off the parsed stdout", () => {
  // Nothing to source: exec the binary directly, no shell in between.
  assert.deepEqual(containerIntrospectTokens("", ["/opt/vtune-lite/vtune-lite", "--version"]), [
    "/opt/vtune-lite/vtune-lite",
    "--version"
  ]);
  assert.deepEqual(
    containerIntrospectTokens(" source /setvars.sh ", ["/opt/u/vtune-lite", "--print-options-schema"]),
    ["bash", "-lc", "{ source /setvars.sh ; } 1>&2 && /opt/u/vtune-lite --print-options-schema"]
  );
  // POSIX quoting regardless of the extension host's platform: the container is Linux.
  assert.match(containerIntrospectTokens("s", ["/u", "a b"])[2], /'a b'$/);
});

test("parseMountSpec reads the -v syntax the user already wrote for their container", () => {
  assert.deepEqual(parseMountSpec("/home/me/vtune-lite-results:/results"), {
    host: "/home/me/vtune-lite-results",
    container: "/results"
  });
  // Trailing options are accepted and dropped, so a spec copied off a `-v` line parses.
  assert.deepEqual(parseMountSpec("  /data:/data:ro  "), { host: "/data", container: "/data" });
  // `~` is what the shell expanded in that same `-v` line.
  assert.deepEqual(parseMountSpec("~/results:/results"), {
    host: path.join(os.homedir(), "results"),
    container: "/results"
  });
  // A colon inside the host path survives: the container path is the last POSIX-absolute
  // segment, not simply the part after the first colon. Same code path that keeps a
  // Windows `C:\data` intact (only reachable on a Windows host, where it is absolute).
  assert.deepEqual(parseMountSpec("/host/a:b:/data"), { host: "/host/a:b", container: "/data" });
  // Unusable specs are reported rather than guessed at: results written through a wrong
  // mount are silently unreadable.
  assert.equal(parseMountSpec(""), undefined);
  assert.equal(parseMountSpec("   "), undefined);
  assert.equal(parseMountSpec("/results"), undefined);
  assert.equal(parseMountSpec("myvol:/results"), undefined);
  assert.equal(parseMountSpec("./rel:/results"), undefined);
  assert.equal(parseMountSpec("/host/results:results"), undefined);
});

/**
 * The container side of a mount is always POSIX; the HOST side is this machine's, and
 * `toHostPath` joins it with the host separator. That is what lets Docker Desktop on a
 * Windows host work with `C:\results:/results`, and it is why these expectations
 * are the running platform's own rather than one hard-coded shape.
 */
const HOST_MOUNT = process.platform === "win32" ? "C:\\results" : "/home/u/results";
const HOST_MOUNT_SUB = process.platform === "win32" ? "C:\\results\\vtune-lite.1" : "/home/u/results/vtune-lite.1";

test("toHostPath reverses the mount, and reports container-only paths", () => {
  const mount = { host: HOST_MOUNT, container: "/results" };
  // Decides whether a directory the user aimed an output flag at can be opened in the
  // Results view at all.
  assert.equal(toHostPath(mount, "/results/vtune-lite.1"), HOST_MOUNT_SUB);
  assert.equal(toHostPath(mount, "/results"), HOST_MOUNT);
  assert.equal(toHostPath(mount, "/workspace/vllm/traces"), undefined);
  assert.equal(toHostPath(mount, "/results-old/x"), undefined);
});

test("the run directory the extension picks needs no translation to be readable back", () => {
  // It is built on both sides from the same leaf, so `toHostPath` reverses it exactly.
  const mount = parseMountSpec(`${HOST_MOUNT}:/results`)!;
  assert.equal(
    toHostPath(mount, "/results/20260813-101500-000"),
    path.join(HOST_MOUNT, "20260813-101500-000")
  );
});

test("dockerLaunchFailed keeps an old vtune-lite apart from a docker refusal", () => {
  // docker's own refusals: cannot exec, not found, and the bare 1 or 125 the CLI and the
  // daemon use for a stopped container, a missing one, and a malformed name.
  assert.equal(dockerLaunchFailed(126), true);
  assert.equal(dockerLaunchFailed(127), true);
  assert.equal(dockerLaunchFailed(1), true);
  assert.equal(dockerLaunchFailed(125), true);
  // vtune-lite exits 1 with its usage on stdout when it rejects an unknown option, which is
  // how one predating --print-options-schema answers the probe. That has to stay "old", or
  // the user is sent to re-check two settings that are correct.
  assert.equal(dockerLaunchFailed(1, "Usage: vtune-lite [options] <application>\n"), false);
  // Anything else is vtune-lite's own exit code; a spawn that never happened is an ENOENT.
  assert.equal(dockerLaunchFailed(0), false);
  assert.equal(dockerLaunchFailed(255), false);
  assert.equal(dockerLaunchFailed(undefined), false);
});

test("a composed command survives both quoting layers", () => {
  // Two layers nest here: the command becomes the body of `bash -lc` for the container,
  // and the whole argv is quoted again for the host shell. A value carrying quotes and
  // spaces is where a nesting bug would be silent and data-dependent.
  const command = "vtune-lite -o '/results/a b' ./app --tag it's";
  const body = containerShellTokens("source /setvars.sh --force", command)[2];
  assert.ok(body.endsWith(command), "the container's shell gets the command whole");
  const argv = dockerExecArgv("vllm-server", ["bash", "-lc", body], { tty: true });

  // Both host platforms, not just the running one: the container is Linux either way, and a
  // Windows host reaches the same container through Docker Desktop.
  // POSIX host: the body is one single-quoted word, every `'` escaped exactly once.
  const posix = quoteCommandLine(argv, "linux");
  assert.ok(posix.includes("'" + body.replace(/'/g, "'\\''") + "'"));
  assert.ok(posix.startsWith("docker exec -i -t vllm-server bash -lc "));

  // Windows host: one double-quoted word instead, where the body's single quotes are
  // ordinary characters, so only `"` would need doubling.
  const win = quoteCommandLine(argv, "win32");
  assert.ok(win.includes("\"" + body.replace(/"/g, "\"\"") + "\""));
  assert.ok(win.startsWith("docker exec -i -t vllm-server bash -lc "));
});

test("a control command is built from what the run recorded, not from any setting", () => {
  // The local form: `bash -lc` gets the binary the run was launched with, POSIX-quoted, and
  // there is no win32 branch because the controls are offered on Linux or in Docker mode only.
  const local: ControlContext = {
    docker: false,
    container: "",
    profilerPath: "/vllm/sdk/tools/vtune-lite/build/vtune-lite",
    setup: ""
  };
  const plan = controlSpawnPlan(local, ["--pause", "vtunelite17700001"]);
  assert.ok("shellCommand" in plan);
  assert.equal(
    plan.shellCommand,
    "/vllm/sdk/tools/vtune-lite/build/vtune-lite --pause vtunelite17700001"
  );

  // With a setup command, its own output goes to stderr, so a chatty setvars cannot be mistaken
  // for what vtune-lite said -- the same treatment an introspection spawn gets host-side.
  const withSetup = controlSpawnPlan({ ...local, setup: "source /opt/intel/oneapi/setvars.sh" }, [
    "--stop",
    "s1"
  ]);
  assert.ok("shellCommand" in withSetup);
  assert.match(withSetup.shellCommand, /^\{ source \/opt\/intel\/oneapi\/setvars\.sh ; \} 1>&2 && /);

  // The Docker form enters the container the run was launched into, by its recorded name.
  const docker = controlSpawnPlan(
    { docker: true, container: "vllm-server", profilerPath: "/usr/local/bin/vtune-lite", setup: "" },
    ["--resume", "s1"]
  );
  assert.ok("argv" in docker);
  assert.deepEqual(docker.argv, [
    "docker",
    "exec",
    "vllm-server",
    "/usr/local/bin/vtune-lite",
    "--resume",
    "s1"
  ]);
  // No TTY: the output is read, not typed into (`dockerExecArgv`'s opts are for a run).
  assert.ok(!docker.argv.includes("-t"));
});

test("a path with a space survives into the control command", () => {
  // The one place quoting matters here: a run launched from a path with a space must still be
  // reachable, and the plan is a shell line rather than an argv in the local branch.
  const plan = controlSpawnPlan(
    { docker: false, container: "", profilerPath: "/opt/my tools/vtune-lite", setup: "" },
    ["--pause", "s1"]
  );
  assert.ok("shellCommand" in plan);
  assert.equal(plan.shellCommand, "'/opt/my tools/vtune-lite' --pause s1");
});
