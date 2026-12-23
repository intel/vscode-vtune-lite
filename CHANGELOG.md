# Change Log

All notable changes to the VTune Lite VS Code extension will be documented in this file.

The extension, and the profiler it drives, were called Unitrace up to 0.6.0. The entries below
were updated to the current names, so a setting, command or file they mention is the one in use now.

## [Unreleased]

## [0.8.4] - 2026-12-23

### Added
- The Marketplace page shows version, install count and license badges, and its Q & A link
  opens GitHub Discussions.

## [0.8.3] - 2026-12-20

### Added
- The launcher remembers the last launch: opening it again fills in the application command,
  the setup command (when it was changed from the setting) and the flags of the last run started
  from it in this workspace. The result directory and session name are left out, so each run
  still gets its own. "Reset all" clears the flags.
- A What's New page opens once after the extension is installed or updated, the first time it
  starts: the version's new features and fixes, taken from this change log, with links to the
  Get Started tutorial and to the full change log. Restarting, or going back to an older
  version, does not open it again. **VTune Lite: Show What's New** opens it on demand, and
  `vtuneLite.whatsNew.enabled` turns the automatic opening off.
- Metric reports split into `metrics_<N>.csv` and `kernelinfo_<N>.csv` (what the profiler now
  writes for `-q`, `-k` and `--stall-sampling`) open as before: the metrics chart and the EU-stall
  report take their kernel names from the kernel info file, and the tree no longer lists that
  file as a metrics CSV. Reports written before the split still open.

### Changed
- The metrics chart's instance pickers are search boxes (an id or part of a kernel name)
  instead of lists. A chart opened from a trace link keeps its instance.
- The metrics chart's All and None buttons are gone: the Counters list has an "All" checkbox
  instead, which ticks or unticks every counter.

### Fixed
- The launcher no longer adds `--group EuStallSampling` when **--stall-sampling** is on: the
  profiler selects that group itself, so the flag was redundant. The group field still shows it,
  read-only, and a replayed run that recorded it composes without it.
- Merging JSON traces from processes that straddle a 30-day boundary now aligns them. The
  profiler writes `ts` relative to a base rounded down to 30 days, so such runs carried different
  bases and landed a month apart in the merged trace; each input is now shifted onto the earliest
  base (an input with no base is treated as base 0, as the profiler's own `mergetrace.py` does).
  Inputs that already agree are still copied unchanged.
- Perfetto tab, embedded mode: the tabs on Perfetto's Overview page (Overview, Import Errors,
  Metadata, Statistics) switch inside the Perfetto tab again instead of opening the local Perfetto
  proxy page in the web browser.
- Perfetto tab, embedded mode: after opening a page such as Import Errors from the Trace Doctor
  card, a "Back to timeline" button in Perfetto's top bar returns to the timeline with the trace
  still loaded.
- The EU-stall tree and report show a kernel's time and calls again for a capture taken with
  the profiler's `--no-kernel-signature`, which prints shortened names in `device_timing.txt`.
- Kernel links in traces from newer profilers, which use `https://localhost:8000/...`, open the
  metrics chart or the EU-stall report in the editor again instead of the system browser.
  Traces with the older `http://` links still work.

## [0.8.2] - 2026-12-09

### Changed
- The README, which is also the extension's Marketplace page, shows the launcher, the embedded
  timeline, the metrics comparison, the EU-stall report and the assembly view with a
  screenshot each, and follows the layout of Intel's other VS Code extensions. The build, test
  and release notes for contributors moved to `CONTRIBUTING.md`.
- The overview deck has two more slides: two kernel instances compared side by side in the
  metrics charts, and the assembly view beside its source.

## [0.8.1] - 2026-12-08

### Changed
- No change in behaviour: code comments and documentation only.

## [0.8.0] - 2026-12-06

### Added
- Shared (non-inlined) kernel functions, on a capture from a vtune-lite that records them.
  A kernel's assembly view lists the disassembly of each shared function it calls
  after its own, with links between the kernel and the functions: a function's link opens the
  other kernel's view at that function's code and its source line, and Back and Forward
  buttons step between the views opened. The module's `Intel_Symbol_Table_Void_Program`
  pseudo-kernel, which holds those functions and almost all of their stall samples, is
  labelled "Shared functions" in the results tree. Its assembly view says which kernels call
  each function. A calling kernel's EU-stall report says how many samples its shared functions
  took and links the shared-functions report.
- "Open Assembly" on a kernel node in the results tree, and an "Assembly" link in the EU-stall
  report's header, open the kernel's whole disassembly (the `asm/*.asm` vtune-lite writes) in
  its own tab, beside the source it was compiled from. Rows and source lines share a colour
  per source line, selecting an instruction lights the instructions it reads from, hovering a
  register lights its other uses, and a source reference opens the editor at the line. The
  source pane looks the file up the way a report's source link does, but never asks. An instruction compiled from a
  library's header rather than the application's own code is tagged with the library's name
  (SYCL, the C++ standard library, ...) or "library code".
