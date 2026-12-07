/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { sourceBaseName } from "./stallCsv";
import { readSourceRoot, writeSourceRoot } from "./experimentNames";
import { bestTailMatches, findInFolder, looksLikeSource, MAX_PANE_SOURCE_BYTES } from "./sourceSearch";
import { isRemotePath } from "./sourceRefValidate";
import { asmEntriesFromNames, resolveAsm } from "./asmResolve";
import { debugPathOf, isWindowsPath, loadKernelDebugInfo } from "./kernelDebugInfo";
import { detach } from "./util";

/** Payload of a `command:vtuneLite.openSourceRef` link from the stall report. */
export interface SourceRefRequest {
  /** File as recorded in the debug info: often a bare name, sometimes absolute. */
  file: string;
  /** 1-based line. */
  line: number;
  /** 1-based column, when the debug info carried one. */
  column?: number;
  /** Kernel the instruction belongs to (unused in resolution, aids diagnostics). */
  kernel?: string;
  /** Run the report belongs to, so the profiled app's directory can be used. */
  runId?: string;
  /**
   * The kernel by (device, pid, kernel id), whose binary beside its `.asm` names the file's
   * full path. Absent, the lookup goes by name alone.
   */
  device?: number;
  pid?: number;
  kernelId?: number;
}

/** What of a run the resolution needs. */
export interface SourceRun {
  /** The opened result folder, where the source root is recorded. */
  rootDir: string;
  /** The profiled application, as `run_config.json` records it. */
  app?: string;
  /** The run's `.asm` files (`RunFiles.asm`): each kernel's binary is beside its own. */
  asm?: readonly string[];
}

/** What of a `RunModel` makes a {@link SourceRun}; structural, so this module needs no run discovery. */
export function sourceRunOf(run: {
  rootDir: string;
  config?: { app?: string };
  files: { asm: readonly string[] };
}): SourceRun {
  return { rootDir: run.rootDir, app: run.config?.app, asm: run.files.asm };
}

/** The `.asm` of the kernel `k` names, beside which its binary is; undefined without a full triple. */
export function kernelAsmPath(
  run: SourceRun | undefined,
  k: { device?: number; pid?: number; kernelId?: number }
): string | undefined {
  if (!run?.asm || k.pid === undefined || k.kernelId === undefined) {
    return undefined;
  }
  const hits = resolveAsm(asmEntriesFromNames(run.asm), { device: k.device, pid: k.pid, kernelId: k.kernelId });
  return hits.length === 1 ? hits[0].path : undefined;
}

/** Roots chosen this session for captures that could not be written to (read-only mount). */
const sessionRoots = new Map<string, string>();

/** Told when a run's source root changes, so an open report can redraw its header. */
export type SourceRootListener = (rootDir: string, sourceRoot: string | undefined) => void;

/** The run's source root: this session's choice, else the recorded one. */
export function sourceRootOf(run: SourceRun | undefined): string | undefined {
  if (!run) {
    return undefined;
  }
  return sessionRoots.get(run.rootDir) ?? readSourceRoot(run.rootDir);
}

/**
 * Open the source location behind a stall row, or a source reference of the assembly view.
 * See {@link locateSource} for the order the file is looked for in. When all miss, the warning
 * offers to choose the folder and tries once more. A file outside the workspace that is not
 * named like source code is confirmed first ({@link mayShowUnasked}).
 */
export async function openSourceRef(
  request: SourceRefRequest,
  run: SourceRun | undefined,
  output: vscode.LogOutputChannel,
  onRootChanged?: SourceRootListener,
  asmPath: string | undefined = kernelAsmPath(run, request)
): Promise<void> {
  let resolved = await locateSource(request.file, run, asmPath);
  if (!resolved) {
    output.warn(`[stall] could not locate source file: ${request.file}`);
    const browse = "Browse folder...";
    const choice = await vscode.window.showWarningMessage(
      `VTune Lite: could not find "${request.file}" for this source location. ` +
        "Choose the folder holding this capture's sources, or open it in this workspace and try again.",
      ...(run ? [browse] : [])
    );
    if (choice !== browse || !run || !(await chooseSourceFolder(run, output, onRootChanged))) {
      return;
    }
    resolved = await locateSource(request.file, run, asmPath);
    if (!resolved) {
      await vscode.window.showWarningMessage(
        `VTune Lite: "${request.file}" is not under the chosen folder either.`
      );
      return;
    }
  }
  // A remote path never got this far (`existsFile`).
  const file = resolved.uri.fsPath;
  if (!(await mayShowUnasked(resolved)) && !(await confirmOutsideWorkspace(file))) {
    return;
  }
  output.debug(`[stall] ${request.file}:${request.line} resolved to ${file}${resolved.debugPath ? ` (DWARF: ${resolved.debugPath})` : ""}`);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  // Debug info is 1-based; VS Code positions are 0-based.
  const line = Math.max(0, request.line - 1);
  const column = Math.max(0, (request.column ?? 1) - 1);
  const position = new vscode.Position(line, column);
  await vscode.window.showTextDocument(doc, {
    preview: true,
    selection: new vscode.Range(position, position)
  });
}

