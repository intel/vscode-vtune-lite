/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

// Coverage for the `--device-list` / `--metric-list` readers. Every fixture is an exact excerpt of
// a real capture, so the tab indent, the glued `[units]` and the nested parentheses are the ones
// the extension has to parse (invariant 21):
//
//   - the listings and the assertion abort: profiler 2.4.0 (8a7f98e6) on Windows, one
//     `Intel(R) Graphics` iGPU, whose `--metric-list` printed 160 groups and 2812 metrics;
//   - the two-device listing: what `PrintDeviceList` prints on a two-tile Max 1550, zero padded
//     as `oneprof`'s twin printer writes it;
//   - the no-hardware diagnostics: 2.4.0 on Linux with no Intel GPU, empty stdout and those two
//     stderr lines. Windows prints the first alone, the `/proc/sys/…` hint being `#ifndef _WIN32`.
//
// Both line endings are exercised here, not in the integration suite: these are string cases, so
// one OS proves the other.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  collectableGroups,
  domainsReported,
  isUsableListing,
  metricGroupChoices,
  parseDeviceList,
  parseMetricList
} from "../src/profilerLists";

/** One device, as this machine's iGPU prints it: unpadded hex, no `0x`. */
const ONE_DEVICE = "Device #0: [0:0:2.0] Intel(R) Graphics\n";

/** Two tiles of a Max 1550, the multi-device case `--devices-to-sample 0,1` exists for. */
const TWO_DEVICES =
  "Device #0: [0:3b:0.0] Intel(R) Data Center GPU Max 1550\n" +
  "Device #1: [0:9a:0.0] Intel(R) Data Center GPU Max 1550\n";

/** The first two groups of the real listing, trimmed to the metrics that matter here:
 *  ns units, a percent, no units at all, a nested `(…)`, and a comma in a description. */
const METRIC_LIST = [
  "Group 0: RenderBasic (Render Metrics Basic)",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, RenderBasic]",
  "\tMetric 9: GpuBusy[%] (The percentage of time in which the GPU has been processing GPU commands.) [FLOAT32, DURATION, RenderBasic]",
  "\tMetric 24: PixelsFailingPostPsTests[pixels] (The total number of pixels dropped on post-PS alpha, stencil, or depth tests.) [UINT64, EVENT, RenderBasic]",
  "\tMetric 27: SamplerTexels[texels] (The total number of texels seen on input (with 2x2 accuracy) in all sampler units.) [UINT64, EVENT, RenderBasic]",
  "\tMetric 42: ContextIdValid (When set indicates render context is valid) [BOOL8, FLAG, RenderBasic]",
  "Group 1: ComputeBasic (Compute Metrics Basic)",
  "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, ComputeBasic]",
  "\tMetric 1: GpuCoreClocks[cycles] (The total number of GPU core clocks elapsed during the measurement.) [UINT64, EVENT, ComputeBasic]",
  ""
].join("\n");

/** Linux, no Intel GPU: stdout empty, both lines on stderr, and STILL exit 0. */
const NO_L0_LINUX =
  "[ERROR] Failed to initialize Level Zero runtime\n" +
  "[INFO] Please ensure that either /proc/sys/dev/i915/perf_stream_paranoid or " +
  "/proc/sys/dev/xe/observation_paranoid is set to 0.\n";

/** The same failure on Windows: one line, the hint being compiled out. */
const NO_L0_WINDOWS = "[ERROR] Failed to initialize Level Zero runtime\r\n";

/** L0 came up but the metrics-discovery packages are missing (`PrintMetricList`, stderr). */
const NO_METRICS =
  "[WARNING] No metrics found (status = 0x78000001) group_count = 0\n" +
  "[INFO] Please make sure the intel-metrics-discovery and intel-metrics-library packages are installed.\n";

/** Rewrite a fixture the way a Windows `std::endl` would have written it. */
function crlf(text: string): string {
  return text.replace(/\n/g, "\r\n");
}

