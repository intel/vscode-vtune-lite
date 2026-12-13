/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/** The one CSV line splitter every reader here shares. No `vscode` dependency. */

/**
 * Split one CSV line into unquoted fields, honouring `"` and the `""` escape (RFC 4180): instruction
 * text and kernel names are full of commas and quotes. Unquoted cells are trimmed, and so are the
 * blanks before an opening quote: a split report writes `12, "GEMM"` and `1, 2, "main.cc:54", 0x80`,
 * the space belonging to the separator, as Python's `skipinitialspace` reads it.
 */
export function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  let wasQuoted = false;
  const push = (): void => {
    fields.push(wasQuoted ? field : field.trim());
    field = "";
    wasQuoted = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === "\"") {
        if (line[i + 1] === "\"") {
          field += "\"";
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === "\"") {
      if (!wasQuoted && field.trim().length === 0) {
        field = "";
      }
      quoted = true;
      wasQuoted = true;
    } else if (c === ",") {
      push();
    } else {
      field += c;
    }
  }
  push();
  return fields;
}
