/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Folder-level model of an opened vtune-lite result directory.
 *
 * The results tree mirrors the directory verbatim (see `resultsTree.ts`); this
 * module does NOT group runs, match app names, or count folders. It only scans a
 * result folder for the few facts the in-trace features need: the metric CSVs
 * they serve, the `run_config.json` that classifies and replays a capture, and
 * the trace files a merge folds together. One opened folder = one
 * {@link RunModel}.
 *
 * No `vscode` import, so it can be unit-tested with plain Node (it does do
 * filesystem I/O).
 */

import * as fs from "fs";
import * as path from "path";
import { isTraceFileName, mergeTraceExt } from "./traceFormat";
import { readRunName } from "./experimentNames";
import { isKernelInfoFile } from "./kernelInfoCsv";

/** The run's console output, captured beside its results by `terminalRun`. */
export const CONSOLE_LOG_NAME = "vtune-lite-console.log";
/** Where `mergeTraces.ts` writes a run's merged trace ({@link mergedTracePath}). */
export const MERGED_DIR_NAME = "vtune-lite-merged";

/** The GPU device captured into run_config.json (ground truth from the DUT). */
export interface RunDevice {
  /** Device name as reported by Level Zero, e.g. "Intel(R) Graphics [0xe221]". */
  name?: string;
  /** PCI device id as "0xXXXX", e.g. "0xE221". */
  pciId?: string;
}

/** Parsed contents of a run_config.json file. */
export interface RunConfig {
  version?: string;
  app?: string;
  profilerArgs?: string[];
  appArgs?: string[];
  host?: string;
  device?: RunDevice;
  pid?: string;
}

/** The feature-relevant files scanned out of one result folder. Absolute paths. */
export interface RunFiles {
  /** The run_config.json path, if the folder holds one. */
  config?: string;
  /** Every non-empty `*.txt` under the folder (device_timing.txt lives here). */
  reports: string[];
  /** Every non-empty trace file under the folder, excluding a prior merge output. */
  traces: string[];
  /** Every non-empty `metrics/*.csv` under the folder. */
  metricsCsv: string[];
  /** Every non-empty `asm/<device>.<pid>.<kernel id>.asm` under the folder: the kernels' disassembly. */
  asm: string[];
}

/**
 * One opened run: the folder the user opened, plus the facts the metrics
 * drilldown, stall report, replay and source-jump read out of it. The tree does
 * not use this; only those features do, via `ResultsTreeProvider.findRunByTrace`.
 */
export interface RunModel {
  /** The folder the user opened. Also the runtime id (unique per open window). */
  rootDir: string;
  /** Runtime id: the rootDir, so two folders sharing a base name never collide. */
  id: string;
  /** The folder's base name; the tree label default and the rename reset target. */
  label: string;
  /** The user's chosen name (see `experimentNames.ts`), when set. */
  displayName?: string;
  config?: RunConfig;
  profilerArgs?: string[];
  appArgs?: string[];
  host?: string;
  device?: RunDevice;
  files: RunFiles;
  /**
   * True when the folder holds more than one vtune-lite control folder on the same
   * rank (or unranked): several runs dumped into one directory, which the metrics
   * drilldown and stall report cannot yet tell apart, so those links are disabled.
   */
  multipleRuns: boolean;
  /**
   * The `Host` of every run_config.json in the folder, deduplicated. An MPI job across nodes
   * writes one control folder per rank, each naming its own node, and every per-process folder
   * ends in that node's name: `processFolderPid` needs all of them, not the first config's.
   * Optional so a hand-built model (tests, a picker) need not carry it.
   */
  hosts?: string[];
  /**
   * The same hosts keyed by the rank of the control folder they came from ("" when unranked).
   * A rank's own host is the right one to strip from that rank's folders: trying every host
   * longest first can match the wrong one when one host name ends in another, e.g.
   * `4242.node-b` and `node-b`, and read `python3.11.4242.node-b` as pid 11.
   */
  hostsByRank?: Record<string, string>;
}

