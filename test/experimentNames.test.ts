/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  NAMES_FILE,
  namesFilePath,
  readDisplayNames,
  readRunName,
  validateExperimentName,
  writeDisplayName,
  readSourceRoot,
  validateSourceRoot,
  writeRunName,
  writeSourceRoot
} from "../src/experimentNames";
import { scanRun } from "../src/runDiscovery";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-names-"));
}

function write(file: string, content = "x\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function configJson(app: string, pid: string): string {
  return JSON.stringify({
    "vtune-lite version": "2.4.1 (abc123)",
    app,
    vtune_lite_args: ["-c", "-q", "-g", "ComputeBasic"],
    app_args: [],
    Host: "TESTHOST",
    pid
  });
}

/** A result folder: a control folder plus one app folder. */
function hierarchicalRoot(): string {
  const root = tmpRoot();
  write(path.join(root, "vtune-lite.5877", "run_config.json"), configJson("/x/build/ze_gemm", "5877"));
  write(path.join(root, "vtune-lite.5877", "metrics", "metrics_0.csv"), "m\n");
  write(path.join(root, "ze_gemm.5878", "chrome_trace.json"), "{}");
  return root;
}

test("validateExperimentName only rejects names that are unusable as a label", () => {
  assert.equal(validateExperimentName("eu-stall baseline"), undefined);
  // A label is never used as a path, so characters a file name could not hold are fine.
  assert.equal(validateExperimentName("run 1/2: graph*"), undefined);
  assert.equal(validateExperimentName("."), undefined);

  assert.ok(validateExperimentName(""));
  assert.ok(validateExperimentName("   "));
  assert.ok(validateExperimentName("two\nlines"));
});

test("a display name survives a reopen and leaves the capture untouched", async () => {
  const root = hierarchicalRoot();
  const before = fs.readFileSync(path.join(root, "vtune-lite.5877", "run_config.json"), "utf8");
  assert.equal(scanRun(root).displayName, undefined);

  await writeRunName(root, "eu-stall baseline");

  // Reopened from scratch, as "Open Result Folder" would.
  const renamed = scanRun(root);
  assert.equal(renamed.displayName, "eu-stall baseline");
  assert.equal(renamed.label, path.basename(root), "the folder's own name is still known");
  assert.equal(
    fs.readFileSync(path.join(root, "vtune-lite.5877", "run_config.json"), "utf8"),
    before,
    "vtune-lite's own output is only ever read"
  );
});

test("the name is stored under the fixed per-folder key, where the extension owns it", async () => {
  const root = hierarchicalRoot();
  await writeRunName(root, "baseline");

  assert.equal(NAMES_FILE, ".vtune-lite-vscode.json");
  assert.ok(fs.existsSync(namesFilePath(root)));
  assert.deepEqual(JSON.parse(fs.readFileSync(namesFilePath(root), "utf8")), {
    displayNames: { experiment: "baseline" }
  });
  assert.equal(readRunName(root), "baseline");
  // It never surfaces as one of the experiment's own files.
  const files = JSON.stringify(scanRun(root).files);
  assert.ok(!files.includes("vtune-lite-vscode"));
});

test("clearing a name removes the entry, and the file once it holds none", async () => {
  const root = hierarchicalRoot();
  await writeRunName(root, "baseline");
  await writeRunName(root, undefined);

  assert.equal(scanRun(root).displayName, undefined);
  assert.ok(!fs.existsSync(namesFilePath(root)), "no empty file is left behind");
});

test("a flat folder (just a trace) can be named too", async () => {
  const root = tmpRoot();
  write(path.join(root, "graph.400.json"), "{}");

  await writeRunName(root, "legacy baseline");
  assert.equal(scanRun(root).displayName, "legacy baseline");
});