test("a device line yields the index --devices-to-sample takes, plus both address forms", () => {
  const parsed = parseDeviceList(ONE_DEVICE);
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.entries, [
    {
      index: 0,
      // As printed: hex, no `0x`, no padding.
      bdf: "0:0:2.0",
      // Canonical, so it can be compared with what lspci and sysfs show.
      address: "0000:00:02.0",
      name: "Intel(R) Graphics"
    }
  ]);
});

test("both line endings parse the same, on both listings", () => {
  assert.deepEqual(parseDeviceList(crlf(TWO_DEVICES)), parseDeviceList(TWO_DEVICES));
  assert.deepEqual(parseMetricList(crlf(METRIC_LIST)), parseMetricList(METRIC_LIST));
  // And the name does not keep a stray `\r`, which is what a plain `split("\n")` would do.
  assert.equal(parseDeviceList(crlf(TWO_DEVICES)).entries[1].name, "Intel(R) Data Center GPU Max 1550");
});

test("two devices keep their printed indices", () => {
  const parsed = parseDeviceList(TWO_DEVICES);
  assert.deepEqual(
    parsed.entries.map((d) => `${d.index}=${d.bdf}`),
    ["0=0:3b:0.0", "1=0:9a:0.0"]
  );
  assert.deepEqual(
    parsed.entries.map((d) => d.address),
    ["0000:3b:00.0", "0000:9a:00.0"]
  );
});

test("an already zero-padded BDF is accepted, as oneprof's twin printer writes it", () => {
  const parsed = parseDeviceList("Device #0: [0000:3B:00.0] Intel(R) Data Center GPU Max 1550\n");
  assert.equal(parsed.complete, true);
  assert.equal(parsed.entries[0].address, "0000:3b:00.0");
  // Lower-cased but otherwise as printed, padding included.
  assert.equal(parsed.entries[0].bdf, "0000:3b:00.0");
});

test("groups carry their metrics, and the units suffix is split off the name", () => {
  const parsed = parseMetricList(METRIC_LIST);
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(
    parsed.entries.map((g) => `${g.index}:${g.name} (${g.description}) x${g.metrics.length}`),
    ["0:RenderBasic (Render Metrics Basic) x5", "1:ComputeBasic (Compute Metrics Basic) x2"]
  );
  const [time, busy, pixels, texels, valid] = parsed.entries[0].metrics;
  assert.deepEqual(time, {
    index: 0,
    name: "GpuTime",
    units: "ns",
    description: "Time elapsed on the GPU during the measurement.",
    resultType: "UINT64",
    metricType: "DURATION"
  });
  // `percent` is printed as `%`, which the name must not keep.
  assert.equal(busy.name, "GpuBusy");
  assert.equal(busy.units, "%");
  assert.equal(busy.resultType, "FLOAT32");
  // A comma inside the description does not shift the trailing three fields.
  assert.equal(
    pixels.description,
    "The total number of pixels dropped on post-PS alpha, stencil, or depth tests."
  );
  assert.equal(pixels.metricType, "EVENT");
  // Nor does a nested `(…)`: the grammar is anchored on the end of the line.
  assert.equal(
    texels.description,
    "The total number of texels seen on input (with 2x2 accuracy) in all sampler units."
  );
  assert.equal(texels.units, "texels");
  // No units printed at all, so the field is absent rather than empty.
  assert.equal(valid.name, "ContextIdValid");
  assert.equal("units" in valid, false);
  assert.equal(valid.resultType, "BOOL8");
  assert.equal(valid.metricType, "FLAG");
});

test("a description holding a bracket still parses", () => {
  // Not in the 2812-line capture, which holds no bracket in any description. Constructed,
  // because the anchored grammar exists for exactly this and nothing else proves it.
  const parsed = parseMetricList(
    "Group 0: Ext1 (Ext1)\n" +
      "\tMetric 0: Foo[ns] (Reads reg[3] and reg[4].) [UINT64, EVENT, Ext1]\n"
  );
  assert.equal(parsed.complete, true);
  assert.equal(parsed.entries[0].metrics[0].description, "Reads reg[3] and reg[4].");
  assert.equal(parsed.entries[0].metrics[0].units, "ns");
});

