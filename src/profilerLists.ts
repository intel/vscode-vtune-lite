/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Readers for `--device-list` and `--metric-list`, printed by `PrintDeviceList` and
 * `PrintMetricList` in vtune-lite's `src/levelzero/ze_metrics.h`. Shapes transcribed from a real
 * capture (2.4.0 8a7f98e6, `Intel(R) Graphics` iGPU, Windows; 160 groups, 2812 metrics):
 *
 *     Device #0: [0:0:2.0] Intel(R) Graphics
 *     Group 0: RenderBasic (Render Metrics Basic)
 *     <TAB>Metric 0: GpuTime[ns] (Time elapsed on the GPU.) [UINT64, DURATION, RenderBasic]
 *
 * What the grammar has to survive:
 *
 * 1. Neither flag reports failure through its exit code: both exit 0 with no Level Zero, no
 *    device and no metrics-discovery, so the `[LEVEL] …` lines are the only signal, and they
 *    arrive on both streams. Hence the `stderr` parameter, which adds diagnostics, never an entry.
 * 2. `\r\n` on Windows, `\n` on Linux.
 * 3. Descriptions hold parentheses and commas, so a line is anchored on its own end rather than
 *    the first bracket. Safe because group and metric NAMES never contain a space.
 * 4. `[units]` is glued to the metric name and omitted when it has none.
 * 5. BDF is unpadded hex; the `oneprof` twin printer pads it, so both are accepted.
 * 6. `Group N` counts only printed groups (event-based ones are skipped), so it is a display
 *    index and the group NAME is the value. `Device #i` IS the id `--devices-to-sample` takes.
 * 7. A coming vtune-lite prints each group's L0 domain as a ` [Domain <n>]` suffix and takes a LIST in
 *    `-g`, groups pairing only across domains. No shipped build prints it, so `domain` is optional
 *    and every group falls in one null bucket, which keeps a list off a tool that takes one.
 *
 * As in `deviceTiming.ts`: locate by shape, skip a line that does not fit, never throw. A skip
 * clears {@link ListParse.complete}, the panel's cue to show the raw text instead.
 */

/** One device from `--device-list`. */
export interface ProfilerDevice {
  /** The printed `Device #<index>`: the id `--devices-to-sample` accepts. */
  index: number;
  /** PCI address as printed, lower-cased, so still padded for `oneprof`-shaped input. */
  bdf: string;
  /**
   * The same address zero-padded ("0000:00:02.0"), as `lspci` and sysfs write it. Not `pciId`:
   * `RunDevice.pciId` is a PCI *device* id ("0xE221"), which `--device-list` never prints.
   */
  address: string;
  /** Device name as Level Zero reports it, e.g. "Intel(R) Data Center GPU Max 1550". */
  name: string;
}

/** One metric inside a group. */
export interface ProfilerMetric {
  index: number;
  name: string;
  /** The `[units]` suffix, absent when vtune-lite printed none. */
  units?: string;
  description: string;
  /** L0 result type, e.g. "UINT64", "FLOAT32". */
  resultType: string;
  /** L0 metric type, e.g. "DURATION", "EVENT", "RATIO". */
  metricType: string;
}

/** One time-based metric group from `--metric-list`, with the metrics it holds. */
export interface ProfilerMetricGroup {
  /** Display index (note 6): shown, never used as a value. */
  index: number;
  /** The name `-g/--group` takes. */
  name: string;
  description: string;
  /**
   * L0's `zet_metric_group_properties_t::domain`: no two groups from one domain in a capture.
   * Undefined until the printer gains it (note 7). **Zero is a domain**, so test `!== undefined`:
   * `if (group.domain)` reclassifies domain 0 as unknown and looks like it works.
   */
  domain?: number;
  metrics: ProfilerMetric[];
}

/** One `-g/--group` choice: the name, the domain deciding what it pairs with, and the words. */
export interface MetricGroupChoice {
  name: string;
  /** As {@link ProfilerMetricGroup.domain}: undefined is its own bucket, 0 is a domain. */
  domain?: number;
  /** vtune-lite's own description, shown as the control is browsed. */
  description?: string;
}

