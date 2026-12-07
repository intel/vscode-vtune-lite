/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The timeline-trace formats vtune-lite can write, and the predicates recognizing
 * them. Pure (no `vscode`) so run discovery and the file-open path share ONE
 * definition of "this file is a trace" — they used to each carry their own
 * `.json` test, which is how protobuf output went unrecognized in both.
 *
 * `--output-format` picks the format and only the extension differs (see
 * `logger_factory.h:TimelineTraceExt()`). Both render in Perfetto and load in
 * `trace_processor`, so the format only matters for recognizing files by name
 * and for naming a merge output.
 */

import * as path from "path";

/** `--output-format json` (the default): a Chrome trace. */
export const JSON_TRACE_EXT = ".json";

/** `--output-format protobuf`: a Perfetto protobuf trace. */
export const PROTOBUF_TRACE_EXT = ".pftrace";

export const TRACE_EXTS = [JSON_TRACE_EXT, PROTOBUF_TRACE_EXT];

/**
 * The trace names vtune-lite and its scripts write, minus the extension:
 *  - `chrome_trace` — the timeline, in a `--result-dir` run's app folder.
 *  - `oskmd` — the KMD timeline (`--chrome-kmd-logging`); Chrome-JSON events too.
 *  - `combined_trace[_ranks_<N>...]` — a merge produced by `uniview.py`.
 * A legacy flat run instead names its trace `<app>.<pid>[.<rank>]`
 * (`logger_factory.cc:GetChromeTraceFileName`), matched separately below.
 */
const TRACE_STEMS = /^(chrome_trace|oskmd|combined_trace(_ranks(_\d+)+)?)$/;

/** A legacy flat run's `<app>.<pid>` or `<app>.<pid>.<rank>` trace stem. */
const FLAT_TRACE_STEM = /^.+\.\d+(\.\d+)?$/;

/**
 * True for a vtune-lite timeline trace, in either format. Matched against the names
 * vtune-lite actually writes rather than any `.json`, so unrelated JSON in a result
 * folder (`run_config.json`, or a stray `package.json`) is not sent to Perfetto
 * or offered for merging.
 */
export function isTraceFileName(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (!TRACE_EXTS.some((ext) => base.endsWith(ext))) {
    return false;
  }
  const stem = stripTraceExt(base);
  return TRACE_STEMS.test(stem) || FLAT_TRACE_STEM.test(stem);
}

export function isProtobufTrace(filePath: string): boolean {
  return path.basename(filePath).toLowerCase().endsWith(PROTOBUF_TRACE_EXT);
}

/** Drop a trailing trace extension, in either format. */
export function stripTraceExt(base: string): string {
  for (const ext of TRACE_EXTS) {
    if (base.toLowerCase().endsWith(ext)) {
      return base.slice(0, -ext.length);
    }
  }
  return base;
}

/**
 * The extension a merge of `traces` must be written with; empty list -> `.json`,
 * vtune-lite's own default. A mixed list follows the first trace and is expected to
 * have been refused already — see {@link hasMixedTraceFormats}.
 */
export function mergeTraceExt(traces: string[]): string {
  return traces.length > 0 && isProtobufTrace(traces[0]) ? PROTOBUF_TRACE_EXT : JSON_TRACE_EXT;
}

/**
 * True when `traces` mixes the two formats. The merge cannot combine them (protobuf
 * merges by byte concatenation, JSON by rebuilding the event array), so the
 * extension does not offer the merge action for it.
 */
export function hasMixedTraceFormats(traces: string[]): boolean {
  return traces.some((t) => isProtobufTrace(t)) && traces.some((t) => !isProtobufTrace(t));
}