test("a space-indented metric line parses like a tab-indented one", () => {
  const tabbed = parseMetricList(METRIC_LIST);
  const spaced = parseMetricList(METRIC_LIST.replace(/\t/g, "    "));
  assert.deepEqual(spaced, tabbed);
});

test("the no-Level-Zero diagnostics are kept, on either platform's stream split", () => {
  // stdout is empty and the exit code is 0, so these lines are the whole story.
  const linux = parseDeviceList("", NO_L0_LINUX);
  assert.deepEqual(linux.entries, []);
  assert.equal(linux.complete, true);
  assert.deepEqual(linux.diagnostics, [
    "[ERROR] Failed to initialize Level Zero runtime",
    "[INFO] Please ensure that either /proc/sys/dev/i915/perf_stream_paranoid or " +
      "/proc/sys/dev/xe/observation_paranoid is set to 0."
  ]);
  // One line on Windows, so nothing may key off the pair.
  const windows = parseMetricList("", NO_L0_WINDOWS);
  assert.deepEqual(windows.entries, []);
  assert.deepEqual(windows.diagnostics, ["[ERROR] Failed to initialize Level Zero runtime"]);
});

test("a warning on stdout is a diagnostic, not an unparsed line", () => {
  // `PrintDeviceList` and `PrintMetricList` both write this one to stdout.
  const parsed = parseDeviceList("[WARNING] No Level Zero devices found\n");
  assert.deepEqual(parsed.entries, []);
  assert.deepEqual(parsed.diagnostics, ["[WARNING] No Level Zero devices found"]);
  // Complete: nothing failed to parse, there was simply nothing to list.
  assert.equal(parsed.complete, true);
});

test("the no-metrics pair survives with its status code", () => {
  const parsed = parseMetricList("", NO_METRICS);
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.diagnostics.length, 2);
  assert.match(parsed.diagnostics[0], /No metrics found \(status = 0x78000001\) group_count = 0$/);
});

test("stdout diagnostics come before stderr ones", () => {
  const parsed = parseMetricList("[WARNING] No Level Zero devices found\n", NO_METRICS);
  assert.match(parsed.diagnostics[0], /No Level Zero devices found/);
  assert.match(parsed.diagnostics[1], /No metrics found/);
});

test("a line that does not fit clears complete but keeps what parsed", () => {
  const parsed = parseDeviceList(`${ONE_DEVICE}Device #1: no address here\n`);
  assert.equal(parsed.complete, false);
  assert.equal(parsed.entries.length, 1);
  const groups = parseMetricList(`${METRIC_LIST}Group 2 ComputeOverview\n`);
  assert.equal(groups.complete, false);
  assert.equal(groups.entries.length, 2);
});

test("a metric line before any group header is dropped, not adopted", () => {
  // Inventing a group would put a name on the launcher form that vtune-lite never printed.
  const parsed = parseMetricList(
    "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU during the measurement.) [UINT64, DURATION, RenderBasic]\n"
  );
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.complete, false);
});

test("an assertion abort reads as unparsed output, not as a listing", () => {
  // Real: `VTUNE_LITE_DeviceId=1` on a single-device box. `PTI_ASSERT` is on in release
  // builds, so the process dies with this on stderr and nothing on stdout.
  const parsed = parseMetricList(
    "",
    "Assertion failed: device_id < device_list.size(), file " +
      "C:\\src\\vtune-lite\\src\\levelzero\\ze_metrics.h, line 108\r\n"
  );
  assert.deepEqual(parsed.entries, []);
  // Not a `[LEVEL]` line, so it is not passed off as one of vtune-lite's own diagnostics.
  assert.deepEqual(parsed.diagnostics, []);
});

test("group choices keep vtune-lite's order, with the extras appended", () => {
  // The tool prints the named groups first and ~140 `Ext<n>` ones after, so its order is worth
  // keeping: sorting would put ComputeBasic between Ext1007 and Ext102 in the dropdown.
  // Each choice carries what the form shows while the list is browsed: the name, the description,
  // and the domain when there is one. The appended extra has neither.
  assert.deepEqual(metricGroupChoices(parseMetricList(METRIC_LIST), ["EuStallSampling"]), [
    { name: "RenderBasic", description: "Render Metrics Basic" },
    { name: "ComputeBasic", description: "Compute Metrics Basic" },
    { name: "EuStallSampling" }
  ]);
});