/**
 * Double every backslash inside a string literal, making a `run_config.json` whose paths were
 * written raw into valid JSON. The whole file, not only the sequences JSON rejects: a producer
 * that escaped nothing meant `\t` in `C:\temp` literally too. A `"` always closes the string,
 * Windows forbidding one in a path; a file that also carries a real `\"` elsewhere is
 * discarded, exactly as it is with no repair at all.
 */
function escapeRawBackslashes(raw: string): string {
  let out = "";
  let inString = false;
  for (const ch of raw) {
    if (ch === "\"") {
      inString = !inString;
      out += ch;
    } else {
      out += inString && ch === "\\" ? "\\\\" : ch;
    }
  }
  return out;
}

/**
 * Whether the strict parse read an accidental escape as a real one: `"C:\temp\build"` is legal JSON
 * that yields a tab and a backspace. The signal is a control character in a value that still looks
 * like a Windows path, not any control character at all: `app_args` may legitimately carry an
 * escaped tab, and rewriting the file over that would corrupt what was already correct.
 */
function hasControlChar(obj: Record<string, unknown>): boolean {
  const inString = (s: string): boolean => {
    if (!/^[A-Za-z]:/.test(s)) {
      return false;
    }
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) < 0x20) {
        return true;
      }
    }
    return false;
  };
  const walk = (v: unknown): boolean => {
    if (typeof v === "string") {
      return inString(v);
    }
    if (Array.isArray(v)) {
      return v.some(walk);
    }
    if (v !== null && typeof v === "object") {
      return Object.values(v).some(walk);
    }
    return false;
  };
  return walk(obj);
}

/**
 * Parse run_config.json defensively. Returns undefined on any error.
 *
 * **vtune-lite on Windows writes this file with raw path separators**, so `"C:\Users\me"` is not
 * valid JSON and the strict parse threw: every Windows capture then read as having no config,
 * costing Replay (which needs `config.app`), the perf/stall split and the device match, silently.
 * A failed parse is retried on a re-escaped copy.
 *
 * It can also parse and be WRONG, when every accidental escape happens to be legal: `C:\temp\build`
 * yields a tab and a backspace. A control character cannot occur in a path, so it is the signal
 * that the strict parse succeeded by luck.
 */
export function parseRunConfig(configPath: string): RunConfig | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return undefined;
  }
  let obj: Record<string, unknown> | undefined;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
    if (hasControlChar(obj)) {
      obj = undefined;
    }
  } catch {
    obj = undefined;
  }
  if (obj === undefined) {
    try {
      obj = JSON.parse(escapeRawBackslashes(raw)) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  const asStringArray = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
  const asString = (v: unknown): string | undefined =>
    typeof v === "string" ? v : undefined;
  const parseDevice = (v: unknown): RunDevice | undefined => {
    if (!v || typeof v !== "object") {
      return undefined;
    }
    const d = v as Record<string, unknown>;
    const device: RunDevice = { name: asString(d["name"]), pciId: asString(d["pci_id"]) };
    return device.name || device.pciId ? device : undefined;
  };
  return {
    version: asString(obj["vtune-lite version"]),
    app: asString(obj["app"]),
    profilerArgs: asStringArray(obj["vtune_lite_args"]),
    appArgs: asStringArray(obj["app_args"]),
    host: asString(obj["Host"]),
    device: parseDevice(obj["device"]),
    pid: asString(obj["pid"])
  };
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** True when `file` is 0 bytes or cannot be stat'd. Empty files serve nothing. */
function isEmptyFile(file: string): boolean {
  try {
    return fs.statSync(file).size === 0;
  } catch {
    return true;
  }
}

/**
 * Visit every file under `dir`, recursively, skipping the merge-output folder so a
 * prior merge is never a merge input. Directories that cannot be read are skipped.
 */
function scanDir(dir: string, visit: (full: string, parentName: string) => void): void {
  for (const entry of safeReaddir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== MERGED_DIR_NAME) {
        scanDir(full, visit);
      }
    } else if (entry.isFile()) {
      visit(full, path.basename(dir));
    }
  }
}