test("a missing, unreadable or malformed names file yields no names rather than failing", () => {
  const root = hierarchicalRoot();
  assert.equal(readDisplayNames(root).size, 0);

  const bad = [
    "{ not json",
    "[]",
    "null",
    '{"displayNames":"nope"}',
    '{"other":{}}',
    // An array is object-typed, so its indices would otherwise become keys.
    '{"displayNames":["zero","one"]}'
  ];
  for (const content of bad) {
    fs.writeFileSync(namesFilePath(root), content);
    assert.equal(readDisplayNames(root).size, 0, `must tolerate ${content}`);
    // Scanning must still name the experiment after its folder.
    assert.equal(scanRun(root).label, path.basename(root));
  }
});

test("a hand-edited file is held to the same rules as the prompt", () => {
  const root = hierarchicalRoot();
  fs.writeFileSync(
    namesFilePath(root),
    JSON.stringify({
      displayNames: {
        "n.1": 1,
        "n.2": "",
        "n.3": null,
        "n.4": "   ",
        "n.5": `two${String.fromCharCode(10)}lines`,
        "n.6": "  padded  ",
        "n.7": "kept"
      }
    })
  );
  // Only usable labels survive, and a padded one is stored trimmed.
  assert.deepEqual([...readDisplayNames(root)], [["n.6", "padded"], ["n.7", "kept"]]);
});

test("writeRunName refuses a name the prompt would reject", async () => {
  const root = hierarchicalRoot();
  await writeRunName(root, "keep me");

  await assert.rejects(() => writeRunName(root, "   "), /cannot be empty/);
  await assert.rejects(
    () => writeRunName(root, `two${String.fromCharCode(10)}lines`),
    /control characters/
  );
  assert.equal(scanRun(root).displayName, "keep me", "the stored name is untouched");

  // A padded name is accepted and stored trimmed.
  await writeRunName(root, "  baseline  ");
  assert.equal(scanRun(root).displayName, "baseline");
});

test("a failed write leaves the previous names in place", async () => {
  const root = hierarchicalRoot();
  await writeRunName(root, "keep me");
  const before = fs.readFileSync(namesFilePath(root), "utf8");

  // A directory where the staged file has to go: writeFile cannot replace it.
  fs.mkdirSync(`${namesFilePath(root)}.tmp`);
  await assert.rejects(() => writeDisplayName(root, "experiment", "lost"));

  assert.equal(fs.readFileSync(namesFilePath(root), "utf8"), before);
  assert.equal(scanRun(root).displayName, "keep me");
});

test("a source root is stored beside the display name, and each survives the other", async () => {
  const root = hierarchicalRoot();
  const src = path.resolve(os.tmpdir(), "gemm-src");
  await writeRunName(root, "baseline");
  await writeSourceRoot(root, src);
  assert.deepEqual(JSON.parse(fs.readFileSync(namesFilePath(root), "utf8")), {
    displayNames: { experiment: "baseline" },
    sourceRoot: src
  });
  assert.equal(readSourceRoot(root), src);
  assert.equal(readRunName(root), "baseline");

  // Clearing one leaves the other; the file goes only once both are gone.
  await writeRunName(root, undefined);
  assert.equal(readSourceRoot(root), src);
  assert.ok(fs.existsSync(namesFilePath(root)));
  await writeSourceRoot(root, undefined);
  assert.ok(!fs.existsSync(namesFilePath(root)));
});

test("a source root is held to being an absolute path", async () => {
  assert.equal(validateSourceRoot("/abs/dir"), undefined);
  assert.equal(validateSourceRoot("C:\\src\\gemm"), undefined);
  assert.ok(validateSourceRoot(""));
  assert.ok(validateSourceRoot("relative/dir"));
  assert.ok(validateSourceRoot("/has\u0000nul"));
  const root = hierarchicalRoot();
  await assert.rejects(writeSourceRoot(root, "relative/dir"));
  // A hand-edited file with a relative root reads as none, and a display name beside it
  // is still read.
  fs.writeFileSync(
    namesFilePath(root),
    JSON.stringify({ displayNames: { experiment: "x" }, sourceRoot: "relative" })
  );
  assert.equal(readSourceRoot(root), undefined);
  assert.equal(readRunName(root), "x");
});
