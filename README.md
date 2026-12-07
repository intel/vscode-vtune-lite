# Intel® VTune™ Lite VScode Extension

<img src="media/icon.png" alt="VTune Lite logo" width="128">

## Introduction

A VS Code front end for VTune Lite (command `vtune-lite`), Intel's GPU/host profiler.

The extension has three scopes:

1. **Results Viewer**: open a run's result folder in an activity-bar view, browse
   its files (configuration, reports, traces, metrics), open each in its own tab,
   render Chrome traces in an embedded Perfetto UI, merge multiple traces, drill
   into hardware-metric links, and map EU stalls back to source/assembly for
   `--stall-sampling` runs.
2. **Launcher**: build a `vtune-lite` command from a schema-driven form and run it in
   an integrated terminal, then open the results.
3. **Live control**: pause, resume and stop the collection of a run that is still going,
   so a long workload can be profiled over only the phase you care about.

## Status

Pre-1.0. The features above work on Linux and are validated on Intel GPUs. Windows is not
yet verified on real hardware, and settings may still change before 1.0. See
`CHANGELOG.md` for each release.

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
  drilldown).
- [Perfetto in a VS Code Webview](docs/architecture/perfetto-webview-mechanism.pdf) —
  a diagrammed design note on how the extension embeds Perfetto: local trace streaming
  (never uploaded), reverse-proxy link interception, and the large-trace path.
- [Architecture](docs/ARCHITECTURE.md): a code map for contributors. What each module in
  `src/` is for, the pure-vs-`vscode` layering the tests rely on, the five data flows
  (launch, discovery, Perfetto, EU-stall report, metrics drilldown), and recipes for adding
  a setting, a command or a parser.
- [Contributing](CONTRIBUTING.md): how to send a change, the checks it must pass, and the
  sign-off every commit needs.

## Building

```sh
npm install
npm run lint
npx vsce package
```

## Testing

```sh
npm run test:unit          # plain node --test, no VS Code needed
npm run test:integration   # runs the extension in a VS Code Extension Development Host
```

`test:integration` downloads a VS Code build into `.vscode-test/` and needs a display; headless,
run it as `xvfb-run -a npm run test:integration`.

## Releases

The default branch follows development. Anything on it may be unfinished; only a tagged release
has been through the project's release and security process.

- A tag `vX.Y.Z` is a production release. The version in `package.json` matches the tag, and
  [CHANGELOG.md](CHANGELOG.md) lists what changed in each one.
- The project does not cut pre-releases today. If one is ever needed, it is tagged the same
  way, then marked **pre-release** by hand on the GitHub release.

Releases are listed on the [releases page](https://github.com/intel/vscode-vtune-lite/releases).

## License

MIT. See [LICENSE](LICENSE) and [third-party-programs-vscode-vtune-lite.txt](third-party-programs-vscode-vtune-lite.txt).
