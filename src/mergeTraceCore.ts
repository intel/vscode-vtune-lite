/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Merge the traces of one run into a single file, with no help from the vtune-lite install.
 * No `vscode` dependency, so this is unit-testable with plain Node (ARCHITECTURE 5).
 *
 * Two formats, told apart by extension ({@link isProtobufTrace}), and the caller has already
 * refused a mixed set ({@link hasMixedTraceFormats}):
 *
 *  - `.pftrace`: a Perfetto trace is a sequence of TracePacket messages and the concatenation
 *    of valid traces is itself a valid trace. vtune-lite stamps every rank on one clock domain,
 *    so the merge is a byte copy.
 *  - `.json`: Chrome JSON, `{ "traceEvents": [ {...}, {...} ] }`. The output is one such
 *    object holding every input's events in input order. Events are copied as text, never
 *    parsed, and the inputs are streamed, so a merge of every rank of a large capture is
 *    bounded by the chunk size rather than by the trace size.
 *
 * A JSON input is often truncated: vtune-lite killed mid-write leaves no closing `]}`, and may
 * leave half an event. The scanner copies whole events only, so a partial tail is dropped
 * rather than repaired in place (upstream's mergetrace.py appends `]}` to the input file
 * itself). The inputs are never written to.
 *
 * Timestamps. vtune-lite writes `ts` relative to a base recorded in a
 * `trace_ts_base_ns` metadata event ({@link TS_BASE_EVENT}), rounded down to 30 days, so two
 * processes that straddle a boundary carry different bases. When the inputs disagree (or some
 * have no base at all), each input's `ts` is shifted onto the smallest base while it is copied
 * and one base event is written; otherwise nothing is touched. The shift is done in BigInt on
 * the number's decimal digits, never through a float: an epoch-scale `ts` in microseconds has
 * no spare bits for a sub-microsecond fraction.
 */

import * as fs from "fs";
import { isProtobufTrace } from "./traceFormat";

/** What became of one input. */
export interface MergeFileReport {
  path: string;
  /** Events copied (JSON) or bytes copied (protobuf). */
  copied: number;
  /** JSON only: the file ended inside the events array, so its tail was incomplete. */
  truncated: boolean;
  /** JSON only: this input's `ts` values were shifted onto the merge's shared base. */
  realigned?: boolean;
  /** Set when nothing was taken from the file, and why. */
  skipped?: "empty" | "no-events-array";
}

export interface MergeReport {
  files: MergeFileReport[];
}

export interface MergeOptions {
  /** Read chunk size in bytes. Small values in tests exercise the chunk-boundary paths. */
  chunkSize?: number;
}

const DEFAULT_CHUNK = 1 << 20;

/** Name of the metadata event vtune-lite writes to say what its `ts` values are relative to. */
export const TS_BASE_EVENT = "trace_ts_base_ns";

/**
 * The raw digits of the `base_ns` member of the top-level `args` object of a JSON event, found
 * by walking the text with a depth counter so a same-named key nested elsewhere (in another
 * member, or deeper inside `args`) is never read. Assumes `event` already parsed as JSON.
 */
function topLevelArgsBaseDigits(event: string): string | undefined {
  let depth = 0;
  let i = 0;
  // Depth of the `args` object once entered, else 0.
  let inArgs = 0;
  while (i < event.length) {
    const c = event[i];
    if (c === "\"") {
      let j = i + 1;
      while (event[j] !== "\"") {
        j += event[j] === "\\" ? 2 : 1;
      }
      const key = event.slice(i + 1, j);
      i = j + 1;
      const rest = /^\s*:\s*/.exec(event.slice(i, i + 64));
      if (!rest) {
        continue; // a string value, not a key
      }
      if (depth === 1 && key === "args") {
        const open = /^\s*:\s*\{/.exec(event.slice(i, i + 64));
        if (open) {
          inArgs = 2;
          i += open[0].length;
          depth = 2;
        }
      } else if (inArgs && depth === inArgs && key === "base_ns") {
        const num = /^\s*:\s*(\d+)(?![\d.eE])/.exec(event.slice(i, i + 64));
        return num ? num[1] : undefined;
      }
      continue;
    }
    if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      if (inArgs && depth === inArgs) {
        inArgs = 0;
      }
      depth--;
    }
    i++;
  }
  return undefined;
}

