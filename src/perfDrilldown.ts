/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The data the perf metrics drilldown renders, built from a parsed `metrics_<N>.csv`
 * ({@link perfMetricsCsv}) for one kernel instance and, optionally, a second one to
 * compare against. Plain JSON, no `vscode` dependency: `perfDrilldownPanel.ts` posts it
 * to the webview as-is, so a richer renderer (the Bokeh-style dashboard upstream is
 * building) can replace `media/perfDrilldown/` without touching how the data is read. A
 * missing value is `NaN` here and arrives in the webview as `null`, since `postMessage`
 * serialises to JSON: the renderer tests with `Number.isFinite`, which rejects both.
 *
 * The choices follow that dashboard (PTI SDK PR 1125, `perfdashboard.py`): every `[unit]`
 * column is a counter, listed unit-sorted; the X axis is the sample clock relative to the
 * instance's first sample when `QueryBeginTime[ns]` is present, else `ReportId`, else the
 * sample number; a single-sample (query) instance draws bars; and the counters are grouped
 * into charts by what they measure ({@link groupCounters}), the same grouping upstream's
 * `analyzeperfmetrics.py` (branch `perf`) documents as "Automatic Metric Grouping".
 */

import {
  Counter,
  PerfCsv,
  PerfDevice,
  PerfInstance,
  columnIndex,
  counterColumns,
  findInstance
} from "./perfMetricsCsv";
import { bareKernelName } from "./stallCsv";

export type XAxisKind = "time" | "reportId" | "subDevice" | "sample";

export interface XAxis {
  kind: XAxisKind;
  /** Axis label, e.g. "Time (ns)". */
  label: string;
}

/** One counter's samples for one instance. */
export interface CounterSeries {
  /** Full column name, with its `[unit]`. */
  name: string;
  unit: string;
  /** Parallel to the instance's `x`. */
  values: number[];
  /** `[bytes]` counters only, when the CSV has `GpuTime[ns]`: bytes / GpuTime, in GB/s. */
  throughputGbps?: number[];
}

/** One kernel instance's contribution to the chart. */
export interface InstanceSeries {
  kernel: string;
  globalInstanceId: number;
  device: number;
  /** Samples the instance has in the CSV; more than `x.length` when the series were thinned. */
  samples: number;
  /**
   * X value per point, per {@link XAxis.kind}: one per sample, or, past {@link MAX_POINTS}
   * samples, each bucket's first and last sample (see {@link downsample}).
   */
  x: number[];
  /** In {@link PerfDrilldownModel.counters} order. */
  series: CounterSeries[];
}

/** A handful of related counters sharing one unit, and so one chart and one Y axis. */
export interface CounterGroup {
  /** The chart's label: its category and unit, e.g. "XVE Utilizations (%)". */
  title: string;
  unit: string;
  /** Counter names, in {@link PerfDrilldownModel.counters} order. */
  counters: string[];
}

export interface PerfDrilldownModel {
  xAxis: XAxis;
  /** Counters available in the picker, unit-sorted; every series below follows this order. */
  counters: { name: string; unit: string }[];
  /** The counters clustered into charts (see {@link groupCounters}). */
  groups: CounterGroup[];
  /** True when the instance is a single sample per sub-device: bars, not lines. */
  bars: boolean;
  primary: InstanceSeries;
  compare?: InstanceSeries;
  /** The instances the pickers offer, in file order: every one, up to {@link MAX_CANDIDATES}. */
  candidates: Candidate[];
  /** Instances in the CSV; more than `candidates.length` when the list was cut. */
  candidateTotal: number;
}

export interface Candidate {
  globalInstanceId: number;
  kernel: string;
  device: number;
  samples: number;
}

export interface BuildOptions {
  /** The instance to chart, as the Perfetto link's `<instance>` names it. */
  instance: number;
  /** A second instance to compare with, charted beside the primary (or over it, dashed). */
  compare?: number;
}

/**
 * Build the model, or return why it cannot be built. A compare instance that is missing
 * or identical to the primary is dropped silently rather than refused: the primary is
 * what the click asked for.
 */
