/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Reader for the `metrics_<N>.csv` a perf capture writes (`-k`/`--metric-sampling` or
 * `-q`/`--metric-query`), and the counter discovery the drilldown builds its picker from.
 * No `vscode` dependency, so this is unit-testable with plain Node: the same contract as
 * `stallCsv.ts`, which reads the third CSV kind (`--stall-sampling`).
 *
 * Two shapes are read, both transcribed from real captures:
 *
 * Block format (vtune-lite 2.4, `ze_metrics.h`), one self-contained block per kernel instance:
 *
 *     Kernel, GlobalInstanceId                       <- label naming the identity columns
 *     "zeCommandListAppendMemoryCopy(M2D)[4194304]", 1
 *     GpuTime[ns], GpuCoreClocks[cycles], ..., QueryBeginTime[ns], CoreFrequencyMHz[MHz], ReportReason, ...
 *     26666, 31998, ..., 1415313640000, 1199, 1, ...  <- one row per time sample
 *     <blank>
 *
 * A query capture's label is `Kernel, GlobalInstanceId, SubDeviceId` and each block is one
 * sub-device's single row, so an instance spans several blocks. A legacy single-file
 * multi-device capture separates devices with `=== Device #N Metrics ===` banners.
 *
 * Flat format (vtune-lite 2.3, `~/experiments/multi_device`): one header, every row carrying
 * its identity, a blank line between instances:
 *
 *     Kernel, GlobalInstanceId, GpuTime[ns], GpuCoreClocks[cycles], ...
 *     "GuyConv1f[SIMD32 {800; 1; 1} {1024; 1; 1}]", 1, 24320, 38854, ...
 *
 * Split format (vtune-lite after the metrics/kernel info split): the flat table with its kernel
 * name moved out to `kernelinfo_<N>.csv` beside it, so a row leads with two ids, not a name:
 *
 *     GlobalInstanceId, KernelInfoId, GpuTime[ns], GpuCoreClocks[cycles], ...
 *     4, 1, 3990363, 11371780, ...
 *     kernelinfo_0.csv:  KernelInfoId, Kernel  /  1, "zeCommandListAppendMemoryCopy(M2D)[4194304]"
 *
 * The name is joined on KernelInfoId (`kernelInfoCsv.ts`); the rows are the flat format's.
 *
 * Whichever the shape, the result is per device: one counter header, and the instances found under
 * it, each with its sample rows as numbers. Rows are grouped by GlobalInstanceId, not by
 * block, so a query instance's sub-devices land together. A file is read with
 * {@link readPerfCsvFile}, which indexes the rows and leaves them on disk until an instance
 * is charted ({@link loadInstanceRows}); {@link parsePerfCsv} reads text whole.
 */

import * as fs from "fs";
import { splitCsvLine } from "./csvLine";
import { kernelInfoPath, kernelsOfDevice, readKernelInfo, unknownKernelName, type KernelInfoTable } from "./kernelInfoCsv";

/** One kernel instance: what a Perfetto per-kernel link names. */
export interface PerfInstance {
  /** Kernel name as written, unquoted; for a device command, the command and its size. */
  kernel: string;
  globalInstanceId: number;
  /** Sample rows in the file, known whether or not {@link rows} holds them yet. */
  samples: number;
  /**
   * One sample per row, one value per {@link PerfDevice.columns} entry (NaN if not a number).
   * Empty while {@link pending} is set.
   */
  rows: number[][];
  /** Query captures only: the sub-device each row came from, parallel to `rows`. */
  subDevices?: number[];
  /**
   * Where the rows are in the file, set by {@link readPerfCsvFile} and cleared by
   * {@link loadInstanceRows} once it has read them. Absent means `rows` is complete.
   */
  pending?: RowSpan[];
}

/**
 * A run of consecutive sample rows of one instance, as byte offsets into the file: `start` is
 * the first row's first byte, `end` one past the last row's newline.
 */
export interface RowSpan {
  start: number;
  end: number;
  /** Identity fields every row leads with: 2 in the flat format, 0 in the block format. */
  skip: number;
  /** The block's SubDeviceId, query captures only. */
  subDevice?: number;
}

export interface PerfDevice {
  /** From the `=== Device #N Metrics ===` banner; 0 for a file without one. */
  device: number;
  /** The counter header, trimmed, in file order. */
  columns: string[];
  /** In file order. */
  instances: PerfInstance[];
}