- An "Assembly" link on the metrics chart page, for a `-k` or `-q` capture taken
  with `--capture-assembly`: it opens the charted kernel's disassembly, found by the device,
  process and kernel id of the trace link the chart was opened from. With a compare instance
  charted side by side, each pane's title opens its own kernel's. A capture without
  disassembly shows no link.
- The assembly view's source pane and the EU-stall report's source links find a kernel's
  source through the debug information in the kernel binary vtune-lite now saves beside its
  disassembly (`asm/<device>.<pid>.<kernel id>.bin`), for stall-sampling and
  `--capture-assembly` runs alike. The recorded full path is used, so two files of the same
  name no longer leave the source unresolved. A capture opened on another machine falls back
  to the search by name, matching the recorded path's tail. A capture without the binaries
  behaves as before.
- A kernel built without debug information (no `-g`) says so in the assembly view's source
  pane instead of showing nothing. A kernel binary that cannot be read says that instead, with
  the reason in the log.
- A source file that exists on this machine opens even when it is outside the workspace: the
  source pane labels it "outside the workspace" and offers "Choose source file…", a file dialog
  opened at that path, to use another copy instead. The choice is kept for the session. A file
  outside the workspace that is not named like source code (C, C++, OpenCL, SYCL, CUDA, ISPC,
  Fortran) is asked about first, since the path comes from the capture: the pane offers "Show
  anyway". The pane does not load files over 4 MB.
- The source pane notes when a file has changed since the capture, since its lines may no
  longer match.
- The launcher no longer offers `--capture-source`, even with a profiler that still lists it.
- The launcher ticks `--capture-assembly` whenever metric query (`-q`) or metric sampling
  (`-k`) is turned on, so the metrics chart page's "Assembly" link works without an extra step.
  A note under the ticked flag says so. It can be unticked for one run, and the new
  `vtuneLite.captureAssembly.enabled` setting turns the default off. Stall sampling writes the
  assembly anyway, so the flag is not ticked with it. A profiler without the option is
  unaffected.

### Changed
- The extension and side bar icons are now the official VTune logo.
- The extension is now named VTune™ Lite VScode Extension in the Extensions view and the
  Marketplace. Its id, `intel-corporation.vtune-lite`, and its settings are unchanged.

### Fixed
- Opening one kernel from the EU Stall list could show the assembly and samples of other
  kernels too. A kernel is now identified by its device, process and kernel id
  everywhere: the results tree lists a kernel once per device, and the stall report, its tab
  and its "Assembly" link are scoped to that device, so kernels that share a process and
  kernel id on different devices are no longer merged.
- The Open Result folder picker started at a stale folder, possibly one left over from an
  earlier install. It now starts at the parent of the most recently opened result,
  or the workspace folder (or home) before any result has been opened.
- Results from vtune-lite 2.4.1, whose folders end in the host name: the EU Stall
  tree shows each kernel's device timing again, and a folder holding several runs on one MPI
  rank is flagged again instead of mixing their metrics.
- A `.asm` whose listing is `// None`, which vtune-lite writes when its IGA does not support the
  GPU, is read as that refusal (like the older `// No disassembly`) rather than as a file
  holding no instructions, and a source table of `// None` is read as "no line tables".

## [0.7.0] - 2026-11-17

### Added
- A chart of the 20 most stalled instructions at the top of the EU-stall report,
  each bar split by stall type. Clicking an offset on it opens that instruction in the listing.
- A Copy Path item on the right-click menu of a run, folder or file in the results tree, which
  copies its absolute path to the clipboard.
- A "Get Started with VTune Lite" walkthrough on VS Code's Welcome page. It takes a
  new user from setting the profiler path, through launching a run and selecting a result
  folder, to a trace open in Perfetto, then to a kernel's metrics chart or EU-stall report. Each
  step ticks on what actually happened: a working profiler, a run that started, a result folder
  open, a trace, chart or report shown. The trace and metrics buttons appear once a result
  folder is open. The first step's title says "ready" once the path works, and loses its tick
  when the path stops working. It opens by itself the first time the extension starts, unless
  workbench.welcomePage.walkthroughs.openOnInstall is off.
- Open Trace, Chart Metrics and Show EU Stalls commands, for the open results: one
  match opens directly, several are offered in a list, and none says why at the top of the
  window, with Open Result Folder as the way forward.

### Changed
- The extension is called VTune Lite wherever it shows a name: the side bar, the Command Palette
  prefix, the settings group, the status bar, the launcher and listing tabs, the log channel and
  every notification.
- Setting, command, view and context-key ids are `vtuneLite.*`, were `unitrace.*`, and the Docker
  executable setting is `vtuneLite.docker.path`. Values saved under the old names are not read:
  set them again. A keybinding or script naming an old command id needs updating.
- The profiler is `vtune-lite` throughout, following the tool's own rename: the default of
  `vtuneLite.path` and `vtuneLite.docker.path`, the launcher preview and the run's terminal.
  New runs default to a `vtune-lite` folder in the temp directory, and the files the extension
  writes are `vtune-lite-console.log`, `vtune-lite-merged/` and `.vtune-lite-vscode.json`.
