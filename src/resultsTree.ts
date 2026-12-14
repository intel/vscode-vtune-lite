/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import {
  CONSOLE_LOG_NAME,
  RunModel,
  isWithinDir,
  metricsCsvIndex,
  processFolderPid,
  rankOfPath,
  scanRun,
  scopeRunToRank,
  sortMetricsCsv
} from "./runDiscovery";
import { NAMES_FILE } from "./experimentNames";
import { hasMixedTraceFormats, isTraceFileName } from "./traceFormat";
import { readMetricsCsvKind } from "./metricsCsv";
import { KernelTiming, formatTimingValue, parseDeviceTiming } from "./deviceTiming";
import { kernelTimingIndex } from "./kernelSignature";
import { isKernelInfoFile, kernelsOfDevice, readKernelInfoSync } from "./kernelInfoCsv";
import { parseStallCsv, rowTotal, shortKernelName, StallKernelId, kernelIdentity, sameKernel } from "./stallCsv";
import { isSharedHost } from "./kernelAsm";

type NodeKind = "run" | "dir" | "file" | "stall" | "kernel";

/**
 * A node in the results tree, which mirrors an opened folder's contents on disk.
 * `run` is the opened-folder root and `dir`/`file` are its real entries; `stall` and
 * `kernel` are the one exception, an analysis the capture supports rather than a file
 * (see {@link ResultsTreeProvider.stallGroupNode}).
 */
export class ResultNode extends vscode.TreeItem {
  /**
   * Owning node. `TreeView.reveal` walks it and needs the same instances back.
   */
  parent?: ResultNode;

  constructor(
    public readonly kind: NodeKind,
    /** Absolute path this node stands for. */
    public readonly fsPath: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    /** The opened run this node lives under (for the folder-line actions). */
    public readonly run: RunModel,
    /** For a `kernel` node: the kernel this node opens, by pid and kernel id. */
    public readonly kernel?: StallKernelId
  ) {
    // Label is the base name; only file nodes get a resourceUri (for its themed,
    // per-extension icon). A folder resourceUri would suppress the folder codicon.
    super(path.basename(fsPath), collapsibleState);
  }
}

/**
 * What one kernel's node says about itself, gathered over every CSV of its `metrics/` folder
 * that sampled it. Offsets rather than a row count: two devices' CSVs hold the same instruction
 * twice, and the node stands for the kernel, not for one device's sample of it.
 */
interface KernelSummary {
  id: StallKernelId; // device, pid and kernel id
  kernel: string; // kernel name
  /** Distinct sampled instructions, by offset. */
  offsets: Set<string>;
  stalls: number;
  /** The CSVs it appears in. One device writes one CSV, so this is the one unless a rank's folders repeat an index. */
  csvs: string[];
}

/**
 * TreeDataProvider for `vtuneLite.results`. The tree is a verbatim filesystem
 * mirror of each opened folder, read lazily on expand. The in-trace features
 * (metrics drilldown, stall report, replay) resolve their data through
 * {@link findRunByTrace}, which scans the opened folder rather than matching names.
 */