test("an extra the hardware also reports is not listed twice", () => {
  // Whether `zetMetricGroupGet` exposes EuStallSampling depends on the device, so both cases
  // have to come out with one entry.
  const parsed = parseMetricList(
    "Group 0: EuStallSampling (EU Stall Sampling)\n" +
      "\tMetric 0: Active[events] (Active cycles.) [UINT64, EVENT, EuStallSampling]\n" +
      "Group 1: ComputeBasic (Compute Metrics Basic)\n"
  );
  assert.deepEqual(metricGroupChoices(parsed, ["EuStallSampling"]), [
    { name: "EuStallSampling", description: "EU Stall Sampling" },
    { name: "ComputeBasic", description: "Compute Metrics Basic" }
  ]);
});

test("a failed or empty listing still offers the extras", () => {
  // The `-g` pin needs EuStallSampling to exist as a choice even on a machine that could not
  // enumerate anything, or `--stall-sampling` could not be composed at all.
  assert.deepEqual(metricGroupChoices(parseMetricList("", NO_L0_LINUX), ["EuStallSampling"]), [
    { name: "EuStallSampling" }
  ]);
  assert.deepEqual(metricGroupChoices(parseMetricList("")), []);
});

test("the domain suffix a coming vtune-lite prints is read, and zero is a domain", () => {
  // The agreed upstream format; no shipped build prints it yet. Domain 0 is the trap: anything
  // testing truthiness would file it under "unknown" and pair it with everything.
  const parsed = parseMetricList(
    [
      "Group 0: RenderBasic (Render Metrics Basic) [Domain 0]",
      "\tMetric 0: GpuTime[ns] (Time elapsed on the GPU.) [UINT64, DURATION, RenderBasic]",
      "Group 1: ComputeBasic (Compute Metrics Basic) [Domain 3]",
      "Group 2: Sampler (The sampler (with 2x2 accuracy) set) [Domain 3]",
      "Group 3: NoDomainHere (Older printer, no suffix)",
      ""
    ].join("\n")
  );
  assert.equal(parsed.complete, true);
  assert.deepEqual(
    parsed.entries.map((g) => `${g.name}=${g.domain}`),
    ["RenderBasic=0", "ComputeBasic=3", "Sampler=3", "NoDomainHere=undefined"]
  );
  // A description holding `)` still ends where the suffix begins.
  assert.equal(parsed.entries[2].description, "The sampler (with 2x2 accuracy) set");
  assert.equal("domain" in parsed.entries[3], false);
  assert.equal(domainsReported(parsed), true);
  // The choice list carries the domain, and the extra joins the null bucket.
  assert.deepEqual(metricGroupChoices(parsed, ["EuStallSampling"]), [
    { name: "RenderBasic", domain: 0, description: "Render Metrics Basic" },
    { name: "ComputeBasic", domain: 3, description: "Compute Metrics Basic" },
    { name: "Sampler", domain: 3, description: "The sampler (with 2x2 accuracy) set" },
    { name: "NoDomainHere", description: "Older printer, no suffix" },
    { name: "EuStallSampling" }
  ]);
});

test("today's listing reports no domains at all", () => {
  // Which is what confines the view to one group: every group shares the null bucket.
  const parsed = parseMetricList(METRIC_LIST);
  assert.equal(domainsReported(parsed), false);
  assert.deepEqual(parsed.entries.map((g) => g.domain), [undefined, undefined]);
  assert.equal(domainsReported(parseMetricList("", NO_L0_LINUX)), false);
});

test("empty input is complete and empty", () => {
  for (const parsed of [parseDeviceList(""), parseMetricList(""), parseDeviceList("\r\n\n")]) {
    assert.deepEqual(parsed.entries, []);
    assert.deepEqual(parsed.diagnostics, []);
    assert.equal(parsed.complete, true);
  }
});