export interface PerfCsv {
  devices: PerfDevice[];
}

const DEVICE_BANNER_RE = /^=== Device #(\d+) Metrics ===$/;
const IDENTITY_KERNEL = "kernel";
const IDENTITY_INSTANCE = "globalinstanceid";
const IDENTITY_SUBDEVICE = "subdeviceid";
const IDENTITY_KERNEL_INFO = "kernelinfoid";
/** Cheap pre-test for a `Kernel, GlobalInstanceId` label, so a sample row is never split to rule it out. */
const LABEL_PREFIX_RE = /^"?kernel"?\s*,/i;

/** A split report's sample row: its GlobalInstanceId first, so a digit after any blanks. */
const LEADING_DIGIT_RE = /^\s*\d/;

/**
 * True when `head` opens a perf metrics CSV of either shape: a `Kernel, GlobalInstanceId`
 * label (block format), a header starting with those two columns (flat format) or one starting
 * `GlobalInstanceId, KernelInfoId` (split format). False for a stall CSV (`Kernel,Pid,KernelId`
 * or `Pid, KernelId, Source, ...`).
 */
export function isPerfMetricsHeader(head: string): boolean {
  for (const raw of head.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (line.length === 0 || DEVICE_BANNER_RE.test(line)) {
      continue;
    }
    const fields = splitCsvLine(line).map((f) => f.toLowerCase());
    return (
      fields.length >= 2 &&
      ((fields[0] === IDENTITY_KERNEL && fields[1] === IDENTITY_INSTANCE) ||
        (fields[0] === IDENTITY_INSTANCE && fields[1] === IDENTITY_KERNEL_INFO))
    );
  }
  return false;
}

/**
 * Parse a whole perf metrics CSV held in memory. Anything malformed is skipped, never thrown.
 * `kernels` is the parsed kernel info file of a split report, which names its kernels.
 */
export function parsePerfCsv(text: string, kernels?: KernelInfoTable): PerfCsv {
  const scanner = new PerfCsvScanner(false, kernels);
  for (const line of text.split("\n")) {
    scanner.line(line, 0, 0);
  }
  return { devices: scanner.devices };
}

/**
 * Read a perf metrics CSV from disk as {@link parsePerfCsv} reads text, except that no sample
 * row is parsed: each instance gets its sample count and {@link PerfInstance.pending}, the
 * byte ranges of its rows, and {@link loadInstanceRows} reads one instance's rows when it is
 * charted.
 *
 * Streamed, because the whole file cannot be one string: V8 caps a string at 2^29 - 24
 * characters (512 MiB), and a `-k` capture of a long run writes more than that (one was an
 * 837 MB `metrics_0.csv` of a vLLM serve). Indexed rather than parsed, because the parsed rows
 * of that file would be about as large again, held for as long as its panel is open, to chart
 * two instances out of 135 thousand.
 */
export async function readPerfCsvFile(csvPath: string): Promise<PerfCsv> {
  // Read first, and whole: it is one row per kernel, so small whatever the metrics file is.
  const scanner = new PerfCsvScanner(true, await readKernelInfo(csvPath));
  await forEachLine(csvPath, (line, start, end) => scanner.line(line, start, end));
  return { devices: scanner.devices };
}

/**
 * Fill `instance.rows` (and `subDevices`) from the file {@link readPerfCsvFile} indexed it in.
 * A no-op when they are already held. Throws when the file no longer has the rows where the
 * index says, which is what a capture rewritten since it was read looks like.
 */
export async function loadInstanceRows(csvPath: string, device: PerfDevice, instance: PerfInstance): Promise<void> {
  const spans = instance.pending;
  if (!spans) {
    return;
  }
  const rows: number[][] = [];
  const subDevices: number[] = [];
  for (const span of spans) {
    await forEachLine(
      csvPath,
      (raw) => {
        const line = raw.trim();
        if (line.length === 0) {
          return;
        }
        const fields = splitFields(line);
        // The scan accepted every line of a span, so a line of another width is a changed file.
        if (fields.length === span.skip + device.columns.length) {
          rows.push(fields.slice(span.skip).map(toNumber));
          if (span.subDevice !== undefined) {
            subDevices.push(span.subDevice);
          }
        }
      },
      span
    );
  }
  if (rows.length !== instance.samples) {
    throw new Error(`the file changed since it was read (instance ${instance.globalInstanceId} had ${instance.samples} sample(s), now ${rows.length})`);
  }
  instance.rows = rows;
  if (instance.subDevices) {
    instance.subDevices = subDevices;
  }
  delete instance.pending;
}