/**
 * Whether vtune-lite has written anything to this folder yet: a report, a trace, or a metrics CSV.
 *
 * Deliberately NOT counting two files that are there before any results are:
 * - `run_config.json`, which vtune-lite writes in `main()` before the application starts, so its
 *   presence says a run began and nothing about what it collected;
 * - `vtune-lite-console.log`, which the extension writes itself and which is not in {@link RunFiles}
 *   at all, so a folder holding only that looks empty here and rightly so.
 *
 * Every path in `RunFiles` is a NON-EMPTY file (`isEmptyFile` drops the rest), which is what makes
 * this a usable proxy for "the flush has produced something": a trace that exists at 0 bytes is a
 * capture still writing. It cannot say the flush has *finished* -- nothing can, since vtune-lite has
 * no way to be asked -- so callers must treat a false as "not yet, as far as anyone can tell"
 * rather than as "never".
 */
export function holdsRunOutput(run: RunModel): boolean {
  return (
    run.files.reports.length > 0 || run.files.traces.length > 0 || run.files.metricsCsv.length > 0
  );
}

/**
 * How much output a folder holds: the number of files {@link holdsRunOutput} counts and their total
 * size. Two equal readings a moment apart are the nearest thing there is to "nobody is writing".
 *
 * Two additions that serve only the wait, which is why `scanRun` and the tree do not have them:
 * - `metricsCsv` counts a `metrics/*.csv` that exists at all. vtune-lite's profiler creates it when it
 *   starts writing results, after the stop, and leaves it at 0 bytes when nothing was sampled; that
 *   empty file is the answer, and waiting for it to fill would sit out the whole window.
 * - `asm/*.asm` is in the reading. The profiler writes each kernel's `.asm` before that kernel's CSV
 *   block and flushes the CSV last (`ze_metrics.h`), so while the CSV still sits at 0 bytes the
 *   `.asm` files appearing are what shows the writer has not finished.
 */
function outputFingerprint(dir: string): { files: number; bytes: number; metricsCsv: number } {
  const run = scanRun(dir);
  const csvs: string[] = [];
  const asm: string[] = [];
  // Counted in the bytes (it is output still moving) but not in `metricsCsv`: the profiler writes
  // it beside the metrics file, possibly first, and its presence says nothing of the flush being done.
  const kernelInfos: string[] = [];
  scanDir(dir, (full, parentName) => {
    if (parentName === "metrics" && full.endsWith(".csv")) {
      (isKernelInfoFile(full) ? kernelInfos : csvs).push(full);
    } else if (parentName === "asm" && full.endsWith(".asm")) {
      asm.push(full);
    }
  });
  const all = [...run.files.reports, ...run.files.traces, ...csvs, ...kernelInfos, ...asm];
  let bytes = 0;
  for (const file of all) {
    try {
      bytes += fs.statSync(file).size;
    } catch {
      // Removed between the scan and the stat: treated as 0, and the next reading will differ,
      // which is the right answer -- something is still moving in there.
    }
  }
  return { files: all.length, bytes, metricsCsv: csvs.length };
}

/** What a bounded wait for a run's output found. */
export type RunOutputWait =
  /** Output is there and stopped growing: the closest anyone gets to "the flush is done". */
  | "settled"
  /** Output is there and still growing, so the window expired mid-write. */
  | "changing"
  /** Nothing {@link holdsRunOutput} counts, for the whole window. */
  | "empty";

/**
 * Wait for `dir` to hold output that has STOPPED CHANGING, giving up after `timeoutMs`.
 *
 * A poll, because there is no event to wait on and invariant 2 allows no watcher: `--stop` returns
 * before the traced process flushes, so scanning once at that moment finds a directory about to
 * fill. Bounded, inside the completion path, and it ends.
 *
 * Quiescence rather than existence, which was the first version and passed instantly mid-flush for
 * a `--metric-sampling` capture already writing its CSV. It is a sound reading here because a
 * stopped session has no writer left but the flush; `vtune-lite-console.log` keeps growing and is not
 * one of the files counted. What it cannot do is prove the flush FINISHED -- a writer paused longer
 * than `settleMs` reads as settled -- so `"settled"` means "as far as anything here can tell", and
 * `activeRuns.killRun` asks the user in every other case. ARCHITECTURE section 6 has the rest.
 *
 * `needsMetricsCsv`: the launch asked for a metric mode, whose CSV the profiler process writes after
 * the traced process's reports, so the folder is not counted as holding output until it is there.
 *
 * Backs off geometrically while waiting for the first output, each attempt being a synchronous walk
 * of the tree on the extension host's thread.
 */