export class ResultsTreeProvider implements vscode.TreeDataProvider<ResultNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<ResultNode | undefined>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private readonly onDidRereadEmitter = new vscode.EventEmitter<void>();
  /**
   * Fires when the captures on disk have been re-scanned, so anything holding
   * parsed data from them (an open stall report) can drop it: a re-capture into
   * the same folder rewrites the files under whatever is already showing them.
   */
  readonly onDidReread = this.onDidRereadEmitter.event;

  /** Opened runs, keyed by rootDir (also the run id). */
  private readonly results = new Map<string, RunModel>();
  /** Cached root nodes, one per run. */
  private readonly roots = new Map<string, ResultNode>();
  /**
   * Every built node, keyed by fsPath. `TreeView.reveal` matches by object
   * IDENTITY, so a given path must always yield the SAME node instance; rebuilding
   * per `getChildren` would make reveal silently fail. Cleared on re-scan.
   */
  private readonly nodeCache = new Map<string, ResultNode>();
  /**
   * `EU Stall` group nodes with the CSVs each lists, keyed like {@link nodeCache} but kept
   * apart from it: the group stands for the same path as its `metrics/` directory, so one cache
   * would alias the two. The CSVs are kept so expanding the group does not sniff them again.
   */
  private readonly stallGroups = new Map<string, { node: ResultNode; csvs: string[] }>();
  /** Kernel nodes per `metrics/` directory, filled the first time its group is expanded. */
  private readonly kernelCache = new Map<string, ResultNode[]>();
  private rootsBuilt = false;

  /**
   * Add a run without discarding the ones already shown, so several captures can be
   * compared. Returns 1 when the folder has content the tree shows, else 0 — so a
   * caller can warn when a launch wrote nothing the tree can display. (One opened
   * folder is one run, so this is a 0/1 flag, not a count.)
   */
  add(dir: string): number {
    this.results.set(dir, scanRun(dir));
    this.invalidateNodes();
    this.onDidChangeTreeDataEmitter.fire(undefined);
    return hasShownContent(dir) ? 1 : 0;
  }

  /**
   * Whether any run is shown. Drives `vtuneLite.hasResults`, which is what makes the
   * Results view and the welcome view trade places (see `welcomeView.ts`).
   */
  hasRuns(): boolean {
    return this.results.size > 0;
  }

  /** The opened runs, in the order they were opened. */
  runs(): RunModel[] {
    return [...this.results.values()];
  }

  /**
   * Every kernel node under every opened stall capture's "EU Stall" group, each carrying the
   * command that opens its report. Walks the tree the way expanding it would, so the kernels and
   * their report arguments are exactly the ones the Results view shows.
   */
  stallKernels(): ResultNode[] {
    const found: ResultNode[] = [];
    const walk = (nodes: ResultNode[]): void => {
      for (const node of nodes) {
        // Before descending: expanding a stall group reads and parses its CSVs, which a folder
        // holding several captures could not offer anyway (see multipleRuns).
        if (node.run.multipleRuns) {
          continue;
        }
        if (node.kind === "kernel") {
          found.push(node);
        } else if (node.kind !== "file") {
          walk(this.getChildren(node));
        }
      }
    };
    walk(this.getChildren());
    return found;
  }

  /** Drop an experiment (by its root dir) from the tree. Nothing on disk is touched. */
  remove(rootDir: string): boolean {
    const removed = this.results.delete(rootDir);
    if (removed) {
      this.invalidateNodes();
      this.onDidChangeTreeDataEmitter.fire(undefined);
    }
    return removed;
  }

  /** Re-scan every run currently shown. */
  refresh(): void {
    for (const dir of [...this.results.keys()]) {
      this.results.set(dir, scanRun(dir));
    }
    this.invalidateNodes();
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  /** The run that contains `fsPath`, longest root first (nested folders). */
  findRunByTrace(fsPath: string): RunModel | undefined {
    let best: RunModel | undefined;
    for (const [rootDir, exp] of this.results) {
      if (isWithinDir(rootDir, fsPath) && (!best || rootDir.length > best.rootDir.length)) {
        best = exp;
      }
    }
    return best;
  }

  /** The opened run with this id (id == rootDir), if shown. A rank-scoped id
   *  (`<rootDir>#rank_N`, see `scopeRunToRank`) resolves to its folder run. */
  findRunById(id: string | undefined): RunModel | undefined {
    return id ? this.results.get(id.replace(/#rank_\d+$/, "")) : undefined;
  }

  /** Drop the built nodes so the next getChildren rebuilds them from fresh data. */
  private invalidateNodes(): void {
    this.nodeCache.clear();
    this.stallGroups.clear();
    this.kernelCache.clear();
    this.roots.clear();
    this.rootsBuilt = false;
    this.onDidRereadEmitter.fire();
  }

  /**
   * The node for one kernel of one run, if that CSV's kernels have been listed. Used to
   * follow the active stall-report tab; undefined when the CSV was never expanded, since
   * building the node would mean parsing it.
   */
  findKernelNode(runId: string, kernel: StallKernelId): ResultNode | undefined {
    for (const nodes of this.kernelCache.values()) {
      for (const node of nodes) {
        if (node.kernel && sameKernel(node.kernel, kernel) && node.run?.id === runId) {
          return node;
        }
      }
    }
    return undefined;
  }

  private ensureRoots(): void {
    if (this.rootsBuilt) {
      return;
    }
    this.roots.clear();
    for (const [rootDir, exp] of this.results) {
      this.roots.set(rootDir, this.nodeFor(rootDir, "run", exp, undefined));
    }
    this.rootsBuilt = true;
  }

  getTreeItem(element: ResultNode): vscode.TreeItem {
    return element;
  }

  /** Owning node, for `TreeView.reveal`. See {@link ResultNode.parent}. */
  getParent(element: ResultNode): ResultNode | undefined {
    return element.parent;
  }

  getChildren(element?: ResultNode): ResultNode[] {
    if (!element) {
      this.ensureRoots();
      return [...this.roots.values()];
    }
    if (element.kind === "kernel" || element.kind === "file") {
      return [];
    }
    if (element.kind === "stall") {
      // Parsed on first expand, never during the scan.
      return this.kernelNodes(element);
    }
    // Read the directory lazily, on expand. Directories first, then files.
    // Only the files vtune-lite writes are shown (see isShownFile); a folder is
    // shown only when one of them lives somewhere inside it.
    const entries = safeReaddir(element.fsPath)
      .filter((e) => {
        const full = path.join(element.fsPath, e.name);
        if (e.isFile()) {
          return isShownFile(full);
        }
        return e.isDirectory() && hasShownContent(full);
      })
      .sort(compareEntries);
    const children = entries.map((e) =>
      this.nodeFor(
        path.join(element.fsPath, e.name),
        e.isDirectory() ? "dir" : "file",
        element.run,
        element
      )
    );
    // A `metrics/` folder of a stall capture leads with its kernels: the analysis first, the
    // CSVs it came from after.
    const stallCsvs = stallCsvsIn(element.fsPath, element.run);
    return stallCsvs.length > 0
      ? [this.stallGroupNode(element, stallCsvs), ...children]
      : children;
  }

  /**
   * The node for `fsPath`, if it belongs to an opened run. Builds the whole
   * ancestor chain on demand (with intact parent links) so `reveal` can expand a
   * collapsed subtree down to it. Drives editor/trace follow-along.
   */
  findFileNode(fsPath: string): ResultNode | undefined {
    const exp = this.findRunByTrace(fsPath);
    if (!exp) {
      return undefined;
    }
    this.ensureRoots();
    let node = this.roots.get(exp.rootDir);
    // The relative path, not a string compare with `rootDir`: on Windows the two sides can
    // differ in the drive letter's case (see `isWithinDir`), and `path.relative` folds that.
    const rel = path.relative(exp.rootDir, fsPath);
    if (!node || rel === "") {
      return node;
    }
    const parts = rel.split(path.sep);
    let cur = exp.rootDir;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      const kind = i === parts.length - 1 && !isDirectory(cur) ? "file" : "dir";
      node = this.nodeFor(cur, kind, exp, node);
    }
    return node;
  }

  /**
   * Return the cached node for `fsPath` under `run`, building and caching it if new.
   * Keyed by the owning root too: a path can appear under two opened roots (one a
   * descendant of the other), where it is a different node — a `run` root in one, a
   * `dir` child in the other — and a path-only cache would alias them, breaking reveal.
   */
  private nodeFor(
    fsPath: string,
    kind: NodeKind,
    run: RunModel,
    parent: ResultNode | undefined
  ): ResultNode {
    const key = `${run.rootDir}\u0000${fsPath}`;
    const cached = this.nodeCache.get(key);
    if (cached) {
      return cached;
    }
    const node = this.makeNode(fsPath, kind, run, parent);
    this.nodeCache.set(key, node);
    return node;
  }

  private makeNode(
    fsPath: string,
    kind: NodeKind,
    run: RunModel,
    parent: ResultNode | undefined
  ): ResultNode {
    const collapsible =
      kind === "run"
        ? vscode.TreeItemCollapsibleState.Expanded
        : kind === "dir"
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None;
    const node = new ResultNode(kind, fsPath, collapsible, run);
    node.parent = parent;

    if (kind === "run") {
      this.decorateRun(node, run);
      return node;
    }
    if (kind === "file") {
      // resourceUri gives the file its themed, per-extension icon.
      node.resourceUri = vscode.Uri.file(fsPath);
      // A perf metrics CSV gets the drilldown's inline icon; a stall one is expanded into its
      // kernels instead (see stallGroupNode). The file's own header decides, not the run's
      // flags, which may come from another capture's run_config.json.
      node.contextValue = isTraceFileName(fsPath)
        ? "vtuneLite.traceFile"
        : run.files.metricsCsv.includes(fsPath) &&
            !run.multipleRuns &&
            readMetricsCsvKind(fsPath) === "perf"
          ? "vtuneLite.perfMetricsFile"
          : "vtuneLite.file";
      node.command = {
        command: "vtuneLite.openFile",
        title: "Open",
        arguments: [vscode.Uri.file(fsPath)]
      };
      return node;
    }
    node.contextValue = "vtuneLite.dir";
    node.iconPath = vscode.ThemeIcon.Folder;
    return node;
  }

  /**
   * The `EU Stall` node of one `metrics/` directory: its sampled kernels, each opening its own
   * report, and the only node in the tree not on disk. Anchored to the directory because that
   * belongs to one rank, so the report's scoping comes for free.
   */
  private stallGroupNode(dirNode: ResultNode, stallCsvs: string[]): ResultNode {
    const key = `${dirNode.run.rootDir}\u0000${dirNode.fsPath}`;
    const cached = this.stallGroups.get(key);
    if (cached) {
      return cached.node;
    }
    const node = new ResultNode(
      "stall",
      dirNode.fsPath,
      vscode.TreeItemCollapsibleState.Collapsed,
      dirNode.run
    );
    node.label = "EU Stall";
    // The folder icon, not a codicon: any other icon indents the CSV rows beside this one.
    node.iconPath = vscode.ThemeIcon.Folder;
    node.contextValue = "vtuneLite.eustall";
    node.tooltip = "Kernels this capture sampled. Open one for its EU-stall report.";
    node.parent = dirNode;
    this.stallGroups.set(key, { node, csvs: stallCsvs });
    return node;
  }

  /**
   * The kernels under an `EU Stall` node, in the order its CSVs list them. One node per
   * (device, pid, kernel id), since the report is one tab per kernel and a kernel of another
   * device is another kernel; hence distinct offsets rather than a row count. Timing rides the tooltip.
   */
  private kernelNodes(group: ResultNode): ResultNode[] {
    const key = `${group.run.rootDir}\u0000${group.fsPath}`;
    const cached = this.kernelCache.get(key);
    if (cached) {
      return cached;
    }
    const perKernel = new Map<string, KernelSummary>();
    // Every kernel of each process, sampled or not (a kernel-info-only block has no node but can
    // still strip to the same name as one that has): the timing join's ambiguity check.
    const kernelsByPid = new Map<number, Set<string>>();
    // The kernel ids of each (pid, name), from every block too: an unsampled kernel of the same
    // name is still in the timing row's total. An id seen on two devices is one kernel.
    const idsByName = new Map<string, Set<number>>();
    for (const csvPath of this.stallGroups.get(key)?.csvs ?? []) {
      const device = metricsCsvIndex(csvPath) ?? 0;
      let table;
      try {
        table = parseStallCsv(fs.readFileSync(csvPath, "utf8"), kernelsOfDevice(readKernelInfoSync(csvPath), device));
      } catch {
        continue;
      }
      for (const block of table.blocks) {
        kernelsByPid.set(block.pid, (kernelsByPid.get(block.pid) ?? new Set<string>()).add(block.kernel));
        const nameKey = `${block.pid}\u0000${block.kernel}`;
        idsByName.set(nameKey, (idsByName.get(nameKey) ?? new Set<number>()).add(block.kernelId));
      }
      for (const row of table.rows) {
        // The device is part of the identity: another device's kernel of the same pid and
        // kernel id is another kernel, with its own listing.
        const key = `${device}.${row.pid}.${row.kernelId}`;
        const entry = perKernel.get(key) ?? {
          id: { device, pid: row.pid, kernelId: row.kernelId }, // a new summary when the key is not there yet
          kernel: row.kernel,
          offsets: new Set<string>(),
          stalls: 0,
          csvs: []
        };
        entry.offsets.add(row.offset);
        entry.stalls += rowTotal(row, table.types);
        if (!entry.csvs.includes(csvPath)) {
          entry.csvs.push(csvPath);
        }
        perKernel.set(key, entry);
      }
    }
    // The rank this folder belongs to, not the whole run: its `device_timing.txt` is the one
    // these kernels ran under, and the id is the one an activated report fires (see
    // `findKernelNode`), which a distributed capture scopes per rank.
    const run = scopeRunToRank(group.run, group.fsPath);
    const timing = deviceTimingFor(run);
    // One join index per process, built on first use, so expanding the node stays linear.
    const indexes = new Map<number, (kernel: string) => KernelTiming | undefined>();
    const timingOf = (pid: number): ((kernel: string) => KernelTiming | undefined) => {
      let index = indexes.get(pid);
      if (!index) {
        index = kernelTimingIndex(timing.get(String(pid)) ?? [], kernelsByPid.get(pid) ?? []);
        indexes.set(pid, index);
      }
      return index;
    };
    const summaries = [...perKernel.values()];
    // Grouped by name once, not searched per node: a Triton capture can hold many kernels.
    const byName = new Map<string, KernelSummary[]>();
    for (const summary of summaries) {
      const namesakes = byName.get(summary.kernel);
      if (namesakes) {
        namesakes.push(summary);
      } else {
        byName.set(summary.kernel, [summary]);
      }
    }
    const nodes = summaries.map((summary) => {
      // Two kernels of one name are two nodes, and their ids tell them apart.
      const sameName = byName.get(summary.kernel) ?? [summary];
      // The timing row adds up every kernel of this name in the process, so it is this
      // kernel's only when no other kernel of its process, sampled or not, has the name.
      const alone = (idsByName.get(`${summary.id.pid}\u0000${summary.kernel}`)?.size ?? 1) === 1;
      const row = alone ? timingOf(summary.id.pid)(summary.kernel) : undefined;
      return this.makeKernelNode(summary, sameName.map((s) => s.id), row, run);
    });
    // Built here, not by a parent's constructor, so the reveal() walk-up link is set explicitly.
    for (const node of nodes) {
      node.parent = group;
    }
    this.kernelCache.set(key, nodes);
    return nodes;
  }

  private makeKernelNode(
    summary: KernelSummary,
    sameName: StallKernelId[],
    timing: KernelTiming | undefined,
    run: RunModel
  ): ResultNode {
    const { id, kernel } = summary;
    // The mangled name is unusable as a label, so the label is the short form and the
    // tooltip carries the full name with every timing field.
    const csvPath = summary.csvs[0];
    // `fsPath` is the CSV it was listed from: a kernel is not a file, but the node needs a path
    // and that is the one it belongs to.
    const node = new ResultNode("kernel", csvPath, vscode.TreeItemCollapsibleState.None, run, id);
    // The pseudo-kernel IGC puts non-inlined functions in is not one the reader wrote: it is
    // labelled by what it holds, and its samples are those of every kernel calling into it.
    const shared = isSharedHost(kernel);
    node.label = shared ? "Shared functions" : shortKernelName(kernel);
    node.iconPath = new vscode.ThemeIcon(shared ? "symbol-namespace" : "symbol-method");
    node.contextValue = "vtuneLite.kernel";
    const instructions = summary.offsets.size;
    // The ids lead the description only where the name does not tell this node from a sibling,
    // which for the shared functions is always: every module of a process has its own. The
    // pid that `kernelIdentity` adds when several processes share an id is kept.
    const identity = kernelIdentity(id, sameName) || (shared ? `kernel id ${id.kernelId}` : "");
    node.description = `${identity ? `${identity} · ` : ""}${plural(instructions, "instr")}`;

    const lines = shared ? [kernel, SHARED_HOST_TOOLTIP, ""] : [kernel, ""]; // tooltip string
    for (const column of timing?.columns ?? []) {
      lines.push(`${column.label}: ${formatTimingValue(column.value)}`);
    }
    if (timing) {
      lines.push("");
    }
    lines.push(
      `${plural(instructions, "sampled instruction")}`,
      `${plural(summary.stalls, "stall event")}`,
      `device ${id.device}, pid ${id.pid}, kernel id ${id.kernelId}`
    );
    if (sameName.length > 1) {
      // Two distinct kernels of one name: each has its own node and its own report.
      lines.push(`${sameName.length} kernels share this name`);
    }
    node.tooltip = lines.join("\n");
    node.command = {
      command: "vtuneLite.stallAnalysis",
      title: "Open Stall Analysis",
      // Pass a CSV so the command can scope the report to this rank (a multi-rank run has one
      // metrics/ folder per rank). Any of this folder's will do: they share its rank.
      arguments: [{ runId: run.id, device: id.device, pid: id.pid, kernelId: id.kernelId, csv: csvPath }]
    };
    return node;
  }

  /** The opened-folder root: its label, emphasis, tooltip, and folder-line actions. */
  private decorateRun(node: ResultNode, exp: RunModel): void {
    node.label = exp.displayName ?? exp.label;
    // The run carries the tree's only emphasis; a label cannot be bolded,
    // so it rides the icon.
    node.iconPath = new vscode.ThemeIcon("pulse", new vscode.ThemeColor("textLink.foreground"));
    // ".replayable" when a run_config.json with an app is present; ".mergeable"
    // with two or more traces of one format. Suffixes compose unanchored, so
    // package.json's regexes match them in any order.
    const replayable = Boolean(exp.config?.app);
    const mergeable = exp.files.traces.length >= 2 && !hasMixedTraceFormats(exp.files.traces);
    node.contextValue =
      "vtuneLite.run" + (replayable ? ".replayable" : "") + (mergeable ? ".mergeable" : "");

    const lines = [`Run: ${exp.rootDir}`];
    if (exp.displayName) {
      lines.push(`Folder: ${exp.label}`);
    }
    if (exp.config?.app) {
      lines.push(`Program: ${exp.config.app}`);
    }
    if (exp.host) {
      lines.push(`Host: ${exp.host}`);
    }
    if (exp.config?.version) {
      lines.push(`VTune Lite profiler ${exp.config.version}`);
    }
    node.tooltip = lines.join("\n");
  }
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True when `file` is 0 bytes or cannot be stat'd. */
function isEmptyFile(file: string): boolean {
  try {
    return fs.statSync(file).size === 0;
  } catch {
    return true;
  }
}

/**
 * Whether the tree shows `file` at all. Restricted to what vtune-lite writes, the
 * same set the old grouped tree surfaced: run_config.json, `*.txt` reports, trace
 * files, `metrics/*.csv` (not `kernelinfo_<N>.csv`, which is read through its metrics file), and the console log. Anything else (disassembly, binaries,
 * stray files), the extension's own names file, and empty files are omitted.
 */
function isShownFile(fsPath: string): boolean {
  const base = path.basename(fsPath);
  if (base === NAMES_FILE || isEmptyFile(fsPath)) {
    return false;
  }
  if (base === "run_config.json" || base === CONSOLE_LOG_NAME) {
    return true;
  }
  if (base.endsWith(".txt") || isTraceFileName(base)) {
    return true;
  }
  return base.endsWith(".csv") && !isKernelInfoFile(fsPath) && path.basename(path.dirname(fsPath)) === "metrics";
}

/** True when `dir` holds a shown file somewhere in its subtree. */
function hasShownContent(dir: string): boolean {
  for (const entry of safeReaddir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      if (isShownFile(full)) {
        return true;
      }
    } else if (entry.isDirectory() && hasShownContent(full)) {
      return true;
    }
  }
  return false;
}

/** Directories before files, then case-insensitive by name (like the Explorer). */
function compareEntries(a: fs.Dirent, b: fs.Dirent): number {
  if (a.isDirectory() !== b.isDirectory()) {
    return a.isDirectory() ? -1 : 1;
  }
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

/**
 * The stall CSVs of one `metrics/` directory, in device order, or empty when it has none to
 * list. Called when that directory is expanded, which is where the header sniff was
 * already being paid.
 */
function stallCsvsIn(dir: string, run: RunModel): string[] {
  const inDir = run.files.metricsCsv.filter((csv) => path.dirname(csv) === dir);
  // The header alone decides: a stall report cannot render anything else, so a CSV without one
  // gets no `EU Stall` node that would expand to an empty list.
  return sortMetricsCsv(inDir).filter((csv) => readMetricsCsvKind(csv) === "stall");
}

/**
 * A run's `device_timing.txt` rows, by pid, for {@link kernelTimingIndex} to join on the name. Each process writes its own report into its app folder,
 * `[rank_N.]<app>.<pid>[.<host>]` (e.g. `ze_gemm.17502`, `rank_0.ze_gemm.6621.gpunode01`),
 * which is where the pid comes from (`processFolderPid`). Empty when the run has no such
 * report — vtune-lite writes it only for a capture that asked for `-d`, so timing decorates the
 * tree rather than being required by it.
 */
function deviceTimingFor(run: RunModel): Map<string, KernelTiming[]> {
  const byPid = new Map<string, KernelTiming[]>();
  for (const report of run.files.reports.filter((f) => path.basename(f) === "device_timing.txt")) {
    // The report's own rank's host first: another rank's host can be a suffix of it.
    const rankHost = run.hostsByRank?.[rankOfPath(run.rootDir, report) ?? ""];
    const pid = processFolderPid(path.basename(path.dirname(report)), rankHost ?? run.hosts ?? run.host);
    if (pid === undefined) {
      continue; // not in a process's folder: no way to tell whose kernels it times
    }
    try {
      // In file order: the first row of a name wins, as vtune-lite prints one per name.
      byPid.set(pid, [...(byPid.get(pid) ?? []), ...parseDeviceTiming(fs.readFileSync(report, "utf8"))]);
    } catch {
      // Timing is decoration; an unreadable report just leaves it off.
    }
  }
  return byPid;
}

/** What the "Shared functions" node is, since its name says nothing to the reader. */
const SHARED_HOST_TOOLTIP =
  "Functions the compiler did not inline, shared by the kernels that call them. A sample in " +
  "one is reported here, not under the kernel that called it.";

function plural(n: number, noun: string): string {
  return `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
}