- The extension id is `intel-corporation.vtune-lite`, was `intel-corporation.unitrace`, and the
  VSIX is `vtune-lite-<version>.vsix`. An install under the old id stays until it is uninstalled,
  and the recent-results list starts empty. The public repo is github.com/intel/vscode-vtune-lite.

### Fixed
- A metrics CSV is now told apart by its own header, not by the run's recorded flags: the chart
  icon, the EU Stall node and the pick lists follow what the file holds. Charting a CSV
  that is not a metric-query CSV says so, instead of "no metric data for any kernel instance".
- In a remote window (Remote-SSH, WSL, a container), the buttons that open a setting showed
  "No Settings Found": the machine-scoped `vtuneLite.*` settings live on the Remote tab, which
  those buttons now open.

### Removed
- Full support for captures made by the profiler before its rename. Such a capture still opens and
  its traces show, but its profiler version and flags are not read: Replay brings back only the
  application, an EU-stall capture gets no stall report, and two runs in one folder are not
  flagged. The files an earlier version of the extension wrote beside a capture under their old
  names are not read either. Recapture with vtune-lite to get everything.
- The Active column in the EU-stall report. The count misleads: an instruction never sampled is more active than any sampled
  one in the same basic block.

### Fixed
## [0.6.0] - 2026-11-04

### Changed
- Kernel links in a trace follow vtune-lite's new link format (device, pid,
  kernel id and instance in place of the kernel name). A kernel is now identified by its pid
  and kernel id everywhere, never by name: the EU Stall folder in the results tree lists one
  node per kernel id, so kernels sharing a name (Triton autotune) get their own nodes and their
  own reports, with the ids shown where a name is shared. Needs a vtune-lite built from
  master after 2.4.1. Links in a trace written by an older build are no longer read;
  recapture the trace.
- The metrics drilldown draws a compare instance in a pane of its own beside the primary's,
  rather than dashed over the same chart: the two panes share the Y scale, each spans its own
  instance's time, a counter has one colour and one legend entry across both, and hovering
  one pane places the cursor at the same time in the other, when that instance lasts that
  long. An "Overlay" checkbox restores the one-chart view.
- "Remove Run from View" also closes the run's open tabs: traces, stall reports, metrics
  charts and files. A file with unsaved edits stays open.

### Fixed
- Captures from the tool's vtune-lite rename are classified again. Its `run_config.json` now
  writes `vtune-lite version` and `vtune_lite_args`, and its control folder is
  `vtune-lite.<pid>`. The extension recognised only the old names.

## [0.5.2] - 2026-10-19

### Added
- Release VSIX files come with a Sigstore signature bundle (`.sigstore.json`) next to the
  VSIX. The README's Releases section shows how to verify a download.

## [0.5.1] - 2026-10-01

### Changed
- The EU-stall CSV reader now handles both the old and new formats from vtune-lite master.
  The block header comparison is now case and space-insensitive, supporting both
  `Kernel,PID,Kernel ID` and `Kernel,Pid,KernelId` spellings. The producers column is
  looked up as `Dependency` (new format) with fallback to `DependsOn` (old format).
- A stopped stall capture now properly detects when metric collection was requested
  (`writesMetricsCsv`), and the stop's wait logic treats the results folder as incomplete
  until a metrics CSV exists. This ensures captures with metrics open their full report.

## [0.5.0] - 2026-09-24

### Added
- A capture can now be paused, resumed and stopped while it runs. A **Running** view leads the
  VTune Lite side bar while one is going, holding a row per live run with its state, a stopwatch
  and buttons for the three, visible without hovering unlike a tree's inline actions; the
  run's name opens the terminal it is in. While a capture is going, that view takes the welcome
  page's place rather than sitting under it. Every launch is given a `--session` name so the
  buttons have something to act on, and combining it with `--start-paused` is how a run collects
  only the phase you resume it for. Stopping ends the session and leaves the workload to finish;
  the results open on their own as soon as they have finished appearing, since vtune-lite writes them
  after the stop returns and there is no way to ask it when that is done. The row's three buttons
  are then replaced by a single **Kill**, which ends that workload, so the choice waits in the row
  instead of in a notification that can be missed; it asks first when the results were still being
  written, because closing the terminal then would cut them short.
  `vtuneLite.session.enabled` turns the whole thing off, per launch, so a run goes back to being
  what it was; turning it off is also how you keep driving collection from your own
  `__itt_resume()`, which a named session would otherwise override. A `--session` you type into
  the launcher yourself is used as typed and has to be free, since two runs cannot share one.
  Needs a vtune-lite whose schema has `--session`, and Linux or Docker mode.

### Changed
- Viewing results no longer needs anything from the vtune-lite install: the merge and the perf
  metrics drilldown run in the extension, from the result folder alone.