/**
 * The indexes of recently opened CSVs, so a second kernel link into the same capture charts
 * at once instead of scanning the file again (12 s for that 837 MB file). An entry is
 * reused while the file's size and mtime are unchanged, so a capture rewritten since is
 * scanned afresh. The kernel info file beside it is part of that stamp: a split report opened
 * before its `kernelinfo_<N>.csv` was copied in would otherwise keep its fallback names. Two opens of one file during its scan share that scan, and a failed scan is
 * not kept. Bounded by entries and by the bytes of the files indexed, an index costing about a
 * tenth of its file; the newest entry is always kept.
 *
 * The rows that {@link loadInstanceRows} reads stay in the index, so the panels a cached index
 * is shared by share them too.
 */
/** Size and mtime of the kernel info file beside `csvPath`, or "" when there is none. */
async function infoStamp(csvPath: string): Promise<string> {
  const infoPath = kernelInfoPath(csvPath);
  if (!infoPath) {
    return "";
  }
  try {
    const { size, mtimeMs } = await fs.promises.stat(infoPath);
    return `${size}:${mtimeMs}`;
  } catch {
    return "";
  }
}

export class PerfCsvCache {
  private readonly entries = new Map<string, { size: number; mtimeMs: number; info: string; csv: Promise<PerfCsv> }>();

  constructor(
    private readonly maxEntries = 8,
    private readonly maxFileBytes = 2 * 1024 * 1024 * 1024
  ) {}

  /** The index of `csvPath`, from the cache or from `scan`, which is given the file's size. */
  async get(csvPath: string, scan: (csvPath: string, size: number) => Promise<PerfCsv>): Promise<PerfCsv> {
    const { size, mtimeMs } = await fs.promises.stat(csvPath);
    const info = await infoStamp(csvPath);
    const hit = this.entries.get(csvPath);
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs && hit.info === info) {
      // Most recently used last, so eviction takes the oldest first.
      this.entries.delete(csvPath);
      this.entries.set(csvPath, hit);
      return hit.csv;
    }
    const entry = { size, mtimeMs, info, csv: scan(csvPath, size) };
    this.entries.delete(csvPath);
    this.entries.set(csvPath, entry);
    this.evict();
    try {
      return await entry.csv;
    } catch (err) {
      if (this.entries.get(csvPath) === entry) {
        this.entries.delete(csvPath);
      }
      throw err;
    }
  }

  /** Paths indexed, oldest first. For tests. */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  private evict(): void {
    let bytes = 0;
    for (const e of this.entries.values()) {
      bytes += e.size;
    }
    for (const [key, e] of this.entries) {
      if (this.entries.size <= 1 || (this.entries.size <= this.maxEntries && bytes <= this.maxFileBytes)) {
        return;
      }
      this.entries.delete(key);
      bytes -= e.size;
    }
  }
}

/** Bytes of the file {@link loadInstanceRows} would read for `instance`: 0 once it has. */
export function pendingBytes(instance: PerfInstance): number {
  return (instance.pending ?? []).reduce((sum, span) => sum + span.end - span.start, 0);
}

/** Bytes read from disk at a time; one line is never longer than a few KB. */
const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Call `onLine` for every line of the file, or of the byte range `range`, without its newline,
 * with the line's byte range in the file (`end` one past its newline). Lines are cut from the
 * raw bytes before decoding, so the offsets are byte offsets and a multi-byte character can
 * never straddle a chunk boundary undecoded.
 */
