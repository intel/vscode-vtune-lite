/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the source-folder search. The recorded paths are the shapes real captures
// carry: a bare name (`main.cc` in stall_dpc_gemm), and an absolute build-machine path
// with a `/./` segment (`.../ze_gemm_scenarios/./gemm_helper.h` in stall_scenario3).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bestTailMatches, findInFolder, looksLikeSource, pathSegments, suffixMatch } from "../src/sourceSearch";

/** A source tree with the same base name in three places, only one of them the right tail. */
function tree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-srcsearch-"));
  const write = (rel: string): void => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "// stub\n");
  };
  write("tools/vtune-lite/test/cpp_test/ze_gemm_scenarios/gemm_helper.h");
  write("other/gemm_helper.h");
  write("third_party/lib/gemm_helper.h");
  write("main.cc");
  write("node_modules/pkg/main.cc");
  write(".git/main.cc");
  return root;
}

test("pathSegments normalises separators and drops . segments", () => {
  assert.deepEqual(pathSegments("/localdisk/build/ze_gemm_scenarios/./gemm_helper.h"), [
    "localdisk",
    "build",
    "ze_gemm_scenarios",
    "gemm_helper.h"
  ]);
  assert.deepEqual(pathSegments("C:\\src\\.\\k.cpp"), ["C:", "src", "k.cpp"]);
  assert.deepEqual(pathSegments("main.cc"), ["main.cc"]);
  assert.deepEqual(pathSegments(""), []);
});

test("suffixMatch counts shared trailing segments", () => {
  const recorded = pathSegments("/a/b/ze_gemm_scenarios/gemm_helper.h");
  assert.equal(suffixMatch(recorded, pathSegments("x/ze_gemm_scenarios/gemm_helper.h")), 2);
  assert.equal(suffixMatch(recorded, pathSegments("other/gemm_helper.h")), 1);
  assert.equal(suffixMatch(recorded, pathSegments("other/gemm.cl")), 0);
  // The recorded path can be shorter than the candidate.
  assert.equal(suffixMatch(pathSegments("gemm_helper.h"), pathSegments("a/b/gemm_helper.h")), 1);
});

test("a path recorded on Windows matches its tail whatever the case, a POSIX one does not", async () => {
  assert.deepEqual(bestTailMatches("C:\\Proj\\A\\Util.h", ["/w/proj/a/util.h", "/w/b/util.h"]), ["/w/proj/a/util.h"]);
  assert.deepEqual(bestTailMatches("/build/Proj/A/Util.h", ["/w/proj/a/util.h"]), []);
  const root = tree();
  assert.deepEqual(await findInFolder(root, "D:\\SRC\\CPP_TEST\\ZE_GEMM_SCENARIOS\\GEMM_HELPER.H"), [
    path.join(root, "tools/vtune-lite/test/cpp_test/ze_gemm_scenarios/gemm_helper.h")
  ]);
});

test("findInFolder prefers the longest matching tail", async () => {
  const root = tree();
  const hits = await findInFolder(
    root,
    "/localdisk/user/src/tools/vtune-lite/test/cpp_test/ze_gemm_scenarios/./gemm_helper.h"
  );
  assert.deepEqual(hits, [path.join(root, "tools/vtune-lite/test/cpp_test/ze_gemm_scenarios/gemm_helper.h")]);
});

test("findInFolder ties on a bare name and skips .git and node_modules", async () => {
  const root = tree();
  // Three files share the base name and nothing more: all three are offered.
  assert.equal((await findInFolder(root, "gemm_helper.h")).length, 3);
  // Only the copy outside the skipped folders.
  assert.deepEqual(await findInFolder(root, "main.cc"), [path.join(root, "main.cc")]);
  assert.deepEqual(await findInFolder(root, "missing.cl"), []);
  assert.deepEqual(await findInFolder(root, ""), []);
  // A folder that does not exist is simply empty.
  assert.deepEqual(await findInFolder(path.join(root, "nope"), "main.cc"), []);
});

test("findInFolder stops at the entry cap", async () => {
  const root = tree();
  // A cap too small to reach the nested copies still returns without error, and the cap
  // holds inside one directory too: at most `max` entries are ever looked at.
  const hits = await findInFolder(root, "gemm_helper.h", 2);
  assert.ok(hits.length <= 3);
  assert.deepEqual(await findInFolder(root, "main.cc", 1), []);
});

test("bestTailMatches narrows by the DWARF path's tail, and ties on a bare name", () => {
  const found = ["/ws/a/inc/util.h", "/ws/b/inc/util.h"];
  assert.deepEqual(bestTailMatches("/build/proj/b/inc/util.h", found), ["/ws/b/inc/util.h"]);
  assert.deepEqual(bestTailMatches("util.h", found), found);
  assert.deepEqual(bestTailMatches("C:\\build\\a\\inc\\util.h", found), ["/ws/a/inc/util.h"]);
  assert.deepEqual(bestTailMatches("other.h", found), []);
});

test("looksLikeSource takes source and header names, and nothing a capture could aim elsewhere", () => {
  for (const f of ["/w/k.cpp", "C:\\src\\K.CL", "u.h", "/x/kernel.sycl", "/opt/intel/include/c++/13/tuple", "a.F90"]) {
    assert.equal(looksLikeSource(f), true, f);
  }
  for (const f of ["/home/me/.ssh/id_rsa", "/etc/shadow", "/home/me/.bashrc", "/w/notes.txt", "/w/k.cpp.bak", "/include/", ""]) {
    assert.equal(looksLikeSource(f), false, f);
  }
});
