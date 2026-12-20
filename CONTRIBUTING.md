# Contributing

Bug reports, feature requests and pull requests are welcome. For a security issue, do not
open a public issue: follow [SECURITY.md](SECURITY.md) instead. Everyone taking part is
expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## How a pull request lands

The public repository, github.com/intel/vscode-vtune-lite, mirrors a tree that is developed
and tested inside Intel, and its history is replayed from there, commit by commit. A pull
request is therefore reviewed there but not merged there: a maintainer applies it internally
with you as its author, and closes the pull request once your change is on `main`, as a
commit of its own that names you as its author.

## Before you open a pull request

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first for anything beyond a small fix: it
maps every module and lists the invariants that code has already been broken by. Then make
sure the gate passes:

```sh
npm ci
npm run lint && npm run compile && npm run test:unit
```

If you touched `extension.ts`, the results tree, a webview panel or the `contributes` section
of `package.json`, also run the integration suite. It downloads a VS Code build and needs a
display (`xvfb-run -a npm run test:integration` on a headless Linux machine).

To build an installable package:

```sh
npx vsce package
```

- Logic that needs a unit test goes in a module that does not import `vscode`
  (ARCHITECTURE.md section 5 explains why).
- Every user-visible string in `package.json` is a `%key%` reference whose text lives in
  `package.nls.json`.
- Code style is enforced by eslint. A new source file starts with the same SPDX header as its
  neighbours.
- Add an entry under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for any change a user
  would notice.

## Releases

The default branch follows development. Anything on it may be unfinished; only a tagged release
has been through the project's release and security process.

- A tag `vX.Y.Z` is a production release. The version in `package.json` matches the tag, and
  [CHANGELOG.md](CHANGELOG.md) lists what changed in each one.
- Every release has a branch, `release/X.Y.Z`. The tag `vX.Y.Z` is that branch's tip, and the
  tag `release-X.Y.Z-base` is on the commit of the default branch it was cut from. The
  Marketplace page of a version reads its screenshots and documents from its release branch,
  so the page keeps showing the files of its own version.
- A release branch is never changed once it is published: a fix is a new version with a
  branch of its own.
- Cutting a release moves the `[Unreleased]` entries under a new `## [X.Y.Z] - YYYY-MM-DD`
  heading. The extension's What's New page shows that section after an update, read from the
  shipped change log, so the heading must match `package.json`'s version exactly; a unit test
  fails when it does not.
- The project does not cut pre-releases today. If one is ever needed, it is tagged the same
  way, then marked **pre-release** by hand on the GitHub release.

Releases are listed on the [releases page](https://github.com/intel/vscode-vtune-lite/releases).

### License

VTune Lite for VS Code is licensed under the terms in [LICENSE](LICENSE). By contributing to the
project, you agree to the license and copyright terms therein and release your contribution
under these terms.

### Sign your work

Please use the sign-off line at the end of the patch. Your signature certifies that you wrote the patch or otherwise have the right to pass it on as an open-source patch. The rules are pretty simple: if you can certify
the below (from [developercertificate.org](http://developercertificate.org/)):

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.
660 York Street, Suite 102,
San Francisco, CA 94110 USA

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.

Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

Then you just add a line to every git commit message:

    Signed-off-by: Joe Smith <joe.smith@email.com>

Use your real name (sorry, no pseudonyms or anonymous contributions.)

If you set your `user.name` and `user.email` git configs, you can sign your
commit automatically with `git commit -s`.
