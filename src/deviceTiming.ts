/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Reader for vtune-lite's `device_timing.txt` (the `-d`/`--device-timing` report): how
 * long each kernel actually ran.
 *
 * The file's shape (see `PrintKernelsTable` in vtune-lite's `ze_collector.h`):
 *
 *     === Device Timing Summary ===
 *
 *                     Total Execution Time (ns):             99068044
 *         Total Device Time for L0 backend (ns):                35302
 *
 *     == L0 Backend ==
 *
 *          Kernel,  Calls,  Time (ns),   Time (%),  Average (ns),  Min (ns),  Max (ns)
 *       "GEMM[…]",      6,      15309,  43.365814,          2551,      2291,      3854
 *
 *     === Kernel Properties ===
 *       …
 *
 * COLUMNS ARE NOT HARD-CODED. Only the `Kernel` column is named here; the rest are read
 * off the header row and carried as label/value pairs, so a metric added to (or dropped
 * from) this report in a future vtune-lite shows up in the UI without an extension change.
 *
 * Three things make the parse less trivial than a CSV split:
 *
 * 1. Kernel names CONTAIN COMMAS — mangled C++ (`run1(sycl::_V1::queue&, float*, …)`).
 *    So rows are parsed from the END: peel off as many trailing numeric fields as the
 *    header declared, and everything remaining is the name. Splitting left-to-right
 *    shreds the name.
 * 2. Fields are padded to column widths that depend on the longest name in the file, so
 *    every field needs trimming and the padding carries no meaning.
 * 3. The backend heading varies (`== L0 Backend ==`, `== CL GPU Backend ==`), and a
 *    `=== Kernel Properties ===` section follows with its OWN `Kernel,` header. The
 *    parse is bounded by those markers rather than by line offsets.
 */

/** One metric of one kernel: the column's header text, and its value. */
export interface TimingColumn {
  /** Header text as vtune-lite printed it, e.g. "Time (ns)" or "Time (%)". */
  label: string;
  value: number;
}

/** One row of the per-kernel timing table. */
export interface KernelTiming {
  /** Kernel name as printed, quotes stripped. Join through `kernelTimingIndex` / `findKernelTiming`, which also match a `--no-kernel-signature` name. */
  name: string;
  /** Every numeric column, in file order. */
  columns: TimingColumn[];
}

/**
 * A `=== Kernel Properties ===` heading, or any other `=== … ===` section: the
 * per-kernel table runs until one of these. Anchored so a kernel name containing
 * `===` cannot end the table early.
 */
const SECTION_RE = /^\s*===\s.*\s===\s*$/;

/** A `== L0 Backend ==` heading — the start of a backend's tables. */
const BACKEND_RE = /^\s*==\s+(.+?)\s+Backend\s+==\s*$/;

/**
 * The table's header line. `Kernel` is the only column this reader names, and the only
 * one it has to: it is the join key. Requiring a second field keeps a bare `Kernel`
 * line from being mistaken for a header.
 */
const HEADER_RE = /^\s*Kernel\s*,\s*\S/;

/**
 * Parse the per-kernel timing rows out of a `device_timing.txt`.
 *
 * Returns an empty array for anything unparseable — a summary-only file (a run that
 * recorded no device work still writes the header), a truncated capture, or a format
 * this does not recognise. Timing decorates the stall report, so a surprise here must
 * degrade to "no timing shown", never throw.
 *
 * Rows keep their file order, which is vtune-lite's own (descending device time).
 */
export function parseDeviceTiming(text: string): KernelTiming[] {
  const rows: KernelTiming[] = [];
  /** Column labels from the header in force, or undefined outside a table. */
  let labels: string[] | undefined;

  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    // A new backend or `=== … ===` section ends the current table — `Kernel Properties`
    // follows the timing table and has a `Kernel,` header of its own.
    if (BACKEND_RE.test(line) || SECTION_RE.test(line)) {
      labels = undefined;
      continue;
    }
    if (HEADER_RE.test(line)) {
      // Drop the `Kernel` column; what remains describes the numeric fields.
      labels = line.split(",").slice(1).map((l) => l.trim());
      continue;
    }
    if (!labels || line.trim().length === 0) {
      continue;
    }
    const row = parseRow(line, labels);
    if (row) {
      rows.push(row);
    }
    // A non-row inside the table is skipped rather than ending it, so one odd line
    // does not truncate the rest.
  }
  return rows;
}

/**
 * One data row, given the column labels its header declared. Parsed right-to-left
 * because the name may contain commas; undefined when the trailing fields are not all
 * numeric, which is how a non-row line is rejected.
 */
function parseRow(line: string, labels: string[]): KernelTiming | undefined {
  const parts = line.split(",");
  if (labels.length === 0 || parts.length < labels.length + 1) {
    return undefined;
  }
  const values = parts.slice(-labels.length).map((p) => Number(p.trim()));
  if (values.some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  // Everything before the numeric fields, commas restored — the name.
  const name = unquote(parts.slice(0, parts.length - labels.length).join(","));
  if (name.length === 0) {
    return undefined;
  }
  return { name, columns: labels.map((label, i) => ({ label, value: values[i] })) };
}

/**
 * A timing value formatted for display. Integers take thousands separators, anything
 * else two decimals — the file's own values carry the distinction (counts and
 * nanoseconds are integers, shares are fractional), so no column name is needed.
 */
export function formatTimingValue(value: number): string {
  return Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Trim, then strip one layer of surrounding double quotes (as `stallCsv` does). */
function unquote(s: string): string {
  const t = s.trim();
  return t.length > 1 && t.startsWith("\"") && t.endsWith("\"") ? t.slice(1, -1) : t;
}