export function buildPerfDrilldownModel(csv: PerfCsv, options: BuildOptions): PerfDrilldownModel | { error: string } {
  const primary = findInstance(csv, options.instance);
  if (!primary) {
    return { error: `No metric data for kernel instance ${options.instance} in this CSV.` };
  }
  if (primary.instance.pending) {
    // A programming error, not a capture's: the caller reads the rows (loadInstanceRows) first.
    return { error: `The samples of kernel instance ${options.instance} have not been read.` };
  }
  const counters = counterColumns(primary.device.columns).filter((c) => isPlottedCounter(c.name));
  if (counters.length === 0) {
    return { error: "The CSV has no hardware metric columns (none named in capitals with a [unit])." };
  }
  const xAxis = xAxisFor(primary.device.columns, primary.instance);
  const model: PerfDrilldownModel = {
    xAxis,
    counters: counters.map((c) => ({ name: c.name, unit: c.unit })),
    groups: groupCounters(counters),
    bars: isBars(primary.instance),
    primary: seriesFor(primary.device, primary.instance, counters, xAxis),
    ...pickerCandidates(csv, primary.instance, options.compare)
  };
  if (options.compare !== undefined && options.compare !== options.instance) {
    const other = findInstance(csv, options.compare);
    // Counters are addressed by name, so an instance from a device with a different
    // header still overlays where the names agree.
    if (other && !other.instance.pending) {
      model.compare = seriesFor(other.device, other.instance, counters, xAxis);
    }
  }
  return model;
}

/**
 * Most instances the pickers list. The model is posted whole on every pick and each entry is
 * an option element twice over, so a long capture's every instance (135 thousand in the
 * 837 MB capture of a vLLM serve, 40 MB of JSON) would stall the webview on every change.
 */
export const MAX_CANDIDATES = 1000;

/**
 * What the pickers offer: every instance when there are few enough; else the primary's
 * kernel's instances (undecorated name, so another launch shape of it too) nearest the primary
 * in file order, the compare instance always among them, so the comparison a long capture is
 * opened for, one call of a kernel against another, stays one pick away.
 */
export function pickerCandidates(
  csv: PerfCsv,
  primary: PerfInstance,
  compare: number | undefined
): { candidates: Candidate[]; candidateTotal: number } {
  const all = csv.devices
    .flatMap((d) => d.instances.map((i) => ({ instance: i, device: d.device })))
    .map(({ instance: i, device }, order) => ({
      instance: i,
      order,
      entry: { globalInstanceId: i.globalInstanceId, kernel: i.kernel, device, samples: i.samples }
    }));
  if (all.length <= MAX_CANDIDATES) {
    return { candidates: all.map((a) => a.entry), candidateTotal: all.length };
  }
  const wanted = bareKernelName(primary.kernel);
  const same = all.filter((a) => a.instance === primary || bareKernelName(a.instance.kernel) === wanted);
  const at = same.findIndex((a) => a.instance === primary);
  // A window of the list centred on the primary, slid back inside the list at either end.
  const from = Math.max(0, Math.min(at - Math.floor(MAX_CANDIDATES / 2), same.length - MAX_CANDIDATES));
  const kept = same.slice(from, from + MAX_CANDIDATES);
  if (compare !== undefined && !kept.some((a) => a.entry.globalInstanceId === compare)) {
    const extra = all.find((a) => a.entry.globalInstanceId === compare);
    if (extra) {
      kept.push(extra);
      kept.sort((a, b) => a.order - b.order);
    }
  }
  return { candidates: kept.map((a) => a.entry), candidateTotal: all.length };
}

/** Most series one chart holds before it is split further (upstream `MAX_METRICS_PER_GROUP`). */
export const MAX_SERIES_PER_CHART = 6;