- A kernel's metrics link in a `-k`/`-q` capture opens a chart tab read from the run's own
  `metrics_<N>.csv`: metrics grouped into charts by what they measure and their unit (the same
  automatic grouping as vtune-lite's `analyzeperfmetrics.py`), each chart with its own axis and
  legend, a counter picker, a compare instance, a hover readout and a GB/s chart per byte chart.
  A perf run's CSV in the results tree opens the same chart. The `analyzeperfmetrics.py`
  server, port 8000 and its one-run-at-a-time and Remote-SSH problems are gone with it.
- Traces merge in the extension, streaming, without `mergetrace.py`; a trace cut short by a
  killed run contributes its complete events and is no longer rewritten in place.
- Removed: settings `vtuneLite.python`, `vtuneLite.scriptsPath`, `vtuneLite.metrics.port`,
  `vtuneLite.metrics.configPath`; command `VTune Lite: Stop Metrics Drilldown Server`. The
  prerequisites checklist lists the vtune-lite binary alone.

## [0.4.0] - 2026-09-22

### Added
- The EU-stall report can be told where a capture's kernel sources live: a `Choose folder...`
  button in its header, and a `Browse folder...` button on the warning shown when a source line
  cannot be found. The folder is remembered beside the capture and searched by the longest
  matching tail of the path the compiler recorded, so a build tree from another machine still
  resolves once its checkout is pointed at.
- The devices and metric groups vtune-lite reports are shown as a listing instead of a wall of text,
  opened from a link beside the flag each one fills (`--devices-to-sample`, `-g/--group`), so nothing
  has to be typed from memory. Tick what you want: the selection appears as chips at the top and
  reaches the launcher as you make it, so there is no separate "use this" step. Metric groups are
  searchable by group, metric or description. "Show raw output" keeps vtune-lite's own text one click
  away, and is all that is shown when it printed something the listing cannot read.
- Metric groups honour the hardware's rule that two groups from one **domain** cannot be collected
  together: selecting one greys out the rest of its domain, and a button narrows the listing to what
  can still be added. `-g` itself is now a multi-select with a button to clear it, holding the same
  rule: a group that cannot join the selection is greyed and stays unselected even if clicked. A
  vtune-lite that reports no domains is held to one group at a time, which is all such a build accepts.

### Changed
- The EU-stall report reads the `metrics_<N>.csv` and `asm/*.asm` that vtune-lite writes with
  in-tool kernel disassembly: one comma-separated block per kernel, the kernel's
  disassembly addressed by its pid and kernel id. Two distinct kernels sharing a name (one per
  module or per process) get a section each, labelled by kernel id. The older flat TAB-separated CSV and its
  `disasm/` directory are no longer read; such a capture shows as an unsupported CSV format.
- The launcher's `-g/--group` dropdown now lists the metric groups the **GPU** reports
  (`vtune-lite --metric-list`, once per launcher), not the metric-view recipe filenames beside the
  install: those two shared 2 names out of 160 on the reference machine. Still a suggestion, so a
  group typed by hand is accepted. When it cannot be read the field says so and stays usable, since
  vtune-lite takes group names its own listing never prints; `--stall-sampling` still pins
  `EuStallSampling`.
- Settings that name a path, an executable or a container are now machine-scoped, so they can
  differ per machine and Settings Sync leaves them alone. One VS Code can drive a local capture
  and a remote one, which previously had to share a single `vtuneLite.python`.
- `vtuneLite.setupCommand` works on Windows, and takes a `.bat`, a `.cmd` or a `.ps1`. It used to
  set nothing at all, because no Windows script can pass its environment to the terminal that ran
  it. A setup that fails now stops the launch and says why.

### Fixed
- On Windows the launcher form opens, the status bar finds vtune-lite, and **Device List** and
  **Metric List** show their output. Reading vtune-lite's output was quoted for the wrong shell, so
  none of it ran.
- On Windows a finished run offers **Replay Run** again, and is classified correctly as a perf or
  an EU-stall capture. vtune-lite writes `run_config.json` with unescaped path separators, which is
  not valid JSON, so the whole file was discarded.
- On Windows a trace opened from a run that just finished answers its per-kernel links. The
  drilldown, the EU-stall report and the tree's follow-along all reported that no opened run owned
  the trace, because the two sides disagreed on the drive letter's case.
- On Windows **Open as Large Trace** finds Perfetto's own prebuilt, which is named
  `trace_processor_shell.exe` there, so the default setting could never resolve.
- The metrics drilldown says what is holding port 8000 rather than listing what might be, and
  tells a live server apart from a Remote-SSH forwarded port that no longer leads anywhere.
- "Stop Metrics Drilldown Server" says what still holds the port instead of only "not running".

## [0.3.0] - 2026-09-09

### Added
- The VTune Lite view lists the results opened recently while none is open, newest first and
  labelled with the experiment name, so reopening one is a single click. The list survives a
  window reload; an entry whose folder is gone is greyed out and can be dropped.
- That welcome page is laid out like VS Code's Get Started column (Start, Recent, and a footer
  of runtime prerequisites) and is rendered at runtime rather than static text. Only what needs
  attention is listed; with nothing to fix it reads "Ready", beside the extension's version.
  "Launch VTune Lite" greys out, with the reason on hover, when no capture can be launched.
- One more prerequisite is reported: an extension that displays a PDF, without which a metrics
  report opens outside the editor.
