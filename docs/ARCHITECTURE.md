# Architecture: a code map of the VTune Lite VS Code extension

Where to make a change, and why the code is split the way it is. Read section 1 and 2, then
jump to the flow you are touching.

One companion document:
[`architecture/perfetto-webview-mechanism.pdf`](architecture/perfetto-webview-mechanism.pdf),
the Perfetto embedding diagrammed in depth. This file is the map; that is the one deep dive.

Diagrams are Mermaid. GitHub renders them inline; VS Code's built-in Markdown preview needs
the "Markdown Preview Mermaid Support" extension.

1. [The one idea](#1-the-one-idea)
2. [One capture, end to end](#2-one-capture-end-to-end)
3. [Activation, and what owns what](#3-activation-and-what-owns-what)
4. [The modules](#4-the-modules)
5. [The layering rule](#5-the-layering-rule-read-this-one)
6. [Flow: launch a run](#6-flow-launch-a-run) (and [the Docker fork](#the-docker-fork))
7. [Flow: discover results](#7-flow-discover-results)
8. [Flow: open a trace in Perfetto](#8-flow-open-a-trace-in-perfetto)
9. [Flow: the EU-stall report](#9-flow-the-eu-stall-report)
10. [Flow: the metrics drilldown](#10-flow-the-metrics-drilldown-perf-captures)
11. [The webview surfaces](#11-the-webview-surfaces)
12. [Manifest to code](#12-manifest-to-code)
13. [How to add X](#13-how-to-add-x)
14. [Build, test, release](#14-build-test-release)
15. [Invariants and traps](#15-invariants-and-traps)

---

## 1. The one idea

**The extension never profiles anything.** vtune-lite does. The extension:

1. **composes** a `vtune-lite` command line from a schema the tool itself prints, and runs it in
   an integrated terminal,
2. **reads** the files vtune-lite wrote into a result directory,
3. **renders** them: a tree, an embedded Perfetto timeline, an EU-stall report, a metrics
   drilldown.

So almost every module sits on one of three boundaries:

| Boundary | What crosses it | Owned by |
| --- | --- | --- |
| The vtune-lite install | the binary and its `--print-options-schema`, for launching only | `paths.ts`, `flagSchema.ts`, `execContext.ts` |
| The result directory on disk | `run_config.json`, `*.txt` reports, `chrome_trace.{json,pftrace}`, `metrics/metrics_<N>.csv` with its `metrics/kernelinfo_<N>.csv`, `asm/*.asm` | `runDiscovery.ts`, `stallCsv.ts`, `perfMetricsCsv.ts`, `kernelInfoCsv.ts`, `kernelAsm.ts`, `deviceTiming.ts`, `metricsCsv.ts`, `traceFormat.ts` |
| A webview | HTML built in TypeScript, assets under `media/`, `postMessage` both ways | `launcherPanel.ts`, `perfettoPanel.ts`, `stallReportPanel.ts`, `infoPanel.ts`, `perfDrilldownPanel.ts`, `asmViewPanel.ts` |

Two consequences worth internalizing before editing anything:

- **The on-disk layout is an external contract.** vtune-lite decides it. When a capture stops
  showing up, the bug is almost always in `runDiscovery.ts` or in one of the format
  predicates, not in the tree.
- **Nothing is bundled that the tool can tell us.** The launcher's whole form comes from
  `vtune-lite --print-options-schema` at runtime. There is no fallback schema, on purpose: a
  form that disagrees with the installed vtune-lite is worse than no form.

---

## 2. One capture, end to end

Four stages, and the modules that own each. Every arrow is something the extension **does**,
not an import: per-module dependencies are in section 4, and the one rule that constrains them
is section 5.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 460}}}%%
flowchart TB
  C["<b>1. Compose the command line</b><br/>launcherPanel · flagSchema · commandCompose"]
  R["<b>2. Hand it to a shell</b><br/>terminalRun · execContext · paths"]
  UT["<b>vtune-lite</b><br/>on this machine, or inside a container"]
  DISK[("<b>a result directory</b><br/>run_config.json · reports · traces · metrics CSVs")]
  D["<b>3. Model what landed on disk</b><br/>runDiscovery · traceFormat · resultsTree"]
  V1["<b>4. perfettoPanel</b><br/>the timeline"]
  V2["<b>4. stallReportPanel</b><br/>the EU-stall report"]
  V3["<b>4. perfDrilldownPanel</b><br/>the metrics drilldown"]

  C -->|"the composed line"| R
  R -->|runs| UT
  UT -->|writes| DISK
  DISK -->|"scanned on demand"| D
  D --> V1 & V2 & V3
  D -.->|"replay seeds the form again"| C
```

Reading it as a debugging aid: a wrong command line is stage 1 or 2, a capture that does not
appear is stage 3, and a viewer that opens empty is stage 4 looking at something stage 3
mis-modelled. Sections 6 to 10 expand one stage each.

Three things the spine leaves out, all of them real:

- **`extension.ts` wires all four stages** and is the only module that registers a command.
  It is the subject of section 3.
- **Only stages 1 and 2 need the vtune-lite install.** Stages 3 and 4 read the result directory
  and nothing else: the merge (`mergeTraceCore.ts`), the EU-stall report and the metrics
  drilldown are all in-process readers of what vtune-lite wrote. A result folder copied from
  another machine opens whole, with no vtune-lite, Python or helper script here.
- **Stage 4 is not a dead end.** The stall report jumps to source through
  `command:vtuneLite.openSourceRef`, and a trace's per-kernel link can open either the metrics
  drilldown or the stall report (section 8).

### Directory layout

```
src/                    every TypeScript module, no subdirectories (see section 4)
test/                   node:test files; section 4 has the module-to-test mapping
  integration/          mocha files for the Extension Development Host (section 5)
media/
  launcher/             launcher.js + launcher.css        (webview: vtuneLite.launcher)
  perfetto/             perfetto.js                       (webview: vtuneLite.perfetto)
  running/              running.js + running.css          (webview: vtuneLite.running)
  stallReport/          stallReport.js + stallReport.css  (webview: vtuneLite.stallReport)
  welcome/              welcome.css                       (webview: vtuneLite.welcome)
  whatsNew/             whatsNew.css                      (webview: vtuneLite.whatsNew)
  vendor/               GENERATED, gitignored: npm run vendor copies these from node_modules
  readme/               the README's screenshots, loaded from the repository: .vscodeignore keeps them out of the VSIX
  icon.png              marketplace icon (package.json "icon"), the official VTune logo as is
  activity_bar_icon.svg the side bar's icon (package.json viewsContainers and views), the VTune logo in one color
docs/
  ARCHITECTURE.md       this file
  architecture/perfetto-webview-mechanism.pdf
  extension-overview.pdf   feature walkthrough with screenshots
scripts/copy-vendor.mjs vendors the webview assets into media/vendor
.vscode-test.mjs        harness config for test/integration/
.github/workflows/      INTERNAL REPOSITORY ONLY, absent from the public tree (section 14):
                        build.yml (its `windows` job dispatch-only), integration.yml (push
                        and PR), release.yml (v* tags only) and audit.yml (nightly npm
                        audit: one issue, assigned to AUDIT_ASSIGNEES on failure)
.gitattributes          pins every text file to LF: see invariant 23
out/  out-test/  *.vsix GENERATED, gitignored
.vscode-test/           GENERATED, gitignored: the downloaded VS Code build + its user-data
```

Only the rendered PDFs are committed; the editable sources for both are kept outside this
repo, by design. Changing a diagram therefore means regenerating the PDF and committing that,
not editing anything here.

---

## 3. Activation, and what owns what

`package.json` has `"activationEvents": []`, so activation is implicit: VS Code derives it
from `contributes`, and in practice opening the VTune Lite activity-bar container activates the
extension.

`activate(context)` in `src/extension.ts` is the only wiring point. In order:

1. the `VTune Lite` log channel (`createOutputChannel(…, { log: true })`, so VS Code stamps,
   levels and persists it) and its banner: the versions and every setting, first, so the log
   says what produced the rest of it,
2. `ResultsTreeProvider` + `createTreeView("vtuneLite.results")`,
3. `provider.onDidReread` to `StallReportPanel.invalidateAll()` (a re-capture into the same
   directory rewrites the CSVs an open report was rendered from),
4. the two local closures `selectInTree` and `syncActiveEditor`,
5. two of the three events that drive tree follow-along: `StallReportPanel.onDidActivate` and
   `window.onDidChangeActiveTextEditor`,
6. `syncActiveEditor()` once, imperatively, because a window reload can already have a result
   file open and no event fires for it,
7. `PerfettoPanel`, and immediately its `onDidActivate` (the third follow-along event: a trace
   lives in a webview, which no text-editor event ever mentions),
8. `vtuneLite.hasResults` (see section 12) and `WelcomeView`, then the `openResults(dir)`
   closure the launcher calls back into, which is also what records a result in the welcome
   page's recent list, then `LauncherPanel`,
9. `perfetto.setMetricsLinkHandler(...)`, which routes a kernel's per-kernel link to the stall
   report or the metrics drilldown by the run's own flags,
10. the status bar, the `refreshRuntime` closure, the command registrations, the first
    `refreshRuntime()` (not awaited), and `onDidChangeConfiguration`, which has **three**
    branches: any `vtuneLite.*` change re-probes the runtime state; a `vtuneLite.docker.*`
    change additionally disposes the launcher, because an open form describes one mode (its
    schema came from that mode's vtune-lite, and its titles and result-directory preview name
    that side); and a `vtuneLite.session.*` change **updates** the open launcher instead
    (`notifySessionSetting`), a stale `--session` in the preview not being worth a form the
    reader has half filled in,
11. the first-start timer, `WALKTHROUGH_OPEN_DELAY_MS` after activation and not in a test host.
    It awaits the walkthrough, once per profile (section 12), then What's New, once per new version
    (`whatsNewPanel.showWhatsNewOnStart`). One timer awaiting both, not two equal ones, because on
    equal timers which page ends up in front is a race. After a first installation What's New is
    the page in front and the walkthrough waits in the tab beside it, one click away through the
    page's "Get Started" link,
12. and last, in a test host only, the `ExtensionTestApi` return (section 5, invariant 27).

The module-level singletons live here and nowhere else: `output`, `perfetto`, `launcher`.
`deactivate()` releases them in a different order than they were created: `launcher`,
`perfetto`, then each panel class's `disposeAll()` (stall report, drilldown, assembly, What's New), and clears `output`
**last**, so everything above it can still log while tearing down; the channel itself goes with
the rest of the subscriptions.

Two events feed the Perfetto webview from the tree provider: `onDidReread` also re-pushes each
open trace's disabled-link hover note (`perfetto.refreshLinkNotes()`), and
`setLinkNoteResolver` tells the panel how to compute that note per trace. Opening a result
folder that holds more than one run on the same rank pops a modal warning
(`warnIfMultipleRuns`).

`onDidReread` feeds the welcome view too: it re-publishes `vtuneLite.hasResults`, which is what
swaps the two views, and re-renders the page, since a re-scan may have picked up the rename that
changed a recent entry's label. `refreshRuntime()` re-renders it as well, for the checklist.

**There are no file watchers anywhere in the codebase.** Refresh is user driven or
completion driven -- including the one place that waits: a stop **polls** its folder until the
output stops changing before scanning it, because `--stop` returns as soon as the control process
has written a word into shared memory and the traced process flushes afterwards. That poll is bounded, lives inside the
completion path, and ends; it is not a standing observer, and when it expires the folder is opened
anyway with a `Refresh` offered (`reportNoRuns`), because nothing else would ever re-read it -- the
only other scan is a workload's clean exit, which never comes if the user presses Kill instead.

| Trigger | Effect |
| --- | --- |
| `vtuneLite.openResult` (folder dialog) | `provider.add(dir)` |
| a run finishes | `terminalRun` calls `onResults(dir)` to `provider.add(dir)` |
| a live run is stopped from the `Running` view | `activeRuns.stopRun` polls the folder for output (bounded, `STOP_OUTPUT_WAIT_MS`), then `onResults(dir)` either way |
| `vtuneLite.mergeTraces` | `provider.add(run.rootDir)` from `onMerged` |
| `vtuneLite.renameExperiment` | `provider.add(run.rootDir)` |
| `vtuneLite.refresh` (view title) | `provider.refresh()` plus a runtime probe |
| `vtuneLite.refreshRuntime`, or any `vtuneLite.*` setting change | runtime probe only, no re-discovery |
| a `vtuneLite.docker.*` setting change | the probe, plus `launcher?.dispose()`: the form is mode-specific |

`provider.add` is additive: it never clears previously opened runs. Only
`vtuneLite.removeExperiment` (titled "Remove Run from View") removes one, and it closes all of the
run's open tabs as well.

---

## 4. The modules

`V` marks a module that imports `vscode` (see section 5 for why that matters). Purposes are
condensed from each file's own header comment, so the two stay in agreement.

### Shell

| File | | Test | Purpose |
| --- | --- | --- | --- |
| `extension.ts` | V | | Activation, the singletons, every command registration. |
| `resultsTree.ts` | V | | `TreeDataProvider` for `vtuneLite.results`: a verbatim filesystem mirror of each opened folder; owns node identity and the lazily built kernel nodes. |
| `welcomeView.ts` | V | | The `vtuneLite.welcome` webview view: the prerequisite checklist, the recent results, the actions. Owns the stored list. |
| `recentResults.ts` | | `recentResults` | The recent-results list itself: what survives being read back, one entry per folder, how an age reads, and where the Open Result folder picker starts. |
| `runtimeState.ts` | V | | Probes the prerequisites and publishes them as context keys. |
| `runtimeStateCore.ts` | | `runtimeStateCore` | `classifyBinaryProbe`: ok / old / missing, plus the prerequisite rows both surfaces that report it render. |
| `statusBar.ts` | V | | One status-bar item over `runtimeState()`, plus the QuickPick behind its click. |
| `renameCommand.ts` | V | | The UI half of "Rename Run" (command id `vtuneLite.renameExperiment`); storage lives in `experimentNames.ts`. |
| `settings.ts` | V | | Typed accessors for the `vtuneLite.*` configuration section. |
| `util.ts` | | `util` | CSP nonce, attribute escaping, Perfetto URL-fragment helpers, the settings dump. |
| `whatsNewPanel.ts` | V | | The What's New tab: the shipped `CHANGELOG.md` read and rendered, the `vtuneLite.showWhatsNew` command's body, and the start-up check that opens it once per new version and records the version in globalState. |
| `whatsNew.ts` | | `whatsNew` | What the What's New tab decides and draws: version order, whether a start is a new version's first, the version's `CHANGELOG.md` section, and that markdown as escaped HTML. |
| `webviewAck.ts` | | `webviewAck` | The `rendered` acknowledgement five webview scripts post after handling a host message; the integration suite waits on it to prove delivery past the origin check. |

### Launch

| File | | Test | Purpose |
| --- | --- | --- | --- |
| `launcherPanel.ts` | V | | The launcher webview: renders the flag schema as a form, seeds a replay or the last launch. |
| `flagSchema.ts` | | | Loads `--print-options-schema` and decorates it (the `-g` lock, the stall group as its one static choice); also `loadMetricGroups`, the `--metric-list` capture behind the `-g` list. |
| `launcherDefaults.ts` | | `launcherDefaults` | Which flags the launcher ticks for the user, and with which prerequisite: `--capture-assembly` with `-q` and `-k`, by setting. |
| `launcherMemory.ts` | | `launcherMemory` | The last launch the form ran, as stored in `workspaceState` and read back as the next fresh form's seed, every value re-checked against the current schema. |
| `retiredFlags.ts` | | `retiredFlags` | Flags the launcher hides even when a vtune-lite's schema still lists them (`--capture-source`, superseded by the kernel binaries' DWARF). |
| `flagValidate.ts` | | `flagValidate` | The trust boundary at the form: holds the values a webview message carried against the schema, before anything is composed. |
| `commandCompose.ts` | | `commandCompose` | Pure quoting, argv build in schema order, `--result-dir` injection, and the reverse parse used by replay. |
| `terminalRun.ts` | V | | The run engine: choose the result directory, compose, pre-flight, run via shell integration, hand back the directory. |
| `execContext.ts` | V | | The single decision point for *how* a command runs: host shell or `docker exec`. |
| `execContextCore.ts` | | `execContextCore` | Pure argv assembly and host/container path translation. |
| `activeRuns.ts` | V | | The runs going on right now: the registry the `Running` view is drawn from, and the three control commands (pause / resume / stop) behind its buttons. |
| `runningView.ts` | V | | The `vtuneLite.running` webview view: one row per live run, with buttons that are visible without hovering, which is why it is a webview and not part of the tree. |
| `sessionControlCore.ts` | | `sessionControlCore` | Session naming and support, the control state machine, how vtune-lite's answer to a control command reads, and how a live run presents itself. |
| `setupEnv.ts` | | `setupEnv` | How a Windows setup command is run so the environment it sets can be read back: which interpreter, and the JSON dump that survives values holding `=`, a newline or non-ASCII. |
| `paths.ts` | V | | Resolve the binary, the `scripts/` tree, the metric configs; run vtune-lite for its output (`runProfilerCapture`, `collectOutput`); the not-found dialogs. |
| `infoPanel.ts` | V | | Run an informational flag (`--device-list`, `--metric-list`) through `paths.runProfilerCapture` and show it as a structured, searchable view; posts a selection back to the launcher. |
| `profilerLists.ts` | | `profilerLists` | The readers for those two listings, the shared "did it actually work" sweep (neither flag reports failure through its exit code), and the `-g` name list. |

### Discovery

| File | | Test | Purpose |
| --- | --- | --- | --- |
| `runDiscovery.ts` | | `runDiscovery`, `mergeTraces` | `scanRun`: scan one opened folder into a single folder-level `RunModel` (the facts the in-trace features need — config, metric CSVs, traces, reports), plus `scopeRunToRank` for a distributed capture. No run grouping or name matching. |
| `traceFormat.ts` | | `traceFormat` | The one definition of "this file is a timeline trace", JSON or protobuf. |
| `experimentNames.ts` | | `experimentNames` | Read and write what the user records beside a capture in `.vtune-lite-vscode.json`: its display name and its source folder. |

### Timeline

| File | | Test | Purpose |
| --- | --- | --- | --- |
| `perfettoPanel.ts` | V | | One webview tab per trace; the WASM vs. large-trace choice; dispatch of intercepted links. |
| `perfettoProxy.ts` | | `perfettoProxy` | Loopback reverse proxy for the public Perfetto UI, so a script can be injected into Perfetto's own origin. |
| `perfettoLinkGuard.ts` | | `perfettoLinkGuard` | Tell a per-kernel link from any other URL a trace carries, and parse its device, pid, kernel id and instance. |
| `traceServer.ts` | | `traceServer` | One `trace_processor server http` child, with a two-stage readiness probe. |
| `traceProcessor.ts` | | `traceProcessor` | Resolve the user's `trace_processor`: the configured path, or either default name on `$PATH`. Nothing is downloaded. Also reads its `--version`. |
| `perfettoVersion.ts` | | `perfettoVersion` | Compare that binary's Perfetto release against the UI's own, and word the warning when it is too far behind. |
| `mergeTraces.ts` | V | | Merge two or more traces into `vtune-lite-merged/`, then open the result. |
| `mergeTraceCore.ts` | | `mergeTraceCore` | The merge itself: streamed Chrome-JSON event concatenation that copes with a truncated input (shifting `ts` by exact BigInt decimal arithmetic when the inputs' `trace_ts_base_ns` differ), or a byte copy for protobuf. |

### Analysis

| File | | Test | Purpose |
| --- | --- | --- | --- |
| `stallAnalysis.ts` | V | | The command body: read the run's stall CSVs, build the model for one kernel. |
| `stallReportPanel.ts` | V | | The EU-stall report webview; one tab per (run, kernel). |
| `stallCsv.ts` | | `stallCsv` | The only reader of vtune-lite's EU-stall `metrics_<N>.csv` (block and split shapes). |
| `kernelInfoCsv.ts` | | `kernelInfoCsv` | The `kernelinfo_<N>.csv` of a split metrics report: kernel names by id, and the path that pairs it with its metrics file. |
| `csvLine.ts` | | `csvLine` | The one quote-aware CSV line splitter (`""` escapes, blanks before an opening quote) the readers share. |
| `kernelAsm.ts` | | `kernelAsm` | Reader for a kernel's `asm/*.asm`, and the merge that makes the report's listing. |
| `genAsm.ts` | | `genAsm` | Tokenize IGA Gen/Xe assembly into text plus register operands. |
| `asmAnalysis.ts` | V | | The `vtuneLite.openAsm` command body: find the kernel's `.asm` in the run, read it, open its tab. |
| `asmViewPanel.ts` | V | | The assembly view webview: posts an `AsmListing` to `media/asmView/`, answers its source requests; one tab per (run, `.asm`). |
| `asmResolve.ts` | | `asmResolve` | Which `.asm` a request means: exact by (device, pid, kernel id), or narrowed by name to the candidates the user picks from. |
| `asmListing.ts` | | `asmListing` | The assembly view's model: every instruction with its register tokens, source location and producers. |
| `navHistory.ts` | | `navHistory` | The assembly view's Back and Forward history: one for every assembly tab, bounded, browser-style. |
| `deviceTiming.ts` | | `deviceTiming` | Reader for `device_timing.txt`, deliberately column agnostic. |
| `kernelSignature.ts` | | `kernelSignature` | `stripKernelSignature`, a port of vtune-lite's `--no-kernel-signature` name, and `findKernelTiming`, the stall kernel to `device_timing.txt` join that falls back on it. |
| `sourceRef.ts` | V | | Resolve a source name from a stall row or the assembly view (the kernel's DWARF path first) and open the editor at the line; let the user choose the run's source folder or a single file; read a file's text for the assembly view's pane without asking, holding back a file outside the workspace that is not named like source. |
| `kernelDebugInfo.ts` | | `kernelDebugInfo` | Reader for the kernel binary beside a `.asm` (`<device>.<pid>.<kid>.bin`): ELF (zlib-compressed sections too), its relocations and the DWARF line tables, reduced to each file's recorded spelling and full path; cached per file identity. |
| `sourceLibrary.ts` | | `sourceLibrary` | Which library a recorded source path belongs to (SYCL, the C++ standard library, ..., or plain "library code"), for the assembly view's row tags. |
| `sourceSearch.ts` | | `sourceSearch` | Find a recorded path under a chosen folder by its longest matching tail. |
| `sourceRefValidate.ts` | | `sourceRefValidate` | The trust boundary at the report's `command:` URIs (and `vtuneLite.openAsm`'s argument): rebuilds the argument before `sourceRef` or `asmAnalysis` reads it. |
| `perfAnalysis.ts` | V | | Read a perf run's `metrics_<N>.csv`, find the clicked instance, open its drilldown. |
| `perfDrilldownPanel.ts` | V | | The drilldown tab: posts a `PerfDrilldownModel` to `media/perfDrilldown/`, answers its pickers and its "Assembly" link. |
| `perfDrilldown.ts` | | `perfMetricsCsv` | Reduce a parsed CSV to the model one chart needs: the counters, the X axis, one or two instances' series. |
| `perfMetricsCsv.ts` | | `perfMetricsCsv` | Parse a perf CSV (block, flat and split shapes, device banners), or index a file of one and read an instance's rows on demand; find its `[unit]` counters. |
| `metricsCsv.ts` | | `metricsCsv` | Classify a metric capture (perf vs. stall) from the recorded args, which decides which reader answers a link. |

`flagSchema.ts` is the one module with no `vscode` import and no test, and it could not have
one: it imports `paths.ts`, which does import `vscode`. `commandCompose.test.ts` therefore
imports it with `import type` only. Section 5 explains why that matters. It is also why the
validation lives in `flagValidate.ts`, which imports only *types* from it.

---

## 5. The layering rule (read this one)

There are two suites, and only the first one shapes the code.

The **unit** suite (`npm run test:unit`) is plain `node --test` over compiled output, with no
module stubbing anywhere in `test/`. It is the gate every commit runs, and it can only require
modules that load outside an extension host. Therefore:

> **Logic that needs a test must live in a module that does not import `vscode`.**

The **integration** suite (`npm run test:integration`, `test/integration/`) is a real
Extension Development Host via `@vscode/test-cli`, covering what the rule above excludes on
purpose: activation, the command registrations, the tree, the webview panels. It is not a way
around the rule. It downloads a VS Code build, needs a display, and asserts through side
effects (a tab in `tabGroups`, the active editor) because no command returns a value, so it is
coarser and slower in every way. Put logic in a pure module and test it there; reach for
`test/integration/` only for wiring with no pure form. Its constraints are invariants 17 to 21,
and 27 for the one surface whose buttons it drives directly.

That single constraint explains most of the file split. Throughout this document, **"pure"
means exactly one thing: no `vscode` import.** Several pure modules do synchronous filesystem
I/O (`runDiscovery`, `experimentNames`, `mergeTraceCore`) or spawn a child process
(`traceServer`); what makes them testable is only that they can be required outside the
extension host.

```mermaid
flowchart TB
  subgraph W["These import vscode: no UNIT test is possible (see test/integration/)"]
    W1["extension<br/>resultsTree<br/>welcomeView<br/>whatsNewPanel<br/>statusBar<br/>runtimeState<br/>renameCommand<br/>settings"]
    W2["launcherPanel<br/>terminalRun<br/>execContext<br/>infoPanel<br/>activeRuns<br/>runningView"]
    PATHS["paths"]
    W3["perfettoPanel<br/>mergeTraces"]
    W4["stallAnalysis<br/>stallReportPanel<br/>sourceRef<br/>perfAnalysis<br/>perfDrilldownPanel<br/>asmAnalysis<br/>asmViewPanel"]
  end
  subgraph MID["No vscode import of its own, but imports one that does: equally unit-untestable"]
    FS["flagSchema"]
  end
  subgraph P["These import no vscode: every unit test file targets one of them"]
    P1["runDiscovery<br/>traceFormat<br/>mergeTraceCore<br/>experimentNames<br/>runtimeStateCore<br/>recentResults<br/>whatsNew<br/>util"]
    P2["commandCompose<br/>execContextCore<br/>sessionControlCore<br/>setupEnv<br/>profilerLists"]
    P3["perfettoProxy<br/>perfettoLinkGuard<br/>traceServer<br/>traceProcessor"]
    P4["stallCsv<br/>kernelAsm<br/>genAsm<br/>asmResolve<br/>asmListing<br/>deviceTiming<br/>kernelSignature<br/>metricsCsv<br/>perfMetricsCsv<br/>kernelInfoCsv<br/>csvLine<br/>perfDrilldown"]
  end
  FS -->|imports| PATHS
  W2 -->|"any module above may import any module below"| P2
  P2 -.->|"never imports upward"| W2
```

The two group-to-group edges are representative, not exhaustive. `paths` is drawn on its own
only so `flagSchema`'s edge can point at the exact module that costs it its testability; it is
an ordinary member of the group it sits in.

Corollaries, all of them enforced only by convention:

- **Purity is transitive, so check the import chain, not just the file.** `flagSchema.ts` does
  not import `vscode`, but it imports `paths.ts`, which does. That is why
  `commandCompose.test.ts` imports it with `import type` only: a value import would drag
  `vscode` into a plain `node --test` process and fail at require time. `commandCompose.ts`
  does the same, which is what keeps it testable.

- **`*Core.ts` is not the general marker of purity.** It means "this module was split out of
  its vscode-bound twin so it could be tested". The twins that exist are
  `runtimeStateCore`/`runtimeState` and `execContextCore`/`execContext`. Modules that were
  pure from the start keep plain names (`runDiscovery`, `stallCsv`, `commandCompose`, ...) and
  say so in their header comment. Do not rename them; do add a `*Core.ts` when you have to
  split one.
- The wrapper re-exports its core's types (`runtimeState` re-exports `BinaryState` and
  `RuntimeState`) so callers import the wrapper only, and it may deliberately shadow a core
  function with a settings-bound version: `execContext.toHostPath(containerPath)` imports
  the core's two-argument `toHostPath` under an alias and supplies the mount itself, so no
  caller has to know where the mount comes from.
- **`extension.ts` is the only root of the DAG.** Nothing in `src/` imports it, and
  `test/integration/fixture.ts` may only `import type` from it, a runtime import loading a
  second copy of the whole extension (invariant 17). Commands are
  *registered* there and *implemented* in feature modules (`renameCommand.renameExperiment`,
  `stallAnalysis.runStallAnalysis`, `sourceRef.openSourceRef`, `mergeTraces.mergeTraces`,
  `statusBar.showRuntimeStatusQuickPick`). The handlers in `extension.ts` are thin adapters
  that unwrap a `ResultNode` and pass `output` in.
- **`activate` returns something only in a test host.** `ExtensionTestApi` (`{ activeRuns,
  running, onWalkthroughTick, onWebviewRendered, whatsNew }`) is handed back when
  `context.extensionMode === ExtensionMode.Test` and `undefined` everywhere else, which is what
  lets an integration test put a row in the live `Running` view (invariant 27) and run the What's
  New start-up check that activation skips there (invariant 29). It is the one hole in "the live
  objects are unreachable", so keep it small: anything added here becomes state a test can
  corrupt for every later file.
- **`output: vscode.LogOutputChannel` is always a parameter**, never a module global.
  `extension.ts` creates the one channel; VS Code stamps, levels and persists it. `debug` is
  what a support request needs and a normal session does not (resolved paths, composed
  commands, exit codes, counts), and the reader raises the level with `Developer: Set Log
  Level`. A module too pure to import `vscode` takes a `log: (msg: string) => void` callback
  instead, as `traceServer` does.
- `settings.ts` is read only by the edge modules that need configuration (`paths`,
  `execContext`, `terminalRun`, `perfettoPanel`), never by
  `resultsTree.ts`, and by `extension.ts` only to print the settings into the log's banner,
  never to decide anything. `vtuneLite.path` is read in `paths.ts` instead, next to the
  resolution it feeds.
- `test/mergeTraces.test.ts` is the exception that proves the rule: `mergeTraces.ts` needs
  `vscode`, so the test covers the on-disk convention it depends on (`mergedTracePath` folding
  a merged trace back into the same run) through `runDiscovery` instead.

---

## 6. Flow: launch a run

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant JS as media/launcher/launcher.js
  participant LP as launcherPanel.ts
  participant FS as flagSchema.ts
  participant TR as terminalRun.ts
  participant CC as commandCompose.ts
  participant T as VS Code terminal
  participant EXT as extension.ts

  U->>LP: vtuneLite.launch
  LP->>JS: html + postMessage channel
  JS->>LP: {type:"ready"}
  LP->>FS: loadSchema()
  FS-->>LP: FlagSchema (from vtune-lite --print-options-schema)
  LP->>JS: {type:"schema", schema, setupCommand, resultDirPreview, listingLinks}
  LP->>LP: loadMetricGroups() (vtune-lite --metric-list, not awaited above)
  LP->>JS: {type:"metricGroups", flag, groups, failed}
  U->>JS: app command + flags
  JS->>LP: {type:"run", appCommand, flags, setupCommand}
  LP->>LP: formInput(): every value held against the schema, or refuse and name the flag
  LP->>LP: panel.dispose() (the form behaves like a dialog)
  LP->>TR: runProfiler(flags, appCommand, schema, setup, output, onResults)
  TR->>TR: absoluteProfilerMissing()? if so, explain and stop here
  TR->>TR: resolveResultDirs(flags, create), a fresh timestamped dir
  TR->>CC: composeCommand(...), returns one quoted command line
  TR->>T: setup, then the version pre-flight, then the run
  T-->>TR: exit code (via shell integration)
  TR->>EXT: onResults(openDir)
  EXT->>EXT: provider.add(dir), then tree refresh and view focus
```

Details that matter when this path misbehaves:

- **The schema is authoritative and comes from the installed tool.** `loadSchema()` runs
  `vtune-lite --print-options-schema` through `paths.runProfilerCapture`, then decorates it:
  `fillDynamicChoices` gives `-g/--group` the one choice knowable without hardware
  (`EuStallSampling`), and `lockStallSamplingGroup` pins `-g` to it whenever `--stall-sampling`
  is on, because everything downstream tests for exactly that group name. A pinned `-g` is left
  off the command line (vtune-lite picks that group itself when `-g` is empty), and `composeArgs`
  re-enforces the lock, so a seeded replay cannot slip past the form.
- **The `-g` list itself comes from the GPU, in a second capture.** `loadMetricGroups()` runs
  `--metric-list` and `profilerLists.metricGroupChoices` turns it into `{name, domain?}` in the
  tool's own order; `sendMetricGroups` posts them once per panel, deliberately un-awaited so the form
  paints first. Safe at any time because `--metric-list` is an action vtune-lite answers in its own
  `FinalizeParse` and then exits, before any collector is wired up: no application, no mode, no
  profiling. It **never prompts** (unlike `loadSchema`), because a machine that cannot enumerate
  metric groups must still be able to compose a command line; a failure is a neutral note beside
  the control. The list is only ever a suggestion, which is why `choicesFrom` keeps
  `flagValidate` lenient: vtune-lite's printer skips event-based groups
  (`ze_metrics.h`, `if (is_ebs) continue;`) while the lookup consuming `-g` matches on a sampling-
  type mask, so a group can be valid for a capture and absent here, and every `--metric-query`
  group is absent by construction. The install's `scripts/metrics/config/<hw>/*.txt` recipes used
  to be this list; they describe what can be plotted, not what the GPU can collect.
- **The domain decides how many groups `-g` may hold, and the null domain is a domain.** L0's
  `zet_metric_group_properties_t::domain` documents that two groups from one domain cannot be
  collected together, and a coming vtune-lite both prints it (` [Domain <n>]`, parsed by `GROUP_RE`)
  and takes a LIST in `-g`. A group whose domain was not printed goes in one shared null bucket, so
  on every shipped build (which prints none) every group collides with every other and exactly one
  can be chosen: the same rule that allows a list later is what keeps one from being offered now.
  `domainsReported` is therefore the whole gate; nothing else asks whether a list is allowed.
  **`domain === 0` is a domain**: every test is `!== undefined`, and a truthiness check would file
  domain 0 under "unknown" and pair it with everything.
- **Three functions own that dropdown, because the components have traps.** `setOptions` builds a
  list, `selectValue` chooses within one, `controlValue` reads one, and everything that touches a
  control goes through them (the seed, a listing pick, the pin, reset, the disabled clear, and the
  component's own `change`). The traps: a combobox **selects nothing by itself** and a
  single-select's face renders the selected option's label, so `-g` drew an empty box instead of
  "(not set)"; the `selected` ATTRIBUTE is the only thing that survives the component re-reading its
  slotted children, so an assigned `.value` is dropped by the next list rebuild and a stale attribute
  resurrects an old value; `.value` reports the selected option and never the typed text, so free
  entry needs `creatable`, whose created option carries its value **as a property with no attribute**
  (hence `optionValue`); and `creatable` can invent an option from an empty entry, which is why a
  valueless option is dropped. Free entry is not optional: vtune-lite accepts group names its own
  `--metric-list` never prints, `--metric-query`'s among them.
- **`-g` is a `vscode-multi-select` from the first paint**, because `-g` is becoming a list. Safe on a
  tool that still takes one group: the null-domain rule greys every other option as soon as one is
  chosen, so no list can be built where none is accepted. Its `.value` is an **array** (hence
  `controlValue` joining with commas) and its empty state is a "0 Selected" badge, so it needs no
  "(not set)" option.
- **`disabled` on a multi-select's option is decoration: the rule is enforced in the `change`
  handler.** `VscodeMultiSelect._onOptionClick` calls `toggleOptionSelected` without testing
  `disabled` (its single-select twin returns early on `.disabled`), so a click on a greyed row
  selects it anyway, and `expandMultiSelection` ignores it too. `collectableOnly` therefore recomputes
  the selection on every change, keeping a domain's first claimant and dropping a later clash, which
  is what actually holds the rule. A value that arrived whole and already clashes (a replay from a
  tool that allowed it) is left alone until the reader touches the control. The component's own
  "Deselect all" is inside the open dropdown, so the field carries its own clear icon beside it.
- **The domain rule exists twice, and the host's copy is the one that decides.** A greyed option is
  decoration in the listing as much as in the form, so `profilerLists.collectableGroups` is applied to
  every `-g` value crossing out of a webview (`LauncherPanel.applyPick`, and `selectedFor` before a
  listing opens pre-ticked). `collectableOnly` in `launcher.js` is the interactive twin: same rule,
  but a webview copy no unit test can reach, which is why the pure one is what is tested and what
  enforces. Both keep the FIRST claimant of a domain, so the reader's earlier pick survives a clash.
  The domains judged against are the ones the LISTING parsed (`InfoPanel.listed`, handed to `onPick`),
  not `LauncherPanel.groupChoices`: that copy was loaded at schema time with the
  `vtuneLite.setupCommand` SETTING rather than the form's override, so it can be empty or describe
  another machine, and judging by it would bucket every group as unknown and drop a legitimate second
  pick. It stays only as the fallback for a listing that parsed nothing.
- **The form's values are checked on arrival, not trusted.** A webview is a separate renderer
  process, so the host cannot attribute a message to the controls it drew. `formInput` puts the
  flag values through `flagValidate.validateFlagValues` and both command fields through
  `validateCommandLine` before anything is composed, and refuses the whole message when one
  value fails: a partial run would compose a command line the preview never showed. Copy Command
  goes through the same gate, since the line it hands over is one paste away from being a run.
  Quoting in `commandCompose` is a separate concern: it keeps a value inside its shell word, and
  says nothing about whether the form could have produced that value.
  One value is checked by NAME rather than against the schema, and it is the only one:
  `--session`, because the schema declares it a `string` and vtune-lite's own validator for it is not
  published (`sessionControlCore.validSessionName`, transcribed from `IsAlphanumericString`). A rule
  duplicated from vtune-lite is normally what this codebase refuses to do, and the reason it is worth
  it here is that vtune-lite enforces this one by *exiting on the first argument*: without the check a
  typed `my_session` composed fine, vtune-lite died before the workload, and the row appeared and
  vanished with the reason left in the terminal's scrollback. Both drift directions are harmless --
  loosened upstream, the launcher refuses a name vtune-lite would have taken and says so; tightened,
  vtune-lite rejects the run as it did before.
- **The two listings are a round trip through the same gate.** The "List devices" / "List metric
  groups" link beside the flag each listing fills posts `{type:"action", name, pickable, value}` for a
  name
  in `LISTINGS` (an allowlist: the name becomes a flag on a command line). `showProfilerInfo`
  captures it, `profilerLists.ts` parses it, and the panel posts a pick back with the target flag
  from `infoPanel.PICK_TARGETS`. `LauncherPanel.applyPick` then puts that value through
  `validateFlagValues`, exactly as Run does, before posting `{type:"setFlag"}` into the form, where
  `updateAll` re-applies `requires`, `conflictsWith` and the `-g` pin over it. So the hardware can
  name a metric group the extension's own discovery never found (`--group` carries `choicesFrom`,
  which is what makes such a value legal) and nothing reaches a command line unchecked.
- **Selecting is the action: there are no "Use" buttons and no header buttons.** Every tick, untick
  and chip removal posts its own pick, so an EMPTY value clears the flag (unticking the last item
  must not leave a stale one) and `applyPick` does **not** reveal the form, or each click in the
  listing would throw focus back to it. **The link is disabled whenever the listing cannot lead
  anywhere**: with its control (blocked or pinned, since a pick would be cleared by `updateAll` the
  moment it landed) and when the list could not be read. A picker that cannot pick offers a choice
  that is not there. The read-only rendering is still reachable, and is what `pickable: false` and
  `disown` produce for a listing already open when the form pins its field or closes altogether.
- **A list that could not be read blocks the listing, not the flag.** A `{failed: true}` answer sets
  `listFailed`, which disables that flag's link, and leaves a neutral note on the control. The field
  itself stays usable: it still takes a typed name, since vtune-lite accepts groups its own listing
  never prints. An old vtune-lite with no `--metric-list` takes the same path, and its metric captures
  work perfectly well. The reason lives on the note rather than the link, a disabled button having no
  hoverable title.
- **A listing opens pre-ticked, and carries in what it cannot describe.** `action` sends the value its
  control holds, which reaches `info.js` as `selected` and marks the matching rows. Without it a pick
  would post only the newly ticked entry, so reopening a listing and adding one device would silently
  replace the rest. Only RENDERED rows reach `postPick`, so a group vtune-lite accepts but never printed
  (the `creatable` case, or a replay from another machine) gets a row of its own, as `setOptions` does
  in the form; the group count is taken over what vtune-lite printed, so a carried-in row does not
  inflate it. A device index the listing does not show is dropped instead, since it cannot be sampled
  either.
- **One reusable tab, so a capture can be superseded.** `InfoPanel.beginRun` hands out a token and
  `isCurrent` checks it, because a second click starts a second capture against the same tab: without
  it the slower capture paints last whatever the order, and an older run could hand stale rows to a
  launcher that has since been reopened, reading an `onPick` that is no longer its own.
- **A setting the preview depends on has to reach an open form.** `sessionEnabled` was pushed once
  with the schema and never again, so toggling `vtuneLite.session.enabled` left the preview showing a
  `--session` the launch would not add, or hiding one it would: `runProfiler` reads the setting at
  click time, so the command was always right and only the preview lied. It is now pushed again on
  change, as its own `{type:"sessionEnabled"}` message that recomputes the preview alone. Not a
  dispose (what `vtuneLite.docker` does) and not a re-sent schema, because the webview's `schema`
  handler calls `render()`, which rebuilds every control: both would take the form with them for the
  sake of one flag. The capability half needs no message, nothing that decides it being able to
  change under an open panel.
- **A flag the extension wants on is ticked with its prerequisite, not from the start.**
  `--capture-assembly` is off in the tool and on here for `-q` and `-k` runs
  (`vtuneLite.captureAssembly.enabled`), because the metric chart page's "Assembly" link
  has nothing to open without it. It requires `-q`, `-k` or `--stall-sampling`, and `updateAll`
  unticks a flag whose prerequisite is off, so a checkbox that merely started ticked would be
  cleared by the first keystroke. Instead `launcherDefaults.tickedWithFlags` sends
  `{ "--capture-assembly": { withFlags: ["--metric-query", "--metric-sampling"], note } }` with the
  schema (nothing for a tool whose schema lacks the flag), and the form ticks the box on the edge
  where one of those flags turns on (`applyTickedWith`, remembered per control in `tickedOn`).
  `--stall-sampling` is left out of `withFlags`: it writes the assembly anyway, and it conflicts
  with `-q` and `-k`, so turning those off to pick it also unticks the flag through its
  `requires`. Only on the edge, so the reader's untick survives; a replay's seed counts the edge
  as taken, so a replayed run shows the flags it had; "Reset to default" forgets it. The flag
  stays an ordinary form value: nothing is injected at launch, and the preview is the command. A
  setting change reaches an open form as `{type:"tickedWith"}`, for the reason `sessionEnabled`
  has its own message. **The default is said out loud:** while the box is ticked, the `note` is
  shown under it, with the setting that turns it off. A default nobody chose must say what it
  does in the place it does it.
- **A retired flag is hidden, not removed from the schema.** `--capture-source` copied the
  kernels' sources into the result folder; the kernel binaries' DWARF (section 9) replaced it, and
  the vtune-lite versions that still list it are in use. `flagSchema.fillDynamicChoices` ends in
  `retiredFlags.hideRetiredFlags`, which marks it `hidden` the way the schema's own hidden flags
  are, so the form never draws it and `composeCommand` never emits it, a replayed run's seed
  included.
- **The webview's command preview is cosmetic.** `launcher.js` re-composes a display string;
  the authoritative command is always built in TypeScript by `composeCommand`. That is why the
  copy button round-trips through the host (`{type:"copyCommand"}` to
  `terminalRun.runnableCommand`) instead of copying the preview text. What must agree across the
  boundary, by hand, because the webview shares no code with the host: the `<timestamp>` placeholder,
  the `OUTPUT_FLAGS` triple, `sessionWanted()` against `sessionControlSupported`, and
  `trimmedSessionFlag`, which `launcher.js` carries under the same name. That last one is the list's
  cautionary tale: it was mirrored only after review found the preview showing `--session '   '` for a
  whitespace-only field -- and, because that counted as a value, hiding the `<session>` placeholder
  for the name the run would really be given. The host trims again on arrival regardless, a webview's
  word not being evidence; the copy exists so the form agrees, not so the host can skip the work.
- **Result directory choice** lives in `terminalRun.ts`, in two functions whose names differ by
  one letter. `resolveResultDirs(flags, create)` is the dispatcher, and returns the pair
  `{ resultDir, openDir? }` (the path vtune-lite is given, and the host directory the Results view
  opens; they differ only in Docker mode). `resolveResultDir(flags)` is its local branch: an
  explicit `--result-dir` or `--output-dir-path` wins as given, `--output <file>` contributes
  its dirname, and otherwise it is `uniqueDir(path.join(base, timestamp()))` where the base is
  `vtuneLite.defaultResultDir` else `<tmp>/vtune-lite`. So a flagless run never overwrites a
  previous one. Resolving once, rather than per caller, is deliberate: two calls would invent
  two timestamps. `composeArgs` only *injects* `--result-dir` when the flags carry no output
  flag of their own.
- **Replay is not a stored command.** `vtuneLite.replayRun` reads the run's own
  `run_config.json` (surfaced by discovery as `RunModel.profilerArgs` / `appArgs` / `config.app`),
  runs it back through `parseFlagValues` (aliases resolved, `INJECTED_FLAGS` dropped), and opens
  the launcher pre-filled. The user still presses Run, and gets a fresh directory. `INJECTED_FLAGS`
  is the `OUTPUT_FLAGS` triple plus `--session`, because both are things a launch supplies for
  itself: `run_config.json` records the injected session name, and inheriting it would give the
  replay and a still-live original one shared control channel and one row.
- **A fresh form starts from the last launch.** Run hands what `formInput` accepted to
  `launcherMemory.storedFromLaunch`, which `LauncherPanel` keeps in `workspaceState` before the run
  starts; a launcher opened without a replay seed is seeded from it in `sendSchema`, through the same
  `seed` message a replay uses. Same rules as a replay: only flags that are set (a seed ticks what it
  names, and the form posts unticked boxes as `false`), `INJECTED_FLAGS` dropped, and the
  `tickedWith` edges counted as taken, so an unticked `--capture-assembly` stays unticked. The record
  outlives versions of both the extension and vtune-lite, so `seedFromStored` puts every value back
  through `validateFlagValues` against the schema now loaded and drops a refused flag alone, logging
  it, rather than losing the rest. The setup field is stored only when it overrode the setting, so a
  later change to the setting is not masked; a launch from the other Docker mode is not restored at
  all, for the reason a mode change disposes an open form.
- **The setup command reaches the run differently per platform.** On POSIX it is one terminal
  command, and the shell keeps its environment for the pre-flight and the run that follow. On
  Windows it is not run in the terminal at all: `setupEnv.ts` runs it once as the top-level process
  in the interpreter its extension names, `paths.captureSetupEnv` reads the environment back as
  JSON, and that goes to `createTerminal({ env })` and to every captured child. No Windows script
  can hand its environment to a parent, so this is the only shape that works for either form, and
  top-level is the point: nothing sits between the script and the dump to lose it. The captured
  environment is cached per setup command and cleared on any `vtuneLite.*` change.
- **The pre-flight is deliberate**: `<bin> --version` runs first, in the same shell the run
  will use, and **only that pre-flight maps 127 to "set vtuneLite.path"** (in Docker mode, any
  code `dockerLaunchFailed` recognizes). The application's own exit code, including a 127 from
  a missing shared library, is always reported as-is and never as vtune-lite-not-found.
- **Exit codes decide what happens after the run.** `0` opens the results directly; `undefined`
  means shell integration was unavailable, so the run was launched but cannot be awaited and the
  user gets an "Open Results" button; anything else reports the code with the same button. Except
  after a stop: `stopRun` has already opened the results, so a row left at `stopped` skips all three
  branches, or a clean exit would re-open them behind a second "run finished" and a Kill would come
  back as "the run ended early".
- **A terminal closed before the run starts aborts the launch.** `execInTerminal`'s `closed` outcome
  is checked in the setup and the pre-flight, not folded into `undefined` with "no shell
  integration" as it once was. Both then continued against a disposed terminal,
  and `registerActiveRun` subscribed to a close event that had already fired: a row nothing could
  remove, which keeps `vtuneLite.hasActiveRuns` true and the welcome view hidden for the rest of the
  window. Reported in the log only, a closed terminal being how a launch is cancelled.
- **Each launch phase reports itself**, through one `launchPhase` status-bar item: the setup command,
  the pre-flight, then the run's submission, which ends exactly where the row appears. One per phase
  and never nested, so the status bar is never two competing titles. It covers the stretch with
  nothing to look at at all -- `waitForShellIntegration`, where the command has not been sent so the
  terminal is empty and no row exists yet; that also logs when it times out, which is what explains
  the "run started" message the user gets later instead of "run finished". `Window` and not
  `Notification` because most phases are quick; the Windows setup keeps its notification, having no
  terminal to show at that point.

### Session control: pausing a run that is already going

vtune-lite's "temporal or out-of-application control": a run started with `--session <name>`
can be paused, resumed and stopped by a **separate** `vtune-lite --pause|--resume|--stop
<name>` process, which reaches it through POSIX shared memory named after the session. That
is the whole mechanism; the extension only names sessions, runs those commands, and draws
what it asked for.

```mermaid
flowchart LR
  TR["terminalRun<br/>resolveSession + register"] -->|"--session <name>"| RUN["the run, in its terminal"]
  TR --> REG[("activeRunsRegistry")]
  REG --> VIEW["runningView<br/>the Running view"]
  VIEW -->|"a row's button, always visible"| AR["activeRuns.control"]
  AR -->|"paths.runProfilerControl(run.control, ['--pause', name])"| CTL["a second vtune-lite process"]
  CTL -->|"shared memory /<name>"| RUN
  AR -->|"the classified answer"| REG
```

- **Every launch gets a name.** `terminalRun.resolveSession` returns the form's `--session`
  if it holds one, else `sessionControlCore.newSessionName()`, and `composeArgs` injects it
  exactly the way it injects `--result-dir`. Names are `vtune-lite<digits>` because vtune-lite
  validates them with `IsAlphanumericString`, which rejects the `-` every result-directory
  name here carries. The same rule is `validSessionName`, which the launcher applies to a typed
  name (section 6, "checked on arrival") so a bad one is a message in the form rather than a run
  that dies on its first argument. Both paths into a `--session` value therefore agree about what
  vtune-lite will take, and a test asserts a generated name passes the form's gate.
- **Four conditions, all read from what is known, never assumed**: something has to want a
  session, the schema has to list `--session` (an older vtune-lite would reject the unknown
  option and never start), and the host has to be Linux or Docker mode (the container is Linux
  whatever the host is). That is `sessionControlSupported`, one predicate so the launch and the
  launcher's `<session>` preview cannot disagree. Where it does not hold, nothing is injected
  and no row appears, and the run is what it was before the feature. The setting is read **per
  launch**, so turning it off never takes the controls away from a capture already going, and
  it gates only the name the extension *adds*: `sessionControlPossible` is the capability
  underneath, which is what lets a `--session` typed into the form stay honoured (and stay
  controllable) with the setting off.
- **The platform condition is this extension's scope, not vtune-lite's limit.** Worth knowing
  before anyone "corrects" the sentence above: vtune-lite implements the control channel on Windows
  too (`utils/shared_memory.h` has a `CreateFileMappingA` / `OpenFileMappingA` branch, and
  `vtune_lite.cc` registers the session options with no platform guard, forgoing only
  `unicontrol.h`'s futex wake for a fully idle process). Nothing about `--session` is
  Linux-only. It is gated here because that path has never been driven from the extension, and
  offering buttons whose behaviour nobody has checked is worse than not offering them.
- **One thing wants a session: the setting.** A ticked `--start-paused` (or the deprecated
  `--conditional-collection`, together `START_PAUSED_FLAGS`) does **not** also ask for one, and an
  earlier version of this feature had it doing so. The reasoning was that such a run collects
  nothing until something resumes it and only a control command can; the second half is false. A
  session *overrides* in-application control rather than enabling it (the bullet on the state shown,
  below), so injecting a name into a start-paused run removes the `__itt_resume()` the workload was
  going to call. Turning `vtuneLite.session.enabled` off and ticking `--start-paused` **is** the
  in-application workflow, and it has to keep working. `startsPaused` survives for the row's
  `initialSessionState` and for one log line: a start-paused launch that gets no session says so,
  because an empty result otherwise has no explanation.
  Consequently the launcher's `<session>` preview is decided by the host alone, exactly as the
  `<timestamp>` one is: the host sends the capability and the setting, and `launcher.js`'s
  `sessionWanted()` ANDs them, mirroring `sessionControlSupported` the way the rest of that preview
  mirrors `composeArgs`. No flag in the form moves it.
- **One name, one run.** A generated name cannot collide (`vtune-lite<epoch><random>`), but a
  `--session` typed into the form is used as typed, so pressing Run twice on the same form would
  put two captures on one shared-memory segment: a single Pause would reach both, the registry is
  keyed by the name so the second row would replace the first, and the first run to exit would take
  the survivor's row with it. `runProfiler` therefore **refuses** the second launch, before the
  terminal and before the result directory, and says which name is taken. Refused rather than
  renamed: the name was typed in order to be reached from elsewhere.

  **A name is taken from the moment a launch starts, not from the moment its row appears.** The
  check began as `runs.get(session)`, which is true only after `registerActiveRun` -- seconds of
  setup, pre-flight and submission later -- so two launches under one typed name passed it together
  and both reached vtune-lite. `runProfiler` therefore **reserves** the name (`reserve`, released in a
  `finally` around `executeRun`) and the guard asks one question, `nameInUse`, which answers all
  three ways a name can be held: a row has it, a control command is draining, or another launch
  reserved it and has not registered yet. `whyInUse` picks the sentence that refuses it. The
  reservation is taken in the same turn as the check, with no `await` between them, which is the only
  atomicity a single thread offers and enough. One release site rather than one per exit of
  `executeRun`, because a missed one makes the name unusable until the window reloads; and releasing
  when `executeRun` returns is right even for a run still going, since an unobservable run keeps its
  row and `nameInUse` still refuses through `runs`.

  **A session name outlives the run that held it, so everything keyed by it is identity-checked.**
  `ActiveRun` is a mutable object held in a `Map` keyed by `session`, and that key can change owner:
  `unregister(session, run)`, `setState(run, state)`, `claim(run)` and `release(run)` all compare the
  reference before acting, because a name comparison cannot tell "this run" from "whatever holds that
  name now". What made this reachable rather than theoretical: a control command is a **child
  process**, so a terminal closed mid-click unregisters the run while `vtune-lite --pause` is still
  running, and `unregister` used to free the name's claim at that moment. The next launch could then
  take the name, and the old command's completion -- a `setState` and a `release` -- landed on the new
  row. So the claim is released only by the command that took it, `runProfiler` refuses a name that is
  still `claimed(session)` as well as one that is registered, and the two states are distinguished in
  what it says: a run in progress, or a control command still finishing.
- **The control command is not run in the run's terminal**, which is busy with the workload. It
  goes through `paths.runProfilerControl(run.control, args)`, whose context was **recorded at
  launch**: `ControlContext` in `execContextCore.ts` holds the mode, the container, the resolved
  vtune-lite path and the setup command, and `paths.captureControlContext` is the only thing that
  reads them from the settings.

  **"At launch" means beside `bin` and the composed command, not at registration.** It was at
  registration first, which is after the setup command, the pre-flight and the submission: a
  `vtuneLite.docker.enabled` toggled during those seconds -- and a real `source setvars.sh` is about
  six, before three possible five-second waits for shell integration -- launched the run one way and
  aimed its buttons the other. `runProfiler` therefore captures it into `RunTarget.control` in the
  same synchronous stretch as `bin` and `session`, where the only `await`s in front of it are
  refusals that return, and takes `profilerPath` as a PARAMETER from that same `bin`, so the buttons
  and the command line cannot name different binaries. Two reads that happen to agree is a weaker
  property than one read used twice.

  That split is the point, and it is worth stating as the general rule, because it is not obvious
  from either function's name: **a spawn that acts on something created earlier takes its context
  as a parameter; only a spawn that describes the present may read the settings.** The two
  introspection callers (`loadSchema`, the runtime probe) keep `runProfilerCapture`, which reads
  the settings, and that is right for them -- they answer "what does the install look like now", so
  their answer *should* change when a setting does. A control command is the opposite: it reaches a
  shared-memory segment created by one process, in the namespace that process lives in, so its
  route was fixed when the run started. Re-deriving it meant that ticking
  `vtuneLite.docker.enabled` mid-capture sent the next Pause into a container that never held the
  session -- `shm_open` fails, vtune-lite exits 0 saying "already stopped", and the capture keeps
  collecting while the row reports otherwise. Six settings could do it
  (`docker.enabled`, `docker.container`, `docker.path`, `path`, `docker.setupCommand`,
  `setupCommand`); the first version pinned only the last two, and only when they were non-empty,
  because `setup ?? setupCommand()` falls through on `undefined`. `ControlContext.setup` is
  therefore a required string, `""` and not absent. `run.control` is logged at `debug` when a run
  is registered, so "pause did nothing" has an answer in the log.

  Same shape elsewhere, currently unfixed but mitigated: `LauncherPanel` caches a schema loaded
  under one configuration (disposed on a `docker.*` change).
- **The answer is the exit status, and nothing else is read into it.** The extension is a front
  end: it may relay what vtune-lite *returns*, not reason about what vtune-lite is doing inside.
  `classifyControlOutcome` therefore has two outcomes, `ok` for a clean exit and `failed` for a
  non-zero one (a bad mapping, a setup command, docker refusing). A clean exit means the request
  was delivered and claims nothing more.

  What vtune-lite printed is still *reported*, and only reported: `controlAcknowledged` recognises
  the sentence it prints for the action asked, and when that is absent `activeRuns.reportUnconfirmed`
  logs it and raises a warning quoting what vtune-lite printed -- while leaving the row exactly where it
  is. The quote is `lastToolLine`, the last `[INFO]`/`[WARNING]`/`[ERROR]` line, not the last line:
  the setup command's output comes first on the same stderr, so when vtune-lite is silent the last
  line is a `setvars` banner. That keeps the signal a click which did nothing used to give, without the inference: it says
  what was not seen instead of asserting a cause, because the absence covers a session that ended,
  one already stopped (answered with silence), one not created yet, and a build that words it
  differently. Not raised for a stop, where the row moves to `stopped` and the results open on
  their own.

  This bullet once said the opposite, and the reasoning is worth keeping so
  nobody restores it. A control command exits 0 both when it works (`[INFO] Session <n> is
  paused`, on **stderr**) and when there was no session to act on (`[WARNING] Session <n> is
  already stopped`), so the old code pattern-matched the acknowledgement and treated a
  non-match as proof the session was gone, moving the row to the terminal `stopped` state. That
  inference cannot be made: `shm_open` fails identically for a session that never existed and
  one that `--stop` unlinked (`utils/shared_memory.h`), and a segment that is present but
  already stopped is answered with silence (`unicontrol.h`) -- three situations, one
  indistinguishable answer, and the destructive reading of it cost a healthy capture every one
  of its controls. The predicate survives for the reporting above; what must not come back is a
  state change keyed off it.
- **The state shown is the state last requested.** vtune-lite exposes no query, so nothing here
  observes the real state; the row's tooltip says so. It is not contradicted by the workload,
  though: while a session is named, `unicontrol.h`'s `IsCollectionEnabled` returns from the
  session branch before it reads `itt_paused_`, `conditional_collection_` or
  `PTI_ENABLE_COLLECTION`, so a session **overrides** in-application control rather than racing
  it. Only `__itt_detach()` outranks one. Which is why `vtuneLite.session.enabled` is the switch
  for the in-application workflow, and why `sessionControlSupported` lets it win over a ticked
  `--start-paused` (section 6, `sessionControlCore.ts`).
- **The controls are a webview, not tree actions**, because they have to be visible without
  hovering and a tree's inline actions cannot be pinned open (section 11, `runningView.ts`).
  The view holds each run's `startedAt` and ticks its own clock, so the host posts state only
  when a run appears, ends or changes state.
- **A row lives exactly as long as the run's terminal command, and never starts before it.**
  `executeRun` registers it **after the command has been handed to the shell** and unregisters it
  when the exit code arrives; with no shell integration there is no exit code, so the row is left to
  the `onDidCloseTerminal` subscription, which is also what covers a terminal closed mid-run. Such a
  run therefore keeps its row **at the state last requested** for as long as its terminal is open,
  which outlives the workload: nothing reports the end, and the state was never readable back
  (invariant 25). Closing the terminal is what clears it.
  "After" is why `execInTerminal` is split in two: `issueInTerminal` submits and returns a promise
  for the end, so the row can go up between the two. Registering before submission (the first
  version) left it clickable for the length of `waitForShellIntegration` -- five seconds on a
  terminal without integration -- with no vtune-lite process behind the session, and a control command
  there exits 0 against nothing and moves the row anyway. A `--start-paused` run whose Resume landed
  in that window read `running` while collecting nothing. The end-event subscription still has to be
  built in the same synchronous turn as `executeCommand`, with no `await` between them, because
  `onDidEndTerminalShellExecution` is not replayed for a command that already finished.
- **Stop is stop-collecting.** vtune-lite flushes and leaves the workload running on purpose, so
  the row stays. `stopRun` **opens the results itself** rather than offering a button (nothing to
  open only in Docker mode, where `openDir` is undefined), but not the instant the command exits:
  the flush is the traced process's, done afterwards, so the folder is polled until its output stops
  changing (`waitForRunOutput`, below). It raises **no notification at all**: the one question left
  is the workload, and that is asked in the row instead.
- **The row's buttons swap; they never pile up.** `canKill` is true in exactly the state where
  `canPause`, `canResume` and `canStop` are all false, so a stopped session's row drops the three
  collection controls and gains a single Kill (`killRun`, which disposes the terminal: the
  extension knows the terminal, not the workload's pid). A unit test asserts that exclusion over
  every state, because the webview renders one group or the other on the strength of it. Kill is
  not a vtune-lite command: there is no session left to talk to. The row then disappears through the
  same `onDidCloseTerminal` path as a terminal closed by hand.
- **Kill's order is NOT safe by construction**, which this once said. `canKill`
  turns on when the *control command* exits, and the flush happens after that, in the traced
  process; disposing the terminal in between truncates the results the stop was for. Nothing can
  ask vtune-lite whether it has finished, so the nearest available fact is used: `waitForRunOutput`
  polls the folder until its output **stops changing**, and `stopRun` records the answer on the run
  (`outputSettled`). Kill acts unasked only on that, and asks in every other case -- the wait timed
  out, nothing appeared, Docker mode where the host cannot see the folder, or Kill pressed while the
  wait is still going. Existence alone was the first attempt and was the defect: a
  `--metric-sampling` capture has been writing `metrics/*.csv` since before the stop, so "a file is
  there" is true mid-flush and waved through exactly the case the check was for. Quiescence is
  sound here rather than merely better, because a stopped session has no writer left but the flush
  (`vtune-lite-console.log` keeps growing, and `scanRun` does not count it). But the flush has **two
  writers, one after the other**: the traced process writes its reports, and for a metric mode the
  vtune-lite profiler process writes `metrics/metrics_<N>.csv` (and a stall capture's `asm/`) about
  1.5 s later, a gap longer than a settle interval. Quiescence alone therefore opened a
  `--stall-sampling` stop with no stall report. So the launch records whether a CSV is coming
  (`metricsCsv.writesMetricsCsv` into `ActiveRun.expectsMetricsCsv`), and until it is there the
  wait calls the folder incomplete, answering `changing` if the window closes first. Only the
  `--result-dir` layout has a `metrics/` folder (`-o` names the CSV `<name>.metrics.<pid>.txt`,
  `--output-dir-path` prints it), so only that layout expects one. The CSV counts once it exists,
  even at 0 bytes, which is what a stop before any sample leaves; the `.asm` files are in the
  reading because the profiler writes them before it flushes the CSV. What it still
  cannot do is prove the flush finished, so the confirmation is the safety net and not the
  exception.

### The Docker fork

vtune-lite is a launcher (`vtune-lite [options] <application>`), not an attach-to-PID tool, so
profiling a workload that lives in a container means running vtune-lite **inside** that
container. The container is not the extension's to create: it is a long-lived one already
serving the workload, with GPU access and data mounts in place, which the extension enters
with `docker exec`. `vtuneLite.docker.enabled` turns this on, read everywhere through
`execContext.inDocker()`, and these settings describe it: `enabled`, `container`,
`profilerPath`, `resultMount`, `setupCommand`.

Two facts about `docker exec` shape the whole design: **it can add no bind mount, and it can
publish no port.**

What the mode assumes, none of it enforced in code (it is stated in the README and in the
`vtuneLite.docker.enabled` description): `docker` on the PATH VS Code was started with, a
running Linux container that already has vtune-lite, a writable bind mount for the results, and
a Linux extension host.

`execContextCore.ts` (pure) assembles the argv:

| Function | Produces | Why |
| --- | --- | --- |
| `dockerExecArgv(container, tokens, {tty})` | `docker exec [-i -t] <container> <tokens>` | No `-w`, so the container's own working directory is used, exactly as an interactive `docker exec` would. `-i -t` is correctness, not comfort: **without** a TTY, Ctrl-C kills only the local docker client and orphans the container-side process. It is **not sufficient either**, because the interrupt then reaches vtune-lite too, which exits without waiting for the application to flush. |
| `containerShellTokens(setup, command)` | `bash -lc "<setup> && <command>"` | A shell unconditionally, because `command` is the free-form line the launcher composed. `bash` not `sh`: on these images `/bin/sh` is dash, which has no `source`, and a failing `source setvars.sh` exits 127, which reads as "vtune-lite not found". The setup has to run here because a non-interactive `docker exec` inherits the image's baked-in `Config.Env`, not what an entrypoint or `.bashrc` set. |
| `containerIntrospectTokens(setup, tokens)` | the tokens as-is, or `bash -lc "{ <setup> ; } 1>&2 && <tokens>"` | For a command whose **stdout is parsed**. The setup's own chatter goes to stderr so a banner cannot corrupt the schema JSON. Always POSIX-quoted: the container is Linux even when the host is not. |
| `parseMountSpec(spec)` | `Mount { host, container }` | Reads the `-v` syntax the user already wrote on their `docker run` line. Trailing options are **ignored** rather than parsed: vtune-lite's own write error explains a read-only mount better than a pre-check would. Returns undefined rather than guessing, because a wrong mount silently sends results somewhere unreadable. |
| `toHostPath(mount, containerPath)` | the host path, or undefined | Undefined means "inside the container only", which is what the run flow reports. |
| `dockerLaunchFailed(code, stdout?)` | whether vtune-lite never ran | 126 cannot-exec and 127 not-found always count. 1 and 125 (the CLI or daemon refusing: container stopped, gone, bad name) count **only when stdout is empty**, which is the discriminator that keeps an *old* vtune-lite classified as "old": it exits 1 rejecting an unknown option and prints usage on stdout, while docker's refusals leave stdout empty. |

`execContext.ts` binds those to settings and to the UI: `wrapShellCommand(command, setup?)`
(identity locally, a `docker exec` line in Docker mode) for anything that runs in the
terminal, `profilerIntrospectArgv(args, setup?)` for anything whose output is parsed,
`resultMount()`, the one-argument `toHostPath`, `containerMissing()`, and the two "not set"
dialogs. It also re-exports `dockerLaunchFailed` unchanged, so callers need only one import.

`resultMount()` is stricter than `parseMountSpec`: it also requires the **host** side to exist
on disk, which is why "the results never left the container" can be triggered by a typo in the
setting rather than only by a missing one.

What actually differs at each site:

- `paths.profilerCommand()` returns `vtuneLite.docker.path`; `absoluteProfilerMissing()`
  becomes "no container configured"; `runProfilerCapture` spawns the `docker exec` argv instead
  of a host shell, and `showProfilerNotFound` names the `vtuneLite.docker.*` settings with
  docker's own last stderr line as the reason.
- **There is no `docker inspect` probe.** `dockerLaunchFailed` (see the table above) answers
  "did vtune-lite run at all?" from the exit code alone. vtune-lite's `--version` and
  `--print-options-schema` exit 0 on any vtune-lite that runs, so folding docker's codes in costs
  nothing and saves a round trip before every launch. A terminal run has no stdout to pass, and
  does not need one for the same reason.
- The result directory is chosen **host-side** inside the mount by
  `terminalRun.resolveResultDirs`, created by the extension (`fs.mkdirSync`) so it belongs to
  the user rather than to container root, and given the same leaf name on both sides so no
  translation is needed. `vtuneLite.defaultResultDir` is ignored: the container cannot see it.
  `toHostPath` is needed only when the *user* aimed an output flag somewhere, and when that
  lands outside the mount `openDir` is undefined and the run reports that the results never
  left the container.
- `composeCommand` is told `platform: "linux"` regardless of the host, and the host
  `vtuneLite.setupCommand` is never executed in the terminal and never sent into the container.
- The launcher appends " (in the container)" to the two field titles, because Docker mode moves
  the frame of reference for the application command and every path in the form and nothing
  else would show it; it seeds the setup field from `activeSetupCommand()` and previews the
  container side of the mount.
- **The copy button refuses what Run would refuse.** `runnableCommand` returns
  `string | undefined`, undefined when there is no usable mount, and the launcher checks
  `containerMissing()` first, so copying either yields a line that reproduces the run in the
  same container or explains what is missing. It passes `create: false`, so naming the
  directory creates nothing.

- **The console capture is host-side too.** `withConsoleCapture` wraps the *outermost*
  command, so `script` runs in the VS Code terminal rather than in the container: one form for
  both modes, a host path, a file owned by the user, and docker's own refusals captured along
  with vtune-lite's output. It only appends a redirection, so the `&&` that guards the run inside
  `bash -lc` keeps guarding it.

`commandCompose.ts` is untouched, and so is everything downstream of the results: the merge,
the stall report and the metrics drilldown read the result directory on the host, which is
already here through the bind mount.

---

## 7. Flow: discover results

The tree is a **verbatim filesystem mirror** of each opened folder: one opened folder is one
**run**, and the extension does **not** group runs, match app names, or count folders to build
it. `runDiscovery.scanRun(rootDir)` is synchronous, free of `vscode`, re-runs on every refresh
(plenty of filesystem I/O: see the "pure" note in section 5), and only collects the few facts
the in-trace features need out of the folder.

**What vtune-lite writes** (`--result-dir`):

**A run writes TWO sibling folders, and their pids MAY DIFFER**: the control folder carries the
tool's pid and the app folder the application's. In real 2.4.1 MPI captures they match
for a plain or `--metric-query` run and differ for a `--stall-sampling` one. Nothing may assume
either way.

**Every folder name ends in `.<host>`** (2.4.1, both before and after vtune-lite d81dbb6), e.g.
`rank_0.ze_gemm.6621.gpunode01`. The host is sanitized to `[A-Za-z0-9._-]` and may hold dots,
so nothing may read the pid as "the last `.<digits>`": `CONTROL_RE` allows the suffix and
`processFolderPid` strips a known `Host` first, any rank's (an MPI job may span nodes). With `--ranks-to-sample`, an unsampled rank
writes a control folder and no app folder.

```
<result-dir>/                     e.g. /tmp/vtune-lite/20260816-101530-441/
├── vtune-lite.31415/             CONTROL folder: [rank_N.]vtune-lite.<pid>[.<host>], the tool's pid
│   ├── run_config.json           app, vtune_lite_args, app_args, Host, device, pid, "vtune-lite version"
│   ├── metrics/                  HERE for a --stall-sampling run; under the app folder for a
│   │   ├── metrics_0.csv         --metric-query one. One CSV per device, one block per kernel.
│   │   └── metrics_1.csv
│   └── asm/                      read by the stall report, not shown in the tree
│       └── 0.31416.120.asm       <device>.<pid>.<kernel-id>: the APP pid and the kernel id of a
│                                 CSV block's identity line, so a block addresses its file
├── rank_0.myapp.31416/           APP folder: [rank_N.]<appName>.<pid>[.<host>], the app's pid
│   ├── chrome_trace.json         or chrome_trace.pftrace with --output-format protobuf
│   ├── device_timing.txt         the *.txt reports live HERE, not beside run_config.json
│   ├── host_timing.txt
│   └── device_timeline.txt       with --device-timeline
├── vtune-lite-merged/chrome_trace.{json,pftrace}   written by Merge Traces
├── vtune-lite-console.log          the run's console output, captured by the `script` around it
└── .vtune-lite-vscode.json         written by the extension: the run's display name
```

**`run_config.json` is not always valid JSON.** On Windows vtune-lite echoes the argv it was
given without escaping it, so `"app": "C:\Users\me\app.exe"` reaches the file with single
separators and `\U` is not a JSON escape. `parseRunConfig` therefore parses twice: strictly, then
on a copy with every backslash escaped, and it takes the second when the first throws OR when
the first produced a control character (`C:\temp\bin\run.exe` is legal JSON that silently yields
TAB, BACKSPACE and CR). Returning undefined for the whole file, as it used to, cost Replay,
the perf/stall split and the device match on every Windows capture.

Two things are easy to get wrong from the outside, and were: the reports sit in the **app**
folder while `run_config.json` sits in the **control** folder, so the EU-stall tooltip's join
from a CSV to `device_timing.txt` crosses siblings; and `metrics/` **moves between the two** by
capture mode. Both are why `scanRun` folds the tree into one `RunModel` and `deviceTimingFor`
searches that model, not a CSV's directory. Verified against `2.4.0` captures.

- `scanRun` walks the folder once and folds it into ONE `RunModel`: the first `run_config.json`
  found (→ config, profilerArgs, appArgs, host, device), every non-empty `*.txt` (reports), every
  non-empty `metrics/*.csv` (metricsCsv) **except `kernelinfo_<N>.csv`**, which is the metrics
  file's name table (`kernelInfoCsv.kernelInfoPath` pairs them) and so is neither listed in the
  tree nor handed to a reader as metrics, and every non-empty trace file except a prior merge
  output (traces). No rank/app matching, no per-device splitting.
- `multipleRuns` is set when the folder holds more than one `[rank_N.]vtune-lite.<pid>[.<host>]` control
  folder **on the same rank** — several independent runs dumped together, which the in-trace
  features cannot attribute, so those links are disabled with a warning (section 10). One control
  folder per rank (a distributed capture) is legal; `scopeRunToRank` narrows a click to its rank.
- **`asm/` is neither modelled nor shown**, being one of the artifacts `isShownFile` leaves
  out. Its only reader is `stallAnalysis.ts`, which opens the one file a CSV block names beside
  the `metrics/` the block came from (section 9). Always that path, never vtune-lite's legacy
  `asm.<app-id>`: the report needs `--stall-sampling` in a `run_config.json`, which the flat
  layout has none of.
- `.vtune-lite-vscode.json` sits in the opened folder and holds its display name (one per folder,
  under a fixed key). It is **the only file the extension writes there with its own `fs` calls**;
  vtune-lite's own output is never modified. Two more things appear without being vtune-lite's:
  `vtune-lite-merged/`, which `mergeTraces.ts` writes, and `vtune-lite-console.log`, written by the
  `script` the run runs under (Docker mode too: the capture wraps the whole `docker exec` line). `vtune-lite-console.log` is shown as an ordinary
  file, so a folder holding only it still opens as a run.

The folder-level `RunModel` — every field the in-trace features read:

```ts
interface RunModel {
  rootDir: string;               // the opened folder; the key of provider.results
  id: string;                    // == rootDir; served-run + stall-panel key
  label: string;                 // basename(rootDir); tree label default + rename reset target
  displayName?: string;          // from .vtune-lite-vscode.json
  config?: RunConfig; profilerArgs?: string[]; appArgs?: string[];
  host?: string; device?: RunDevice;
  files: RunFiles;               // { config?, reports[], traces[], metricsCsv[], asm[], sources[] }
  multipleRuns: boolean;         // >1 control folder on some rank; disables in-trace links
  hosts?: string[];              // every run_config Host; per-node folder suffixes (MPI)
  hostsByRank?: Record<string, string>; // the same, by control folder rank; a rank's own host first
}
```

The tree `resultsTree.ts` mirrors the folder, built lazily on expand:

```
<folder name>  (run root)                     contextValue: vtuneLite.run[.replayable][.mergeable]
├─ vtune-lite.31415/                          vtuneLite.dir
│   ├─ run_config.json                        vtuneLite.file
│   └─ metrics/
│       ├─ EU Stall                             vtuneLite.eustall (the one node not on disk)
│       │   └─ <kernel>                         vtuneLite.kernel (one per pid + kernel id; parsed lazily on expand)
│       └─ metrics_0.csv                       vtuneLite.file
├─ rank_0.myapp.31416/                        vtuneLite.dir
│   └─ chrome_trace.json                       vtuneLite.traceFile
└─ vtune-lite-console.log                        vtuneLite.file
```

Only the files vtune-lite writes are shown (`isShownFile`: run_config.json, `*.txt`, trace files,
`metrics/*.csv` but not `kernelinfo_<N>.csv`, the console log); other artifacts (disassembly, binaries), empty files, the
extension's own `.vtune-lite-vscode.json`, and folders holding none of those (`hasShownContent`)
are omitted. The root keeps the emphasis (`pulse` icon); `dir`/`file` nodes are the real
entries. Replay, Merge and Rename are inline actions on the run root.

`EU Stall` is the one node in the mirrored half that is not on disk: a stall capture's kernels,
on the `metrics/` folder they were sampled in (`stallGroupNode`). That folder belongs to one
rank, so the report's rank scoping comes for free; its CSVs are parsed when the node is expanded.
One node per kernel, a kernel being a device, pid and kernel id (the device is the `metrics_N.csv` it was sampled in): two kernels of one name, or one pid and kernel id on two devices, are two nodes, with the ids in the description to tell them apart
(`stallCsv.kernelIdentity`). The name is a label, never an identity (section 9).

**Live runs are not in this tree at all.** They have no path and no `RunModel` to mirror, and
their controls have to be visible without hovering, so they are their own webview view
(`runningView.ts`, sections 6 and 11). The tree stays what it says it is.

`contextValue` is the gating vocabulary for `package.json` menus:

| Value | Set when | Used by |
| --- | --- | --- |
| `vtuneLite.run` (+`.replayable`, +`.mergeable`) | the run root; `.replayable` when config has an app, `.mergeable` with ≥2 traces of one format | Replay `/\.replayable/`, Merge `/\.mergeable/`, Rename + Remove `/^vtuneLite\.run/` |
| `vtuneLite.traceFile` | `isTraceFileName(path)` | "Open as Large Trace" |
| `vtuneLite.file` / `vtuneLite.dir` | any other shown file / directory | (no inline menu) |
| `vtuneLite.eustall` | a `metrics/` folder holding stall CSVs | (no inline menu) |
| `vtuneLite.kernel` | a kernel row under `EU Stall` | runs `vtuneLite.stallAnalysis` |

Suffixes compose unanchored so they match in any order.

**Finding a trace's data with no grouping to key off:** `provider.findRunByTrace(path)` returns
the opened run whose `rootDir` contains `path` (longest prefix, for nested opened folders), and
`scopeRunToRank(run, path)` narrows it to the clicked path's `rank_N` folder for a distributed
capture, so the drilldown / stall report answer for that rank instead of mixing every rank's CSVs.

Invariants in `resultsTree.ts` that are easy to break:

1. **`TreeView.reveal` matches nodes by object identity.** Nodes are cached (`nodeCache`, keyed by
   owning root + fsPath, so the same path under two opened roots stays two distinct nodes) and
   reused, and `getParent` returns the recorded `parent` link. Rebuilding per `getChildren`
   silently breaks follow-along.
2. `invalidateNodes()` clears the node + kernel caches and the root nodes *and* fires
   `onDidReread`, which drops an open stall report's stale data and re-pushes Perfetto hover notes.
   Every `add`/`remove`/`refresh` goes through it.

Stall-CSV kernels are parsed only when their node is expanded, never during the scan.

---

## 8. Flow: open a trace in Perfetto

The panel is a webview holding one full-viewport iframe of the real Perfetto UI, served
through a loopback reverse proxy so a small script can be injected into Perfetto's own origin.
Trace bytes are read locally and handed over by `postMessage`; they never leave the machine.

```mermaid
flowchart LR
  subgraph HOST["Extension host"]
    PP["perfettoPanel.ts<br/>TracePanel"]
    PX["perfettoProxy.ts<br/>127.0.0.1:0"]
    PL["perfettoLinkGuard.ts<br/>+ the link handler in extension.ts"]
  end
  subgraph WV["Webview (vtuneLite.perfetto)"]
    JS["media/perfetto/perfetto.js"]
    IF["iframe: Perfetto UI<br/>+ INJECTED_SCRIPT"]
  end
  subgraph LT["also the extension host, started only for the large-trace path"]
    TS["traceServer.ts<br/>trace_processor server http"]
  end
  UP["ui.perfetto.dev"]

  PP -->|owns| PX
  PP -->|owns| TS
  PP -->|"html, openTrace"| JS
  JS -->|"PING, then the trace bytes"| IF
  IF -->|"PONG, then link clicks"| JS
  JS -->|openLink| PP
  PP --> PL
  PX -->|"injects into"| IF
  PX -->|"streams from"| UP
  IF -->|rpc_port| TS
```

Points worth knowing before touching this:

- **The handshake is a clean-room implementation of Perfetto's public deep-linking protocol**
  (`media/perfetto/perfetto.js`): fetch the trace as an `ArrayBuffer` from its webview URI, then
  post the string `"PING"` to the iframe every 50 ms at the Perfetto origin until a `"PONG"`
  comes back from that exact origin, then post `{ perfetto: { buffer, title } }`. A 20 second
  deadline turns a silent failure into a reported one.
- **The proxy exists for link interception only.** Perfetto renders vtune-lite's per-kernel
  `metrics` slice arg as an `<a target="_blank">`, and following it is a cross-origin new-tab
  navigation that a webview cannot observe. The proxy serves the real Perfetto from a loopback
  origin and splices `INJECTED_SCRIPT` before `</body>`, which captures clicks and relays them
  to the parent, except links that only change Perfetto's own `#!/` route within the loaded page
  (the tabs of its Overview page), which are left to Perfetto's router so they switch inside the
  webview. It also neutralizes `/service_worker.js` (which would otherwise serve cached
  un-injected HTML) and strips the framing blockers. If the proxy cannot start, the panel falls
  back to `https://ui.perfetto.dev/#!/` and link interception is lost.
- The injected script also seeds two `localStorage` keys before Perfetto's bundle boots, to
  suppress two blocking dialogs: the websocket-port feature flag, and "do you trust this
  origin".
- **Perfetto's own settings are carried across sessions, for the same reason.** They live in
  `localStorage["perfettoSettings"]` (its `SettingsManagerImpl` store), and that origin is
  `127.0.0.1:<new port>` every session, so a theme pinned to dark came back light in every new
  window. The injected script patches `Storage.prototype.setItem` and relays each write
  of that key out through `perfetto.js`; `PerfettoPanel.rememberSettings` keeps the blob in
  `globalState`, and the proxy splices `settingsSeedScript` in ahead of the interception script,
  which restores it before the bundle reads it. The seed runs first so it is not echoed straight
  back out, and `sanitizePerfettoSettings` guards both ends (it comes from a webview).
  Two things it does not promise. It rests on load order, the same bet the two seeds above
  already make: spliced before `</body>`, it only beats Perfetto's `SettingsManagerImpl` because
  that bundle boots asynchronously, and were Perfetto to read its settings from a synchronous
  script in `<head>` the seed would become a silent no-op that presents exactly as the bug it
  fixes (the unit tests assert on the emitted strings, so none of them would fail). And
  `globalState` is shared by every window while the seed is read per document, so two windows
  open at once on different themes each overwrite the other as they write: last write wins.
- **Two paths, and size decides when to ask which.** The WASM path posts the trace bytes in. The
  large-trace path starts a native `trace_processor server http` and passes `rpc_port` in the
  URL fragment; Perfetto pulls the trace itself. `--additional-cors-origins <proxyOrigin>` is
  what keeps the RPC server and the proxy compatible.
  `PerfettoPanel.openTrace` is the entry point for both a tree click
  (`extension.openResultFile`) and a finished merge (`mergeTraces`), and a merge of every rank
  is the output that most often lands over the line. Under `EMBEDDED_LIMIT_MB` (512) it goes
  straight to the WASM engine, as it always did. Over it, `openOversized` puts up a **modal**
  offering `Use trace_processor` or `Open anyway`, with Cancel opening nothing;
  `vtuneLite.openLargeTrace` (the `$(server-process)` icon on a trace node) remains an explicit
  override that skips the question.
  Why the limit exists: `perfetto.js` holds the whole file as an `ArrayBuffer` and `postMessage`
  copies it again into Perfetto's iframe, and a 1.4 GB rank merge needs 2.6 GB just to parse
  natively, past what a wasm32 heap can address. But 512 MB is where that stops being reliable,
  not a measured cliff, which is why `Open anyway` exists and why this is a constant rather than
  a setting: the prompt leaves the call with the user, and a number in the Settings editor
  cannot. `openTrace` checks for an already-open tab under **either** engine's key before
  asking, so reopening a large trace focuses its tab instead of re-prompting.
- Ports: the proxy and each large-trace server get an OS-assigned port, both mapped through
  `vscode.env.asExternalUri` so Remote-SSH works. Port 8000 in a kernel's per-kernel link is
  not a port anything listens on: see section 10.
- **The user supplies `trace_processor`** (the extension may not fetch a binary).
  `traceProcessor.ts` only *finds* it, from `vtuneLite.perfetto.traceProcessorPath` or, since that
  defaults to a bare name, from `$PATH`, where the untouched default matches
  `trace_processor_shell` too, because that is the only name Perfetto publishes for Windows and
  what a source build produces anywhere; `paths.traceProcessorBinary` resolves it and
  `paths.showTraceProcessorNotFound` opens the setting, whose description carries the link to
  Perfetto's instructions. It is not a runtime-state prerequisite: it costs one optional action,
  and the action itself says so. `traceServer.ts` runs the binary and probes readiness twice,
  once for the TCP accept and once with the `POST /status` that Perfetto's own client makes. The
  server accepts connections before it can answer, and Perfetto's probe does not retry.
- **The large-trace UI is pinned to the trace_processor's own build.** Not cosmetic: Perfetto
  compares its build against the RPC server's and, on **any** difference, offers to reload at the
  matching one. Taking that offer runs
  `location.replace(`${origin}/${versionCode}/`)`, which drops the fragment carrying our
  `rpc_port`, so the reloaded UI connects to nothing and the tab comes up empty. Its `dismissed`
  case redirects too, so Escape does it as well. So `openLargeTrace` reads the binary's build
  (`traceProcessor.readToolVersion`), confirms `ui.perfetto.dev/<versionCode>/` is hosted (once
  per version), and asks `resolvePerfettoBase` for that build, which makes the versions agree and
  the question never appear. A build that is not hosted (a dev build) falls back to the current
  UI, where Perfetto will ask. `isUiDocumentPath` is what keeps injection working for it: the
  pinned document needs the script exactly as the root one does, while its assets, under the same
  versioned directory, must still stream through untouched.
- **A trace_processor far behind the UI is also warned about, separately.** Pinning makes the
  trace open, but on an old UI, so being far behind is still worth saying. Perfetto's own guard
  (`apiVersion < CURRENT_API_VERSION`, its "Incompatible RPC version" dialog) is no help here:
  `api_version` moves only on protocol changes and has been 14 across releases, so a v56 binary
  passes it. `perfettoVersion.ts` compares *release* versions instead, both read at runtime so
  neither goes stale: the binary's from `--version`, the UI's from the `data-perfetto_version`
  attribute on ui.perfetto.dev's root `<body>` (a pinned build leaves that a placeholder, which is
  why only the root one is parsed), fetched through `perfettoProxy.fetchUpstreamText` so it
  inherits the TLS 1.3 and env-proxy CONNECT path the proxy already uses. Two releases behind
  (`STALE_RELEASES`) warns; both versions are logged either way. Fired and not awaited, so it
  never holds the load up.
- **The wait for that server has no time limit, deliberately.** `trace_processor` parses the
  whole trace *before* it binds the port, and how long that takes is unpredictable: it scales
  with the trace and with the filesystem under it (1.4 GB off NFS took 19-25 s). A fixed 15 s
  budget used to kill exactly the traces the path exists for, mid-parse, and report it as
  "server did not start". `TraceServer.start` instead waits on three things that mean
  something: the port answering, the child dying (`close`, not `exit`: a failed spawn never
  emits `exit`), and a `cancelled` predicate. The caller builds that last one from a
  `cancellable: true` progress notification and feeds trace_processor's own `Loading trace: N
  MB` into it, so the person watching the byte counter is the one who decides it has taken too
  long. `waitForPort` therefore takes a give-up predicate, not a timeout.

Deep dive with diagrams: [`architecture/perfetto-webview-mechanism.pdf`](architecture/perfetto-webview-mechanism.pdf).

---

## 9. Flow: the EU-stall report

A `--stall-sampling` capture writes a self-describing
`metrics_<N>.csv`, one comma-separated block per kernel: a `Kernel,PID,Kernel ID` header, the
kernel's identity line, the column header (repeated so a block reads on its own), then one row
per sampled instruction with its disassembly, its DWARF source location, its stall-type event
counts, and (from IGA's def-use analysis) the producers it reads a value from. The kernel is
named only in the identity line; its pid and kernel id name its `asm/<device>.<pid>.<kid>.asm`.
The report is a file read plus rendering.

A **split report** (vtune-lite's split metrics report, kernel names RFC 4180 quoted) is the same data in two files of the
`metrics/` folder: `metrics_<N>.csv` is one flat table headed `Pid, KernelId, Source, Offset,
Instruction, Dependency, Active[Events], ...`, every row leading with its kernel, and
`kernelinfo_<N>.csv` (`Pid, KernelId, Kernel`) names the kernels. `parseStallCsv(text, kernels)`
groups the rows into the same per-(pid, kernel id) blocks and takes each name from the kernel
info rows (`kernelInfoCsv.ts`); a kernel it does not list is named `<kernel id N>`, so a missing
file loses names, never samples. Callers read the kernel info beside the CSV
(`readKernelInfo` + `kernelsOfDevice`); the pre-split block shape needs none and ignores it.

```mermaid
flowchart LR
  TREE["kernel node in the results tree"] --> SA
  LINK["per-kernel link clicked in Perfetto<br/>(a --stall-sampling run)"] -->|"pid + kernel id"| SA
  CSV[("metrics_N.csv")] --> SC["stallCsv.parseStallCsv<br/>blocks; columns located by name"]
  SC --> SA["stallAnalysis.runStallAnalysis<br/>the kernel's blocks, per device"]
  ASM[("asm/&lt;dev&gt;.&lt;pid&gt;.&lt;kid&gt;.asm")] --> KA["kernelAsm.parseKernelAsm<br/>+ buildListing"]
  SA --> KA
  DT[("device_timing.txt")] --> SA
  KA --> M["StallReportModel<br/>rows + listing"]
  M --> SRP["stallReportPanel.render<br/>server-side HTML"]
  GA["genAsm.tokenizeInstruction"] --> SRP
  SRP --> WV["webview: static HTML<br/>+ stallReport.js"]
  WV -->|"command:vtuneLite.openSourceRef"| SR["sourceRef.openSourceRef"]
```

- Two entry points, one destination: a kernel node in the tree, and a kernel slice's
  per-kernel link clicked inside Perfetto. The link is the same `https://localhost:8000/...`
  shape a perf capture's slices carry, so `extension.ts` routes it by the run's own
  `--stall-sampling` flag (section 10). Both name the kernel by its device, pid and kernel id.
  `device_timing.txt` is the one thing joined by name, through `findKernelTiming`, and it only
  decorates. Under vtune-lite's `--no-kernel-signature` the report prints the stripped name
  (`RunAndCheck::__GEMM()`) while the stall kernel info keeps the full one, so a kernel with no
  exact row is matched on `stripKernelSignature` of its name, and only when that is unambiguous:
  one row of that name, and no other kernel of the process stripping alike. Each process writes its own into its app folder (`<app>.<pid>`), so the kernel's
  pid picks the file; and its row adds up every kernel of that name in the process, so timing is
  left off a kernel whose process has another kernel id of the same name.
  `runStallAnalysis` takes the kernel's block from its own device's CSV only (a kernel of the
  same pid and kernel id on another device is another kernel and has its own tab), with the
  `.asm` its identity line names, and `readKernelAsm` checks that
  file's identity line against the block before merging. `sortRows` orders by name, then pid
  and kernel id, then offset.
- **The CSV holds only what was sampled; the `.asm` holds the kernel.** `kernelAsm.ts` reads
  the disassembly vtune-lite dumps beside the capture and `buildListing` merges the two into the
  rows the table renders: an instruction the sampler never caught is listed muted, with no
  counts, and only for the context it gives and to be lit as a producer. Every count, share and
  denominator still comes from `device.rows`, the sampled ones. The merge falls back to the
  sampled rows alone whenever the two cannot be aligned with certainty (an offset the CSV holds
  and the `.asm` does not means they are different builds of the kernel), which is also what a
  capture from a vtune-lite that dumps no disassembly renders.
- `stallCsv.ts` is the only module that knows the file layout, so an upstream column change is
  a one-file edit. It has a real quote-aware CSV splitter (instruction text is full of commas),
  columns are found by name within each block, every `*[Events]` column is collected, and the
  present stall types are reported in a fixed order with unknown upstream types appended.
  `isSupportedHeader` accepts only a file whose first line is the `Kernel,PID,Kernel ID` block
  header or the split report's `Pid, KernelId, Source, ...` header: a perf capture's `Kernel, GlobalInstanceId` blocks and the flat TAB-separated table
  vtune-lite wrote before it had blocks are both refused, so the tree offers no kernels for them.
- **The `.asm` is IGA's own listing** (`PRINT_PC` + `PRINT_DEFS`): `/* #id [PC] */` prefixes,
  a `//  #id{regs}` producer comment per instruction, `L<n>:` labels, a source-range table at
  the end. `kernelAsm.ts` re-spells the PC as the CSV's `0x%08x`, collapses IGA's column padding
  so the text equals the CSV cell (which is what `buildListing` checks), resolves producer ids
  to offsets after the whole listing is read (a loop's back edge points forward), and skips the
  live-in and Defs sections. A sampled row IGA could not decode (`unknown`, a sample in the
  padding after `ret`) is kept in offset order rather than costing the listing.
- **The panel's central design constraint is CSP.** Inline `style=` is dropped, so every
  data-dependent color and geometry becomes a generated class: `colorClass(type)` for the
  palette, and a render-local `DynamicRules` that mints `.d0`, `.d1`, ... for bar ratios. This
  is why `render()` builds the body *before* `page()` emits the style block, and why rules
  never leak between renders.
- Colors are baked in at render time, so the panel re-renders on
  `onDidChangeActiveColorTheme` (the parsed model is kept for exactly that, so no re-read).
  It sets `retainContextWhenHidden`, because a listing carries roughly 55 elements per row
  and up to `MAX_ROWS` of them: rebuilding one on the way back from a hidden tab costs a
  re-parse, a re-layout and a fresh accessibility tree. The price is the DOM of every hidden
  tab.
- `media/stallReport/stallReport.js` is short, framework-free, and built out of **delegated
  listeners**; `<details>` still drives opening and closing, for the keyboard and
  screen-reader support that comes with it. The open breakdown is *copied* into a
  `position: fixed` `#dock` rather than expanded under its row, so no row ever moves:
  expanding in place shifted every row below, and on a 555-row kernel that shift cost 1-2
  seconds per click, spent rebuilding the platform accessibility tree (not layout, paint or
  script). One of those listeners is the legend's toggle, which hides the unsampled rows with one
  class per table, panel-wide rather than per device. None of this is persisted: the panel
  retains its context, so the only thing that resets it is a full re-render (a theme change,
  or the source folder changing).
- Above each device's table, `renderHotspots` draws the `TOP_STALLED` (20) most stalled
  instructions as stacked bars, ranked by `stallCsv.topStalledRows` (pure, tested). An offset
  there is a button carrying the row's `data-key`; `stallReport.js` opens that row's
  `<details>`, so the dock and selection follow the normal toggle path. A hotspot whose row
  `MAX_ROWS` dropped gets no button.
- The table caps at `MAX_ROWS = 5000` with a note line when rows are dropped, unsampled rows
  first: dropping one costs context, dropping a sampled one costs numbers that are nowhere else
  on the page. There is no virtualization. The cap is *exported*, because it also bounds the
  work before the render: `buildListing` refuses to merge a `.asm` with more instructions than
  it, since the listing would be dropped anyway (`readKernelAsm` still returns it, for the shared
  functions it names).
- **A kernel's `.asm` is addressed, not searched for.** The file is
  `asm/<device>.<pid>.<kernel id>.asm`, the pid and kernel id come from the block's identity
  line, and the device from the CSV's own name, so `stallAnalysis.readKernelAsm` opens exactly
  one path and treats `ENOENT` as "no disassembly written". A kernel command id is unique only
  within a process, which is why the pid is in the name and what keeps a distributed capture's
  kernels apart.
- Links use `enableCommandUris: ["vtuneLite.openSourceRef", "vtuneLite.chooseSourceFolder",
  "vtuneLite.openAsm", "vtuneLite.stallAnalysis"]`, an allowlist of exactly four commands. Anything
  able to form a URI can then invoke them, so the registrations rebuild the argument with
  `sourceRefValidate` first (`sanitizeSourceRef`, `sanitizeRunIdArg`, `sanitizeAsmRef`,
  `sanitizeStallRef`): a `file` that is not a
  non-empty string, or a `line` that is not a positive integer, is refused and logged rather than
  reaching `new vscode.Position`, which throws on a NaN. `sourceRef.ts` then resolves the
  name: a file **the user chose** for it this session first, else **the kernel's DWARF path**
  if it exists here, else absolute and existing, else beside the profiled binary, else under
  **the run's source folder**, else a bounded workspace search narrowed to the longest matching
  tail, with a QuickPick for a tie. A hit opens wherever it is: it is only shown, never run, and
  `existsFile` already refuses a remote path before anything stats it.
- **The kernel's DWARF path** comes from the kernel binary vtune-lite copies beside the
  `.asm` (`asm/<device>.<pid>.<kid>.bin`). The `.asm`'s source table and the
  stall CSV spell a file as its line table does, a bare name for the compile unit's own file,
  which two files can share; the binary's line table also holds the directory and comp_dir,
  so `kernelDebugInfo.debugPathOf` maps the spelling to one full path. That is why a source
  link carries the block's (device, pid, kernel id) (`sourceRefValidate` keeps them), and why
  `sourceRef.kernelAsmPath` finds the `.asm` by triple, never by name. The binary is an ELF
  relocatable whose DWARF offsets live in `.rela.debug_info`, so the reader applies the
  relocations itself; it is pure and tested on a synthesized binary laid out as a real one
  (`test/kernelBin.ts`). A spelling that matches several full paths gives none, and the lookups
  by name take over, matching on the DWARF path's tail when there is one: a capture from
  another machine names a build tree that does not exist here. The probe beside the profiled
  binary keeps the recorded spelling instead, since a relative `inc/util.h` is relative there
  too. A run without binaries (older vtune-lite) goes straight to the lookups by name. A
  stall link from a rank-scoped report carries `<rootDir>#rank_N`, and
  `runDiscovery.scopeRunToRankId` narrows the run's `.asm` list to that rank before the triple
  is matched. The per-kernel binaries of one module are hard links of one file, so the loader
  caches a parse by device, inode, mtime and size (bounded LRU), and refuses a file over 64 MB.
  A read that threw is not cached, since on a network mount it may be a one-off and the key
  would keep it until the file changed. The reader stays bounded on hostile input: a DWARF 5
  entry list must consume bytes per entry, and a unit it cannot read, or one of length 0, is
  skipped, not every unit after it.
- **No debug information is said, not guessed around.** A `.bin` that exists but holds no line
  table is a kernel built without `-g`: the assembly view posts `noDebugInfo` and the pane
  shows a warning instead of a source. A `.bin` that cannot be read (a read error, over the
  size cap, not a little-endian ELF, or debug information that does not parse:
  `KernelDebugInfo.incomplete` with no files) is a separate `unreadable` state: the pane says
  only that, and the log says why, because "rebuild with -g" would mislead someone who did. A
  missing `.bin` says nothing, since an older capture is not at fault.
- **A source file outside the workspace is shown, and said to be; any other file is asked
  about.** The DWARF path of a capture taken on this machine is usually outside the workspace,
  and asking before every such file was a dialog per kernel. But the path comes from the
  capture, which may be someone else's, and a `.bin` naming `~/.ssh/id_rsa` must not put it on
  screen when a tab opens. So `sourceRef.mayShowUnasked` lets through a file inside the
  workspace, one the user chose or confirmed, or one whose name and real path (a symlink named
  `k.cpp` can lead anywhere) both pass `sourceSearch.looksLikeSource`: a C, C++, OpenCL, SYCL,
  CUDA, ISPC or Fortran extension, or no extension under an `include` folder (the C++ standard
  headers). Anything else is `untrusted` to the pane, which offers "Show anyway"
  (`confirmSource`, a modal), and a modal to a click. The pane reads no file over
  `MAX_PANE_SOURCE_BYTES` (`too-large`); a click still opens it in the editor. The pane shows a
  source file with an "outside the workspace" label
  (`PaneSource.outside`) and a "Choose source file…" button, a file dialog at that path, in case
  the user means another copy. `sourceRef.chooseSourceFile` remembers the choice for the
  session (keyed by run and recorded name), for the pane and the clicks alike.
- **A stale file is flagged.** The pane's text carries `stale` when the file is newer than the
  `.bin`, which the page shows beside the path: the lines may no longer match the capture.
- **The source folder** is the answer to a DWARF path from another machine
  (`/localdisk/.../ze_gemm_scenarios/./gemm_helper.h` in a capture opened here). The user picks it
  once, from the header's `Choose folder...` / `Change...` button or the `Browse folder...`
  button on the could-not-find warning; `experimentNames.writeSourceRoot` records it beside the
  capture (so it travels with the folder), and `sourceSearch.findInFolder` walks it for files
  whose path shares the longest tail with the recorded one, base name alone being the weakest
  match. A capture that cannot be written to keeps the choice for the session. Both routes
  report the change through a `SourceRootListener` that `extension.ts` binds to
  `StallReportPanel.setSourceRoot`, which redraws every open report of that folder (all ranks
  of a distributed capture) the way a theme change does.

### The assembly view

The report shows what was sampled, with the rest of the kernel as context. The assembly view
(`vtuneLite.openAsm`) shows the kernel: every instruction of one `asm/<device>.<pid>.<kid>.asm`
beside the source it was compiled from, after Compiler Explorer's layout. It is the same
reader and merge (`kernelAsm.parseKernelAsm` + `buildListing([], asm)`) with no CSV rows, and
it shares the report's source jump; the rendering is new and host-agnostic, because the view is
meant to move into vtune-lite's standalone viewer.

```mermaid
flowchart LR
  TREE["kernel node (inline icon)"] -->|"{runId, pid, kernelId, csv}"| CMD["vtuneLite.openAsm"]
  HDR["stall report header link"] -->|"{runId, kernel, device, pid, kernelId}"| CMD
  CMD -->|sanitizeAsmRef| AA["asmAnalysis.openAsmView"]
  FILES[("run.files.asm")] --> AA
  AA -->|"file names, or headers once per run"| AR["asmResolve.resolveAsm<br/>one entry, or a QuickPick"]
  AR --> KA["kernelAsm.parseKernelAsm"] --> AL["asmListing.buildAsmListing<br/>tokens + source + producers"]
  AL -->|"postMessage listing"| WV["webview: media/asmView/asmView.js"]
  WV -->|"readSource(file)"| SR["sourceRef.readSourceForPane<br/>DWARF path, resolve, source-name gate, read"]
  WV -->|"openSource(ref)"| SO["sourceRef.openSourceRef"]
```

- **The host parses, the page draws.** `asmListing.buildAsmListing` is the whole contract: the
  page receives rows of `{ offset, tokens, source, label, dependsOn }` and a `files` list, and
  asks for one file's text at a time. Nothing in `media/asmView/` reads a VS Code API or sets a
  style from script; colours are `--vscode-*` variables and twelve band classes.
- **A file is opened by its triple, never by name** (invariant 12). A tree node passes its
  kernel's pid and kernel id plus the CSV it was listed from, whose `metrics_N` index is the
  device; the stall report passes the block's (device, pid, kernel id). The metrics chart
  (section 10) passes the triple of the link it was opened by, while it still shows that
  link's instance (`asmResolve.asmRequestForInstance`). A request that only names a kernel
  (a chart opened from the tree, or another instance picked on it: the perf CSV carries no
  pid or kernel id) narrows `asmResolve.resolveAsm` to candidates, and several candidates
  are a QuickPick, not a guess.
- **A triple costs no read; a name costs one per run.** `asmAnalysis.asmEntriesFor` answers a
  request that carries pid and kernel id from the `.asm` file names alone
  (`asmResolve.asmEntriesFromNames`). Only a request by name needs the kernel name in each
  file's header, and those are read once per run and kept while the run's list of `.asm`
  paths is unchanged (`asmResolve.AsmEntryCache`): a `-k` capture with `--capture-assembly`
  can hold hundreds of files on a network share, and reading them per chart was a delay
  before every chart.
- **The stall report's "Assembly" link follows the file, not the listing.**
  `StallDeviceModel.hasAsm` is whether the run holds the block's `.asm`
  (`asmResolve.hasAsmFile`). "The listing has an unsampled row" used to stand in for it and
  hid the link in three cases where the view opens fine: a kernel past the report's 5000-row
  cap (never merged, and the one that most needs the whole view), a kernel sampled at every
  instruction, and a `.asm` that does not line up with the CSV.
- **The pane opens on the application's own file.** `AsmListing.initialFile` is the first
  file that is not a library's (`asmListing.initialSourceFile`), else the first named: a
  kernel whose opening instructions are attributed to a library header would otherwise open
  on that header, which is rarely the one the user is after.
- **The pane never asks.** It loads by itself when the tab opens, so
  `sourceRef.readSourceForPane` resolves like a click but declines to pick among several
  files (`ambiguous`), where a click shows a QuickPick. Otherwise a tab opening headless would
  sit on a dialog (invariant 18).
- **A library's line is tagged, never hidden.** Part of every kernel is not the application's:
  a SYCL kernel's entry and exit are attributed to SYCL headers, so its last instructions
  point at a closing brace in `kernel_launch_helper.hpp`. `AsmListing.libraries` names the
  library of each such file (`sourceLibrary.libraryOf`, by path: a name where the path gives
  one, else "library code"), and the page puts that name beside the row's source link. The
  row keeps its band and its link, since a stall sample can land there like anywhere else. A
  file is only called a library when its path says so; anything unrecognised is taken to be
  the application's.
- **Cap.** `asmListing.MAX_ASM_ROWS = 5000`, the report's figure, its own constant because
  `stallReportPanel.MAX_ROWS` lives in a `vscode`-bound module. No virtualisation.
- **Reader drift.** vtune-lite writes `// Assembly` then `// None` when IGA does not support the
  GPU, and `// None` for a source table without line tables; `kernelAsm` reads both as of this
  view (older files say `// No disassembly`).

### Shared functions

IGC does not inline every function. The ones it keeps apart live in a pseudo-kernel of their
own, `Intel_Symbol_Table_Void_Program` (`kernelAsm.SHARED_HOST_KERNEL`), which a kernel reaches
with `calla` and which the stall CSV samples as one more block. A sample inside a shared function
is that block's, summed over every kernel that called it: the calling kernel's own block never
holds it, so without help the hottest code of a kernel is missing from its report unannounced.
vtune-lite cross-references the two in the `.asm`, and
`kernelAsm.parseKernelAsm` reads both sides into optional fields, absent from any other file:

- a caller's `// Calls shared functions (<host>, kernel id <n>):` list becomes `sharedHost` and
  `calls`, and its `// Shared function <name> [0x<start>-0x<end>), offsets in <host>:` sections,
  whose `0x<offset>  <text>  // <source>` lines carry no IGA id and no producers, become
  `sharedFunctions`. They are never mixed into `instructions`: their offsets are the
  pseudo-kernel's, and they overlap the kernel's own.
- the pseudo-kernel's `// Shared functions, by offset (callers among the sampled kernels):` index
  becomes `sharedIndex`, each function with the `(kernel, kernel id)` of its callers.

Where that surfaces:

- **Results tree.** The pseudo-kernel's node is labelled "Shared functions", its kernel id always
  in the description (with the pid `stallCsv.kernelIdentity` adds when two processes share the
  id) and the real name plus what it is in the tooltip.
- **Assembly view.** `asmListing.buildAsmListing` puts a caller's shared functions in
  `AsmListing.shared`, after its own rows and under the same row cap; the page draws a heading
  per function and keys every row by section *and* offset, because the offsets collide. The
  pseudo-kernel's view (`AsmListing.sharedHost`, `sharedIndex`) gets a heading where each
  function starts, naming its callers; a function past the row cap still gets its heading, with a
  note pointing at "Open .asm". A header line links each function to its heading, and the
  kernel links post `openKernelAsm`, which the panel turns into `vtuneLite.openAsm` with the
  listing's device and pid only for an id `asmListing.isLinkedKernel` says the listing names.
  The request carries the listing's own `.asm` path as `csv`, so `scopeRunToRank` keeps a
  multi-rank run's rank: without it the run opens unscoped, as a second tab for the same file.
  A link under a function's heading also carries that function as `fn`, kept only when
  `asmListing.linkedFunction` finds it in the listing: the opened view scrolls to the function's
  heading and selects its first instruction, so the source pane shows the function's code, not
  the top of the file. The panel posts `fn` once with the listing, so a restored tab stays put.
  Back and Forward in the page's toolbar step through `AsmViewPanel.history`, one
  `navHistory.NavHistory` for every assembly tab, since a link always lands in another tab.
  `setResult` records each listing shown, except while a step itself opens one. Leaving a tab by
  a kernel link or by Back or Forward stores the page's view state (`asmListing.AsmViewState`:
  the selected row, the source pane's file and both scroll positions, checked by
  `asmListing.viewStateOf`) and, for a link, the function it was under in the entry. A step to an open
  tab reveals it and posts `restore` with that state, so the source pane comes back as it was
  rather than swapping to the function's file. A link or a step from a tab the history is not at
  (the reader switched to it by its editor tab) records that tab first, and a step is ignored
  while another is still opening. A closed tab is reopened through
  `vtuneLite.openAsm` with the entry's `fn`, again with the entry's
  `.asm` path as `csv`.
- **Stall report.** `stallAnalysis.collectShared` fills `StallReportModel.shared`: for a caller,
  the functions it calls with `kernelAsm.sharedFunctionEvents` over the pseudo-kernel's block in
  the same CSV; for the pseudo-kernel, its functions, their events and their callers. The note
  above the listing links each side to the other's report through `vtuneLite.stallAnalysis`.
  It is collected before the empty-block check and drawn under the "no samples" and "no stall
  events" messages too: a kernel whose samples all landed in its shared functions is the one
  that needs the link most.
- **Source lines are the profiler's.** A shared function's source comes from its own `.asm`
  lines, which some profiler builds shift by a line or so; that is a profiler issue and the
  extension shows what was written.

---

## 10. Flow: the metrics drilldown (perf captures)

For a `-k`/`--metric-sampling` or `-q`/`--metric-query` capture the analysis is a chart of the
kernel instance's counters, drawn in an editor tab from the run's own `metrics_<N>.csv`. Nothing
runs, nothing listens, nothing is fetched: what used to be vtune-lite's `analyzeperfmetrics.py
--http` server answering Perfetto's links with a PDF is now a file read and an SVG.

```mermaid
flowchart LR
  LINK["per-kernel link clicked in Perfetto<br/>(a -k / -q run)"] -->|parseMetricsLink| H["extension.ts<br/>setMetricsLinkHandler"]
  TREE["metrics_N.csv node's inline icon"] -->|vtuneLite.perfDrilldown| H
  H -->|classifyMetricsCsvs = perf| PA["perfAnalysis.openPerfDrilldown"]
  PA -->|reads| CSV[("metrics_N.csv")]
  PA -->|readPerfCsvFile, loadInstanceRows| PMC["perfMetricsCsv"]
  PMC -->|buildPerfDrilldownModel| PD["perfDrilldown"]
  PD -->|PerfDrilldownModel| PDP["perfDrilldownPanel"]
  PDP -->|postMessage| WV["webview: media/perfDrilldown/<br/>chart.js + perfDrilldown.js"]
  WV -->|"select (primary, compare)"| PDP
```

1. **The link is a label, not an address.** vtune-lite writes
   `https://localhost:8000/<host>/<device>/<pid>/<kernel id>/<instance>` into every kernel slice
   (`MetricsLink` in `chromelogger.h`; `http://` in older recordings), for the server it once
   assumed. `perfettoLinkGuard.isMetricsUrl` (http or https, loopback,
   port `METRICS_LINK_PORT`) is what tells such a link from any other URL a trace
   carries, and `parseMetricsLink` reads the four ids out of it. Every other URL goes to
   `vscode.env.openExternal`, which prompts: the URLs come from an untrusted trace file, and
   nothing in the extension fetches any of them any more.
2. `extension.ts`'s handler finds the run by trace, refuses a `multipleRuns` folder, scopes to
   the clicked trace's rank (section 7), and routes by `classifyMetricsCsvs` (the CSVs' own headers, the flags only when none can say):
   `stall` to `runStallAnalysis` (section 9), anything else to `openPerfDrilldown`.
3. `openPerfDrilldown` picks the CSV: `metrics_<device>.csv` when the link names a device, else
   every CSV of the rank in device order until one holds the instance (a link's device may be
   one this rank's subset lacks, or UINT32_MAX when vtune-lite did not know it, and a Windows
   query capture writes `metrics.csv` with no index). The header is sniffed with
   `isPerfMetricsHeader` first, so a file of the wrong kind is never read whole. The instance is
   the link's; the tree's icon opens the file's first instance.
4. `perfMetricsCsv.parsePerfCsv` reads both shapes vtune-lite has written: the 2.4 block format
   (`Kernel, GlobalInstanceId[, SubDeviceId]` label, identity row, counter header, sample rows,
   one block per instance, `=== Device #N Metrics ===` banners in a legacy single-file capture)
   and the 2.3 flat format (one header, identity on every row). Rows are grouped by
   `GlobalInstanceId`, so a query instance's per-sub-device blocks land together. The **split**
   shape (`-q`/`-k` in vtune-lite's split metrics report) is the flat one with the name moved out: header
   `GlobalInstanceId, KernelInfoId[, SubDeviceId], GpuTime[ns], ...` (the third key only on a
   query of a device with more than one sub-device), joined on `KernelInfoId` to the
   `kernelinfo_<N>.csv` beside it (`KernelInfoId, Kernel`; id 0 is "no kernel", an unlisted id is
   named `<kernel id N>`). `readPerfCsvFile` reads that small file first; `parsePerfCsv` takes it
   as an argument. The `PerfCsvCache` stamp covers both files, so a kernel info file copied in or
   rewritten after the metrics file was opened is read again. Every shape is
   transcribed from a capture named in the test file. **A file is never read whole**:
   `readPerfCsvFile` streams it through the same line-at-a-time scanner and, instead of parsing
   the sample rows, keeps each instance's sample count and the byte ranges of its rows
   (`pending`); `loadInstanceRows` reads one instance's rows when it is charted. A long `-k`
   capture is larger than V8's 512 MiB string limit (one was an 837 MB `metrics_0.csv`,
   135 thousand instances), and its parsed rows would be about as large again. The scanner is
   also what `parsePerfCsv` runs over text, eagerly, so the text tests pin the file reader's rules.
   The index is kept in a `PerfCsvCache` for the life of the extension host, reused while the
   file's size and mtime are unchanged, so the next kernel link into the same capture charts at
   once instead of scanning the file again; it is bounded by entries and by indexed file bytes.
5. `counterColumns` finds the columns with a trailing `[unit]`, minus the collector's
   bookkeeping (`QueryBeginTime[ns]`, the two `*FrequencyMHz[MHz]` clock stamps, and
   `GpuTime[ns]`, which throughput divides by rather than plots); `isPlottedCounter` keeps the
   hardware metrics, named in capitals, plus the frequency metrics. `groupCounters` then
   decides the charts. **There is no metric-view config.** The `-m`/`-y`/`-b` recipes under
   `scripts/metrics/config/<hw>/` used to choose them; they are gone upstream, replaced by the
   "Automatic Metric Grouping" of `analyzeperfmetrics.py` (branch `perf` of a contributor fork
   of the PTI SDK, commit `14fc843a`, whose `tools/vtune-lite/README.md` documents it), and this is a
   transcription of that algorithm so the two tools chart a capture the same way: a metric belongs to the first **category** one of whose words is a word
   of its name (`XVE Utilizations`, `XVE Pipe`, `XVE Instructions`, `XVE Messages`, `XVE
   Compute`, `Cache and Memory`, `Frequency`, `Clocks`, else `Other Metrics`); a chart holds one
   category's metrics of one unit, in category order; more than six of a unit are split by the
   next word of their names (`XVE_INST_EXECUTED_ALU0_ALL` stays with `_ALU1_ALL`) and
   neighbouring pieces that fit are merged back; every plotted metric lands in exactly one chart,
   titled category and unit (`XVE Utilizations (%)`). The category words are a table
   (`METRIC_CATEGORIES`) copied from upstream, quirks included (`L3_ATOMIC_ACCESS` files under
   `XVE Messages` by its "atomic"): keep them in step with it rather than improving them here.
6. `perfDrilldown.buildPerfDrilldownModel` reduces the parsed CSV to what one chart needs: the
   counters, the X axis (`QueryBeginTime[ns]` relative to the instance's first sample; else
   `ReportId`, likewise relative; else the sub-device of a query instance; else the sample
   number), the primary instance's series, an optional compare instance's series (matched by
   counter name, so one from another device still overlays), each `[bytes]` series'
   throughput, and `instanceCount`. The model carries **no instance list**: a capture can
   hold thousands, so the pickers search instead. `searchInstances` answers each
   keystroke from the index with at most `MAX_MATCHES` (100) rows: nothing typed lists the
   charted kernel's instances nearest the charted one, digits match ids by prefix, anything else
   matches kernel names in any case. The compare box's lists and counts leave out the charted
   instance (`othersOnly`), or the one a pick is still loading. When the charted kernel has no
   other instance (a kernel run once), nothing typed lists the CSV's first instances instead
   (`fallback`), in either box, so the list holds something to pick. Each row gives its place
   among its kernel's instances as "5th of 625", not "#5", since "#5" is how ids are written. `selectionRefusal` names a typed id the CSV lacks. The
   rows of the primary and the compare instance must have been read (`loadInstanceRows`)
   first. An instance of more than
   `MAX_POINTS` (10,000) samples is **thinned**: its samples are cut into 5,000 consecutive
   buckets, and every series keeps each bucket's lowest and highest value in the order they
   occurred, at the bucket's first and last X (`sampleBuckets`, `downsample`), so a one-sample
   spike keeps its height. Throughput is taken per sample before thinning, and all series are
   thinned in one walk over the rows. `InstanceSeries.samples` keeps the real count. This bounds
   the model whatever the instance's length: a million samples would otherwise be a 512 MiB
   model, past what `postMessage` can serialize. `bars` is set when there is nothing to draw a line through:
   one sample, or one per sub-device. **This model is the seam.** `perfDrilldownPanel` posts it
   as JSON and knows nothing about the CSV; a richer renderer replaces `media/perfDrilldown/`
   without touching how the data is read.
7. `perfDrilldownPanel` is a `StallReportPanel`-shaped tab, one per (run, CSV, instance opened
   on), with the HTML set once and every change of selection a `postMessage` of a new model, so
   the webview keeps which counters are ticked and which legend entries are hidden across a
   change of compare instance. A tab opened from a trace link is **pinned** (`pinned` rides on
   every model message): its instance box is read-only, since the link named that instance,
   and only "Compare with" searches. A tab opened from the tree can change both. The pickers
   are search boxes: they post `search`, answered by `suggestions` (with the `seq` they sent,
   so a stale answer is dropped), and `select` once a row or a typed id is picked. The panel
   holds the CSV's index in a `DrilldownSource`, bound to that one file. A pick
   `selectionRefusal` rejects is answered by `refused` and leaves the chart as it was.
   Otherwise the build is async: it reads the two instances' rows, then re-reduces, and a
   build overtaken by a later pick is dropped. So the page builds each `select` on the pair it
   last asked for, not on the chart still shown, or a pick in one box would undo a pick in the
   other that is still loading. **The chart never waits for `asm/`:** the model
   is posted at once with no assembly flags, and `{ type: "asm", asm: { primary, compare } }`
   follows when `perfAnalysis.asmHook` has answered whether the run holds a disassembly for
   each charted instance (no read for a chart opened from a trace link, see section 9). The page
   shows its header's "Assembly" link, and makes a compared pane's title a link, only for a
   true flag, so a capture without `asm/` (no `--capture-assembly`) looks as before. A click
   posts `openAsm` with which instance was meant and nothing else; the kernel is the panel's
   own model's, and the tab is `asmAnalysis.openAsmView`'s. `media/perfDrilldown/chart.js`
   draws one SVG per group from DOM nodes (no `innerHTML`, so a kernel name is never markup):
   Category10 then Category20's paler half so a group of twenty repeats no colour, a hole in
   the data breaking the line rather than bridging it, point markers only up to 80 samples, a
   hover cursor with a readout of every series at the nearest sample, a per-chart legend whose
   entries toggle a series, and the chart title a button that folds the group away, as
   upstream's page does. A compare instance gets **a pane of its own beside the primary's**:
   the panes share the Y scale so heights compare, each spans its own instance's
   time so a short instance is not a stub, a counter keeps its colour and legend entry across
   both, and a hover in one pane places the other's cursor at the same X. A readout, in either
   layout, lists only the lines whose own samples reach the hovered X, so a shorter instance
   never shows its last value as current. The one-chart form, the compare instance dashed with
   an entry per line, is the webview's "Overlay" checkbox, and what a bar chart (one sample per
   X) always draws, grouped bars being a comparison already. Which lines are hidden is one
   state for every layout (`chart.js`'s `toggleHidden`): a counter hidden as a whole is stored
   by name and a single overlay line as `<instance slot>:<name>`, so ticking Overlay or adding
   or clearing a compare instance never brings a hidden line back. `perfDrilldown.js` owns the
   controls. Each `(bytes)` chart is followed by a `(GB/s)` chart of the series' host-derived
   `throughputGbps`
   (bytes over `GpuTime[ns]`, which is GB/s exactly), as upstream plots it; the webview derives
   nothing itself. A thinned instance gets a "drawn as N points" badge whose tooltip says what
   the hover values then are. The pickers search the instances of the one CSV that was opened,
   so on a multi-device capture another device's instances are reached by clicking a kernel
   of that device, not from a picker.

What went with the server, and why it was never coming back:

- **One server, one run, one fixed port.** `analyzeperfmetrics.py` bound `localhost:8000` as a
  literal, so only one run could be served at a time and every trace's links were answered by
  whichever run held the port; a large part of the old section 10 was the switching, probing and
  refusing that kept that honest. A Remote-SSH window forwarding the remote's 8000 to
  the client made every local capture's links dead. None of that exists when the
  link is resolved to a file.
- **Python, pandas, matplotlib, and their failure modes**, and the `vtuneLite.python`,
  `vtuneLite.scriptsPath`, `vtuneLite.metrics.port` and `vtuneLite.metrics.configPath` settings that
  described them. A capture copied from another machine opens with nothing installed here.
- **The PDF.** The server rendered matplotlib to a PDF the extension downloaded and opened
  through whatever PDF viewer was installed, which is why the runtime state used to probe for
  one. The chart is now an SVG in a webview.

---

## 11. The webview surfaces

All but one are editor tabs (`WebviewPanel`); the exception is a view in the side bar
(`WebviewViewProvider`). All but What's New are created with `enableScripts: true`. The "Own script" column is
about whether the surface loads a script **of ours** from `media/`, which is what decides
whether it needs a nonce and `localResourceRoots`.

| `viewType` | Built by | Own assets | Own script | Notes |
| --- | --- | --- | --- | --- |
| `vtuneLite.welcome` | `welcomeView.ts` | `media/welcome/welcome.css`, `media/vendor/codicon.css` | no | A webview **view**, not a panel: the side bar's welcome page. Rendered whole on every change; `enableCommandUris` allowlist. |
| `vtuneLite.running` | `runningView.ts` | `media/running/*`, `media/vendor/codicon.css` | yes | A webview **view**: the live runs and their always-visible buttons. Static HTML plus `postMessage` both ways, because a full re-render once a second would reload the document; the clock ticks in the webview. The only one with a test that drives its messages (`running.test.ts`, invariant 27). |
| `vtuneLite.launcher` | `launcherPanel.ts` | `media/launcher/*`, `media/vendor/*` | yes | One at a time; disposes itself on Run, like a dialog. |
| `vtuneLite.perfetto` | `perfettoPanel.ts` | `media/perfetto/perfetto.js` | yes | One per trace and per mode (`wasm:` / `server:` keys); `retainContextWhenHidden`. |
| `vtuneLite.stallReport` | `stallReportPanel.ts` | `media/stallReport/*` | yes | One per (run, kernel); `enableCommandUris` allowlist; `retainContextWhenHidden`. |
| `vtuneLite.asmView` | `asmViewPanel.ts` | `media/asmView/*` | yes | One per (run, `.asm`); a posted listing drawn by a script, the pane asking for source files and the links posting back; `retainContextWhenHidden`. |
| `vtuneLite.info` | `infoPanel.ts` | `media/info/*` | yes | One per flag name (`--device-list`, `--metric-list`), refreshed in place. The host parses and posts a model; the script draws it, filters it, and posts each selection change back as it happens. Chips carry the selection, checkboxes make it, and the domain rule greys what cannot join it. |
| `vtuneLite.perfDrilldown` | `perfDrilldownPanel.ts` | `media/perfDrilldown/*`, `media/vendor/*` | yes | One per (run, CSV, instance); a posted model drawn by a script, the pickers posting back; `retainContextWhenHidden`. |
| `vtuneLite.whatsNew` | `whatsNewPanel.ts` | `media/whatsNew/whatsNew.css` | no | One at a time. The only surface created with `enableScripts: false`: a static render of the running version's `CHANGELOG.md` section (`whatsNew.ts` escapes every character of it), and `command:` links from an `enableCommandUris` allowlist. |

The shared pattern, copy it when adding another:

- `localResourceRoots` limited to `<extension>/media` (plus the trace's own directory in the
  Perfetto panel, which is how trace bytes are fetched as a webview resource),
- assets referenced through `webview.asWebviewUri`, never a raw path,
- a fresh `util.getNonce()` per panel, a `<meta>` CSP of `default-src 'none'` plus exactly the
  sources needed, and **no inline script or style**: both `<script>` and `<style>`/`<link>`
  carry the nonce,
- every user-controlled string escaped on the way into HTML,
- one `{type: ...}` message union in each direction, documented next to the handler.

`vtuneLite.info` is the one panel whose rows are built entirely in the webview, from a model the
host posts. Nothing captured is ever interpolated into HTML, there or in the shell page, so it
needs no escaping rule beyond `textContent`: a vendor's metric description and a device name can
hold whatever they hold. It is also the only panel with a size problem, since a real
`--metric-list` runs to thousands of lines, so a group's metric rows are built on first expand
and a filter stops building rows at a cap (`media/info/info.js`).

Two things are particular to the welcome view. A webview view is torn down when it is hidden
and resolved again on the way back, so `render()` is called from `resolveWebviewView`, from
`onDidChangeVisibility` and from every state change; there is no incremental update and no
`postMessage` in either direction. And it carries no script of ours at all: its links are
`command:` URIs from the `enableCommandUris` allowlist, as the stall report's source links are,
which is why the CSP allows no script.

---

## 12. Manifest to code

The tables that make "add a thing" mechanical. Everything user visible in `package.json` is
a `%key%` reference into `package.nls.json`; there are no literal titles left in the manifest.

### Settings

Listed in the order the Settings editor shows them, which is what each property's `order`
field pins: VS Code sorts an extension's settings by `order` then key, so **every** property
needs one or the unordered ones sort after the ordered block.

**Everything naming a path, an executable or a container is `"scope": "machine"`**, which does
three things: Settings Sync leaves it alone, a remote (Remote-SSH) window can override it in the
remote's own settings, and a *workspace* cannot set it at all. The last one is the reason
`vtuneLite.path` and both `setupCommand`s are `machine` rather than `machine-overridable`: the
extension executes them, so an opened repository must not be able to choose them.
`vtuneLite.defaultResultDir` is `machine` too.

What stays plain `window`, and therefore synced, is the settings that are preferences rather
than facts about the machine: `vtuneLite.perfetto.embedded`, `vtuneLite.log.captureConsole` and
`vtuneLite.whatsNew.enabled`.

The case this exists for: one VS Code client on Windows driving both a local capture and a
Remote-SSH Linux box. Both windows read the *same* user settings file, so before this a single
`vtuneLite.path` had to be right for both, and could not be.

| Setting | Read by |
| --- | --- |
| `vtuneLite.path` | `paths.getProfilerPath` |
| `vtuneLite.setupCommand` | `settings.setupCommand`, via `execContext.activeSetupCommand` |
| `vtuneLite.defaultResultDir` | `settings.defaultResultDir` |
| `vtuneLite.perfetto.embedded`, `.traceProcessorPath` | `settings.perfettoEmbedded`; the path through `paths.traceProcessorBinary` (and the not-found message) |
| `vtuneLite.log.captureConsole` | `settings.captureConsole`, read by `terminalRun` |
| `vtuneLite.captureAssembly.enabled` | `settings.captureAssemblyEnabled`, through `launcherDefaults.tickedWithFlags` (section 6) |
| `vtuneLite.session.enabled` | `settings.sessionEnabled`, through `sessionControlCore.sessionControlSupported` (section 6) |
| `vtuneLite.whatsNew.enabled` | `settings.whatsNewEnabled`, through `whatsNew.shouldShowWhatsNew` at start-up only |
| `vtuneLite.docker.*` | `settings.docker*`, read by `execContext.ts`, plus `docker.container` and `docker.path` in `paths.ts` (`profilerCommand`, and the not-found message) |

The log's banner prints all of them without naming any: `settings.describeSettings` enumerates
the configuration object through `util.describeConfig`, so a new setting appears there on its
own.

### Commands

Every command is registered in `extension.ts` and all but one are contributed in
`package.json`: `vtuneLite.openFile` is internal, the `command` on a file tree node, and never
appears in the palette. The ones that only make sense with an argument are contributed but
hidden from the palette with `"when": "false"`: `vtuneLite.openSourceRef` and
`vtuneLite.chooseSourceFolder` (from a report link), `vtuneLite.stallAnalysis` (from a tree node
or a Perfetto link), `vtuneLite.openAsm` (from a kernel node's inline icon or a report link), and
`vtuneLite.openRecentResult` / `vtuneLite.forgetRecentResult` (the two halves of a welcome-page
recent entry). `vtuneLite.openChangelog` is hidden the same way although it takes no argument: it
is the What's New page's "Full change log" link, and the page is where it belongs. `vtuneLite.openSetting` exists so a welcome-page link can pass a setting id as a
JSON-encoded argument. A live run's pause / resume / stop are **not** commands: its view holds
the registry and calls `activeRuns.ts` directly, the way the launcher calls `runProfiler`.

### Context keys

The keys come from two places. `runtimeState.refreshRuntimeState()` sets
`vtuneLite.binary` (`ok` / `old` / `missing`) and `vtuneLite.binaryOk`, which gate the Launch
icon and the replay icon, and which the welcome view renders as its checklist. In Docker mode
the probe describes the in-container vtune-lite.

**Pause, resume and stop are not commands**, and looking for them in `contributes.commands` is
how a reader finds that out. They exist only as buttons in the `Running` view, posting messages
its `onDidReceiveMessage` handles (`runningView.ts`), for the reason section 11 gives: they have
to be visible without hovering, which a tree's inline actions cannot be. The consequences are
worth stating rather than deducing. There is no palette entry and no keybinding for them, and no
way to add one. The side bar has to be open to reach them, so a capture driven from a hidden view
cannot be paused. And an integration test can only reach them by building a second `RunningView`
and keeping the handler it hands to `onDidReceiveMessage` (invariant 27); the live one is a local
of `activate`. `Kill` and the row's name are the same, and `vtuneLite.mergeTraces` is the
contrast: a command, because it acts on a tree node rather than a row of its own.

`extension.ts` sets the remaining two. `vtuneLite.hasResults` comes from `provider.hasRuns()`
on every re-scan, and `vtuneLite.hasActiveRuns` from `activeRuns.hasActive()` on every change to
the live runs, which is what makes the `Running` view appear only while a capture is going. The Results view is contributed with `when: vtuneLite.hasResults` and the welcome view with
its negation, so exactly one of the two is up: the welcome page takes the place the tree's
static `viewsWelcome` text used to have, which is what let the recent list be generated at
runtime (section 11). The welcome view negates `vtuneLite.hasActiveRuns` as well
(`!vtuneLite.hasResults && !vtuneLite.hasActiveRuns`), so **a starting run replaces the welcome
page** instead of appearing under it: a first capture has written nothing, so both keys would
otherwise be up together and the live row would be pushed below a page offering to start one.

The Get Started walkthrough (`contributes.walkthroughs`) does **not** use these keys for its
first step. VS Code's completion events only ever tick, at most once per window, and an
`onContext:` key already true when the walkthrough registers never ticks. So `extension.ts`
sets the tick itself after every probe and on the runtime status check, through the workbench's
`welcome.markStepComplete` / `markStepIncomplete` (`configureStepCommand`), and the step's only
completion event is one nothing fires. `onWalkthrough:vtuneLite.getStarted` activates the
extension when the page opens, so the first probe runs then. The extension also opens the walkthrough once per profile on its
first start (`shouldOpenWalkthrough`, flag `vtuneLite.walkthroughOpened` in globalState), since VS
Code opens a walkthrough itself only on an install into a focused window, never for the F5
window or a VSIX installed from the command line; not in the test host, and not when
`workbench.welcomePage.walkthroughs.openOnInstall` is off. VS Code always lets the user
click a tick by hand and does not tell the extension, so the step comes in two versions
swapped by `when` on `vtuneLite.binaryOk` (`configure`, and `connected` titled with a ✅): the
title stays right whatever the circle says.
"Launch your first run" is hidden by the same `when: vtuneLite.binaryOk` until step 1 is done,
since launching needs vtune-lite. The later steps never wait for the profiler: they only read
files, so a user with no Intel GPU, or with someone else's capture, still sees them.

"Select a result folder" holds Open Result Folder. The two steps after it need a folder open,
and a walkthrough button cannot be disabled, so each comes in two versions swapped by `when` on
`vtuneLite.hasResults`: a waiting one with no button and an empty picture (`none.svg`, since a step
must have media), whose text links to Open Result Folder, and the
one with its buttons, which run `vtuneLite.openTrace`, `vtuneLite.openMetrics` and
`vtuneLite.openStallReport`. Those three open the one matching file directly, or ask with a
QuickPick (`resultPicks.ts` chooses the traces and the perf CSVs; the stall kernels are the tree's
own kernel nodes, `ResultsTreeProvider.stallKernels`).

All of them are code-driven, ticking on what happened rather than on a click:
`publishHasResults` ticks "Select a result folder" the first time a folder is open, and like the
later steps it then stays ticked ("done once"; only step 1 follows the current state). A tick
on a step that has a waiting version is set on that twin too (`WALKTHROUGH_WAITING_TWIN`), or
closing the folder would bring back an unticked copy of a step already done; `terminalRun.onDidStartRun` (vtune-lite handed to the terminal, after the pre-flight)
ticks "Launch your first run"; `PerfettoPanel.onDidOpenTrace` (a trace actually shown) ticks
"View a trace in Perfetto"; and `PerfDrilldownPanel.onDidShow` or `StallReportPanel.onDidShow`
(a chart or a stall report shown) ticks "Explore kernel metrics".

---

## 13. How to add X

**A setting.** `package.json` `contributes.configuration.properties` with a `%key%`
description, the string in `package.nls.json`, an accessor in `settings.ts` (or `paths.ts` if
it resolves a path), and a mention in README's settings table. Nothing re-reads configuration
on a timer: `onDidChangeConfiguration` only re-probes the runtime state, so read your setting
at the point of use.

**A command.** `contributes.commands` (+ `%key%` title, + an `icon` if it goes in a menu), the
`menus` entry with a `when` built from the `contextValue` and context-key vocabulary above,
`registerCommand` in `extension.ts`, and the implementation in a feature module that takes
`output: vscode.LogOutputChannel` as a parameter. Add `"when": "false"` under
`commandPalette` if it needs an argument.

**A launcher flag.** Usually **nothing**: the form is generated from
`vtune-lite --print-options-schema`. Touch `flagSchema.ts` only when the flag needs something
the schema cannot express: dynamic choices (`choicesFrom`), an availability rule, or a locked
value. Prefer deriving the rule from the schema (as `lockStallSamplingGroup` does, by reading
`-g`'s own `requires` list) over hard-coding flag names. A `choicesFrom` flag needs a host that
answers for it (`sendMetricGroups`) whether the list loads or not, or the form leaves its
"Loading the list from vtune-lite…" status up forever.

**An action that destroys something.** Ask with a **buttoned notification**, compare the returned
label (`choice === "Kill the Workload"`), and log the warning beside it. Not a modal: invariant 18
records that a modal blocks the workbench, so one on a path the integration suite traverses wedges
the whole run rather than failing a test. The trade is that a notification can be missed, and it is
acceptable only where the failure falls the safe way, which is the property to check before copying
this. For `killRun` a missed notification kills nothing and the workload survives. It also means the
affirmative branch cannot be tested headless (invariant 18 again), so the test asserts that nothing
happened unasked and stops there. `killRun` is the first such action in the codebase: the others
(`removeExperiment`, `forgetRecentResult`) only change what a view shows, so there was nothing to
copy and this is the pattern to follow.

**A new file kind in a result directory.** The tree mirrors the filesystem, so a new file shows
up on its own once `resultsTree.isShownFile` accepts it (the allowlist of what vtune-lite writes);
`runDiscovery.scanRun`'s walk decides which `RunFiles` bucket it feeds, if any in-trace feature
needs it. If it is a timeline trace, the predicate belongs in `traceFormat.ts` and nowhere else:
the one-definition rule is exactly why protobuf output was once invisible in both the scan and
the open path.

**A parser for a vtune-lite output file.** New pure module, no `vscode` import, columns located
by name rather than by position, malformed rows skipped rather than thrown on, plus
`test/<name>.test.ts` with a fixture inline in the test, **transcribed from a real capture and
saying so in the header** as `stallCsv`, `deviceTiming`, `kernelAsm` and `genAsm` all do: an
invented one tests the parser against its author's beliefs, which is how the integration fixture
came to assert a directory vtune-lite cannot write (invariant 21). Follow `deviceTiming.ts`: it
names no column in code, so an upstream column change does not break it.

**A webview.** Copy the shape of `stallReportPanel.ts` (a static render with generated
classes), `infoPanel.ts` or `perfDrilldownPanel.ts` (a posted model drawn by a script; one
reusable tab per kind, or one per subject), or `welcomeView.ts` for a side-bar view rather than
a tab. See the pattern list in section 11.

**A stall-CSV column.** `stallCsv.ts` only, by design. Rendering follows from the parsed
`StallRow`.

**A log line.** `output.debug` for what a support request wants and a normal session does not (a
resolved path, a composed command, a count), `info` for progress the user waits on (a child
process starting, a download, a click being served), `warn`/`error` for a child's stderr and
beside every dialog, so the file records what the user was told. Pick the level as if a client
will send you the file, because they will.

---

## 14. Build, test, release

```sh
npm install
npm run vendor        # copies the vendored assets from node_modules into media/vendor
npm run compile       # tsc -p ./          -> out/
npm run lint          # eslint src         (test/ is compiled but not linted)
npm run test:unit     # tsc -p tsconfig.test.json && node --test out-test/test/*.test.js
npm run test:integration   # vendor + compile + compile-tests, then vscode-test
npm run package       # vsce package       -> vtune-lite-<version>.vsix
```

The first three plus `test:unit` are the gate every commit runs (see `CONTRIBUTING.md`).
`test:integration` is a second, heavier suite; section 5 says when to add to which.

- Two tsconfigs. `tsconfig.json` has `rootDir: "src"` and excludes `test/`, so the extension
  lands at `out/extension.js`. `tsconfig.test.json` shifts `rootDir` to `"."`, which is what
  puts compiled tests at `out-test/test/*.test.js` where the `test:unit` glob expects them. It
  type-checks all of `src/` including the vscode-bound modules; the unit suite simply never
  requires them. That glob is FLAT, which is the only reason `test/integration/` can share one
  tsconfig without leaking into the unit run.
- The `VTune Lite Integration Tests` launch configuration runs the same suite in a debuggable
  host, reading `.vscode-test.mjs` for its file list. It needs
  `ms-vscode.extension-test-runner` and reuses the running VS Code instead of downloading one,
  which is how to run this over Remote-SSH: the client draws the window, so the host needs no
  display.
- `test:integration` needs a display and egress to `update.code.visualstudio.com`, since
  `@vscode/test-electron` downloads a build into `.vscode-test/` and has no offline mode.
  Headless: `xvfb-run -a npm run test:integration`. `.vscode-test.mjs` holds the config,
  including the deliberate file ORDER (invariant 19) and the `VSCODE_TEST_USER_DATA_DIR` escape
  hatch CI needs for the 107-char socket limit. `@vscode/test-cli` requires Node 22, which CI
  runs; `@types/node` stays on 20 because raising it surfaces type errors in `src/`.
- Hard eslint errors (not warnings): `semi`, `quotes: double`, `indent: 2`,
  `object-curly-spacing: always`, `linebreak-style: unix`, and the member-delimiter style.
- `vscode:prepublish` runs `vendor` then `compile`, so a packaged VSIX always carries the
  vendored assets and needs no network at runtime.
- There are no runtime `dependencies`. Everything is a devDependency, and the only third-party
  code that ships is what `copy-vendor.mjs` places in `media/vendor`.
- CI runs in Intel's internal repository, where development happens; the workflow files below
  are not part of the public tree.
  `build.yml` on pushes to `master` and `dev/**` and on PRs to `master`, read-only
  permissions, runs lint, compile, unit tests, package, and uploads the VSIX artifact.
  `integration.yml` has the same triggers and runs `test:integration` under Xvfb, with the
  Electron libraries installed by name-probe (Ubuntu 24.04 renamed seven with a `t64` suffix)
  and `.vscode-test/vscode-*` cached. Deliberately NOT a required check yet: dispatch it a few
  times first, since the download can fail for reasons unrelated to the code.
  `build.yml`'s second job, `windows`, runs the same lint / compile / unit-test / package gate on
  Windows. No job needs a GPU, so every one runs on a GitHub-hosted runner unless a repository
  variable names another: `LINUX_RUNNER`, `LINUX_RUNNER_XL` (CodeQL) and `WINDOWS_RUNNER` (a
  JSON label array). The labels live in the repo settings, so a fork runs as it is. The Windows
  job is `workflow_dispatch`-only when `WINDOWS_RUNNER` is set, since a shared self-hosted
  runner queues behind other repos. It asserts an LF checkout first, because `linebreak-style` fails every file otherwise
  and the lint output does not explain why (invariant 23). Not the integration suite: that wants
  a desktop session and Windows has no `xvfb-run`.
  `release.yml` runs on `v*.*.*` tags only, gates on the tag matching `package.json`'s version
  and being the tip of its release branch `release/X.Y.Z`, packages with the README's links
  pointing at that branch, and attaches the VSIX to a GitHub release. Pushing a branch never
  releases, nor does the `release-X.Y.Z-base` tag that shows where the branch left the default
  branch. There is no marketplace publish step in CI.
- **Fuzzing** is a separate harness under `fuzz/`, built with Jazzer.js. It stays out
  of the local dev flow: not in `npm install`, `compile`, `lint`, `test:unit`, or the packaged
  VSIX (a third tsconfig, `tsconfig.fuzz.json`, builds it to `out-fuzz/`, and `@jazzer.js/core`
  is installed on demand). Run `npm run fuzz:setup` once, then `npm run fuzz` /
  `npm run fuzz:cov`. See [`fuzz/README.md`](../fuzz/README.md).
- The Build job **does** fuzz, for 200k runs or 60s, after the unit tests. A finding exits 77,
  so the step fails by itself, and the `fuzz-run` artifact carries the log plus the
  `crash-<hash>` repro. Two traps live in that step: `tee` needs `set -o pipefail` or the exit
  code is lost and the gate silently passes, and each run draws a fresh seed, so a red Build is
  not always caused by the commit that turned it red. Both are accepted deliberately: a hit is
  a real quoting bug whenever it surfaces.
- **Static analysis** is `codeql.yml`, on every push and pull request plus weekly, with the
  `security-extended` queries. Like the rest of CI it runs in the internal repository only. The
  SARIF report is a run artifact there, and is not uploaded to the Security tab, which a private
  repository cannot use without Advanced Security.

---

## 15. Invariants and traps

Non-obvious facts that code has already been broken by. Each is commented at the site too.

1. **Tree nodes are matched by object identity** by `TreeView.reveal`, so node generations are
   cached and `parent` links are recorded, not recomputed. The `nodeCache` is keyed by owning
   root + fsPath, so a folder opened alongside one of its descendants does not alias their nodes
   (`resultsTree.ts`).
2. **No file watchers.** Nothing notices a result directory changing on its own; refresh is
   user or completion driven (section 3). The one wait in the codebase does not breach this: a stop
   polls its folder until the output stops changing before scanning, bounded and inside the
   completion path, because the flush happens after `--stop` returns. A poll that ends is not an
   observer that persists.
3. **A distributed capture's in-trace links must be scoped to the clicked trace's rank**
   (`scopeRunToRank`). One opened folder is one `RunModel` holding every rank's CSVs, so without
   scoping the drilldown and stall report mix ranks — a regression the old per-rank run grouping
   did not have (`runDiscovery.ts`, `extension.ts`).
4. **`.vtune-lite-vscode.json` is the only file the extension writes into a capture directory
   with its own `fs` calls.** It holds the folder's display name and its source folder under
   fixed keys, staged as a sibling `.tmp` and renamed, deliberately on the same filesystem
   (`experimentNames.ts`); a write of one key preserves the other. Two
   exceptions: `vtune-lite-merged/`, which `mergeTraces.ts` writes, and `vtune-lite-console.log`,
   written by the
   `script` the run runs under. The extension's own log is not on disk: it is the Output channel,
   and supporting a run means reading that.
5. **`mergedTracePath` is deterministic**, not timestamped (and not keyed by a run id — one run
   per folder), so re-merging reuses `vtune-lite-merged/chrome_trace.<ext>` and the merged trace
   simply reappears in the filesystem-mirror tree.
6. **The large-trace path is never automatic.** No size heuristic exists (section 8).
7. **Port 8000 in a per-kernel link is a label, not an address.** vtune-lite bakes it into every
   kernel slice for a server that no longer exists; `METRICS_LINK_PORT` is what recognizes the
   link, and nothing connects to it (section 10).
8. **On POSIX, captures use `bash -lc`, never `/bin/sh`.** dash has no `source` builtin, and a
   failing `source setvars.sh` exits 127, which the caller maps to "vtune-lite not found". A setup
   command's own stdout is redirected (`{ setup ; } 1>&2`) so chatty setvars output cannot
   corrupt what is being parsed; on Windows the setup's environment is captured instead and the
   command runs through `spawn(..., { shell: true })`, which keeps its output off the stream for
   free. **There is exactly one such call site, `paths.spawnForOutput`**, behind
   `runProfilerCapture`: the schema load, the runtime probe and both listing panels all go
   through it, and `setupOverride` carries the launcher form's field. `infoPanel.ts` used to hold
   a second copy that ran `setup && command` on POSIX with no redirection, so a chatty setvars
   wrote onto the stream a listing is parsed from.
   **The quoting is shell-specific too, and the two Windows shells are different shells.** A
   capture runs in cmd.exe (`shell: true`), a run runs in the terminal, whose Windows default is
   PowerShell. cmd reads POSIX `'…'` as part of the file name and rejects PowerShell's `& ` call
   operator outright, so `quoteCaptureCommand` (capture) and `quoteCommandLine` (terminal) are
   deliberately distinct in `commandCompose.ts`. Mixing them up once broke every Windows
   introspection. Neither is fully literal on Windows: PowerShell rewrites `$var`,
   `$(…)`, a backtick and a doubled `"`, and cmd expands `%VAR%`.
9. **`docker exec` passes `-i -t`** for the run, and no TTY for introspection captures. Without
   a TTY, Ctrl-C kills only the local docker client and orphans the container-side process. With
   one it is still not fully solved: the interrupt reaches vtune-lite too, which exits without
   waiting for the application to flush (`execContextCore.ts`).
10. **There is no schema fallback for the launcher.** A vtune-lite without
    `--print-options-schema` reports "too old" and the panel closes, by design.
11. **The stall report's CSP forbids inline styles**, hence the generated-class machinery; and
    it renders the breakdown into a fixed dock rather than expanding a row, for accessibility
    tree cost (section 9).
12. **`bareKernelName` is the trace-to-CSV join key.** The trace decorates kernel names, the
    CSV's block identity line does not. The name is a report's address only: two kernels can
    share one, so anything that opens a file uses the block's device + pid + kernel id instead. The
    same holds for a tree node, a report tab and a panel key: a pid and kernel id without the
    device merges kernels of different devices and shows several kernels' assembly.
13. **Nothing a trace links to is fetched.** A per-kernel link is resolved to the run's own
    CSV; every other URL goes to the OS handler, which prompts (section 10).
14. **`media/vendor/` is generated and gitignored.** Never hand-edit it; run `npm run vendor`.
15. **The Results view and the welcome view are gated on `vtuneLite.hasResults`**, one on it and
    one on its negation, so exactly one is ever up: the welcome view until the key is first
    published, since an unset key makes only its negation true. The welcome view additionally
    negates `vtuneLite.hasActiveRuns`, so a live run hides it even with nothing on disk. Three
    views, never more than two of them up. `extension.ts` publishes both keys on every re-scan
    and on every change to the live runs, and `openResults` waits for the `hasResults` publish
    before focusing the Results view, which does not exist to be focused until the key says it
    does.
16. **The console capture must not change the shape of the run.** Two forms were tried against
    a real capture and both broke it: `… | tee file` cost VS Code's shell integration its
    end-of-execution event, so `execInTerminal` waited for an exit code that never arrived and
    a finished run never reached the results tree; `… > >(tee file) 2>&1` hung vtune-lite on its
    way out. The capture is util-linux `script -q -e -c`: one external command (so the end
    event fires), reporting the run's own exit code (`-e`), and giving the run a pty (so
    vtune-lite and the application see what they see unwrapped). Linux only, by absolute path so
    PATH cannot turn it into a 127, and only into a directory `prepareConsoleLog` has created
    and confirmed writable (`commandCompose.ts`, `terminalRun.ts`).
17. **An integration test sees TWO copies of every module.** `main` is `./out/extension.js`, so
    the extension loads `out/*.js` while a test importing `../../src/x` gets
    `out-test/src/x.js`: separate instances, separate state. Importing a pure module is fine and
    useful (`scanRun` builds a `RunModel` the commands accept), and a second
    `ResultsTreeProvider` is harmless. Never construct `PerfettoPanel`, `LauncherPanel`,
    `MetricsServer` or `StallReportPanel` there: that is a second proxy, server or registry.
    Reach the live ones through `executeCommand`, which closes over them.
18. **A buttoned dialog never resolves headless**, so a command awaiting one becomes a
    timeout. Four are excluded on that ground, and they are the suite's whole uncovered
    surface: `openResult`, `renameExperiment`, `showRuntimeStatus` and `openLargeTrace` (which
    also wants a `trace_processor` binary); `launch`/`replayRun` join them until `vtuneLite.path`
    answers `--print-options-schema`. An UNBUTTONED notification does resolve eventually, so
    those paths are driven with `void executeCommand(...)` then `notifications.clearAll` rather
    than skipped. A MODAL one is worse than either: it blocks the workbench, so
    `warnIfMultipleRuns` would wedge teardown too. Keep the mocha timeout at 20s so a new
    dialog fails fast rather than looking slow.
19. **`test/integration/`'s file order is load-bearing**, hence an explicit list in
    `.vscode-test.mjs` rather than a glob. One host serves every file, and `LauncherPanel`
    caches its schema with no way to invalidate it, so `launcher.test.ts` runs last. **Two files
    write settings** -- it and `running.test.ts`, which needs `vtuneLite.path` at a stub for its
    control commands -- and settings outlive the run in `.vscode-test/user-data`, so each clears
    what it wrote in its own teardown as well as through `hooks.ts`'s `OWNED_SETTINGS`. That is
    also why `running.test.ts` sits immediately before the launcher rather than anywhere: after
    the files that count tabs, and before the one whose cached schema must be the last word.
    Every file drops its runs in teardown (`removeExperiment` is the
    only reachable handle) and closes all editors, since disposal is what frees a panel's slot
    in its static map.
20. **No integration test may depend on a real `vtune-lite`.** A developer box has one and CI does
    not, so anything reading the install passes in one place and fails in the other. Two rules
    keep it hermetic: the runtime probe is only ever asserted to RESOLVE, never for its verdict
    (`binary=missing` is the normal state), and the files needing the tool write `vtuneLite.path`
    at a stub they generated (`makeStubTool`) -- `launcher.test.ts` for the schema dump, and
    `running.test.ts` because a control command really spawns
    `<vtuneLite.path> --pause <session>`, so the stub answers those three argv forms too. Never
    rely on `PATH`: the default is the bare name
    `vtune-lite` resolved through `bash -lc`, whose login files may rewrite it. Verify with a
    hostile `vtune-lite` earlier on `PATH`; the results must not move.
21. **The integration fixture's shapes are transcribed from real captures, not invented.**
    Nothing is committed and no test reads a capture, so the suite stays hermetic, but every
    shape was checked against real `--result-dir` output and carries a comment naming it. The
    invented first version got four things wrong at once, which 40 tests then asserted: one
    folder instead of two siblings, a 14-column stall CSV with no `DependsOn`, unquoted names in
    `device_timing.txt`, and a perf capture holding a stall-shaped CSV. It deliberately
    SUPERSETS the reference captures, with two kernels and two devices, to cover the
    multi-kernel and multi-device paths; the comments say where. The stub schema matters as much
    as the layout: without `--group`'s `choicesFrom`, `fillDynamicChoices` and
    `lockStallSamplingGroup` never run. The two listings the
    stub prints (`--device-list`, `--metric-list`) are transcribed the same way, from a real
    2.4.0 capture on a one-iGPU box, with a second device added for the multi-device pick that
    box could not produce; they are printed from files rather than `echo`ed because cmd.exe would
    expand the `%` in `GpuBusy[%]`. And **no test pins
    the format**: if vtune-lite changes its output, the suite stays green and a user finds out
    first. Committing captures or running the real tool would close that; both were declined.
22. **`vscode.Uri.file("C:\\x").fsPath` returns `c:\x`.** VS Code lowercases the Windows drive
    letter, so a path that has been through a `Uri` and one built by `path.join(os.tmpdir(), …)`
    differ by exactly that character. Compare run roots with `runDiscovery.isWithinDir`, never
    with `startsWith`: `findRunByTrace` used the latter, so after a launch every in-trace link
    (drilldown, stall report, editor follow-along) reported that no opened run owned the trace,
    while the same folder opened through the file dialog worked, which is what hid it.
    `path.relative` folds case on win32 already, which is why `rankOfPath` and `scopeRunToRank`
    need no such care. The integration suite hits the same wall from the other side, since a
    fixture path never went through a `Uri` and a VS Code answer always did: assert with
    `fixture.samePath` / `activeEditorIs`, not `===`.
23. **Neither suite used to run on Windows, and four Windows paths were broken.** The gate
    itself did not run: eslint's `linebreak-style: unix` failed every file until `.gitattributes`
    pinned LF against `core.autocrlf`. `build.yml` now has a Windows job. Two
    features are still unreached there: the EU-stall report, no GPU to hand supporting stall
    sampling, and Docker mode.
24. **Windows has two shells and neither can do the other's job, which is why the setup command
    is captured rather than run.** The run terminal cannot be
    cmd.exe: VS Code ships shell-integration scripts for bash, zsh, fish and ps1 only, so exit
    codes would be lost (with them the results opening by themselves and the 127 not-found check)
    and each of the three commands per launch would pay `waitForShellIntegration`'s 5s. The
    captures cannot be PowerShell: `1>&2` there is `RedirectionNotSupported`, "reserved for future
    use", so a chatty setup could no longer be kept out of the stdout being parsed. Hence
    `setupEnv.ts`: run the setup once, as the TOP-LEVEL process in the interpreter its extension
    names, serialize the environment, inject that. Top-level because no Windows script can hand
    its environment to a parent: a `.ps1` wrapped in a `.bat` that calls `powershell -File` loses
    it just as silently as a `.bat` run from the PowerShell terminal does, so there is no wrapper
    to send a user away with (both measured). Three measured traps inside it. A quoted path is a
    *string expression* in PowerShell, so it needs the call operator or the script runs nothing
    while the capture reports the ambient environment; a cmd payload cannot go through an argv,
    because Node escapes its quotes and cmd reads them as part of the file name; and the dump pins
    `[Console]::OutputEncoding`, or a non-ASCII value comes back corrupted and vtune-lite is handed
    a broken path. A value holding `=` or a newline is why the dump is JSON rather than the `set`
    output every prior art parses.
25. **A live run's state is the state last requested, and a session overrides the workload.**
    vtune-lite can name a session and be told to pause it, but not asked about it, so nothing here
    observes the real state. It is not being moved behind the row's back either, which an earlier
    version of this said: `IsCollectionEnabled` returns from the session branch before it consults
    `itt_paused_`, `conditional_collection_` or `PTI_ENABLE_COLLECTION`, so while a session exists
    `__itt_pause()`, `__itt_resume()` and that variable do nothing (`__itt_detach()` alone
    outranks it). The cost is that injecting a session takes the in-application workflow away,
    which is why the setting wins over a ticked `--start-paused`. Two things
    follow: a clean exit from a control command moves the row to the state that was *asked for*
    and claims nothing else -- vtune-lite exits 0 whether or not there was a session to act on, and
    reading its wording to guess which is the mistake section 6 records -- and the row says as
    much in its tooltip (`sessionControlCore.ts`, `activeRuns.ts`).
26. **A live run's clock TICKS in its webview, and its value comes from the host.** Each post
    carries `elapsedMs`, a duration measured on the host's clock, which `running.js` anchors against
    its own on arrival and advances from there; `ActiveRunsRegistry` fires only when a run appears,
    ends or changes state, and holds no timer. Both halves are load-bearing. The tick is in the
    webview because a host that fired once a second is what the first version did. The first version drew the rows in the tree and
    refreshed them once a second, which had to be routed around `invalidateNodes()` to keep it
    from dropping an open EU-stall report's parsed data every second; a webview that owns its
    own tick has no such hazard. And the *value* is the host's because it is the host's
    bookkeeping -- wall clock since it launched the run, which vtune-lite has no notion of and cannot
    be asked for. Posting `startedAt` as epoch ms instead, for the webview to subtract from its own
    `Date.now()`, mixed two clocks: the webview runs where the UI runs, which under Remote-SSH, WSL
    or a dev container is another machine. A host 60s behind overstated the elapsed time by a
    minute, and a host ahead pinned every row at `00:00` for the length of its lead, since the
    difference went negative and the webview clamps at zero. Nothing absolute crosses that
    boundary now: send a value the receiver can interpret alone, as with the escaping of
    run-controlled strings and with `ControlContext`.
27. **The session-control buttons are tested through a SECOND `RunningView`, and the live one is
    unreachable.** `running.test.ts` builds its own `ActiveRunsRegistry` and `RunningView` the way
    `resultsTree.test.ts` builds its own provider (invariant 17 allows it: no module-level state,
    every collaborator arrives through the constructor), hands `resolveWebviewView` a hand-built
    `WebviewView`, and keeps the handler passed to `onDidReceiveMessage`, which is the only way to
    post what a button posts, and the reason it can cover the whole path down to a real
    `vtune-lite --pause` child process against the fixture's stub. The four `can*` booleans in the
    posted state are this view's `contextValue`: they decide which buttons exist, so they are what
    the assertions are about.

    A second suite in that file, `running view (live)`, drives the **live** view instead, through
    the one seam that exists for it: `activate` returns `{ activeRuns, running }` when
    `context.extensionMode === ExtensionMode.Test` and `undefined` otherwise (`ExtensionTestApi`),
    so a published install exposes nothing. It is the only way to put a row in the view the user
    sees: a second `RunningView` cannot be registered for the same viewType, so the suite above
    drives one VS Code knows nothing about and never draws. Two rules come with it: whatever it
    registers it must **unregister**, since a stray row keeps `vtuneLite.hasActiveRuns` true and
    hides the welcome view for every later file; and `fixture.ts` may only `import type` from
    `extension.ts`, because a runtime import would load a second copy of the whole extension. That
    suite **paces itself**, each step holding for `VTUNE_LITE_TEST_SHOW_MS` (default 1500 ms), because
    the point of it is to be watched and the six steps are otherwise over inside a second. The
    default is 0 when `CI` is set, where the pauses would be sleeping nobody sees; the display is
    not what decides, since `xvfb-run` sets one too.

    The outcome rule is asserted there as well, since it decides whether a row keeps its buttons: a
    session name containing `silent` or `boom` makes the fixture's stub answer with vtune-lite's other
    two real replies, a clean exit that prints nothing and a non-zero exit. The first must still
    move the row, the second must leave it alone, and the second raises an unbuttoned notification
    the test then clears (invariant 18).

    What still has no test: the live `openResults` a stop calls, reachable only from the view's own
    message handler, and the *value* of `vtuneLite.hasActiveRuns`, VS Code offering no way to read a
    context key back, so `activation.test.ts` asserts the manifest's `when` clauses instead.

28. **A capture's CSV is never read into one string.** vtune-lite writes metrics CSVs of any size,
    and V8 caps a string at 512 MiB: `fs.readFile(..., "utf8")` on an 837 MB `metrics_0.csv`
    threw `RangeError: Invalid string length`, which `openPerfDrilldown` logged and then reported
    as "no metric data for kernel instance 457". The perf drilldown streams and indexes
    the file (section 10, step 4), thins an instance too long to draw (step 6), and reports a
    file it cannot read as unreadable. What remains bounded only by memory is one very long
    instance's rows, held while it is charted: about 640 MB per million samples. The stall CSV
    readers (`stallAnalysis.ts`, `resultsTree.ts`) still read whole, which holds for the stall
    captures seen so far; they are next if one grows that large.

29. **What's New never opens itself in a test host, and its stored version is written once per
    start.** The start-up check (`whatsNew.shouldShowWhatsNew`) returns false in
    `ExtensionMode.Test`, or every integration run would open an unasked tab in the middle of
    whichever file was running. `test/integration/whatsNew.test.ts` runs the real check through
    `ExtensionTestApi.whatsNew` instead, standing in for each kind of start by storing a version
    first. It has to let each globalState write **settle** before the next start: the extension
    host keeps its own copy of the value and the main process echoes every flushed write back
    into it, so a write made a few milliseconds after another was read back, for a moment, as the
    earlier value, and a restart was taken for a first installation about half the time. A real
    start writes once and never meets this. The version is written only after the page opened,
    so an open that failed is tried on the next start, and nothing is written on a downgrade, so
    the newer version's page is not shown again on the way back up.