export async function waitForRunOutput(
  dir: string,
  timeoutMs: number,
  settleMs = 750,
  needsMetricsCsv = false
): Promise<RunOutputWait> {
  const deadline = Date.now() + timeoutMs;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
  let wait = 250;
  // A metric capture's CSV comes from the profiler process, well after the traced process has
  // written its reports (`metricsCsv.writesMetricsCsv`), so until it appears the output is not
  // there yet, however still the rest of the folder is.
  const incomplete = (f: { files: number; metricsCsv: number }): boolean =>
    f.files === 0 || (needsMetricsCsv && f.metricsCsv === 0);
  let seen = outputFingerprint(dir);
  while (incomplete(seen)) {
    const left = deadline - Date.now();
    if (left <= 0) {
      // Reports without the expected CSV are output still being written, not a settled folder.
      return seen.files === 0 ? "empty" : "changing";
    }
    await sleep(Math.min(wait, left));
    wait = Math.min(wait * 2, 2000);
    seen = outputFingerprint(dir);
  }
  // Output is there. From here the question is only whether it is still moving, so the interval is
  // fixed rather than backed off: a settle reading taken 2s apart would keep the results from
  // opening for no gain. Not bounded by the deadline on the first pass -- a caller that passed a
  // window shorter than one settle asked for a reading, and returning `changing` without ever
  // taking a second one would be an answer about nothing.
  for (;;) {
    await sleep(settleMs);
    const now = outputFingerprint(dir);
    if (now.files === seen.files && now.bytes === seen.bytes) {
      return "settled";
    }
    if (Date.now() >= deadline) {
      return "changing";
    }
    seen = now;
  }
}

/**
 * Scan one result folder for the facts the in-trace features need. Pure walk of
 * the tree: no app-name matching, no run grouping. The first `run_config.json`
 * found supplies the config; every non-empty `metrics/*.csv`, `asm/*.asm`, `*.txt`
 * and trace file is collected.
 */
export function scanRun(rootDir: string): RunModel {
  const reports: string[] = [];
  const traces: string[] = [];
  const metricsCsv: string[] = [];
  const asm: string[] = [];
  let configPath: string | undefined;
  const configPaths: string[] = [];

  scanDir(rootDir, (full, parentName) => {
    const base = path.basename(full);
    if (base === "run_config.json") {
      if (configPath === undefined) {
        configPath = full;
      }
      configPaths.push(full);
    } else if (base.endsWith(".txt") && !isEmptyFile(full)) {
      reports.push(full);
    } else if (parentName === "metrics" && base.endsWith(".csv") && !isKernelInfoFile(full) && !isEmptyFile(full)) {
      // `kernelinfo_<N>.csv` is the metrics file's name table, read through it (`kernelInfoCsv.ts`),
      // never a metrics file of its own.
      metricsCsv.push(full);
    } else if (parentName === "asm" && base.endsWith(".asm") && !isEmptyFile(full)) {
      asm.push(full);
    } else if (isTraceFileName(base) && !isEmptyFile(full)) {
      traces.push(full);
    }
  });

  const config = configPath ? parseRunConfig(configPath) : undefined;
  const hosts = new Set<string>();
  const hostsByRank: Record<string, string> = {};
  for (const p of configPaths) {
    const host = p === configPath ? config?.host : parseRunConfig(p)?.host;
    if (host) {
      hosts.add(host);
      const rank = rankOfPath(rootDir, p) ?? "";
      if (hostsByRank[rank] === undefined) {
        hostsByRank[rank] = host;
      }
    }
  }
  const label = path.basename(rootDir);
  return {
    rootDir,
    id: rootDir,
    label,
    displayName: readRunName(rootDir),
    config,
    profilerArgs: config?.profilerArgs,
    appArgs: config?.appArgs,
    host: config?.host,
    device: config?.device,
    files: {
      config: configPath,
      reports: reports.sort(),
      traces: traces.sort(),
      metricsCsv: sortMetricsCsv(metricsCsv),
      asm: asm.sort()
    },
    multipleRuns: hasMultipleRuns(rootDir),
    hosts: [...hosts],
    hostsByRank
  };
}