/**
 * Pick the run's source folder and record it beside the capture; true when one was chosen.
 * A capture that cannot be written to keeps the choice for this session, and says so.
 */
export async function chooseSourceFolder(
  run: SourceRun,
  output: vscode.LogOutputChannel,
  onRootChanged?: SourceRootListener
): Promise<boolean> {
  const current = sourceRootOf(run);
  const start = current ?? (run.app ? path.dirname(run.app) : undefined);
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: start ? vscode.Uri.file(start) : undefined,
    openLabel: "Use as source folder",
    title: "Folder holding this capture's kernel sources"
  });
  const dir = picked?.[0]?.fsPath;
  if (!dir) {
    return false;
  }
  try {
    await writeSourceRoot(run.rootDir, dir);
    sessionRoots.delete(run.rootDir);
    output.info(`[stall] source folder for ${run.rootDir}: ${dir}`);
  } catch (err) {
    sessionRoots.set(run.rootDir, dir);
    output.warn(`[stall] cannot record the source folder beside ${run.rootDir}: ${String(err)}`);
    detach(vscode.window.showWarningMessage(
      "VTune Lite: the source folder could not be saved beside this capture, so it is kept " +
        "for this session only."
    ), output);
  }
  onRootChanged?.(run.rootDir, sourceRootOf(run));
  return true;
}

/** How several files of the right name are narrowed to one: ask, or (for the pane) decline. */
export type PickOne = (matches: vscode.Uri[], base: string) => Promise<vscode.Uri | undefined>;

/** A resolved source file, and what it was found through. */
interface LocatedSource {
  uri: vscode.Uri;
  /** The full path the kernel's DWARF names, when its binary was read and named one. */
  debugPath?: string;
  /** The user chose this file for the name this session ({@link chooseSourceFile}). */
  chosen: boolean;
  /** Modification time of the kernel's binary, the capture's own copy, when there is one. */
  binMtimeMs?: number;
}

/** Files the user chose for a run's recorded name this session, by `rootDir NUL name`. */
const chosenFiles = new Map<string, string>();

function chosenKey(run: SourceRun | undefined, file: string): string {
  return `${run?.rootDir ?? ""}\u0000${file}`;
}

/**
 * Resolve a debug-info file name to a file on disk, in this order: the file the user chose for
 * it this session; the full path the kernel's DWARF names (the binary beside `asmPath`), when it
 * is on this disk; then by name, the DWARF path standing for the recorded one when there is one,
 * since it holds more of the tail: absolute and on disk, beside the profiled app, under the
 * run's source folder by longest matching tail, a workspace search narrowed the same way.
 * `pick` decides among several candidates.
 */
async function locateSource(
  file: string,
  run: SourceRun | undefined,
  asmPath: string | undefined,
  pick: PickOne = pickOne
): Promise<LocatedSource | undefined> {
  let debugPath: string | undefined;
  let binMtimeMs: number | undefined;
  if (asmPath) {
    const load = await loadKernelDebugInfo(asmPath);
    if (load.state !== "missing") {
      binMtimeMs = load.mtimeMs;
    }
    if (load.state === "ok") {
      debugPath = debugPathOf(load.info, file);
    }
  }
  const located = (uri: vscode.Uri, chosen: boolean): LocatedSource => ({ uri, debugPath, chosen, binMtimeMs });
  const chosenPath = chosenFiles.get(chosenKey(run, file));
  if (chosenPath && existsFile(chosenPath)) {
    return located(vscode.Uri.file(chosenPath), true);
  }
  if (debugPath && existsFile(debugPath)) {
    return located(vscode.Uri.file(debugPath), false);
  }
  const uri = await findOnDisk(file, debugPath, run, pick);
  return uri && located(uri, false);
}

