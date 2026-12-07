// Copyright (C) 2026 Intel Corporation
// SPDX-License-Identifier: MIT
//
// Copies the vendored webview assets (the @vscode-elements/elements bundle and
// the @vscode/codicons font + CSS) from node_modules into media/vendor so they
// ship inside the VSIX and load with no network access. Run via `npm run vendor`
// (also invoked by vscode:prepublish).

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dst = join(root, "media", "vendor");
mkdirSync(dst, { recursive: true });

const copies = [
  ["node_modules/@vscode-elements/elements/dist/bundled.js", "vscode-elements.js"],
  ["node_modules/@vscode/codicons/dist/codicon.css", "codicon.css"],
  ["node_modules/@vscode/codicons/dist/codicon.ttf", "codicon.ttf"]
];

for (const [src, name] of copies) {
  copyFileSync(join(root, src), join(dst, name));
}
console.log(`Vendored ${copies.length} asset(s) into media/vendor`);