/**
 * Merge `inputs` into `outPath`, whose extension decides the format. The output directory
 * must exist. Rejects on I/O errors; a malformed input is reported, not thrown.
 */
export async function mergeTraceFiles(
  inputs: string[],
  outPath: string,
  options: MergeOptions = {}
): Promise<MergeReport> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK;
  const out = await fs.promises.open(outPath, "wx", 0o600);
  try {
    return isProtobufTrace(outPath)
      ? await mergeProtobuf(inputs, out, chunkSize)
      : await mergeJson(inputs, out, chunkSize);
  } finally {
    await out.close();
  }
}

async function mergeProtobuf(inputs: string[], out: fs.promises.FileHandle, chunkSize: number): Promise<MergeReport> {
  const files: MergeFileReport[] = [];
  for (const input of inputs) {
    let copied = 0;
    for await (const chunk of fs.createReadStream(input, { highWaterMark: chunkSize })) {
      await out.write(chunk as Buffer);
      copied += (chunk as Buffer).length;
    }
    files.push({ path: input, copied, truncated: false, skipped: copied === 0 ? "empty" : undefined });
  }
  return { files };
}

/** The base a `trace_ts_base_ns` event carries, or undefined if `event` is not one. */
export function parseBaseEvent(event: string): { base: bigint; pid: string } | undefined {
  // Cheap substring test first: this runs on every event of a legacy input.
  if (!event.includes(TS_BASE_EVENT)) {
    return undefined;
  }
  // Structural check: the name and ph must be the event's own top-level keys, not text nested
  // in the args of an ordinary event that merely mentions them.
  let parsed: unknown;
  try {
    parsed = JSON.parse(event);
  } catch {
    return undefined;
  }
  const e = parsed as { ph?: unknown; name?: unknown; pid?: unknown; args?: { base_ns?: unknown } | null };
  if (!e || e.ph !== "M" || e.name !== TS_BASE_EVENT || typeof e.args?.base_ns !== "number") {
    return undefined;
  }
  // Raw digits, not the parsed number: base_ns is ~1.8e18, past 2^53, and a float would round it.
  const base = topLevelArgsBaseDigits(event);
  if (base === undefined) {
    return undefined;
  }
  return { base: BigInt(base), pid: typeof e.pid === "number" ? String(e.pid) : "0" };
}

/** Per input, the base it declares, or null for a legacy input. Stops reading at the first base. */
async function findBases(inputs: string[], chunkSize: number): Promise<Array<{ base: bigint; pid: string } | null>> {
  const found: Array<{ base: bigint; pid: string } | null> = [];
  for (const input of inputs) {
    const scanner = new TraceEventScanner();
    let hit: { base: bigint; pid: string } | null = null;
    const stream = fs.createReadStream(input, { encoding: "utf8", highWaterMark: chunkSize });
    for await (const chunk of stream) {
      for (const event of scanner.push(chunk as string)) {
        hit = parseBaseEvent(event) ?? null;
        if (hit) {
          break;
        }
      }
      if (hit || scanner.done) {
        break;
      }
    }
    stream.destroy();
    found.push(hit);
  }
  return found;
}

