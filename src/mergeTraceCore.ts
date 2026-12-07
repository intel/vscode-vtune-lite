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

async function mergeJson(inputs: string[], out: fs.promises.FileHandle, chunkSize: number): Promise<MergeReport> {
  const files: MergeFileReport[] = [];
  const writer = new BufferedWriter(out, chunkSize);
  await writer.write("{\n\"traceEvents\": [\n");
  let total = 0;
  for (const input of inputs) {
    const scanner = new TraceEventScanner();
    let copied = 0;
    let bytes = 0;
    for await (const chunk of fs.createReadStream(input, { encoding: "utf8", highWaterMark: chunkSize })) {
      bytes += (chunk as string).length;
      for (const event of scanner.push(chunk as string)) {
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
      skipped: bytes === 0 ? "empty" : scanner.inArray || scanner.done ? undefined : "no-events-array"
    });
  }
  await writer.write("\n]\n}\n");
  await writer.flush();
  return { files };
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