/**
 * What a metric measures, from the words of its name, in chart order. The first category one
 * of whose words is a word of the name wins, so `XVE_INST_EXECUTED_ALU0_ALL_UTILIZATION[%]` is a
 * utilization while `XVE_INST_EXECUTED_ALU0_ALL[events]` measures instruction execution.
 * Transcribed from `analyzeperfmetrics.py:METRIC_CATEGORIES` (a contributor fork of the PTI
 * SDK, branch `perf`, commit 14fc843a), so the two tools chart a capture the same way. Kept in step with
 * it rather than improved here; "mhz" is unreachable for a CamelCase name (`MHz` tokenizes as
 * m, hz) and is carried for the same reason.
 */
const METRIC_CATEGORIES: [string, string[]][] = [
  ["XVE Utilizations", ["utilization", "utilizations", "utilized"]],
  ["XVE Pipe", ["pipe", "pipes"]],
  ["XVE Instructions", ["inst", "instruction", "instructions", "alu", "alu0", "alu1", "alu2", "alu3", "xmx", "fpu",
    "send", "control", "branch", "ipc"]],
  ["XVE Messages", ["message", "messages", "atomic", "atomics", "barrier", "barriers", "fence", "fences"]],
  ["XVE Compute", ["xve", "xves", "eu", "eus", "active", "stall", "stalls", "busy", "idle", "compute", "thread",
    "threads", "occupancy", "simd"]],
  ["Cache and Memory", ["memory", "cache", "l1", "l3", "llc", "slm", "sampler", "gti", "dram", "hdc", "texture",
    "byte", "bytes", "hit", "miss", "lookup", "bandwidth"]],
  ["Frequency", ["frequency", "freq", "mhz", "ghz"]],
  ["Clocks", ["clock", "clocks"]]
];
const FREQUENCY_CATEGORY = "Frequency";
const OTHER_CATEGORY = "Other Metrics";

/**
 * The words of a metric name, unit excluded, lower-cased. Both naming styles are split:
 * `XVE_INST_EXECUTED_ALU0_ALL[events]` gives xve, inst, executed, alu0, all;
 * `AvgGpuCoreFrequencyMHz[MHz]` gives avg, gpu, core, frequency, m, hz. Same regexes as
 * upstream's `MetricNameTokens`, so the categories match the same names.
 */
export function metricNameTokens(name: string): string[] {
  const bare = name.replace(/\[[^\]]*\]\s*$/, "").trim();
  const tokens: string[] = [];
  for (const word of bare.split(/[^0-9A-Za-z]+/)) {
    for (const m of word.matchAll(/[0-9A-Z]+(?![a-z])|[A-Z][a-z0-9]*|[a-z0-9]+/g)) {
      tokens.push(m[0].toLowerCase());
    }
  }
  return tokens;
}

/** The category of a metric (see {@link METRIC_CATEGORIES}), else "Other Metrics". */
export function metricCategory(name: string): string {
  const words = new Set(metricNameTokens(name));
  for (const [category, categoryWords] of METRIC_CATEGORIES) {
    if (categoryWords.some((w) => words.has(w))) {
      return category;
    }
  }
  return OTHER_CATEGORY;
}

/**
 * True for a counter that is plotted: the hardware metrics, named in capitals
 * (`XVE_STALL[%]`), and the frequency metrics (`AvgGpuCoreFrequencyMHz[MHz]`). The other
 * CamelCase columns (`GpuTime[ns]`, `GpuCoreClocks[cycles]`, `ResultUncertainty[%]`) are the
 * collector's bookkeeping. Upstream's `PlottableMetric`.
 */
export function isPlottedCounter(name: string): boolean {
  const bare = name.replace(/\[[^\]]*\]\s*$/, "").trim();
  return bare === bare.toUpperCase() || metricCategory(name) === FREQUENCY_CATEGORY;
}

/**
 * Group the counters into charts the way upstream's `GroupMetrics` does: a chart holds the
 * metrics of one category that have one unit, in category order, the units of a category in
 * file order; a category with more than {@link MAX_SERIES_PER_CHART} of a unit is split by the
 * next word of the names (`SplitMetricsByName`), so `XVE_INST_EXECUTED_ALU0_ALL` and `_ALU1_ALL`
 * stay together, and neighbouring pieces that fit one chart are merged back
 * (`MergeMetricGroups`). Every plotted counter lands in exactly one chart. The chart title is
 * upstream's Y label: the category and the unit, `XVE Utilizations (%)`.
 *
 * `counters` are taken in file order (`column`), whatever order they arrive in.
 */