/**
 * The tool's control folder, `[rank_N.]vtune-lite.<pid>[.<host>]` (holds run_config.json). The host suffix is in every 2.4.1 capture seen so far
 * (`rank_0.vtune-lite.6621.gpunode01`), and is sanitized by vtune-lite to
 * `[A-Za-z0-9._-]`, dots included, so it may be a dotted FQDN. The tool's own name is fixed, so
 * the pid is unambiguous here even with a dotted host.
 */
const CONTROL_RE = /^(?:rank_(\d+)\.)?vtune-lite\.\d+(?:\.[A-Za-z0-9._-]+)?$/;

/**
 * The pid in a per-process folder name, `[rank_N.]<name>.<pid>[.<host>]`, or undefined when the
 * name carries none.
 *
 * Both ends may hold dots: the app name (`python3.11`) and the host (an FQDN), so no single
 * pattern can split every name. The run's known hosts (`RunModel.hosts`: every run_config.json's
 * `Host`, sanitized the way vtune-lite sanitizes it for the folder) are tried first, longest
 * first so `node1.lab` wins over `lab`; one of them settles every folder of a capture whose
 * configs are all present, a multi-node MPI job included. A name ending in none falls back to the
 * LAST all-digit dot segment: `ze_gemm.6622`, `ze_gemm.6622.host` and `python3.11.4242.node-b`
 * all read right. Only a host with an all-digit label (an IP) can fool it, which no name-only
 * rule can tell from a pid (the leftmost match read the dotted app as pid 11).
 */
export function processFolderPid(folderName: string, hosts?: string | string[]): string | undefined {
  let name = folderName;
  const known = (typeof hosts === "string" ? [hosts] : hosts ?? [])
    .map((h) => "." + h.replace(/[^A-Za-z0-9._-]/g, "_"))
    .sort((a, b) => b.length - a.length);
  const suffix = known.find((s) => name.endsWith(s));
  if (suffix) {
    name = name.slice(0, -suffix.length);
  }
  // Index 0 is the program (or rank_N), never the pid, even when it is all digits.
  const parts = name.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    if (/^\d+$/.test(parts[i])) {
      return parts[i];
    }
  }
  return undefined;
}

/**
 * True when `rootDir` holds more than one vtune-lite control folder on the same rank
 * (unranked control folders share the "" bucket). That is several independent runs
 * dumped into one result directory, which the in-trace features cannot yet
 * attribute correctly.
 */
function hasMultipleRuns(rootDir: string): boolean {
  const perRank = new Map<string, number>();
  for (const entry of safeReaddir(rootDir)) {
    const m = entry.isDirectory() ? CONTROL_RE.exec(entry.name) : null;
    if (!m || !fs.existsSync(path.join(rootDir, entry.name, "run_config.json"))) {
      continue;
    }
    const rank = m[1] ?? "";
    const count = (perRank.get(rank) ?? 0) + 1;
    if (count > 1) {
      return true;
    }
    perRank.set(rank, count);
  }
  return false;
}

/**
 * Sort metric CSVs numerically by their `metrics_<N>.csv` suffix (the device
 * index) rather than lexicographically, so `metrics_2.csv` sorts before
 * `metrics_10.csv`. Falls back to a plain string compare for other names.
 */
export function sortMetricsCsv(paths: string[]): string[] {
  return [...paths].sort((a, b) => {
    const na = metricsCsvIndex(a);
    const nb = metricsCsvIndex(b);
    if (na !== undefined && nb !== undefined) {
      return na - nb;
    }
    return a.localeCompare(b);
  });
}