/**
 * The lookups by name: every one of them reads today's disk. `file` is the recorded spelling,
 * `debugPath` the DWARF's full path for it when there is one. The beside-app probe keeps the
 * recorded spelling, since a relative `inc/util.h` is relative to the build tree there too; the
 * tail searches take the DWARF path, which holds more of the tail.
 */
async function findOnDisk(
  file: string,
  debugPath: string | undefined,
  run: SourceRun | undefined,
  pick: PickOne
): Promise<vscode.Uri | undefined> {
  const appPath = run?.app;
  // A Windows capture's path is not `path.isAbsolute` on Linux, yet is no relative name either.
  const absolute = path.isAbsolute(file) || isWindowsPath(file);
  if (absolute && existsFile(file)) {
    return vscode.Uri.file(file);
  }
  const tail = debugPath ?? file;
  // The absolute spelling is the build machine's, so from here on only the tail counts.
  const base = sourceBaseName(tail);
  if (appPath) {
    const beside = path.resolve(path.dirname(appPath), absolute ? base : file);
    if (existsFile(beside)) {
      return vscode.Uri.file(beside);
    }
  }
  const sourceRoot = sourceRootOf(run);
  if (sourceRoot) {
    const found = await findInFolder(sourceRoot, tail);
    if (found.length > 0) {
      return pick(found.map((f) => vscode.Uri.file(f)), base);
    }
  }
  // Fall back to a workspace search on the base name, kept to the matches sharing the longest
  // tail with `tail`. `**/name` also matches a relative path's own file, and node_modules is
  // excluded as it never holds kernel sources.
  const matches = await vscode.workspace.findFiles(`**/${base}`, "**/node_modules/**", 24);
  const best = bestTailMatches(tail, matches.map((m) => m.fsPath));
  if (best.length === 0) {
    return undefined;
  }
  return pick(best.map((f) => vscode.Uri.file(f)), base);
}

/** The one match, or the user's pick among several. */
async function pickOne(matches: vscode.Uri[], base: string): Promise<vscode.Uri | undefined> {
  if (matches.length === 1) {
    return matches[0];
  }
  const pick = await vscode.window.showQuickPick(
    matches.map((uri) => ({
      label: vscode.workspace.asRelativePath(uri),
      description: uri.fsPath,
      uri
    })),
    { title: `Multiple files named ${base}: pick the one this kernel was built from` }
  );
  return pick?.uri;
}

