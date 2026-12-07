/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Synthesizes the kernel binary vtune-lite copies beside a kernel's `.asm`
 * (`asm/<device>.<pid>.<kernel id>.bin`), for `kernelDebugInfo.test.ts` and the integration
 * fixture alike. Not a test file itself: no `.test` in the name, so `node --test` skips it.
 *
 * Every shape here is transcribed from a real capture, `0.15255.120.bin` of a
 * `--stall-sampling --result-dir` run of a SYCL GEMM on BMG with a vtune-lite that writes it
 * (`readelf -S -r`, `llvm-dwarfdump --debug-abbrev --debug-line`):
 * - ELF64 LSB relocatable, e_machine 0xcd (Intel GT), one `.strtab` serving as both the
 *   section-name and the symbol string table.
 * - `.debug_info` with each unit's `debug_abbrev_offset` and `DW_AT_stmt_list` left 0 in place;
 *   `.rela.debug_info` (type 2, against the `.debug_abbrev`/`.debug_line` section symbols)
 *   carries the real offsets as addends.
 * - Root DIE abbrev: producer string, language data2, name string, low_pc/high_pc addr,
 *   stmt_list sec_offset, an unnamed 0x2400 data2, comp_dir string. No `.debug_str`.
 * - DWARF 4 line tables with absolute include directories still holding `bin/compiler/../..`,
 *   and the kernel's own file at dir_index 0.
 * `version: 5` is not from a capture: it is the same unit in the DWARF 5 layout, so the reader's
 * v5 path has something to read until a producer emits one. Neither are `compress`,
 * `unsupportedForm`, `rawLine` and `empty`: shapes a hostile or unusual binary could take.
 */

import * as zlib from "node:zlib";

export interface BinUnit {
  name: string;
  compDir?: string;
  includeDirs?: string[];
  /** `dir` indexes `includeDirs` 1-based, 0 meaning the comp_dir, as in DWARF 4. */
  files: Array<{ name: string; dir: number }>;
  /** Root DIE through an abbrev whose attribute has a form no DWARF version defines. */
  unsupportedForm?: boolean;
  /** This unit's `.debug_line` table, verbatim, in place of the one `files` would make. */
  rawLine?: number[];
  /** A unit length of 0 and nothing else, which the DWARF format allows to be written. */
  empty?: boolean;
}

export interface BinOptions {
  /** No units writes an ELF with no debug sections: a kernel built without `-g`. */
  units: BinUnit[];
  version?: 4 | 5;
  /** zlib-compress the debug sections (`SHF_COMPRESSED`), relocations staying as they are. */
  compress?: boolean;
}

function uleb(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n !== 0) {
      b |= 0x80;
    }
    out.push(b);
  } while (n !== 0);
  return out;
}
function cstr(s: string): number[] {
  return [...Buffer.from(s, "utf8"), 0];
}
function le(n: number | bigint, size: number): number[] {
  const b = Buffer.alloc(size);
  if (size === 8) {
    b.writeBigUInt64LE(BigInt(n));
  } else if (size === 4) {
    b.writeUInt32LE(Number(n));
  } else if (size === 2) {
    b.writeUInt16LE(Number(n));
  } else {
    b.writeUInt8(Number(n));
  }
  return [...b];
}

const STMT_LIST_FORM = 0x17;

function abbrevTable(): number[] {
  return [
    ...uleb(1), ...uleb(0x11), 1,
    ...uleb(0x25), ...uleb(0x08),
    ...uleb(0x13), ...uleb(0x05),
    ...uleb(0x03), ...uleb(0x08),
    ...uleb(0x11), ...uleb(0x01),
    ...uleb(0x12), ...uleb(0x01),
    ...uleb(0x10), ...uleb(STMT_LIST_FORM),
    ...uleb(0x2400), ...uleb(0x05),
    ...uleb(0x1b), ...uleb(0x08),
    0, 0,
    ...uleb(2), ...uleb(0x11), 0,
    ...uleb(0x03), ...uleb(0x7e),
    0, 0,
    0
  ];
}

function lineTable(u: BinUnit, version: 4 | 5): number[] {
  const dirs = u.includeDirs ?? [];
  const body: number[] = [];
  body.push(1);
  if (version >= 4) {
    body.push(1);
  }
  body.push(1, 0xfb, 14, 13, 0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1);
  if (version === 5) {
    body.push(1, ...uleb(1), ...uleb(0x08));
    body.push(...uleb(dirs.length + 1), ...cstr(u.compDir ?? ""));
    dirs.forEach((d) => body.push(...cstr(d)));
    body.push(2, ...uleb(1), ...uleb(0x08), ...uleb(2), ...uleb(0x0f));
    body.push(...uleb(u.files.length));
    u.files.forEach((f) => body.push(...cstr(f.name), ...uleb(f.dir)));
  } else {
    dirs.forEach((d) => body.push(...cstr(d)));
    body.push(0);
    u.files.forEach((f) => body.push(...cstr(f.name), ...uleb(f.dir), 0, 0));
    body.push(0);
  }
  // An empty line program: only the header is ever read.
  const afterLength = [...le(version, 2), ...(version === 5 ? [8, 0] : []), ...le(body.length, 4), ...body];
  return [...le(afterLength.length, 4), ...afterLength];
}