- A missing prerequisite reads as a warning rather than an error: each costs one feature, and
  everything else still works.

### Changed
- Opening a trace larger than 512 MB now says it is too big for Perfetto's built-in engine and
  offers to open it through `trace_processor` instead, rather than sending it to an engine that
  cannot hold it and failing there. You can still choose to try the built-in engine anyway. This
  covers a merge of every rank, which is usually the largest thing a session produces.
- **Open as Large Trace** no longer downloads Perfetto's `trace_processor`: you install it and
  point `vtuneLite.perfetto.traceProcessorPath` at it, or leave that setting at its new default
  `trace_processor` and put the binary on PATH. Without one, the action says so and opens
  the setting, whose description links to Perfetto's instructions.

### Fixed
- Leaving an EU-stall report's tab and coming back no longer rebuilds the report: the return is
  immediate, and the open instruction's breakdown, its selected row with the producers it
  lights, the listing toggle and the scroll position are all where they were.
- Opening a stall capture's trace no longer starts the metrics drilldown server. Its per-kernel
  links are answered by the stall report, so the server was never asked anything and only held
  port 8000, and a Python process, for the rest of the session.
- A large trace no longer opens to an empty Perfetto tab when the `trace_processor` is a
  different build from the Perfetto UI. Perfetto offered to reload at the matching build, and
  taking that offer (or just dismissing the dialog) lost the port the trace was being served on,
  so the timeline never appeared. The UI is now loaded at the build matching your
  `trace_processor` in the first place, so it stops asking. Any build difference triggered this,
  so it affected almost everyone using **Open as Large Trace**.
- Opening a large trace now also says so when that `trace_processor` is two or more Perfetto
  releases behind the current UI, since matching them means the trace opens in an older UI.
  Perfetto's own version dialog does not catch this, as it only checks the RPC protocol number,
  which has not changed in releases. Both versions go to the VTune Lite log on every such open.
- **Open as Large Trace** no longer gives up on a trace that takes more than 15 seconds to load,
  which was every trace big enough to need it: `trace_processor` reads the whole file before it
  answers, so a 1.4 GB merge was killed mid-parse and reported as "server did not start". The
  load is now waited out with no time limit, shows how much has been read, and can be cancelled.
- Perfetto's theme now stays where you put it. Its settings (the dark/light theme, the timestamp
  format, the timezone) were kept by the browser against the address Perfetto was served from,
  which is a new one every session, so every new window opened traces back on the light theme.
  They are now remembered by the extension and restored before Perfetto starts.

## [0.2.1] - 2026-09-01

### Added
- The EU-stall report lists the whole kernel, not only the instructions the sampler caught: the
  rest come from the `disasm/` disassembly vtune-lite now writes beside the capture, carrying no
  counts, plus the kernel's basic-block labels. A checkbox in the legend hides them again. A
  capture with no disassembly reads as before.
- Opening a result folder that holds more than one vtune-lite run on the same rank (several
  `vtune-lite.<pid>/` control folders) now warns that some views may be invalid, and that run's
  in-trace metric and stall links are disabled: clicking one explains it is not yet supported,
  and hovering shows the same note.
- A distributed capture (one `rank_N.` folder per rank) now attributes an in-trace metric or
  stall link to the rank of the trace it was clicked in, rather than mixing every rank's metric
  CSVs. Each rank opens its own stall-report tab.
- Each run's console output is captured to `vtune-lite-console.log` beside its results, under
  "Logs" on the run: where a capture that looks like it worked but wrote an empty metrics CSV
  explains itself. `vtuneLite.log.captureConsole` turns it off; currently Linux only.
- The `VTune Lite` log says much more (the resolved paths, the composed command, exit codes) and
  is a log channel now, so VS Code stamps and levels it and keeps it on disk. "VTune Lite: Show
  Log" opens it, "Developer: Set Log Level…" raises it to debug.