export function groupCounters(counters: Counter[]): CounterGroup[] {
  const inFileOrder = counters.filter((c) => isPlottedCounter(c.name)).sort((a, b) => a.column - b.column);
  const keys: string[] = [];
  const byKey = new Map<string, Counter[]>();
  for (const c of inFileOrder) {
    const key = `${metricCategory(c.name)}\u0000${c.unit.toLowerCase()}`;
    if (!byKey.has(key)) {
      keys.push(key);
      byKey.set(key, []);
    }
    (byKey.get(key) as Counter[]).push(c);
  }
  const order = [...METRIC_CATEGORIES.map(([category]) => category), OTHER_CATEGORY];
  keys.sort((a, b) => order.indexOf(a.split("\u0000")[0]) - order.indexOf(b.split("\u0000")[0]));
  const groups: CounterGroup[] = [];
  for (const key of keys) {
    const category = key.split("\u0000")[0];
    const members = byKey.get(key) as Counter[];
    for (const piece of mergeNeighbours(splitByName(members, 0))) {
      groups.push({ title: groupLabel(category, piece[0].unit), unit: piece[0].unit, counters: piece.map((c) => c.name) });
    }
  }
  return groups;
}

/** The category with its unit, unless the unit is already a word of it. */
function groupLabel(category: string, unit: string): string {
  const words = category.toLowerCase().split(" ");
  return unit === "" || words.includes(unit.toLowerCase()) ? category : `${category} (${unit})`;
}

/**
 * Split into pieces of at most {@link MAX_SERIES_PER_CHART} by the leading `depth + 1` words
 * of the names; pieces still too big split by one more word, and a piece whose names have run
 * out of words is chunked by count.
 */
function splitByName(counters: Counter[], depth: number): Counter[][] {
  if (counters.length <= MAX_SERIES_PER_CHART) {
    return [counters];
  }
  const prefixes: string[] = [];
  const byPrefix = new Map<string, Counter[]>();
  for (const c of counters) {
    const prefix = metricNameTokens(c.name).slice(0, depth + 1).join("_");
    if (!byPrefix.has(prefix)) {
      prefixes.push(prefix);
      byPrefix.set(prefix, []);
    }
    (byPrefix.get(prefix) as Counter[]).push(c);
  }
  if (prefixes.length <= 1) {
    const longest = Math.max(...counters.map((c) => metricNameTokens(c.name).length));
    if (depth < longest) {
      return splitByName(counters, depth + 1);
    }
    const chunks: Counter[][] = [];
    for (let i = 0; i < counters.length; i += MAX_SERIES_PER_CHART) {
      chunks.push(counters.slice(i, i + MAX_SERIES_PER_CHART));
    }
    return chunks;
  }
  return prefixes.flatMap((p) => splitByName(byPrefix.get(p) as Counter[], depth + 1));
}

/** Merge neighbouring pieces that fit one chart together. */
function mergeNeighbours(pieces: Counter[][]): Counter[][] {
  const merged: Counter[][] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    if (last && last.length + piece.length <= MAX_SERIES_PER_CHART) {
      merged[merged.length - 1] = last.concat(piece);
    } else {
      merged.push(piece);
    }
  }
  return merged;
}

export function isModelError(m: PerfDrilldownModel | { error: string }): m is { error: string } {
  return "error" in m;
}

/**
 * Which X axis the instance can be drawn on. Time when the sample clock is there (time-based
 * sampling), ReportId for the split-query shape, the sub-device for a query instance, else
 * the sample number.
 */
export function xAxisFor(columns: string[], instance: PerfInstance): XAxis {
  if (columnIndex(columns, "QueryBeginTime[ns]") >= 0) {
    return { kind: "time", label: "Time (ns)" };
  }
  if (columnIndex(columns, "ReportId") >= 0) {
    return { kind: "reportId", label: "ReportId" };
  }
  if (instance.subDevices && instance.subDevices.length > 0) {
    return { kind: "subDevice", label: "Sub-device" };
  }
  return { kind: "sample", label: "Sample number" };
}

