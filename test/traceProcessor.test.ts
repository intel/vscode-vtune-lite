/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Tests for traceProcessor.resolveTraceProcessor, which locates the trace_processor_shell the
// user supplies (the extension downloads nothing). `$PATH` and the platform are
// parameters so both the POSIX and the Windows-suffix branch can run on either machine.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  TRACE_PROCESSOR_ALT,
  TRACE_PROCESSOR_DEFAULT,
  isRunnableBinary,
  resolveTraceProcessor
} from "../src/traceProcessor";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-tp-"));
}

/** An executable file, which is what a resolved trace_processor has to be. */
function writeExecutable(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\n");
  fs.chmodSync(file, 0o755);
  return file;
}

test("resolveTraceProcessor: an absolute path is used when it is runnable", () => {
  const root = tmpRoot();
  const bin = writeExecutable(path.join(root, "tp", "trace_processor_shell"));
  assert.equal(resolveTraceProcessor(bin, "", "linux"), bin);
});

test("resolveTraceProcessor: an absolute path that does not exist resolves to nothing", () => {
  const root = tmpRoot();
  assert.equal(resolveTraceProcessor(path.join(root, "nope"), "", "linux"), undefined);
});

test("resolveTraceProcessor: an absolute path to a directory is not a binary", () => {
  const root = tmpRoot();
  assert.equal(resolveTraceProcessor(root, "", "linux"), undefined);
});

// The execute bit is a POSIX concept: Windows has no such permission, `chmod` is a no-op for
// it, and Node's `X_OK` check there answers for any readable file. So this asserts the check
// where it exists, and records that Windows decides by the `.exe` suffix instead.
const NO_EXECUTE_BIT = process.platform === "win32" ? "Windows has no execute bit" : false;

test("resolveTraceProcessor: a file without the execute bit is not a binary", { skip: NO_EXECUTE_BIT }, () => {
  const root = tmpRoot();
  const file = path.join(root, "trace_processor_shell");
  fs.writeFileSync(file, "not executable\n");
  fs.chmodSync(file, 0o644);
  assert.equal(resolveTraceProcessor(file, "", "linux"), undefined);
});

test("resolveTraceProcessor: a bare name is found on $PATH, first entry winning", () => {
  const root = tmpRoot();
  const first = writeExecutable(path.join(root, "a", "trace_processor_shell"));
  writeExecutable(path.join(root, "b", "trace_processor_shell"));
  const pathEnv = [path.join(root, "a"), path.join(root, "b")].join(path.delimiter);
  assert.equal(resolveTraceProcessor("trace_processor_shell", pathEnv, "linux"), first);
});

test("resolveTraceProcessor: an empty setting falls back to the default name on $PATH", () => {
  const root = tmpRoot();
  const bin = writeExecutable(path.join(root, TRACE_PROCESSOR_DEFAULT));
  assert.equal(resolveTraceProcessor("  ", root, "linux"), bin);
  assert.equal(resolveTraceProcessor("", "", "linux"), undefined);
});

test("resolveTraceProcessor: the untouched default also finds Windows' trace_processor_shell", () => {
  // Perfetto publishes no `trace_processor` launcher for Windows, only
  // `trace_processor_shell.exe`, so the default setting resolved to nothing there until both
  // names were probed. The `.exe` suffix is what the platform branch adds.
  const root = tmpRoot();
  const shell = writeExecutable(path.join(root, `${TRACE_PROCESSOR_ALT}.exe`));
  assert.equal(resolveTraceProcessor(TRACE_PROCESSOR_DEFAULT, root, "win32"), shell);
  // The launcher's own name still wins when both are present: it is what the setting says.
  const launcher = writeExecutable(path.join(root, `${TRACE_PROCESSOR_DEFAULT}.exe`));
  assert.equal(resolveTraceProcessor(TRACE_PROCESSOR_DEFAULT, root, "win32"), launcher);
  // A source build on POSIX carries the same name, so it is probed there too.
  const posixRoot = tmpRoot();
  const posixShell = writeExecutable(path.join(posixRoot, TRACE_PROCESSOR_ALT));
  assert.equal(resolveTraceProcessor(TRACE_PROCESSOR_DEFAULT, posixRoot, "linux"), posixShell);
});

test("resolveTraceProcessor: a name the user typed is never swapped for the other one", () => {
  // Substituting would resolve a different file than the setting names, which is worse than
  // reporting nothing: the user would be looking at a binary they did not choose.
  const root = tmpRoot();
  writeExecutable(path.join(root, TRACE_PROCESSOR_ALT));
  assert.equal(resolveTraceProcessor("tp", root, "linux"), undefined);
  assert.equal(resolveTraceProcessor(path.join(root, TRACE_PROCESSOR_DEFAULT), "", "linux"), undefined);
});

test("resolveTraceProcessor: a bare name nowhere on $PATH resolves to nothing", () => {
  const root = tmpRoot();
  writeExecutable(path.join(root, "something-else"));
  assert.equal(resolveTraceProcessor("trace_processor_shell", root, "linux"), undefined);
});

test("resolveTraceProcessor: on win32 the .exe suffix is probed, on PATH and absolute", () => {
  const root = tmpRoot();
  const exe = writeExecutable(path.join(root, "bin", "trace_processor_shell.exe"));
  assert.equal(resolveTraceProcessor("trace_processor_shell", path.join(root, "bin"), "win32"), exe);
  assert.equal(
    resolveTraceProcessor(path.join(root, "bin", "trace_processor_shell"), "", "win32"),
    exe
  );
  // The same lookup on a POSIX platform does not invent the suffix.
  assert.equal(
    resolveTraceProcessor("trace_processor_shell", path.join(root, "bin"), "linux"),
    undefined
  );
});

test("resolveTraceProcessor: on win32 .exe wins over the extensionless file beside it", () => {
  // Ordering matters, since a bare `trace_processor_shell` on Windows is more likely to be a
  // leftover than the executable.
  const root = tmpRoot();
  writeExecutable(path.join(root, "trace_processor_shell"));
  const exe = writeExecutable(path.join(root, "trace_processor_shell.exe"));
  assert.equal(resolveTraceProcessor("trace_processor_shell", root, "win32"), exe);
});

test("resolveTraceProcessor: on win32 a .cmd is not probed, since spawn cannot run one", () => {
  const root = tmpRoot();
  writeExecutable(path.join(root, "trace_processor_shell.cmd"));
  writeExecutable(path.join(root, "trace_processor_shell.bat"));
  assert.equal(resolveTraceProcessor("trace_processor_shell", root, "win32"), undefined);
});

test("isRunnableBinary: a directory is not one, an executable file is", () => {
  const root = tmpRoot();
  assert.equal(isRunnableBinary(root), false);
  assert.equal(isRunnableBinary(path.join(root, "absent")), false);
  assert.equal(isRunnableBinary(writeExecutable(path.join(root, "tp"))), true);
});