/** The device index `N` from a `metrics_<N>.csv` path, else undefined. */
export function metricsCsvIndex(p: string): number | undefined {
  const m = /metrics_(\d+)\.csv$/.exec(path.basename(p));
  return m ? parseInt(m[1], 10) : undefined;
}

/**
 * True when `child` is `root` or sits under it: what decides which opened run owns a clicked trace
 * (`resultsTree.findRunByTrace`).
 *
 * Case-insensitive on Windows, the two sides disagreeing on the drive letter:
 * `vscode.Uri.file("C:\\x").fsPath` returns `c:\x`, while a run opened by a finished launch carries
 * the `C:\` from `path.join(os.tmpdir(), …)`. A plain `startsWith` failed on exactly that path.
 * `path.relative` already folds case there, so {@link rankOfPath} needs no such care.
 */
export function isWithinDir(
  root: string,
  child: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const win = platform === "win32";
  // Windows accepts either separator, so both sides are folded to one before comparing.
  const fold = (p: string): string => (win ? p.toLowerCase().replace(/\//g, "\\") : p);
  const sep = win ? "\\" : "/";
  const r = fold(root);
  const c = fold(child);
  // A drive or filesystem root already ends in the separator; appending a second one would
  // match nothing.
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * The rank of the folder directly under `rootDir` that holds `p`, from its
 * `rank_N.` prefix, or undefined when there is none (a single-rank or unranked
 * capture, or `p` outside the run).
 */
export function rankOfPath(rootDir: string, p: string): string | undefined {
  const rel = path.relative(rootDir, p);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  const m = /^rank_(\d+)\./.exec(rel.split(path.sep)[0]);
  return m ? m[1] : undefined;
}

/**
 * A rank-scoped view of `run` for a click on `pathInRun` (a trace or metrics CSV).
 * A distributed capture puts one rank per `rank_N.` folder, all under one opened
 * run; the metrics drilldown and stall report would otherwise mix every rank's
 * CSVs. This narrows `files.metricsCsv`/`reports` to the clicked path's rank and
 * gives the view a rank-specific `id`, so those features answer for that rank (and
 * open a distinct panel per rank). Returns `run` unchanged for a single-rank or
 * unranked capture.
 */
export function scopeRunToRank(run: RunModel, pathInRun: string): RunModel {
  const rank = rankOfPath(run.rootDir, pathInRun);
  return rank === undefined ? run : scopeToRank(run, rank);
}

/**
 * {@link scopeRunToRank} by a run id instead of a path: a rank-scoped view's id is
 * `<rootDir>#rank_N`, which a `command:` link (the stall report's source links) carries in
 * place of the view itself. Returns `run` unchanged for an id with no rank suffix.
 */
export function scopeRunToRankId(run: RunModel, id: string): RunModel {
  const m = /#rank_(\d+)$/.exec(id);
  return m ? scopeToRank(run, m[1]) : run;
}

function scopeToRank(run: RunModel, rank: string): RunModel {
  const sameRank = (f: string): boolean => rankOfPath(run.rootDir, f) === rank;
  return {
    ...run,
    id: `${run.rootDir}#rank_${rank}`,
    files: {
      ...run.files,
      metricsCsv: run.files.metricsCsv.filter(sameRank),
      reports: run.files.reports.filter(sameRank),
      asm: run.files.asm.filter(sameRank)
    }
  };
}

/**
 * Where a run's merged trace lives (or would live): a
 * `vtune-lite-merged/chrome_trace.<ext>` folder inside `rootDir`. One run per
 * folder, so it is not keyed by a run id; deterministic (not timestamped) so
 * re-merging reuses the same file. The sole source of truth for this convention;
 * `mergeTraces.ts` writes it.
 *
 * The traces decide the extension: `mergeTraceCore.ts` routes by it, so naming a
 * protobuf merge `.json` would mislabel it and send the merge down the wrong path.
 */
export function mergedTracePath(rootDir: string, traces: string[] = []): string {
  return path.join(rootDir, MERGED_DIR_NAME, `chrome_trace${mergeTraceExt(traces)}`);
}