/**
 * Bars when there is nothing to draw a line through: one sample, or one sample per
 * sub-device (a query capture). The dashboard's `is_query_sampling` also detects the
 * split-query columns; those instances have several samples and draw as lines here.
 */
export function isBars(instance: PerfInstance): boolean {
  return instance.rows.length <= 1 || instance.subDevices !== undefined;
}

function seriesFor(device: PerfDevice, instance: PerfInstance, counters: Counter[], xAxis: XAxis): InstanceSeries {
  const columns = device.columns;
  const rows = instance.rows;
  const gpuTime = columnIndex(columns, "GpuTime[ns]");
  // One channel per counter, plus one per byte counter for its throughput, which is taken per
  // sample and thinned in its own right: the ratio of two thinned series would pair one
  // bucket's extreme bytes with another sample's time.
  const channels: Channel[] = [];
  const plan = counters.map((c) => {
    const column = columnIndex(columns, c.name);
    const values = channels.push({ column }) - 1;
    const throughput = c.unit.toLowerCase() === "bytes" && gpuTime >= 0 ? channels.push({ column, per: gpuTime }) - 1 : -1;
    return { c, values, throughput };
  });
  const buckets = sampleBuckets(rows.length);
  const data = buckets ? downsampleRows(rows, channels, buckets) : channels.map((ch) => rows.map((row) => channelValue(row, ch)));
  const x = xValues(columns, instance, xAxis.kind);
  return {
    kernel: instance.kernel,
    globalInstanceId: instance.globalInstanceId,
    device: device.device,
    samples: rows.length,
    x: buckets ? bucketEdges(x, buckets) : x,
    series: plan.map(({ c, values, throughput }) => {
      const out: CounterSeries = { name: c.name, unit: c.unit, values: data[values] };
      if (throughput >= 0) {
        out.throughputGbps = data[throughput];
      }
      return out;
    })
  };
}

/** One value per sample: a column of the row, or, with `per`, its throughput over that column. */
interface Channel {
  /** -1 for a counter the device's header lacks: NaN throughout. */
  column: number;
  per?: number;
}

function channelValue(row: number[], ch: Channel): number {
  if (ch.column < 0) {
    return NaN;
  }
  return ch.per === undefined ? row[ch.column] : gbps(row[ch.column], row[ch.per]);
}

/**
 * Most points one series is drawn with. Past it an instance's series are thinned: a chart is
 * a few hundred pixels wide, so more points add nothing visible and cost the webview its
 * responsiveness, and the model, posted as JSON, would grow without bound (about 540 bytes a
 * sample on an 837 MB capture, so 512 MiB, V8's string limit, at a million samples).
 */
export const MAX_POINTS = 10000;

/**
 * The `[start, end)` sample ranges a series of `samples` is thinned over, or undefined when
 * it is drawn whole. Two points come out of each bucket, so there are `MAX_POINTS / 2`, as
 * equal in size as integer division allows.
 */
export function sampleBuckets(samples: number): [number, number][] | undefined {
  if (samples <= MAX_POINTS) {
    return undefined;
  }
  const count = MAX_POINTS / 2;
  const buckets: [number, number][] = [];
  for (let b = 0; b < count; b++) {
    buckets.push([Math.floor((b * samples) / count), Math.floor(((b + 1) * samples) / count)]);
  }
  return buckets;
}

/** The X of each bucket's two points: its first sample and its last. */
export function bucketEdges(x: number[], buckets: [number, number][]): number[] {
  return buckets.flatMap(([start, end]) => [x[start], x[end - 1]]);
}

/**
 * Min/max decimation: each bucket becomes its lowest and highest value, in the order they
 * occur, so a spike or a dip one sample wide still reaches its full height, which an average
 * would flatten. Placed at the bucket's edges ({@link bucketEdges}), so every series shares
 * one X array; a bucket is under a pixel wide, so where in it the extreme fell is not visible.
 * A bucket with no number in it stays a hole (NaN), which the chart draws as a break.
 */
