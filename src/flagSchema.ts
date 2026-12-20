/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { runProfilerCapture, profilerCommand, showProfilerNotFound } from "./paths";
import {
  MetricGroupChoice,
  domainsReported,
  metricGroupChoices,
  parseMetricList
} from "./profilerLists";
import { hideRetiredFlags } from "./retiredFlags";

/** A single vtune-lite CLI option in the launcher schema. */
export interface FlagOption {
  name: string;
  alias?: string;
  type: "bool" | "string" | "int" | "enum" | "path" | "action";
  group: string;
  /** Name of the expected value (e.g. "session", "ranks"); used as an input placeholder. */
  valueHint?: string;
  default?: boolean | string | number;
  choices?: string[];
  /** Dynamic choice source, e.g. "metric-groups" (resolved by the extension). */
  choicesFrom?: string;
  pathKind?: "file" | "directory";
  /** Internal/deprecated flags: excluded from the form and the drift-guard. */
  hidden?: boolean;
  /** Flags mutually exclusive with this one (radio-style in the form). */
  conflictsWith?: string[];
  /** At least one of these flags must be active for this one to apply. */
  requires?: string[];
  help?: string;
  /**
   * Set by the extension when a flag cannot be used here; the form disables it and shows
   * {@link unavailableReason} as a red note. **Nothing writes it today** (the one rule that did
   * was removed), but the form and `flagValidate` still honour it, so it is kept for the next
   * rule needing a hard block. A `-g` list that failed is not one: that must not clear the value.
   */
  unavailable?: boolean;
  unavailableReason?: string;
  /**
   * Set by the extension: while `whenFlag` is active this flag is pinned to
   * `value` and shown read-only, because any other value would silently change
   * what vtune-lite collects. `whenFlag` already implies `value`, so the flag is
   * left off the command line while pinned. See {@link lockStallSamplingGroup}.
   */
  lockedValue?: { whenFlag: string; value: string; reason: string };
}

export interface FlagGroup {
  id: string;
  label: string;
}

export interface FlagSchema {
  schemaVersion: number;
  vtuneLiteVersion: string;
  build?: Record<string, number>;
  groups: FlagGroup[];
  flags: FlagOption[];
}

/** Coerce a stringified default from the tool's JSON dump to the type the form
 *  expects ("false" -> false, "50" -> 50); string/enum/path defaults stay strings. */
function coerceDefault(type: string, def: unknown): FlagOption["default"] {
  if (typeof def !== "string") {
    return def as FlagOption["default"];
  }
  if (type === "bool") {
    return def === "true";
  }
  if (type === "int") {
    return Number(def);
  }
  return def;
}

/** Normalize a freshly-parsed schema (from the live `--print-options-schema`
 *  dump) so downstream code sees typed defaults. */
function normalizeSchema(schema: FlagSchema): FlagSchema {
  for (const flag of schema.flags) {
    if (flag.default !== undefined) {
      flag.default = coerceDefault(flag.type, flag.default);
    }
  }
  return schema;
}

/**
 * Load the launcher flag schema from a live `vtune-lite --print-options-schema`,
 * so the form always matches the installed build (flags, defaults, group labels,
 * and relations all come straight from the tool). This is the single source of
 * truth — there is no bundled fallback, so a vtune-lite that predates
 * `--print-options-schema` is not supported. When vtune-lite cannot be found at
 * all, prompts the user to set `vtuneLite.path`. Throws on any failure (the
 * launcher callers catch and log).
 */
export async function loadSchema(): Promise<FlagSchema> {
  const bin = profilerCommand();
  // Runs through a setup-sourced shell (see runProfilerCapture) so the schema
  // load sees the same environment as an actual run and as the runtime-state
  // probe. Because that shell reports command-not-found as exit 127 (not an
  // ENOENT spawn error), "missing" is detected from the exit code.
  const res = await runProfilerCapture(["--print-options-schema"]);
  // `launchFailed` covers Docker mode, where `docker exec` reports vtune-lite never
  // running (stopped container, missing in-container executable), not a shell.
  if (res.launchFailed || res.errorCode === "ENOENT" || res.code === 127) {
    // stderr when the tool spoke, else the transcript, which is where a missing `docker`
    // shows up ("spawn docker ENOENT") rather than as an empty reason.
    await showProfilerNotFound(res.stderr.trim() || res.merged);
    throw new Error(`VTune Lite profiler not found: "${bin}"`);
  }
  if (res.code === 0) {
    try {
      return fillDynamicChoices(normalizeSchema(JSON.parse(res.stdout) as FlagSchema));
    } catch {
      // Ran and exited 0 but did not emit valid schema JSON — treat as unsupported.
    }
  }
  // A vtune-lite too old to know `--print-options-schema` (non-zero exit) or one
  // that produced unparseable output. There is no snapshot to fall back to.
  throw new Error(
    `The profiler at "${bin}" does not support --print-options-schema; update it to use the launcher.`
  );
}