### Fixed
- The metrics drilldown answered with the wrong run's numbers when two runs were open. Only one
  `analyzeperfmetrics.py` server can exist (it binds port 8000, which vtune-lite also wrote into
  every trace's links), and opening a second run's trace silently pointed it at that run's data,
  so a kernel clicked in the first trace returned the second run's figures. The click now
  decides which run is served, and opening a trace no longer takes the port from a run that has
  it. The server also stops when the last Perfetto tab of the run it serves is closed, or from
  "VTune Lite: Stop Metrics Drilldown Server"; it used to run until the window closed.
- The drilldown could also answer from a stale `analyzeperfmetrics.py` left by another window:
  the new server failed to bind port 8000, but the readiness check saw the old one's socket and
  reported success. The port is now checked before starting, and a click whose run cannot be
  served is declined with the reason rather than answered from someone else's server.

- Clicking the metrics link on a device command (`zeCommandListAppendBarrier`, a memory copy)
  in a stall capture opened a stall report saying no samples were recorded for it, as if the
  kernel had run too briefly. vtune-lite gives every device slice the same per-kernel link, so it
  now says the slice is a command rather than a kernel and no report is opened.

### Changed
- A stall capture's kernels are an "EU Stall" entry in the `metrics/` folder they were sampled in,
  rather than children of `metrics_0.csv`. A kernel sampled on several devices is one entry, and a
  distributed capture gets one entry per rank.
- The Results view now mirrors the opened folder exactly: the root is the folder, and its
  children are the real files and directories on disk, expanded on demand. The extension no
  longer groups captures into runs or invents "Configuration"/"Reports"/"Traces"/"Metrics"/
  "Device"/"Logs" folders, and never hides a file because its name did not match `run_config.json`
  or because a folder count did not line up. Traces still open in Perfetto and the metrics
  drilldown, stall report, replay, and merge still work: they now find their `run_config.json` and
  `metrics/*.csv` by scanning the opened folder rather than by matching names. Merge, Replay and
  Rename are actions on the folder's own row; the merged trace is written to `vtune-lite-merged/`
  under the folder and simply appears in the tree. Only the files vtune-lite writes are shown
  (`run_config.json`, `*.txt` reports, trace files, `metrics/*.csv`, and the console log), the
  same set the grouped tree used to surface; other artifacts (disassembly, binaries), empty
  files, and folders with none of those inside are omitted. Previously set run names keyed by the
  old `<app>.<pid>` id are not carried over (names are now one per folder).
- The VTune Lite settings are ordered in the Settings editor rather than alphabetically:
  `vtuneLite.path` first, the `vtuneLite.docker.*` settings last.

### Security
- All network connections the extension makes now negotiate TLS 1.3.
- Secure error and exception handling: errors are surfaced without leaking internals, and
  failures are handled defensively across the extension.
- Reworked the third-party notices to fulfil license obligations — full copyright and license
  text for every bundled component, grouped by license.

## [0.2.0] - 2026-08-17

### Added
- A gear beside Refresh in the Results view, opening the VTune Lite settings.
- A "Setup command" field in the launcher, under the application command. It starts
  from the `vtuneLite.setupCommand` setting and can be edited for one launch without
  changing the setting, so a run can pick a different setvars script (or none) without
  a trip to Settings. It applies to the run, to "List Devices" and to "List Metric
  Groups", all of which need the same environment. Previously the setting was the only
  way to set it and nothing in the launcher showed it was in effect.
- A copy button for the launcher's composed command, beside Run. It copies a line that
  can be pasted and run: the result directory is a real path rather than the preview's
  placeholder, and the setup command is joined on when one is set.
- Click an instruction in the EU-stall report to see what it waits on. The instruction
  text is itself the control: clicking it opens a breakdown of its stall types plus,
  when the capture's `DependsOn` column names any, the instructions it reads a value
  from (IGA's def-use analysis, read from `metrics_<N>.csv`) with each producer's
  offset, source line and assembly. The clicked instruction is marked as selected, and
  its producers' own rows light up in the editor's "write occurrence" colour, distinct
  from the register highlight. These are the first candidates to look at for a distance
  or scoreboard stall. The breakdown shows in a panel docked to the bottom of the
  report rather than expanding the row in place, so opening or closing it never shifts
  any other row; opening another instruction closes the one currently shown. A producer
  the sampler never caught has no row to light, so it carries its own text and says as
  much.
- "Rename Experiment…" on a run's context menu, and F2 in the Results view: label a
  capture with a name of your own ("baseline", "after-fix") instead of the profiled
  program's, so several captures of one program can be told apart. The name is kept
  in `.vtune-lite-vscode.json` beside the capture, so it is still there when the
  folder is reopened; vtune-lite's own output is only ever read. Entering the
  program's own name clears the label again.
- Docker mode: profile a workload that lives in a container. Turn it on with
  `vtuneLite.docker.enabled` and name the container in `vtuneLite.docker.container`; the
  launcher then composes the same command line as ever and runs it with `docker exec`,
  using the vtune-lite at `vtuneLite.docker.path` and the in-container environment
  `vtuneLite.docker.setupCommand` sets up. That is a separate setting from
  `vtuneLite.setupCommand`, whose paths do not exist inside the container. Runs are
  written under `vtuneLite.docker.resultMount`, a `host:container` bind mount the
  container was started with, and read back from its host side, so the results tree,
  trace merge, the metrics drilldown and the EU-stall report behave as they do for a
  local run. The container has to be running already: the extension never creates,
  starts or stops one, and `docker exec` can neither add a mount nor publish a port,
  which is why that mount is a requirement rather than a fallback. Runs get a TTY, so an
  interrupt in the run terminal reaches the container at all rather than only killing the
  local docker client; stopping a server workload cleanly still means ending the
  application itself, or bounding the capture with `--session`/`--stop`. With the mode
  off, nothing changes.

### Changed
- The launcher's command preview names the directory a run will be written under
  (`vtuneLite.defaultResultDir`, else a folder in the OS temp dir) instead of a bare
  `<result-dir>`, leaving only the folder name chosen at launch as a placeholder. It
  now sits on a shallow toolbar strip rather than in a code block, and the per-field
  descriptions above it are gone, both to leave the flag list more height.
- Removed the "Enable Metrics Drilldown (choose CSV / config)…" command. The
  metrics drilldown server already starts automatically when a trace is opened,
  resolving the metric-view config itself; set `vtuneLite.metrics.configPath` to
  override which config it uses.

### Fixed
- Protobuf timeline traces (`--output-format protobuf`, writing
  `chrome_trace.pftrace`) were ignored: only `.json` was recognized, so the trace
  was missing from the results tree and could not be opened. Both formats are now
  discovered, opened, and merged.
- A multi-device (`-mp`) run lost track of its `run_config.json` while merging the
  per-device file lists, so it showed no Configuration group and could not be
  replayed.

## [0.1.0] - 2026-08-04

First release. Everything below is the initial feature set.

### Added
- Initial scaffold: activity-bar container, a Results view with a placeholder
  tree provider and welcome content, a `Refresh` command, and the full
  `vtuneLite.*` configuration schema.
- Results viewer core: pure run-discovery (`runDiscovery.ts`) for hierarchical
  `--result-dir` runs and legacy flat `-o` / `--output-dir-path` runs (including
  multi-device `-mp` captures), a results tree grouping Configuration / Reports /
  Traces / Metrics, "Open Result Folder", "Remove Experiment from View", and
  text/CSV file opening. Covered by unit tests for the known dump shapes.
- Embedded Perfetto trace viewer: opening a trace file renders it in a webview
  panel that hosts the Perfetto UI and streams the local trace bytes in via the
  public deep-linking postMessage protocol (clean-room, MIT). Trace bytes stay
  on the machine. Configurable via `vtuneLite.perfetto.embedded`.
- Large-trace support: "Open as Large Trace (local server)" starts a local
  Perfetto `trace_processor` server and connects the embedded UI to it, for
  traces beyond the browser memory limit. The binary is taken from
  `vtuneLite.perfetto.traceProcessorPath` or auto-downloaded (SHA-256 verified)
  on first use.
- Perfetto link interception: Perfetto is loaded through a local reverse-proxy
  that forwards all requests to the Perfetto UI unchanged but injects a small
  script so links clicked inside Perfetto — notably a kernel's `metrics`
  drilldown link — are caught and opened in VS Code instead of being swallowed
  by the webview sandbox. Only the local metrics drilldown server
  (`http://localhost:<metricsPort>/…`) is opened in-editor (HTML in a tab;
  PDFs/binaries downloaded to per-user storage and opened); any other URL is
  handed to the OS handler, which prompts.
- Trace merge: a "Merge Traces" inline action on a run with two or more traces
  runs vtune-lite's `mergetrace.py` on copies of the traces (inputs are never
  mutated) and opens the merged result in Perfetto. The merged file persists next
  to the run and is shown under a "Merge" group in the same experiment; a repeat
  merge reuses it.
- Launcher: a schema-driven webview ("Launch VTune Lite") that builds a vtune-lite
  command from the tool's own `--print-options-schema` (required; a vtune-lite that
  predates it is not supported), with grouped controls, mutual-exclusion and
  dependency constraints, a live command preview, file pickers, and "List Devices"
  / "List Metric Groups" actions. Runs in an integrated terminal (injecting
  `--result-dir` when no output flag is set, sourcing `vtuneLite.setupCommand`
  first) and opens the results when the run finishes. Command composition is
  unit-tested.