export function downsample(values: number[], buckets: [number, number][]): number[] {
  return downsampleRows(values.map((v) => [v]), [{ column: 0 }], buckets)[0];
}

/**
 * {@link downsample} of every channel at once, in one walk over the rows: a row is read once
 * for all its channels, where a walk per channel re-read the whole instance from memory once
 * per counter, 66 times over 700 MB on a million-sample instance.
 */
function downsampleRows(rows: number[][], channels: Channel[], buckets: [number, number][]): number[][] {
  const n = channels.length;
  const out = channels.map(() => new Array<number>(buckets.length * 2));
  const lo = new Float64Array(n);
  const hi = new Float64Array(n);
  const loAt = new Int32Array(n);
  const hiAt = new Int32Array(n);
  buckets.forEach(([start, end], b) => {
    loAt.fill(-1);
    hiAt.fill(-1);
    for (let i = start; i < end; i++) {
      const row = rows[i];
      for (let k = 0; k < n; k++) {
        const v = channelValue(row, channels[k]);
        if (!Number.isFinite(v)) {
          continue;
        }
        if (loAt[k] < 0 || v < lo[k]) {
          lo[k] = v;
          loAt[k] = i;
        }
        if (hiAt[k] < 0 || v > hi[k]) {
          hi[k] = v;
          hiAt[k] = i;
        }
      }
    }
    for (let k = 0; k < n; k++) {
      const series = out[k];
      if (loAt[k] < 0) {
        series[2 * b] = NaN;
        series[2 * b + 1] = NaN;
      } else {
        // In the order they occurred, so the line runs through them as the counter did.
        const loFirst = loAt[k] <= hiAt[k];
        series[2 * b] = loFirst ? lo[k] : hi[k];
        series[2 * b + 1] = loFirst ? hi[k] : lo[k];
      }
    }
  });
  return out;
}

/**
 * A column's values relative to the instance's first finite one, so two instances start at
 * zero and overlay, or line up under the side by side panes' linked hover, which matches X
 * values across instances. A row with no finite value falls back to its sample number, which
 * is in a different space from the relative values and may coincide with one: that only
 * happens for a collector that failed to stamp a row, and a wrong X beats a dropped sample.
 */
function relativeTo(values: number[]): number[] {
  const first = values.find((v) => Number.isFinite(v));
  return values.map((v, i) => (Number.isFinite(v) && first !== undefined ? v - first : i + 1));
}

function xValues(columns: string[], instance: PerfInstance, kind: XAxisKind): number[] {
  switch (kind) {
    case "time": {
      const col = columnIndex(columns, "QueryBeginTime[ns]");
      return relativeTo(instance.rows.map((row) => row[col]));
    }
    case "reportId": {
      // ReportId is whatever count the collector had reached, so like time it is relative.
      const col = columnIndex(columns, "ReportId");
      return relativeTo(instance.rows.map((row) => row[col]));
    }
    case "subDevice":
      return instance.rows.map((_, i) => instance.subDevices?.[i] ?? i);
    case "sample":
    default:
      return instance.rows.map((_, i) => i + 1);
  }
}

/**
 * Throughput in GB/s for a byte counter: bytes / GpuTime[ns], which is GB/s exactly. What
 * upstream's throughput charts compute (`df.iloc[:, 1:].div(df.iloc[:, 0])`), and the
 * metric-view recipes' `-b` before them. NaN where either side is missing or GpuTime is zero.
 */
export function throughputGbps(bytes: number[], gpuTimeNs: number[] | undefined): number[] {
  return bytes.map((b, i) => gbps(b, gpuTimeNs?.[i]));
}

/** One sample's {@link throughputGbps}. */
function gbps(bytes: number, gpuTimeNs: number | undefined): number {
  return gpuTimeNs !== undefined && gpuTimeNs > 0 && Number.isFinite(bytes) ? bytes / gpuTimeNs : NaN;
}