/**
 * Attach the choices the tool's schema cannot carry itself.
 *
 * vtune-lite leaves `-g`'s list to the client (`choicesFrom: "metric-groups"`), the groups being
 * hardware-specific. The real list needs a capture and arrives later as its own message
 * ({@link loadMetricGroups}); attached here is the one name knowable without hardware,
 * `EuStallSampling`, so `--stall-sampling` composes on a machine that can enumerate nothing.
 *
 * `choicesFrom` is kept because it is what makes `flagValidate` allow an unlisted group, which is
 * required: the printer skips event-based groups, so no list we build can hold `--metric-query`'s.
 */
function fillDynamicChoices(schema: FlagSchema): FlagSchema {
  const groupFlag = schema.flags.find((f) => f.choicesFrom === "metric-groups");
  if (groupFlag) {
    groupFlag.choices = [EU_STALL_GROUP];
  }
  lockStallSamplingGroup(schema);
  return hideRetiredFlags(schema);
}

/** The metric groups a machine reports, for the launcher's `-g` control. */
export interface MetricGroupList {
  /** Name and domain in the tool's own order, `EuStallSampling` included. Never empty. */
  groups: MetricGroupChoice[];
  /**
   * True when the tool printed domains: the same tool whose `-g` takes a LIST, so it is what makes
   * the control a multi-select. Without it, form and listing hold to the one group vtune-lite accepts.
   */
  domainsReported: boolean;
  /** True when nothing could be enumerated, so the form can say so instead of implying a list. */
  failed: boolean;
  /** vtune-lite's own first diagnostic, for the log and the form's tooltip. */
  detail?: string;
}

/**
 * Ask the installed vtune-lite which metric groups its GPU has (`--metric-list`).
 *
 * Safe at any time: vtune-lite answers this action in `FinalizeParse` and exits before wiring up a
 * collector, so it needs no application and no mode. Describes device 0 only, and the container's
 * GPU in Docker mode.
 *
 * Unlike {@link loadSchema} it never prompts and never throws: a machine with no Level Zero must
 * still be able to compose a command line, so a failure is a note beside one control.
 */
export async function loadMetricGroups(setup?: string): Promise<MetricGroupList> {
  const res = await runProfilerCapture(["--metric-list"], setup);
  const parsed = parseMetricList(res.stdout, res.stderr);
  const groups = metricGroupChoices(parsed, [EU_STALL_GROUP]);
  // Not `isUsableListing`, which the info panel uses: it also requires `complete`, so one bad
  // line among a real capture's ~2900 would empty and disable the dropdown while the groups that
  // did parse are all still valid values.
  const failed = parsed.entries.length === 0;
  // Fall back to stderr only when nothing was printed: the POSIX capture also puts the setup
  // command's output there (invariant 8), so its first line is not reliably vtune-lite's.
  const detail = parsed.diagnostics[0] ?? (res.stdout.trim() ? undefined : res.stderr.trim().split("\n")[0]);
  const list = { groups, domainsReported: domainsReported(parsed), failed };
  return failed && detail ? { ...list, detail } : list;
}

/** The metric group that selects EU-stall sampling inside vtune-lite. */
export const EU_STALL_GROUP = "EuStallSampling";

/**
 * Pin `-g/--group` to `EuStallSampling` while `--stall-sampling` is on.
 *
 * vtune-lite's stall collection keys off the metric GROUP, not the flag:
 * `--stall-sampling` only *defaults* the group (`vtune_lite.cc` sets
 * `VTUNE_LITE_MetricGroup=EuStallSampling` **only when the group is empty**), and
 * everything downstream then tests `metric_group == "EuStallSampling"`
 * (`ze_metrics.h`, `tracer.cc`) to decide whether to collect stalls at all.
 *
 * So `--stall-sampling -g ComputeBasic` is accepted, runs, and yields a perf CSV
 * with no stall data, and `ComputeBasic` is the schema's own default for `-g`.
 * The locking flag is taken from `-g`'s `requires` list rather than hard-coded.
 *
 * Pinned, `-g` is not emitted at all (`composeArgs`, the form's preview): an empty
 * group is exactly what makes `--stall-sampling` select `EuStallSampling`, so
 * `--group EuStallSampling` beside it would only be noise on the command line.
 */
function lockStallSamplingGroup(schema: FlagSchema): void {
  const groupFlag = schema.flags.find((f) => f.choicesFrom === "metric-groups");
  const stallFlag = groupFlag?.requires?.find((r) => r.includes("stall"));
  if (!groupFlag || !stallFlag) {
    return;
  }
  groupFlag.lockedValue = {
    whenFlag: stallFlag,
    value: EU_STALL_GROUP,
    reason: `Implied by ${stallFlag}, which selects ${EU_STALL_GROUP} itself; any other group turns stall collection off.`
  };
}