- Replay: a `Replay Run` inline action on a run with a stored config reopens the
  launcher pre-filled with that run's flags (reverse-parsed, output-dest flags
  dropped) and reconstructed application command, to review/edit before running.
- Metrics drilldown: opening a trace auto-starts a local `analyzeperfmetrics.py`
  server so the per-kernel `metrics` links resolve to metric plots, with no
  explicit step. Perf CSVs resolve a `-f` metric-view config automatically
  (`vtuneLite.metrics.configPath`, else a smart default from the run's group and
  GPU); eu-stall CSVs need none. Multi-device (`-mp`) runs are served by a single
  `--result-dir` server that picks the right per-device CSV from each request. A
  `Enable Metrics Drilldown…` run context-menu command is the manual override
  (pick the CSV / config explicitly). Matplotlib runs headless (`MPLBACKEND=Agg`);
  a missing matplotlib/pandas surfaces an actionable "set vtuneLite.python" prompt.
- Source-level EU-stall analysis, per kernel: a `--stall-sampling` run's metric CSV
  expands in the Results tree to the kernels it sampled. Opening one lists that kernel's
  sampled instructions with disassembly and `Active`/stall counts as shares of the
  kernel's totals, per-row bars for the stall mix, expanders for a per-type breakdown,
  and the offset linked to the stalled source line. Each kernel gets its own tab, so
  tabs can be split to compare two kernels. Read straight from the CSV — no Python,
  shader dump or instrumented rebuild. Captures with no samples get an explanatory
  message. Unit-tested against real captures.
- Device timing heads each kernel's report when the capture wrote a `device_timing.txt`,
  and rides its tree node's tooltip. Stall counts are only ever relative to a kernel's own
  samples, so they cannot say whether the kernel matters; the busiest kernel by device
  time may show the fewest stalls. Columns are read off the report's own header rather
  than hard-coded, so a metric added upstream appears with no extension change.