/** Bytes of a `.bin` holding `opts.units`, laid out as the capture's. */
export function kernelBin(opts: BinOptions): Buffer {
  const version = opts.version ?? 4;
  // A decoy table first, so a reader that ignores the relocations reads the wrong abbrevs.
  const decoy = [...uleb(1), ...uleb(0x2e), 0, 0, 0, 0];
  const abbrevOff = decoy.length;
  const abbrev = [...decoy, ...abbrevTable()];

  const line: number[] = [];
  const info: number[] = [];
  // [offset in .debug_info, section symbol index, addend]
  const relas: Array<[number, number, number]> = [];
  const SYM_ABBREV = 1;
  const SYM_LINE = 2;
  for (const u of opts.units) {
    if (u.empty) {
      info.push(...le(0, 4));
      continue;
    }
    const stmt = line.length;
    line.push(...(u.rawLine ?? lineTable(u, version)));
    const start = info.length;
    const cu: number[] = [...le(version, 2)];
    if (version === 5) {
      cu.push(1, 8);
      relas.push([start + 4 + cu.length, SYM_ABBREV, abbrevOff]);
      cu.push(...le(0, 4));
    } else {
      relas.push([start + 4 + cu.length, SYM_ABBREV, abbrevOff]);
      cu.push(...le(0, 4), 8);
    }
    if (u.unsupportedForm) {
      cu.push(...uleb(2), 0xde, 0xad, 0xbe, 0xef);
      info.push(...le(cu.length, 4), ...cu);
      continue;
    }
    cu.push(...uleb(1), ...cstr("clang based Intel(R) oneAPI DPC++/C++ Compiler 2025.2.1"));
    cu.push(...le(0x21, 2), ...cstr(u.name), ...le(0, 8), ...le(0x800, 8));
    relas.push([start + 4 + cu.length, SYM_LINE, stmt]);
    cu.push(...le(0, 4), ...le(0, 2), ...cstr(u.compDir ?? ""), 0);
    info.push(...le(cu.length, 4), ...cu);
  }

  const debug = opts.units.length > 0;
  const names = [
    "",
    ".text.kernel",
    ...(debug ? [".debug_info", ".debug_abbrev", ".debug_line", ".rela.debug_info"] : []),
    ".symtab",
    ".strtab"
  ];
  const strtab: number[] = [];
  const nameOff = new Map<string, number>();
  for (const n of names) {
    nameOff.set(n, strtab.length);
    strtab.push(...cstr(n));
  }
  const index = (n: string): number => names.indexOf(n);

  const sym = (shndx: number): number[] => [...le(0, 4), 3, 0, ...le(shndx, 2), ...le(0, 8), ...le(0, 8)];
  const symtab = [...new Array(24).fill(0)];
  if (debug) {
    symtab.push(...sym(index(".debug_abbrev")), ...sym(index(".debug_line")));
  }
  const rela: number[] = [];
  for (const [off, s, addend] of relas) {
    rela.push(...le(off, 8), ...le((BigInt(s) << 32n) | 2n, 8), ...le(addend, 8));
  }

  const compressed = new Set(opts.compress ? [".debug_info", ".debug_abbrev", ".debug_line"] : []);
  // Elf64_Chdr: ch_type ELFCOMPRESS_ZLIB, reserved, ch_size, ch_addralign.
  const deflated = (b: number[]): number[] =>
    [...le(1, 4), ...le(0, 4), ...le(b.length, 8), ...le(1, 8), ...zlib.deflateSync(Buffer.from(b))];
  const bodies = new Map<string, number[]>([
    [".text.kernel", new Array(16).fill(0)],
    [".debug_info", info],
    [".debug_abbrev", abbrev],
    [".debug_line", line],
    [".rela.debug_info", rela],
    [".symtab", symtab],
    [".strtab", strtab]
  ]);
  const out: number[] = new Array(64).fill(0);
  const placed = new Map<string, { offset: number; size: number }>();
  for (const n of names.slice(1)) {
    const plain = bodies.get(n) as number[];
    const b = compressed.has(n) ? deflated(plain) : plain;
    while (out.length % 8) {
      out.push(0);
    }
    placed.set(n, { offset: out.length, size: b.length });
    out.push(...b);
  }
  while (out.length % 8) {
    out.push(0);
  }
  const shoff = out.length;
  for (const n of names) {
    const p = placed.get(n) ?? { offset: 0, size: 0 };
    const type =
      n === "" ? 0 : n === ".symtab" ? 2 : n === ".strtab" ? 3 : n === ".rela.debug_info" ? 4 : 1;
    const link = n === ".symtab" ? index(".strtab") : n === ".rela.debug_info" ? index(".symtab") : 0;
    const shInfo = n === ".symtab" ? 3 : n === ".rela.debug_info" ? index(".debug_info") : 0;
    const entsize = n === ".symtab" || n === ".rela.debug_info" ? 24 : 0;
    out.push(
      ...le(nameOff.get(n) ?? 0, 4), ...le(type, 4), ...le(compressed.has(n) ? 0x800 : 0, 8), ...le(0, 8),
      ...le(p.offset, 8), ...le(p.size, 8), ...le(link, 4), ...le(shInfo, 4), ...le(0, 8), ...le(entsize, 8)
    );
  }
  const hdr = Buffer.from(out.slice(0, 64));
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(hdr, 0);
  hdr.writeUInt16LE(1, 0x10);
  hdr.writeUInt16LE(0xcd, 0x12);
  hdr.writeUInt32LE(1, 0x14);
  hdr.writeBigUInt64LE(BigInt(shoff), 0x28);
  hdr.writeUInt16LE(64, 0x34);
  hdr.writeUInt16LE(64, 0x3a);
  hdr.writeUInt16LE(names.length, 0x3c);
  hdr.writeUInt16LE(index(".strtab"), 0x3e);
  const buf = Buffer.from(out);
  hdr.copy(buf, 0);
  return buf;
}
