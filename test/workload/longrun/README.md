# longrun: a workload for testing session control by hand

The pause / resume / stop buttons act on a run that is *still going*, so testing them
needs a workload that keeps a GPU busy for minutes rather than for a fraction of a
second. That is all this is: a SYCL kernel loop with a duration argument.

It deliberately does not control its own session (vtune-lite's own
`test/cpp_test/temporal/temporal.cpp` does, by shelling out to `vtune-lite --resume`).
Here the extension is the thing under test, so the control has to come from the UI.

Nothing here is part of the extension: `test/**` is excluded from the VSIX, no
TypeScript build sees it, and `npm run test:unit` does not run it.

## Build

```sh
./build.sh                                        # sources /opt/intel/oneapi/setvars.sh if needed
SETVARS=~/intel/oneapi/setvars.sh ./build.sh      # or point it at your own oneAPI
./longrun 120                                     # sanity check: a progress line per second
```

`./longrun [seconds=120] [kernel-ms=30] [size=2048]`. It prints its pid, the device, the
`VTUNE_LITE_Session` vtune-lite put in its environment, and then one
`[longrun] t=<seconds>s iter=<n>` line per second. Those lines are the clock the trace
is read against.

The kernel is **calibrated** to `kernel-ms` instead of doing a fixed amount of work: on
a Battlemage GPU the first version's kernel took 47 us, which is 20 000 kernels a second
and a trace nobody can find a pause window in. Three calibration rounds, because the
first launch also pays the JIT.

## The manual test

1. Launch (the run icon in the VTune Lite view's title), then in the form:
   - Application command: `<this dir>/longrun 120`
   - Chrome Timeline: `--chrome-kernel-logging` and `--chrome-call-logging`
   - Session & Control: `--start-paused`
   - Setup command: whatever sources oneAPI on this machine.
   The preview should show `--session <session>`: the extension injects a generated
   name so the run can be controlled. Press Run.
2. A `Running` view leads the VTune Lite side bar with one row, `paused`, because of
   `--start-paused`. Its elapsed time ticks.
3. Resume, wait ~15 s, Pause, wait ~15 s, Resume again. Each click puts an
   `[INFO] Session <name> is resumed/paused` line in the run's terminal and an `info` line
   in the VTune Lite output channel.
4. Stop. vtune-lite flushes and says so; the row turns `stopped` and its three buttons are
   replaced by a single `Kill`. The results open on their own, no notification: the trace's
   kernel activity should sit **only** inside the two resumed windows, and
   `vtune-lite-console.log` in the same folder holds the `[longrun] t=…` lines to line them
   up against.
5. `Kill` closes the terminal and the row goes away. Without it the workload runs out its
   120 s and the row disappears then.

The control channel is shared memory keyed by the session name: `shm_open` here, and
`CreateFileMappingA` on Windows, which vtune-lite implements too. The extension offers the
buttons on Linux and in Docker mode only -- its own scope, not a limit of vtune-lite's -- and
in Docker mode the control command is a `docker exec` into the same container, so they work
there as well.

## What was measured, and one profiler-side caveat

Driven from a shell against the profiler at 2.4.0, before its rename, with this
workload and the same commands the buttons run:

- **Pause and resume work end to end.** A resume / 5 s / pause / 5 s / resume run left a
  648 KB trace holding exactly two activity windows, 5.0 s and 4.2 s, with a 5 s gap
  between them. Every control command exited 0 and acknowledged itself on stderr
  (`[INFO] Session <name> is paused`), which the extension logs but does not read: the exit
  status is what it classifies on.
- **A control command for a session that does not exist also exits 0**, saying
  `[WARNING] Session <name> is already stopped`, and `--stop` unlinks the shared memory, so
  a stopped session and one that never existed look identical. Nothing in the answer separates
  them, which is why the extension does not try: a clean exit moves the row to the state that
  was asked for, and no more is claimed.
- **`--stop` aborts this build when it has data to flush**: `[INFO] Flush profile data as
  the session is stopped` is followed by
  `terminate called after throwing an instance of 'std::system_error': Resource deadlock
  avoided` (an EDEADLK self-join, the case `unicontrol.h` guards against elsewhere), the
  run exits 134 and the trace is left 0 bytes. Reproduced with `--chrome-kernel-logging`
  and with `--device-timing` alone, so it is the flush path, not the writer. Stopping a
  session that has collected nothing (still `--start-paused`) is clean, and the workload
  then keeps running exactly as documented. This is a profiler bug, not an extension one:
  the extension reports the run's exit code as it does for any failed run.