async function forEachLine(
  csvPath: string,
  onLine: (line: string, start: number, end: number) => void,
  range?: { start: number; end: number }
): Promise<void> {
  const stream = fs.createReadStream(
    csvPath,
    range ? { start: range.start, end: range.end - 1, highWaterMark: READ_CHUNK_BYTES } : { highWaterMark: READ_CHUNK_BYTES }
  );
  let carry: Buffer = Buffer.alloc(0);
  let offset = range?.start ?? 0; // file offset of carry[0]
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const buffer = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    let from = 0;
    for (let nl = buffer.indexOf(0x0a, from); nl >= 0; nl = buffer.indexOf(0x0a, from)) {
      onLine(buffer.toString("utf8", from, nl), offset + from, offset + nl + 1);
      from = nl + 1;
    }
    carry = buffer.subarray(from);
    offset += from;
  }
  if (carry.length > 0) {
    onLine(carry.toString("utf8"), offset, offset + carry.length);
  }
}

/**
 * The parser, fed a line at a time so a file can stream through it. `lazy` records where
 * each sample row is (a {@link RowSpan}) instead of parsing it; everything else, and which
 * rows count, is the same either way, so the text tests pin the file reader's rules too.
 */
class PerfCsvScanner {
  readonly devices: PerfDevice[] = [];
  private current: PerfDevice | undefined;
  private readonly byInstance = new Map<number, PerfInstance>();
  // Block-format state: the identity the block in progress carries, then its counter header.
  private identityColumns: string[] | undefined;
  private identity: string[] | undefined;
  private expectColumns = false;
  // Flat-format state: the header's identity width (2), rows carry it themselves.
  private flatIdentity = 0;
  // Split format: the identity is `GlobalInstanceId, KernelInfoId`, not `Kernel, GlobalInstanceId`.
  private splitIdentity = false;
  // A split query table of a device with more than one sub-device has a third key,
  // `SubDeviceId` (vtune-lite writes it only then, `ze_metrics.h`), one row per sub-device.
  private splitSubDevice = false;

  constructor(
    private readonly lazy: boolean,
    private readonly kernels?: KernelInfoTable
  ) {}

  /** One line without its newline; `start` and `end` are its byte range, used in lazy mode only. */
  line(raw: string, start: number, end: number): void {
    const line = raw.trim();
    if (line.length === 0) {
      // Blocks are blank-line separated and each repeats its label, so a blank ends the block
      // in progress; should a writer ever stop repeating the label, rows would be dropped here
      // rather than credited to the previous block.
      this.identity = undefined;
      this.expectColumns = false;
      return;
    }
    const banner = DEVICE_BANNER_RE.exec(line);
    if (banner) {
      this.current = { device: Number(banner[1]), columns: [], instances: [] };
      this.devices.push(this.current);
      this.byInstance.clear();
      this.identityColumns = undefined;
      this.identity = undefined;
      this.expectColumns = false;
      this.flatIdentity = 0;
      this.splitIdentity = false;
      this.splitSubDevice = false;
      return;
    }
    // A sample row of a block, by far the commonest line: in lazy mode its fields are only
    // counted, never split, which is what keeps the scan of an 800 MB file to seconds.
    if (this.identityColumns && this.identity && !this.expectColumns && !LABEL_PREFIX_RE.test(line)) {
      this.blockRow(line, start, end);
      return;
    }
    // The same for a split report's sample row, which is all a `-k` file is: only the two keys
    // are read, so an 800 MB capture is not split and lowercased field by field. Such a row is
    // numbers only and starts with a digit; a header, a banner or a label never does.
    if (this.lazy && this.splitIdentity && LEADING_DIGIT_RE.test(line)) {
      this.splitRow(line, start, end);
      return;
    }

    const fields = splitCsvLine(line);
    const lower = fields.slice(0, 3).map((f) => f.toLowerCase());
    if (lower[0] === IDENTITY_INSTANCE && lower[1] === IDENTITY_KERNEL_INFO) {
      this.splitSubDevice = lower[2] === IDENTITY_SUBDEVICE;
      this.flatIdentity = this.splitSubDevice ? 3 : 2;
      this.splitIdentity = true;
      this.device().columns = fields.slice(this.flatIdentity);
      this.identityColumns = undefined;
      return;
    }
    if (lower[0] === IDENTITY_KERNEL && lower[1] === IDENTITY_INSTANCE) {
      if (fields.length > 2 && lower[2] !== IDENTITY_SUBDEVICE) {
        // Flat format: the header carries the counters too.
        this.flatIdentity = 2;
        this.splitIdentity = false;
        this.splitSubDevice = false;
        this.device().columns = fields.slice(2);
        this.identityColumns = undefined;
      } else {
        this.identityColumns = fields;
        this.identity = undefined;
        this.expectColumns = false;
        this.flatIdentity = 0;
        this.splitIdentity = false;
        this.splitSubDevice = false;
      }
      return;
    }

    if (this.identityColumns) {
      if (!this.identity) {
        this.identity = fields;
        this.expectColumns = true;
        return;
      }
      if (this.expectColumns) {
        // Identical across every block of a device, so the first one is kept.
        if (this.device().columns.length === 0) {
          this.device().columns = fields;
        }
        this.expectColumns = false;
        return;
      }
      this.blockRow(line, start, end, fields);
      return;
    }

    if (this.flatIdentity > 0) {
      if (fields.length !== this.flatIdentity + this.device().columns.length) {
        return;
      }
      const id = Number(fields[this.splitIdentity ? 0 : 1]);
      if (!Number.isFinite(id)) {
        return;
      }
      const subDevice = this.splitSubDevice ? Number(fields[2]) : undefined;
      this.addRow(this.instanceFor(() => this.kernelName(fields), id), fields, this.flatIdentity, subDevice, start, end);
    }
  }