/** The outcome of reading one listing. */
export interface ListParse<T> {
  entries: T[];
  /** vtune-lite's own `[LEVEL] …` lines, trimmed: the parsed stream's first, then stderr's. */
  diagnostics: string[];
  /** False when a line did not parse, so the caller shows the raw output instead. */
  complete: boolean;
}

/** Whether a listing can be drawn as one. Any machine without Level Zero fails this. */
export function isUsableListing<T>(parse: ListParse<T>): boolean {
  return parse.complete && parse.entries.length > 0;
}

/**
 * The choices a parsed `--metric-list` offers `-g/--group`, in vtune-lite's own order, which keeps the
 * named groups ahead of the ~140 `Ext<n>` ones; `extra` appends what needs no hardware to know
 * (`EuStallSampling`), with no domain, so it shares the null bucket.
 *
 * A SUGGESTION the caller must not enforce: the printer skips event-based groups while `-g` accepts
 * them, so `--metric-query`'s groups can never appear here.
 */
export function metricGroupChoices(
  parse: ListParse<ProfilerMetricGroup>,
  extra: string[] = []
): MetricGroupChoice[] {
  const choices: MetricGroupChoice[] = [];
  const seen = new Set<string>();
  const add = (choice: MetricGroupChoice): void => {
    if (seen.has(choice.name)) {
      return;
    }
    seen.add(choice.name);
    choices.push(choice);
  };
  for (const group of parse.entries) {
    const choice: MetricGroupChoice = { name: group.name };
    if (group.domain !== undefined) {
      choice.domain = group.domain;
    }
    if (group.description) {
      choice.description = group.description;
    }
    add(choice);
  }
  for (const name of extra) {
    add({ name });
  }
  return choices;
}

/** True when vtune-lite printed a domain for any group, which is what makes `-g` a list. */
export function domainsReported(parse: ListParse<ProfilerMetricGroup>): boolean {
  return parse.entries.some((group) => group.domain !== undefined);
}

/**
 * The names of a `-g`-shaped `value` that can be collected together, in the order given: the first
 * claimant of a domain keeps it and a later clash is dropped, duplicates included. `choices` supplies
 * the domains; a name the listing never offered shares the one null bucket with every group whose
 * domain vtune-lite did not print, which is what holds a shipped build to a single group.
 *
 * The launcher's webview holds the same rule to grey its options, but that copy is cosmetic: this is
 * the one enforced on a value arriving from a webview, which can claim anything. Pure and here rather
 * than in the panel so it can be tested (ARCHITECTURE.md section 5).
 */
export function collectableGroups(choices: MetricGroupChoice[], value: string): string[] {
  const domains = new Map<string, number | undefined>();
  for (const choice of choices) {
    domains.set(choice.name, choice.domain);
  }
  const claimed = new Set<string>();
  const kept: string[] = [];
  for (const name of value.split(",").map((part) => part.trim())) {
    if (name === "") {
      continue;
    }
    const domain = domains.get(name);
    // `domain === 0` is a domain: a truthiness test here would bucket it with the unknowns.
    const key = domain !== undefined ? `d${domain}` : "unknown";
    if (claimed.has(key)) {
      continue;
    }
    claimed.add(key);
    kept.push(name);
  }
  return kept;
}

/** A `[WARNING] …`, `[ERROR] …` or `[INFO] …` line, whichever level vtune-lite used. */
const DIAGNOSTIC_RE = /^\[[A-Z]+\]/;

/** `Device #0: [0:3b:0.0] Intel(R) Data Center GPU Max 1550`, padded hex accepted too. */
const DEVICE_RE = /^Device #(\d+): \[([\da-f]+):([\da-f]+):([\da-f]+)\.([\da-f]+)\] (.+)$/i;

/**
 * `Group 0: ComputeBasic (Compute Metrics Basic)`, plus the ` [Domain 3]` suffix a coming vtune-lite
 * adds (note 7). The greedy description backtracks to the last `)` before the suffix, so a
 * description holding parentheses parses either way.
 */
const GROUP_RE = /^Group (\d+): (\S+) \((.*)\)(?:\s*\[Domain (\d+)\])?$/;

/**
 * `\tMetric 0: GpuTime[ns] (Time elapsed …) [UINT64, DURATION, ComputeBasic]`.
 *
 * The name is lazy so the optional `[units]` wins over swallowing it. The last field repeats the
 * enclosing group's name, so it is matched and dropped.
 */