function existsFile(p: string): boolean {
  // On Windows, statSync on `\\host\share\f` logs in to that host, so a capture naming one could
  // steal the user's credentials. "No" falls back to the lookups by name.
  if (isRemotePath(p)) {
    return false;
  }
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Files the user said to show although {@link mayShowUnasked} said no, for this session. */
const confirmedFiles = new Set<string>();

/**
 * Whether a located file may be shown without asking. The path came out of a capture, which may
 * be someone else's: a `.bin` whose DWARF names `~/.ssh/id_rsa` must not put that key on screen
 * the moment an assembly tab opens. A file inside the workspace, one the user chose or already
 * confirmed, or one named like source code (the name and the file a symlink leads to, both) is
 * shown; anything else is asked about.
 */
async function mayShowUnasked(located: LocatedSource): Promise<boolean> {
  const file = located.uri.fsPath;
  if (located.chosen || confirmedFiles.has(file) || isInWorkspace(file)) {
    return true;
  }
  let real: string;
  try {
    real = await fs.promises.realpath(file);
  } catch {
    return false;
  }
  return looksLikeSource(file) && looksLikeSource(real);
}

/** Ask before showing a file the capture points at from outside the workspace. */
async function confirmOutsideWorkspace(file: string): Promise<boolean> {
  const show = "Show";
  const choice = await vscode.window.showWarningMessage(
    `VTune Lite: this capture points at ${file}, outside the workspace and not a source file. Show it?`,
    {
      modal: true,
      detail: "The path comes from the capture, which may have been taken by someone else."
    },
    show
  );
  if (choice !== show) {
    return false;
  }
  confirmedFiles.add(file);
  return true;
}

/** True when `file` sits inside one of the open workspace folders. */
export function isInWorkspace(file: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some((f) => {
    const rel = path.relative(f.uri.fsPath, file);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/**
 * Let the user choose the file the capture names `file` by, the dialog starting at `proposed`
 * (where the lookup led). Kept for the run's name for this session. Undefined when the dialog
 * was cancelled.
 */
export async function chooseSourceFile(
  file: string,
  proposed: string | undefined,
  run: SourceRun | undefined,
  output: vscode.LogOutputChannel
): Promise<string | undefined> {
  const start = proposed && !isRemotePath(proposed) ? proposed : run?.app && path.dirname(run.app);
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: start ? vscode.Uri.file(start) : undefined,
    openLabel: "Use this file",
    title: `Source file the capture names ${sourceBaseName(file)}`
  });
  const chosen = picked?.[0]?.fsPath;
  if (!chosen) {
    return undefined;
  }
  chosenFiles.set(chosenKey(run, file), chosen);
  output.info(`[stall] ${file} is ${chosen} for ${run?.rootDir ?? "this session"}`);
  return chosen;
}

/** What the assembly view's source pane gets for a file (see {@link readSourceForPane}). */
export type PaneSource =
  /**
   * `stale`: the file changed after the capture's copy of the kernel binary was written.
   * `outside`: the file is not in the workspace, which the pane says beside its path.
   */
  | { kind: "text"; path: string; lines: string[]; stale: boolean; outside: boolean }
  /**
   * `untrusted`: outside the workspace and not named like source ({@link mayShowUnasked}), for
   * the pane to offer "Show anyway". `too-large`: past {@link MAX_PANE_SOURCE_BYTES}.
   */
  | { kind: "unavailable"; reason: "not-found" | "ambiguous" | "untrusted" | "too-large" | "unreadable"; path?: string };

/**
 * The text of a source file for the assembly view's pane, the kernel's binary being the one
 * beside `asmPath`. The lookup is a click's ({@link locateSource}), but nothing here may ask:
 * the pane loads by itself when a listing opens, so a QuickPick or a modal would be a dialog
 * nobody requested (and one that never resolves headless, ARCHITECTURE.md invariant 18).
 * Several candidates come back as `ambiguous`. A source file outside the workspace is read and
 * flagged `outside`, for the pane to say so and offer {@link chooseSourceFile}; any other file
 * there is `untrusted` until {@link confirmSourceForPane}. Nothing past
 * {@link MAX_PANE_SOURCE_BYTES} is read.
 */
export async function readSourceForPane(
  file: string,
  run: SourceRun | undefined,
  asmPath: string | undefined,
  output: vscode.LogOutputChannel
): Promise<PaneSource> {
  return readForPane(file, run, asmPath, output, false);
}

/** The pane's "Show anyway": the question a click on such a file gets, then the text. */
export async function confirmSourceForPane(
  file: string,
  run: SourceRun | undefined,
  asmPath: string | undefined,
  output: vscode.LogOutputChannel
): Promise<PaneSource> {
  return readForPane(file, run, asmPath, output, true);
}

async function readForPane(
  file: string,
  run: SourceRun | undefined,
  asmPath: string | undefined,
  output: vscode.LogOutputChannel,
  ask: boolean
): Promise<PaneSource> {
  let ambiguous = false;
  const decline: PickOne = async (matches) => {
    if (matches.length === 1) {
      return matches[0];
    }
    ambiguous = true;
    return undefined;
  };
  const located = await locateSource(file, run, asmPath, decline);
  if (!located) {
    return { kind: "unavailable", reason: ambiguous ? "ambiguous" : "not-found" };
  }
  const p = located.uri.fsPath;
  if (!(await mayShowUnasked(located)) && !(ask && (await confirmOutsideWorkspace(p)))) {
    return { kind: "unavailable", reason: "untrusted", path: p };
  }
  try {
    const st = await fs.promises.stat(p);
    if (st.size > MAX_PANE_SOURCE_BYTES) {
      return { kind: "unavailable", reason: "too-large", path: p };
    }
    const text = await fs.promises.readFile(p, "utf8");
    const stale = located.binMtimeMs !== undefined && st.mtimeMs > located.binMtimeMs;
    return { kind: "text", path: p, lines: text.split(/\r?\n/), stale, outside: !isInWorkspace(p) };
  } catch (err) {
    output.warn(`[asm] cannot read ${p}: ${String(err)}`);
    return { kind: "unavailable", reason: "unreadable", path: p };
  }
}