  /** A split report's sample row in lazy mode: `GlobalInstanceId, KernelInfoId, [SubDeviceId, ]<counters>`. */
  private splitRow(line: string, start: number, end: number): void {
    if (fieldCount(line) !== this.flatIdentity + this.device().columns.length) {
      return; // a truncated last line
    }
    const first = line.indexOf(",");
    const second = line.indexOf(",", first + 1);
    const id = Number(line.slice(0, first));
    if (!Number.isFinite(id)) {
      return;
    }
    const infoId = line.slice(first + 1, second).trim();
    const third = line.indexOf(",", second + 1);
    const subDevice = this.splitSubDevice ? Number(line.slice(second + 1, third < 0 ? undefined : third)) : undefined;
    this.addRow(this.instanceFor(() => this.kernelName(["", infoId]), id), undefined, this.flatIdentity, subDevice, start, end);
  }

  /** A sample row of the block in progress; `fields` when the caller has split it already. */
  private blockRow(line: string, start: number, end: number, fields?: string[]): void {
    const identity = this.identity as string[];
    const split = fields ?? (this.lazy ? undefined : splitFields(line));
    const width = split ? split.length : fieldCount(line);
    if (identity.length < 2 || width !== this.device().columns.length) {
      return; // a truncated last line, or a row of the wrong width
    }
    const id = Number(identity[1]);
    if (!Number.isFinite(id)) {
      return;
    }
    const subDevice = (this.identityColumns as string[]).length > 2 ? Number(identity[2]) : undefined;
    this.addRow(this.instanceFor(() => identity[0], id), split, 0, subDevice, start, end);
  }

  private addRow(
    inst: PerfInstance,
    fields: string[] | undefined,
    skip: number,
    subDevice: number | undefined,
    start: number,
    end: number
  ): void {
    inst.samples++;
    if (subDevice !== undefined) {
      if (!inst.subDevices) {
        inst.subDevices = [];
      }
    }
    if (!this.lazy) {
      inst.rows.push((fields as string[]).slice(skip).map(toNumber));
      if (subDevice !== undefined) {
        inst.subDevices?.push(subDevice);
      }
      return;
    }
    // Rows of one instance are consecutive within a block, so a long instance is one span,
    // not one per row: the index of the 837 MB file is a few MB.
    const spans = (inst.pending ??= []);
    const last = spans[spans.length - 1];
    if (last && last.end === start && last.skip === skip && last.subDevice === subDevice) {
      last.end = end;
    } else {
      spans.push(subDevice === undefined ? { start, end, skip } : { start, end, skip, subDevice });
    }
  }

  private device(): PerfDevice {
    if (!this.current) {
      this.current = { device: 0, columns: [], instances: [] };
      this.devices.push(this.current);
    }
    return this.current;
  }

  /** A flat row's kernel: its own first field, or, in the split format, the kernel info row its KernelInfoId names. */
  private kernelName(fields: string[]): string {
    if (!this.splitIdentity) {
      return fields[0];
    }
    const key = fields[1];
    return kernelsOfDevice(this.kernels, this.device().device)?.get(key) ?? unknownKernelName(key);
  }