- The tree is the only place a kernel is named, and its selection follows the active
  editor tab — stall report, trace, report or CSV — without taking keyboard focus. The
  experiment node's icon takes the accent colour, marking the root of the rest.
- Register highlighting in the stall report: hovering a register operand lights every
  sampled occurrence of it in the same kernel. Pure CSS (`:has()`), so the webview
  keeps `enableScripts: false` and `default-src 'none'`, and the mark uses the editor's
  find-match colours so it follows the theme. Scoped per kernel and device. Only
  SAMPLED occurrences are lit, which the tooltip says outright; reads and writes are not
  distinguished, and a multi-GRF `send` payload (`r14:2`) is attributed only to the
  register named. The tokenizer is unit-tested against every instruction shape in a real
  capture, including a round-trip assertion that no disassembly is dropped.
- Trace → stall navigation: vtune-lite marks a stall capture's kernel slices with an
  `eustall` link; clicking it opens that kernel's stall report. Perf runs keep using
  the metrics drilldown server unchanged.
- The launcher pins `-g/--group` to `EuStallSampling` while `--stall-sampling` is on.
  vtune-lite only defaults the group when `-g` is unset and keys stall collection off
  `group == "EuStallSampling"`, so the schema's own `ComputeBasic` default silently
  collected no stall data. Also enforced in command composition, so a replay cannot
  reintroduce the mismatch.
- CI: a GitHub Actions pipeline that installs, lints, compiles, runs the unit
  tests, and packages the VSIX (uploaded as a build artifact).
- Runtime status: shows whether the vtune-lite binary, trace-merge script, and
  metrics script are available — in the Results welcome view (empty state) and a
  status-bar item that opens a details QuickPick, each entry with a state
  (found / missing / too-old) and a shortcut to the setting that fixes it. The
  binary status is probed by running `vtune-lite --print-options-schema`, so an
  install too old to support it is flagged distinctly. Features gate on this: the
  "Launch VTune Lite" and inline "Replay Run" actions are hidden when the binary is
  missing/old (Open Result Folder stays), the inline "Merge Traces" action is
  hidden when the merge script is absent, and clicking a kernel's metrics link
  (or "Enable Metrics Drilldown") notifies with an "Open Settings" button when the
  metrics script is absent — instead of opening a blank tab. Re-probed on
  activation, on `vtuneLite.*` setting changes, and via a "Refresh Runtime Status"
  command.
- Release workflow: pushing a `v*.*.*` tag builds the extension and publishes a GitHub
  release with the VSIX attached as an asset, so it can be installed straight from the
  Releases page instead of being downloaded from a CI run and re-uploaded by hand. The
  tag must match the version in `package.json` or the job fails before publishing.

### Fixed
- A metric CSV this extension cannot read (no instruction column) reported "no sampled
  instructions … the kernel may have run too briefly", sending the reader after a longer
  workload when the samples were there all along. It now says the CSV format is
  unsupported and a newer vtune-lite is what is needed.
- Re-running a capture into the same result directory left an already-open stall report
  showing the previous run's numbers; reports now re-read when the tree re-reads.
- Opening a result folder discarded the ones already shown, so two captures could not
  be compared without re-opening one each time. Folders now accumulate in the Results
  view (re-opening one refreshes it in place); "Remove Experiment from View" is how one
  is dismissed.
- EU-stall runs were misdetected as perf runs, which hid the stall analysis action
  and made the drilldown render "No metric data collected". The CSV kind now comes
  from `--stall-sampling` in `run_config.json`, falling back to header sniffing only
  when no args were recorded — sniffing alone missed padded headers (the header is
  left-padded by the longest kernel name) and devices that recorded no samples, both
  of which silently defaulted to "perf".
- A missing or unusable `vtuneLite.python` (e.g. a stale virtualenv path) was only
  logged to the output channel, so the metrics drilldown appeared to do nothing. The
  drilldown server and trace merge now report it with an "Open Settings" button,
  covering ENOENT, EACCES and a missing matplotlib/pandas.
- `metricsServer.ts` contained a stray NUL byte in place of a `\n` escape, which made
  git treat the file as binary. The server's reuse key was comparing a NUL-joined
  string instead of a newline-joined one.

### Changed
- Bumped `@vscode/vsce` to ^3.9.2 and `eslint` to ^10 to clear all reported
  dependency vulnerabilities (`npm audit`: 0). Both are build-time devDependencies,
  not shipped in the VSIX.
- CI now runs on runners that exist, with `actions/setup-node`, replacing `runs-on:
  [self-hosted, linux]` and the `node:22-bookworm-slim` container. No runner carries
  those labels, so every build sat queued until it was cancelled at the 24-hour limit
  and nothing was ever actually verified. The triggers now name `master` — the default
  branch — instead of `main` and `develop`, neither of which the repo uses, and a
  30-minute timeout keeps a future runner mismatch from burning a day per push.