test("a listing is only usable when it is whole, entries alone are not enough", () => {
  // The case the panel's raw fallback exists for, and the one that separates it from
  // `loadMetricGroups`: entries DID parse, but a line was dropped, so the table would be
  // quietly short and the raw output is shown instead.
  const partial = parseDeviceList(
    ["Device #0: [0:0:2.0] Intel(R) Graphics", "Device #1 no colon here"].join("\n")
  );
  assert.equal(partial.entries.length, 1);
  assert.equal(partial.complete, false);
  assert.equal(isUsableListing(partial), false);

  assert.equal(isUsableListing(parseDeviceList("Device #0: [0:0:2.0] Intel(R) Graphics")), true);
  // Whole, but nothing listed: the no-hardware case, also unusable.
  assert.equal(isUsableListing(parseDeviceList("", NO_L0_LINUX)), false);
});

// The domain rule, at the boundary that enforces it. The launcher's webview greys the options it
// would reject, but a greyed option is decoration in both components (vscode-multi-select toggles one
// regardless), so this is the copy that decides, and the only one a test can reach.
test("groups sharing a domain cannot be collected together, and 0 is a domain", () => {
  const choices = [
    { name: "RenderBasic", domain: 0 },
    { name: "ComputeBasic", domain: 1 },
    { name: "GpuBusyness", domain: 0 },
    { name: "AsyncCompute", domain: 2 }
  ];

  // Domain 0 is a real domain: a truthiness test would file RenderBasic under "unknown" and let it
  // pair with anything, which is the whole trap this rule has.
  assert.deepEqual(collectableGroups(choices, "RenderBasic,GpuBusyness"), ["RenderBasic"]);
  assert.deepEqual(collectableGroups(choices, "RenderBasic,ComputeBasic,AsyncCompute"), [
    "RenderBasic",
    "ComputeBasic",
    "AsyncCompute"
  ]);

  // Order decides which one keeps the domain: the first claimant wins, so the reader's earlier pick
  // survives and the clashing one is dropped, not the other way round.
  assert.deepEqual(collectableGroups(choices, "GpuBusyness,RenderBasic"), ["GpuBusyness"]);

  // A replay of a value a tool once allowed, trimmed to what can actually be collected.
  assert.deepEqual(collectableGroups(choices, "RenderBasic,GpuBusyness,ComputeBasic"), [
    "RenderBasic",
    "ComputeBasic"
  ]);
});

test("with no domains reported every group shares one bucket, so only one survives", () => {
  // What a shipped vtune-lite prints, and why the form holds to a single group: nothing distinguishes
  // the groups, so no pair can be promised collectable.
  const plain = metricGroupChoices(parseMetricList(METRIC_LIST), ["EuStallSampling"]);
  assert.equal(domainsReported(parseMetricList(METRIC_LIST)), false);
  assert.deepEqual(collectableGroups(plain, "ComputeBasic,RenderBasic"), ["ComputeBasic"]);

  // A name the listing never offered goes in that same bucket: vtune-lite accepts groups it does not
  // print, so one is kept rather than dropped, but it cannot pair with an unknown-domain group.
  assert.deepEqual(collectableGroups(plain, "TypedByHand"), ["TypedByHand"]);
  assert.deepEqual(collectableGroups([{ name: "A", domain: 3 }], "A,TypedByHand"), ["A", "TypedByHand"]);
  assert.deepEqual(collectableGroups([], "OneUnknown,AnotherUnknown"), ["OneUnknown"]);
});

test("a -g value is taken apart the way a command line spells it", () => {
  const choices = [
    { name: "A", domain: 0 },
    { name: "B", domain: 1 }
  ];
  // Blanks and stray commas come from typing in a creatable combobox; a repeat is the same claim
  // twice, so it collapses rather than appearing twice on the command line.
  assert.deepEqual(collectableGroups(choices, " A , B "), ["A", "B"]);
  assert.deepEqual(collectableGroups(choices, "A,,B,"), ["A", "B"]);
  assert.deepEqual(collectableGroups(choices, "A,A"), ["A"]);
  assert.deepEqual(collectableGroups(choices, ""), []);
  assert.deepEqual(collectableGroups(choices, " , "), []);
});
