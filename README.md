# Intel® VTune™ Lite VScode Extension

#### [Repository](https://github.com/intel/vscode-vtune-lite) | [Issues](https://github.com/intel/vscode-vtune-lite/issues) | [Overview](docs/extension-overview.pdf) | [Changelog](CHANGELOG.md)

***
This extension is a Visual Studio Code front end for VTune Lite (command `vtune-lite`), Intel's
GPU/host profiler. It builds a `vtune-lite` command from a form and runs it in an integrated
terminal, lets you pause, resume and stop the collection while the workload runs, and opens
the results in the editor: timelines, hardware-metric charts and EU-stall reports.

The extension does not profile anything itself. Launching a run needs a `vtune-lite`
executable; viewing results needs only the result folder.
***

## Build the command in a form

**VTune Lite: Launch VTune Lite** opens the launcher. The form is built from the options your
`vtune-lite` reports, grouped by category, and a flag that conflicts with one you ticked is
greyed out. The composed command updates live at the bottom, names the result directory the
run will use, and can be copied. **Run** starts it in an integrated terminal, and the results
open when the run ends.

![The launcher form, with the composed vtune-lite command at the bottom](media/readme/launcher.png)

## Browse a run and its timeline

The **Results** view in the VTune Lite side bar lists a run's files: configuration, reports,
traces and metrics. Each opens in its own tab. **VTune Lite: Open Result Folder** adds a run
that was captured elsewhere. A Chrome trace renders in an embedded Perfetto UI, and
**Merge Traces** puts several traces on one timeline. Trace bytes stay on your machine.

![A trace in the embedded Perfetto UI, with a kernel slice selected](media/readme/perfetto.png)

## Chart hardware metrics

Selecting a kernel slice in the timeline shows a metrics link in its arguments. The link opens
a Metrics tab for that kernel instance, read from the run's own `metrics_<N>.csv`. Counters
are grouped into charts by what they measure, and **Counters** chooses what is drawn.

**Compare with** adds a second instance of a kernel. For a `--metric-sampling` capture, drawn
as lines, it gets a pane of its own beside the first: the two panes share the Y scale, and
hovering one places the cursor at the same time in the other. **Overlay** draws both on one
chart instead. A `--metric-query` capture, drawn as bars, always shows the two bar beside bar.

![Two instances of a kernel compared side by side in the metrics charts](media/readme/metrics.png)

## Find the instruction that stalled

A `--stall-sampling` run lists the kernels it sampled under an **EU Stall** node. A kernel's
report shows its disassembly and how often each instruction stalled. Clicking an instruction
shows its stall breakdown and the instructions that produce the values it reads.