  /** `kernel` is a thunk: a name is looked up once per instance, not once per sample row. */
  private instanceFor(kernel: () => string, id: number): PerfInstance {
    let inst = this.byInstance.get(id);
    if (!inst) {
      inst = { kernel: kernel(), globalInstanceId: id, samples: 0, rows: [] };
      this.byInstance.set(id, inst);
      this.device().instances.push(inst);
    }
    return inst;
  }
}

/**
 * A sample row's fields for {@link toNumber}, the fast way for a line with no quote in it,
 * which is every sample row: a native split instead of a character-at-a-time walk. Fields are
 * left untrimmed, which `toNumber` does not need; for anything but numbers use `splitCsvLine`.
 */
function splitFields(line: string): string[] {
  return line.includes("\"") ? splitCsvLine(line) : line.split(",");
}

/** The number of fields {@link splitCsvLine} would return, without building them. */
function fieldCount(line: string): number {
  let count = 1;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 0x22) {
      quoted = !quoted; // an escaped "" toggles twice, so it stays inside the field
    } else if (c === 0x2c && !quoted) {
      count++;
    }
  }
  return count;
}

function toNumber(field: string): number {
  // Number() ignores surrounding blanks itself, so the common field, a non-zero number, needs
  // nothing else: this runs once per value, 90 million times for a million-sample instance.
  const n = Number(field);
  if (n !== 0 && !Number.isNaN(n)) {
    return n;
  }
  // A blank field reads as 0 but is missing. Values never carry thousands separators today;
  // tolerated for a hand-edited file.
  if (field.trim().length === 0) {
    return NaN;
  }
  return Number.isNaN(n) && field.includes(",") ? Number(field.replace(/,/g, "")) : n;
}

/** A plottable counter: a column with a trailing `[unit]`. */
export interface Counter {
  /** Full column name, e.g. "XVE_STALL[%]". */
  name: string;
  /** The unit inside the brackets, as written, e.g. "%". */
  unit: string;
  /** Index into {@link PerfDevice.columns}. */
  column: number;
}

/**
 * Columns whose bracketed unit does not make them a counter: the sample clock, the clock
 * rates the collector stamps on every sample, and `GpuTime[ns]`, the time a row's metrics were
 * collected in, which the throughput charts divide by rather than plot. Upstream's
 * `metricdata.NON_METRIC_COLUMNS`; `AvgGpuCoreFrequencyMHz[MHz]` is a counter.
 */
const EXCLUDED_COLUMNS = new Set(["querybegintime[ns]", "corefrequencymhz[mhz]", "xveslicefrequencymhz[mhz]", "gputime[ns]"]);

const UNIT_RE = /\[([^[\]]+)\]\s*$/;

/**
 * The counters among `columns`, sorted the way the dashboard lists them: by unit
 * (lower-cased), then by name. Columns without a `[unit]` (ReportReason, ContextId, ...)
 * are not counters.
 */
export function counterColumns(columns: string[]): Counter[] {
  const counters: Counter[] = [];
  columns.forEach((name, column) => {
    const m = UNIT_RE.exec(name);
    if (!m || m[1].trim().length === 0 || EXCLUDED_COLUMNS.has(name.trim().toLowerCase())) {
      return;
    }
    counters.push({ name: name.trim(), unit: m[1].trim(), column });
  });
  return counters.sort((a, b) => {
    const ua = a.unit.toLowerCase();
    const ub = b.unit.toLowerCase();
    if (ua !== ub) {
      return ua < ub ? -1 : 1;
    }
    const na = a.name.toLowerCase();
    const nb = b.name.toLowerCase();
    return na < nb ? -1 : na > nb ? 1 : 0;
  });
}

/** Index of the column named `name` (case-insensitive, trimmed), or -1. */
export function columnIndex(columns: string[], name: string): number {
  const wanted = name.toLowerCase();
  return columns.findIndex((c) => c.trim().toLowerCase() === wanted);
}

/** The instance with `globalInstanceId`, searched over every device. */
export function findInstance(csv: PerfCsv, globalInstanceId: number): { device: PerfDevice; instance: PerfInstance } | undefined {
  for (const device of csv.devices) {
    const instance = device.instances.find((i) => i.globalInstanceId === globalInstanceId);
    if (instance) {
      return { device, instance };
    }
  }
  return undefined;
}