const METRIC_RE =
  /^[ \t]*Metric (\d+): (\S+?)(?:\[([^\][]*)\])? \((.*)\) \[([^,\]]+), ([^,\]]+), ([^\]]*)\]$/;

/** Split on either platform's newline (note 2), and drop trailing whitespace. */
function textLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, ""));
}

/**
 * Append vtune-lite's own `[LEVEL] …` lines from `text` to `into`.
 *
 * "Its own" is an assumption on stderr: the POSIX capture redirects the setup command's stdout
 * there (invariant 8), so a setvars printing `[INFO] …` is listed as vtune-lite's. Better than
 * dropping the only failure signal these flags have.
 */
function collectDiagnostics(text: string, into: string[]): void {
  for (const line of textLines(text)) {
    const trimmed = line.trim();
    if (DIAGNOSTIC_RE.test(trimmed)) {
      into.push(trimmed);
    }
  }
}

/** Pad a printed hex field to `width`, leaving an already-wider one alone. */
function padHex(field: string, width: number): string {
  const lower = field.toLowerCase();
  return lower.length >= width ? lower : "0".repeat(width - lower.length) + lower;
}

/**
 * Read `--device-list` output. `stderr` is swept for diagnostics only: with no Level Zero it
 * carries the whole explanation while stdout is empty.
 */
export function parseDeviceList(text: string, stderr?: string): ListParse<ProfilerDevice> {
  const entries: ProfilerDevice[] = [];
  const diagnostics: string[] = [];
  let complete = true;

  for (const line of textLines(text)) {
    if (line.trim().length === 0) {
      continue;
    }
    if (DIAGNOSTIC_RE.test(line.trim())) {
      diagnostics.push(line.trim());
      continue;
    }
    const m = DEVICE_RE.exec(line);
    if (!m) {
      // Keeps the devices that did parse; only says the listing is not everything.
      complete = false;
      continue;
    }
    entries.push({
      index: Number(m[1]),
      bdf: `${m[2]}:${m[3]}:${m[4]}.${m[5]}`.toLowerCase(),
      address: `${padHex(m[2], 4)}:${padHex(m[3], 2)}:${padHex(m[4], 2)}.${m[5].toLowerCase()}`,
      name: m[6].trim()
    });
  }
  if (stderr) {
    collectDiagnostics(stderr, diagnostics);
  }
  return { entries, diagnostics, complete };
}

/**
 * Read `--metric-list` output: a group header followed by its indented metric lines. `stderr` as
 * in {@link parseDeviceList}, and where the "no metrics found" pair lands.
 */
export function parseMetricList(text: string, stderr?: string): ListParse<ProfilerMetricGroup> {
  const entries: ProfilerMetricGroup[] = [];
  const diagnostics: string[] = [];
  let complete = true;
  let current: ProfilerMetricGroup | undefined;

  for (const line of textLines(text)) {
    if (line.trim().length === 0) {
      continue;
    }
    if (DIAGNOSTIC_RE.test(line.trim())) {
      diagnostics.push(line.trim());
      continue;
    }
    const group = GROUP_RE.exec(line);
    if (group) {
      current = {
        index: Number(group[1]),
        name: group[2],
        description: group[3],
        metrics: []
      };
      // Absent for every build that does not print it yet; `Number("0")` is 0, a real domain.
      if (group[4] !== undefined) {
        current.domain = Number(group[4]);
      }
      entries.push(current);
      continue;
    }
    const metric = METRIC_RE.exec(line);
    // Dropped without an owning header: inventing a group would put a name on the form that
    // vtune-lite never printed.
    if (!metric || !current) {
      complete = false;
      continue;
    }
    const parsed: ProfilerMetric = {
      index: Number(metric[1]),
      name: metric[2],
      description: metric[4],
      resultType: metric[5],
      metricType: metric[6]
    };
    if (metric[3]) {
      parsed.units = metric[3];
    }
    current.metrics.push(parsed);
  }
  if (stderr) {
    collectDiagnostics(stderr, diagnostics);
  }
  return { entries, diagnostics, complete };
}