![The EU-stall report of a kernel, with one instruction's stall breakdown](media/readme/stall-report.png)

## Read a kernel's assembly beside its source

**Open Assembly** on a kernel in the Results view, or the **Assembly** link in an EU-stall
report or on a metrics chart, opens the kernel's whole disassembly in its own tab, beside the
source it was compiled from. Rows and source lines share a colour per source line, selecting
an instruction lights the instructions it reads from, hovering a register lights its other
uses, and a source reference opens the editor at the line. A metrics chart has the link for a
capture taken with `--capture-assembly`; a stall-sampling run writes the assembly anyway.

![A kernel's disassembly beside the source it was compiled from](media/readme/assembly.png)

## Controlling a run while it runs

A launched run appears in the **Running** view at the top of the side bar, with its state, a
stopwatch and its buttons, visible without hovering. It takes the welcome page's place while a
capture is going. Clicking the run's name shows its terminal.

| Button                      | What it runs                      | What it does                                                                                                                                                                                                                                                              |
| --------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pause Collection**  | `vtune-lite --pause <session>`  | Collection stops; the workload runs on.                                                                                                                                                                                                                                   |
| **Resume Collection** | `vtune-lite --resume <session>` | Collection starts again, as often as you like.                                                                                                                                                                                                                            |
| **Stop Collection**   | `vtune-lite --stop <session>`   | The session is over and the results open as soon as they appear. vtune-lite does the writing after the command returns, so the folder is watched until it stops changing rather than opened straight away. The workload is left running, so the row stays until it exits. |
| **Kill**              | nothing, it closes the terminal   | Ends the workload. Replaces the three buttons above once collection has stopped, and asks first unless the stop saw the results finish appearing, since closing the terminal mid-write would cut them short.                                                              |

To capture one phase of a long workload, tick **--start-paused** in the launcher: the run
collects nothing until you press Resume.

The buttons act on a `--session` name the extension gives each run. What decides whether one is
added, and why a session overrides your application's own `__itt_resume()`, are in the
`vtuneLite.session.enabled` description that VS Code shows beside the setting; the naming rules and
the rest of the mechanics are in `docs/ARCHITECTURE.md` section 6. With no session a run behaves
exactly as it did before this feature and no row appears.

## Status

Pre-1.0. The features above work on Linux and are validated on Intel GPUs. Windows is not
yet verified on real hardware, and settings may still change before 1.0. See
`CHANGELOG.md` for each release. After an installation or an update, the first start opens a
**What's New** page with that release's notes and a link to the Get Started tutorial;
`VTune Lite: Show What's New` opens it again.

## Requirements

- A `vtune-lite` executable (configure `vtuneLite.path`), to launch runs. Viewing results needs
  only the result folder.
- Network access to the Perfetto UI (`https://ui.perfetto.dev`) for trace rendering.
  Trace bytes stay local; only the UI shell is loaded from the URL.
- For **Open as Large Trace** only: Perfetto's
  [`trace_processor`](https://perfetto.dev/docs/analysis/trace-processor#downloading-the-shell), which you
  install yourself and name in `vtuneLite.perfetto.traceProcessorPath` (or put on PATH). On
  Windows the download is called `trace_processor_shell.exe`; both names are looked up while
  the setting is at its default.
- For Docker mode (`vtuneLite.docker.enabled`): `docker` on the PATH VS Code was started
  with, a running Linux container that already has vtune-lite and a writable bind mount for
  the results, and a Linux host. See the `vtuneLite.docker.*` settings below.

## Settings

| Setting                                   | Default             | Description                                                                                                                                 |
| ----------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `vtuneLite.path`                        | `vtune-lite`      | Path to the vtune-lite executable.                                                                                                          |
| `vtuneLite.setupCommand`                | _(empty)_         | Environment setup command run before vtune-lite (e.g. `setvars.sh`, or `setvars.bat` / a `.ps1` on Windows).                          |
| `vtuneLite.defaultResultDir`            | _(empty)_         | Default parent directory for new runs.                                                                                                      |
| `vtuneLite.perfetto.embedded`           | `true`            | Load Perfetto in embedded mode.                                                                                                             |
| `vtuneLite.perfetto.traceProcessorPath` | `trace_processor` | Perfetto trace_processor binary for large traces; a bare name is looked up on PATH, and the default also matches `trace_processor_shell`. |
| `vtuneLite.log.captureConsole`          | `true`            | Capture each run's console output to `vtune-lite-console.log` beside its results.                                                         |
| `vtuneLite.session.enabled`             | `true`            | Give each run a `--session` name, so it can be paused, resumed and stopped while it runs.                                                 |
| `vtuneLite.captureAssembly.enabled`     | `true`            | Tick `--capture-assembly` in the launcher with `-q` and `-k`, so the metric chart page's Assembly link works.                            |
| `vtuneLite.docker.enabled`              | `false`           | Run the capture inside a running container instead of on this machine.                                                                      |
| `vtuneLite.docker.container`            | _(empty)_         | Name or id of that container.                                                                                                               |
| `vtuneLite.docker.path`                 | `vtune-lite`      | Path to vtune-lite inside the container.                                                                                                    |
| `vtuneLite.docker.resultMount`          | _(empty)_         | `host:container` bind mount runs are written under.                                                                                       |
| `vtuneLite.docker.setupCommand`         | _(empty)_         | Shell command run inside the container before vtune-lite.                                                                                   |
| `vtuneLite.whatsNew.enabled`            | `true`            | Open the What's New page once after an installation or an update.                                                                          |

## When a run goes wrong

On Linux, a run writes everything it printed to `vtune-lite-console.log`, under **Logs** on the
run, unless `vtuneLite.log.captureConsole` is off.

To report a problem, raise the extension's log level (**Developer: Set Log Level…** →
VTune Lite → Debug), reproduce it, and send that file plus the **VTune Lite** log: `VTune Lite: Show Log` opens the channel, and **Developer: Open Extension Logs Folder** has it on disk.
Read them first: they hold your `vtuneLite.*` settings, setup command included, and whatever
the run printed.

## Documentation

- [Overview deck](docs/extension-overview.pdf): a
  feature walkthrough with screenshots (launcher, the device and metric-group listings,
  live session control, results viewer, embedded Perfetto, multi-device merge, metrics
  drilldown and comparison, EU-stall analysis, assembly view).
- [Perfetto in a VS Code Webview](docs/architecture/perfetto-webview-mechanism.pdf):
  a diagrammed design note on how the extension embeds Perfetto: local trace streaming
  (never uploaded), reverse-proxy link interception, and the large-trace path.
- [Architecture](docs/ARCHITECTURE.md): a code map for contributors. What each module in
  `src/` is for, the pure-vs-`vscode` layering the tests rely on, the five data flows
  (launch, discovery, Perfetto, EU-stall report, metrics drilldown), and recipes for adding
  a setting, a command or a parser.
- [Contributing](CONTRIBUTING.md): how to send a change, the checks it must pass, how
  releases are made, and the sign-off every commit needs.

## Contributing

Install Visual Studio Code (1.93.0 or later) and `node` with `npm`, then open this project in
VS Code:

```sh
npm install
code .
```

Press F5 to run the extension in the Extension Development Host. The checks a change must
pass, the tests, how a pull request lands and how releases are made are in
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

This extension is released under the MIT License. See [LICENSE](LICENSE) and
[third-party-programs-vscode-vtune-lite.txt](third-party-programs-vscode-vtune-lite.txt).

*Other names and brands may be claimed as the property of others.
