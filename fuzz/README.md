# Fuzzing

Coverage-guided fuzz harnesses for the extension, built on
[Jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js) (`@jazzer.js/core`,
a libFuzzer front end for Node).

`@jazzer.js/core` is an on-demand dev tool, deliberately kept out of `devDependencies` so a
plain `npm install` stays light (it pulls a native module and a large transitive tree).
Install it once before fuzzing with `npm run fuzz:setup`, which uses `--no-save` so it never
touches `package.json` or the lockfile. A later `npm install` may prune it; re-run
`fuzz:setup` if `jazzer` goes missing.

## Purpose

Fuzz testing checks how the extension handles wrong or malicious configuration. A fuzzer
generates huge numbers of unexpected inputs (garbage values, odd types, shell
metacharacters) and feeds them to the code that turns configuration into a `vtune-lite`
command, watching for anything that crashes or produces an unsafe command. It never runs
the command; it only builds it and inspects the result.

## Scope: configuration, not input

The extension never profiles anything and receives no network or other untrusted
runtime input. Its one untrusted-shaped surface is **configuration**: it turns vtune-lite
configuration into a shell command line and runs it in a terminal. That configuration is

1. the launcher flag values,
2. the flag schema parsed from `vtune-lite --print-options-schema`, and
3. the appended application command.

So the fuzz target exercises the configuration -> command-line pipeline, which is also where
a bug would be security-relevant (a malformed value producing a dangerous or broken command).
`commandCompose.ts` is pure (no `vscode`), so it runs under plain Node.

## Target

One target, [`commandCompose.fuzz.ts`](commandCompose.fuzz.ts), exercising
[`src/commandCompose.ts`](../src/commandCompose.ts). It asserts:

- **Injection safety, per value:** POSIX quoting turns any value into exactly one shell word
  that re-tokenizes to the original, and the quoted form is either a bare token from a
  conservative safe set or fully single-quoted (no argument splitting, no command
  substitution, no separator left live). Both halves are needed: the word-split oracle alone
  treats `;` and `$(` as ordinary characters, so the shape check is what catches them.
- **Injection safety, end to end:** the same two checks are applied to the composed option
  line itself, which is the thing that actually reaches a shell. It must split back into
  exactly the `composeArgs` token list, byte for byte, with no word carrying an unquoted
  metacharacter. Asserted for the direct compose, for a line recomposed from what
  `parseFlagValues` recovered (a replayed value is still headed for a shell), and for the
  hostile schema, whose flag *names* are fuzzer strings too.
- **No crashes:** `composeArgs`/`composeCommand` and the reverse `parseFlagValues` never throw
  or hang on arbitrary input. (No compose/parse round-trip identity is asserted:
  `parseFlagValues` is best-effort form-seeding.)
- **Hostile schema:** `composeArgs` also runs against a fuzzer-built schema object (arbitrary
  flag names, unknown types, self-referential locks), what a corrupted `--print-options-schema`
  dump would decode to, and must not throw. The schema types are imported type-only, so this
  stays free of `vscode` at runtime.

The target is driven by a `FuzzedDataProvider`: the fuzzer's raw bytes are a recipe the
provider carves into arguments, not a literal input. There is no on-disk seed corpus; instead
it calls `addDictionary(...)` with interesting tokens (flag names, the locked group value,
shell metacharacters) for the mutator to splice in.

## Property-test twin

Two fuzzers on purpose. Jazzer is the stronger one: coverage-guided, it steers inputs toward
unexplored code.
[`test/commandCompose.property.test.ts`](../test/commandCompose.property.test.ts) repeats the
quoting invariants with [fast-check](https://fast-check.dev/), which only draws random inputs.
It exists because the OpenSSF Scorecard counts fast-check as fuzzing for TypeScript
and does not recognise Jazzer.js.

## Example: one loop of `commandCompose.fuzz.ts`

**Step 1** - `commandCompose.fuzz.ts` makes up a hostile value:

```
--group = "a b; rm -rf /"
```

**Step 2** - it passes that configuration to `commandCompose.ts` to build the command.

**Step 3** - `commandCompose.ts` returns the command string (value quoted):

```
vtune-lite --group 'a b; rm -rf /' ./my-app
```

**Step 4** - `commandCompose.fuzz.ts` checks the string by splitting it back into shell words:

```
["vtune-lite", "--group", "a b; rm -rf /", "./my-app"]
```

The hostile value is still one argument, so it is safe. The fuzzer tries another value.

**If `commandCompose.ts` had a bug** and forgot to quote, Step 3 would instead produce:

```
vtune-lite --group a b; rm -rf /  ./my-app
```

which splits into `["vtune-lite", "--group", "a", "b"]` plus a separate command `rm -rf /`: a
command injection. The check fails and Jazzer writes a `crash-<hash>` file. That is the bug
it hunts for.

The command is never executed, only built and inspected.

The application command (`./my-app` above) is excluded from the check: vtune-lite's grammar is
`vtune-lite [options] <application> <args>`, so the launcher appends it verbatim. It is the
user's own command line, typed by the user to be run as a command line, so there is no
quoting property to hold. The assertions cover the option portion, which is where a
configuration value becomes a shell token.

## Run

```sh
npm run fuzz:setup           # one time: install the fuzzer (not in the default dev install)
npm run fuzz                 # run the target for 60s
npm run fuzz:cov             # bounded run + coverage report (text summary + json/lcov/xml) under coverage/
```

`fuzz:compile` (run automatically) compiles `src/` + `fuzz/` to `out-fuzz/` via
`tsconfig.fuzz.json`; Jazzer instruments the compiled JS. Pass libFuzzer flags after `--`,
e.g. a longer campaign:

```sh
npm run fuzz:compile
npx jazzer ./out-fuzz/fuzz/commandCompose.fuzz --sync -- -max_total_time=600
```

To persist discovered inputs across runs, add a directory argument (e.g.
`npx jazzer ./out-fuzz/fuzz/commandCompose.fuzz .fuzz-corpus/commandCompose --sync -- ...`);
Jazzer both seeds from and saves into it. Left out by default to keep the tree clean.

## In CI

The Build workflow runs the target after the unit tests, capped at 200k runs or 60s, and
uploads the log and any repro as the `fuzz-run` artifact. Failure needs no log parsing: a
finding exits 77 (a clean run exits 0), so the step fails on its own. Two things about that
step are easy to break:

- the `tee` that saves the log needs `set -o pipefail`, or the step reports `tee`'s exit code
  and the gate passes no matter what the fuzzer found;
- every run draws a fresh seed, so Build can go red on a commit that did not cause the finding.
  Accepted on purpose: the code path is small, coverage plateaus within seconds, and a hit is a
  genuine quoting bug whenever it turns up. Download the artifact and replay the repro.

A crash writes a `crash-<hash>` repro to the repo root (gitignored). Replay it with:

```sh
npx jazzer ./out-fuzz/fuzz/commandCompose.fuzz --sync -- crash-<hash>
```

## Keeping a record of a campaign

A campaign worth keeping leaves text, not screenshots:

- the fuzzing run log (`npm run fuzz` output: exec/s, coverage, executions),
- the coverage report from `npm run fuzz:cov` (`coverage/`), and
- any `crash-*` repro plus what became of it.

Add a regression case for any real crash to `test/*.test.ts`.
