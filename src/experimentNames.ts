/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * What the user records about an experiment, in `.vtune-lite-vscode.json` beside the capture:
 * a display name (captures are labelled after their folder, so several look alike) and the
 * folder its kernel sources live in (where `sourceRef.ts` looks when a DWARF path is not
 * beside the profiled application). One experiment per folder, so fixed keys:
 *
 *     { "displayNames": { "experiment": "eu-stall baseline" }, "sourceRoot": "/src/gemm" }
 *
 * The file is the extension's own; vtune-lite's output is never modified. Beside the capture
 * rather than in workspace state, so it survives reopening and copying the folder.
 *
 * No `vscode` dependency (like `runDiscovery.ts`), so this is unit-testable with
 * plain Node.
 */

import * as fs from "fs";
import * as path from "path";

/** The extension-owned file holding an experiment's display names. */
export const NAMES_FILE = ".vtune-lite-vscode.json";

/** Where {@link NAMES_FILE} lives for an experiment. */
export function namesFilePath(rootDir: string): string {
  return path.join(rootDir, NAMES_FILE);
}

/**
 * Why `name` cannot be used, or undefined when it can. A display name is only ever
 * shown, never used as a path, so the rules are about it being a usable label.
 */
export function validateExperimentName(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return "The name cannot be empty.";
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    return "The name cannot contain control characters.";
  }
  return undefined;
}

/** The file's content, each field already validated. */
interface NamesFile {
  displayNames: Map<string, string>;
  sourceRoot?: string;
}

/** The file as it stands; empty when absent, unreadable or malformed, since both fields are decoration. */
function readNamesFile(rootDir: string): NamesFile {
  const file: NamesFile = { displayNames: new Map() };
  let raw: string;
  try {
    raw = fs.readFileSync(namesFilePath(rootDir), "utf8");
  } catch {
    return file;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return file;
  }
  const top = (parsed as { displayNames?: unknown; sourceRoot?: unknown } | null) ?? {};
  const table = top.displayNames;
  if (table && typeof table === "object" && !Array.isArray(table)) {
    for (const [runId, name] of Object.entries(table as Record<string, unknown>)) {
      if (typeof name === "string" && validateExperimentName(name) === undefined) {
        file.displayNames.set(runId, name.trim());
      }
    }
  }
  if (typeof top.sourceRoot === "string" && validateSourceRoot(top.sourceRoot) === undefined) {
    file.sourceRoot = top.sourceRoot.trim();
  }
  return file;
}

/**
 * Write the file, or remove it when empty. Staged to a sibling and renamed, so an interrupted
 * write leaves the old content intact (a sibling keeps the rename on one file system).
 */
async function writeNamesFile(rootDir: string, content: NamesFile): Promise<void> {
  const file = namesFilePath(rootDir);
  if (content.displayNames.size === 0 && content.sourceRoot === undefined) {
    await fs.promises.rm(file, { force: true });
    return;
  }
  const json: Record<string, unknown> = {};
  if (content.displayNames.size > 0) {
    json.displayNames = Object.fromEntries([...content.displayNames].sort());
  }
  if (content.sourceRoot !== undefined) {
    json.sourceRoot = content.sourceRoot;
  }
  const staged = `${file}.tmp`;
  try {
    // A stale stage would keep its old mode, so create exclusively.
    await fs.promises.rm(staged, { force: true });
    await fs.promises.writeFile(staged, `${JSON.stringify(json, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.promises.rename(staged, file);
  } catch (err) {
    await fs.promises.rm(staged, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Display names recorded for an experiment, keyed by run id. */
export function readDisplayNames(rootDir: string): Map<string, string> {
  return readNamesFile(rootDir).displayNames;
}

/**
 * Record `name` as the display name of `runId`, or drop the entry when `name` is
 * undefined. Rejects a name {@link validateExperimentName} would not accept, so the
 * file cannot be given a label the prompt refuses. Everything else in the file is
 * preserved, and the file is removed once it holds nothing at all.
 */
export async function writeDisplayName(
  rootDir: string,
  runId: string,
  name: string | undefined
): Promise<void> {
  const content = readNamesFile(rootDir);
  if (name === undefined) {
    content.displayNames.delete(runId);
  } else {
    const invalid = validateExperimentName(name);
    if (invalid) {
      throw new Error(invalid);
    }
    content.displayNames.set(runId, name.trim());
  }
  await writeNamesFile(rootDir, content);
}

/** Why `dir` cannot be the source root, or undefined when it can. Absolute, since the capture may be opened from anywhere. */
export function validateSourceRoot(dir: string): string | undefined {
  const trimmed = dir.trim();
  if (trimmed.length === 0) {
    return "The folder cannot be empty.";
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    return "The folder cannot contain control characters.";
  }
  if (!path.isAbsolute(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return "The folder must be an absolute path.";
  }
  return undefined;
}

/** The recorded source folder, if one is set. */
export function readSourceRoot(rootDir: string): string | undefined {
  return readNamesFile(rootDir).sourceRoot;
}

/** Set the experiment's source root, or clear it when `dir` is undefined. */
export async function writeSourceRoot(rootDir: string, dir: string | undefined): Promise<void> {
  const content = readNamesFile(rootDir);
  if (dir === undefined) {
    content.sourceRoot = undefined;
  } else {
    const invalid = validateSourceRoot(dir);
    if (invalid) {
      throw new Error(invalid);
    }
    content.sourceRoot = dir.trim();
  }
  await writeNamesFile(rootDir, content);
}

/** One experiment per result folder, so its name uses this fixed key. */
const RUN_KEY = "experiment";

/** The user's display name for the experiment at `rootDir`, if one is set. */
export function readRunName(rootDir: string): string | undefined {
  return readDisplayNames(rootDir).get(RUN_KEY);
}

/** Set the experiment's display name, or clear it when `name` is undefined. */
export function writeRunName(rootDir: string, name: string | undefined): Promise<void> {
  return writeDisplayName(rootDir, RUN_KEY, name);
}