async function mergeJson(inputs: string[], out: fs.promises.FileHandle, chunkSize: number): Promise<MergeReport> {
  const files: MergeFileReport[] = [];
  const writer = new BufferedWriter(out, chunkSize);
  await writer.write("{\n\"traceEvents\": [\n");

  // Realign only when needed, so the common merge stays a plain copy with no extra read.
  // A legacy input (no base) holds absolute ts, i.e. base 0, which is what mergetrace.py assumes.
  const found = await findBases(inputs, chunkSize);
  const based = found.filter((f): f is { base: bigint; pid: string } => f !== null);
  const needShift = based.length > 0 && (based.length < inputs.length || based.some((b) => b.base !== based[0].base));
  let total = 0;
  let minBase = 0n;
  if (needShift) {
    const lowest = based.reduce((a, b) => (b.base < a.base ? b : a));
    minBase = lowest.base;
    await writer.write(`{"ph": "M", "name": "${TS_BASE_EVENT}", "pid": ${lowest.pid}, "args": {"base_ns": ${minBase}}}`);
    total = 1;
  }

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const shiftNs = needShift ? (found[i]?.base ?? 0n) - minBase : 0n;
    const scanner = new TraceEventScanner();
    let copied = 0;
    let bytes = 0;
    for await (const chunk of fs.createReadStream(input, { encoding: "utf8", highWaterMark: chunkSize })) {
      bytes += (chunk as string).length;
      for (let event of scanner.push(chunk as string)) {
        if (needShift) {
          if (parseBaseEvent(event)) {
            continue; // replaced by the single event written above
          }
          if (shiftNs !== 0n) {
            event = shiftEventTs(event, shiftNs);
          }
        }
        await writer.write(total + copied > 0 ? ",\n" + event : event);
        copied++;
      }
      if (scanner.done) {
        break;
      }
    }
    total += copied;
    files.push({
      path: input,
      copied,
      truncated: scanner.inArray && !scanner.done,
      realigned: needShift && shiftNs !== 0n ? true : undefined,
      skipped: bytes === 0 ? "empty" : scanner.inArray || scanner.done ? undefined : "no-events-array"
    });
  }
  await writer.write("\n]\n}\n");
  await writer.flush();
  return { files };
}

const NUMBER_RE = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/;

/**
 * Add `shiftNs` nanoseconds to the top-level numeric `ts` of one event's source text and
 * return the new text; every other byte is kept. A `ts` nested in `args`, or one that is not a
 * number, is left alone. The sum is exact: the literal is read as a scaled BigInt, so no digit
 * passes through a float.
 */
export function shiftEventTs(event: string, shiftNs: bigint): string {
  let depth = 0;
  for (let i = 0; i < event.length; i++) {
    const ch = event[i];
    if (ch === "\"") {
      let j = i + 1;
      while (j < event.length && event[j] !== "\"") {
        j += event[j] === "\\" ? 2 : 1;
      }
      if (depth === 1 && j - i === 3 && event[i + 1] === "t" && event[i + 2] === "s") {
        let k = j + 1;
        while (k < event.length && /\s/.test(event[k])) {
          k++;
        }
        if (event[k] === ":") {
          k++;
          while (k < event.length && /\s/.test(event[k])) {
            k++;
          }
          const m = NUMBER_RE.exec(event.slice(k, k + 64));
          if (!m) {
            return event;
          }
          return event.slice(0, k) + addNs(m, shiftNs) + event.slice(k + m[0].length);
        }
      }
      i = j;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
  }
  return event;
}

/** `ts` (a microsecond decimal, as regex groups) plus `ns` nanoseconds, as a decimal string. */
function addNs(m: RegExpExecArray, ns: bigint): string {
  const frac = m[3] ?? "";
  let scale = frac.length - (m[4] ? parseInt(m[4], 10) : 0);
  let value = BigInt(m[2] + frac);
  if (scale < 0) {
    value *= 10n ** BigInt(-scale);
    scale = 0;
  }
  // 1 ns is 0.001 us. Widen the scale to 3 digits only if the shift has a sub-us part.
  const want = ns % 1000n === 0n ? scale : Math.max(scale, 3);
  value *= 10n ** BigInt(want - scale);
  const shift = (ns * 10n ** BigInt(want)) / 1000n;
  const sum = (m[1] ? -value : value) + shift;
  const neg = sum < 0n;
  let digits = (neg ? -sum : sum).toString();
  if (want > 0) {
    digits = digits.padStart(want + 1, "0");
    digits = digits.slice(0, -want) + "." + digits.slice(-want);
  }
  return (neg ? "-" : "") + digits;
}

/** Coalesces small writes: one `write` per event would dominate a large merge. */
class BufferedWriter {
  private pending: string[] = [];
  private size = 0;

  constructor(
    private readonly out: fs.promises.FileHandle,
    private readonly limit: number
  ) {}

  async write(text: string): Promise<void> {
    this.pending.push(text);
    this.size += text.length;
    if (this.size >= this.limit) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.pending.length > 0) {
      await this.out.write(this.pending.join(""));
      this.pending = [];
      this.size = 0;
    }
  }
}

/**
 * Incremental scanner that yields each complete top-level element of a Chrome JSON trace's
 * `traceEvents` array as its source text. Fed chunk by chunk; an element split across chunks
 * is held until it closes.
 *
 * Two phases. Before the array, JSON tokens are tracked only far enough to find the `[` that
 * follows a top-level `"traceEvents"` key, so a trace that carries other top-level keys
 * (`displayTimeUnit`, `metadata`, ...) before it still merges. Inside, brace depth and string
 * state decide where an element ends: a `]` or `}` inside a kernel name is data, not
 * structure. A bare value between elements (not an object or array) is skipped, since a
 * Chrome JSON event is always an object.
 */
export class TraceEventScanner {
  /** Set once the `traceEvents` array has been entered. */
  inArray = false;
  /** Set once the array's closing `]` has been seen; nothing after it is read. */
  done = false;

  private inString = false;
  private escaped = false;
  /** Nesting depth from the top-level object (seek phase) or the current element (array). */
  private depth = 0;
  /** Seek phase: the last string token completed at depth 1, i.e. a candidate key. */
  private lastKey: string | undefined;
  private token = "";
  /** Array phase: source of the element in progress, across chunks. */
  private element = "";

  push(chunk: string): string[] {
    if (this.done) {
      return [];
    }
    return this.inArray ? this.scanArray(chunk, 0, []) : this.seek(chunk);
  }

  private seek(chunk: string): string[] {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
          this.token += ch;
        } else if (ch === "\\") {
          this.escaped = true;
          this.token += ch;
        } else if (ch === "\"") {
          this.inString = false;
          if (this.depth === 1) {
            this.lastKey = this.token;
          }
        } else {
          this.token += ch;
        }
        continue;
      }
      switch (ch) {
        case "\"":
          this.inString = true;
          this.token = "";
          break;
        case "{":
          this.depth++;
          break;
        case "}":
          this.depth--;
          break;
        case "[":
          if (this.depth === 1 && this.lastKey === "traceEvents") {
            this.inArray = true;
            this.depth = 0;
            return this.scanArray(chunk, i + 1, []);
          }
          this.depth++;
          break;
        case "]":
          this.depth--;
          break;
        case ":":
          break;
        case ",":
          if (this.depth === 1) {
            this.lastKey = undefined;
          }
          break;
        default:
          break;
      }
    }
    return [];
  }

  private scanArray(chunk: string, from: number, events: string[]): string[] {
    let start = this.depth > 0 ? from : -1;
    for (let i = from; i < chunk.length; i++) {
      const ch = chunk[i];
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === "\\") {
          this.escaped = true;
        } else if (ch === "\"") {
          this.inString = false;
        }
        continue;
      }
      if (this.depth === 0) {
        if (ch === "{" || ch === "[") {
          start = i;
          this.depth = 1;
        } else if (ch === "]") {
          this.done = true;
          return events;
        } else if (ch === "\"") {
          this.inString = true; // a bare string element: skipped, but its brackets are data
        }
        continue;
      }
      switch (ch) {
        case "\"":
          this.inString = true;
          break;
        case "{":
        case "[":
          this.depth++;
          break;
        case "}":
        case "]":
          this.depth--;
          if (this.depth === 0) {
            events.push(this.element + chunk.slice(start, i + 1));
            this.element = "";
            start = -1;
          }
          break;
        default:
          break;
      }
    }
    if (this.depth > 0 && start >= 0) {
      this.element += chunk.slice(start);
    }
    return events;
  }
}
