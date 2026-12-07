/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The full paths of a kernel's source files, read from the DWARF of the kernel binary the
 * profiler copies beside its disassembly (`asm/<device>.<pid>.<kernel id>.bin`).
 *
 * The `.asm` source table names a file the way the line table spells it: the bare name when the
 * file sits in the compilation directory (`main.cc:54`), else `include_dir/name`. A bare name
 * alone cannot say which `main.cc` on the disk was compiled; the binary's compile units can,
 * because they carry `DW_AT_comp_dir`. So this module reads, per compile unit, only the root
 * DIE's name, comp_dir and line table offset, then that line table's directory and file lists,
 * and joins them into absolute paths. The line program itself is never run: the `.asm` already
 * holds the offset-to-line mapping.
 *
 * The binaries vtune-lite copies are relocatable ELF (e_machine 0xcd, Intel GT) whose
 * `.debug_info` holds 0 in place of every section offset: the real `abbrev_offset` and
 * `DW_AT_stmt_list` live only in `.rela.debug_info`'s addends. Every offset-sized field read
 * here therefore goes through the section's relocations first ({@link Section.offsetAt}).
 * Applying S + A without a relocation-type table is enough, as an offset field is only ever
 * relocated against a section symbol.
 *
 * DWARF 2 to 5, 32- and 64-bit DWARF, ELF32 and ELF64, little-endian only (every GPU and host
 * vtune-lite runs on), and `SHF_COMPRESSED` zlib sections. A form or layout this does not know
 * drops that compile unit, never the whole binary.
 *
 * No `vscode` dependency, so `test/kernelDebugInfo.test.ts` runs it under plain Node.
 */

import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";

/** One source file a kernel's line tables name. */
export interface DebugFile {
  /** How the `.asm` source table spells it: `name`, or `include_dir/name`. */
  spelled: string;
  /** Absolute, lexically normalized, in the capture machine's path flavour. */
  path: string;
}

export interface KernelDebugInfo {
  /** Deduplicated across compile units; empty when the binary has no line tables. */
  files: DebugFile[];
  /**
   * Some of the debug information was there but could not be read: a section, a compile unit
   * or a line table. With no `files`, that is "cannot read", not "built without -g".
   */
  incomplete: boolean;
}

/** Binaries past this are not read: a kernel module is a few MB, and the read is per click. */
export const MAX_BIN_BYTES = 64 * 1024 * 1024;

const SHT_SYMTAB = 2;
const SHT_RELA = 4;
const SHT_NOBITS = 8;
const SHT_REL = 9;
const SHF_COMPRESSED = 0x800;
const ELFCOMPRESS_ZLIB = 1;

const DW_TAG_compile_unit = 0x11;
const DW_TAG_partial_unit = 0x3c;
const DW_TAG_skeleton_unit = 0x4a;
const DW_AT_name = 0x03;
const DW_AT_stmt_list = 0x10;
const DW_AT_comp_dir = 0x1b;
const DW_LNCT_path = 1;
const DW_LNCT_directory_index = 2;

/** A truncated or inconsistent structure: caught at the compile-unit boundary. */
class Malformed extends Error {}

/** A debug section's bytes plus, for each relocated byte offset, the value S + A it resolves to. */
class Section {
  constructor(
    readonly data: Buffer,
    readonly relocs: ReadonlyMap<number, bigint> = new Map()
  ) {}

  /** The `size`-byte unsigned offset at `off`, relocated when the object says so. */
  offsetAt(off: number, size: 4 | 8): number {
    const rel = this.relocs.get(off);
    if (rel !== undefined) {
      return Number(rel);
    }
    return size === 4 ? u32(this.data, off) : Number(u64(this.data, off));
  }
}

interface DebugSections {
  info?: Section;
  abbrev?: Section;
  line?: Section;
  str?: Section;
  lineStr?: Section;
  /** A wanted section was there but could not be inflated (unknown compression, too large). */
  skipped?: boolean;
}

function need(buf: Buffer, off: number, n: number): void {
  if (off < 0 || off + n > buf.length) {
    throw new Malformed();
  }
}
function u8(buf: Buffer, off: number): number {
  need(buf, off, 1);
  return buf.readUInt8(off);
}
function u16(buf: Buffer, off: number): number {
  need(buf, off, 2);
  return buf.readUInt16LE(off);
}
function u32(buf: Buffer, off: number): number {
  need(buf, off, 4);
  return buf.readUInt32LE(off);
}
function u64(buf: Buffer, off: number): bigint {
  need(buf, off, 8);
  return buf.readBigUInt64LE(off);
}
function i64(buf: Buffer, off: number): bigint {
  need(buf, off, 8);
  return buf.readBigInt64LE(off);
}

/** A forward-only reader over one section, so a field's length is never computed twice. */
class Cursor {
  constructor(
    readonly sec: Section,
    public pos: number
  ) {}
  get buf(): Buffer {
    return this.sec.data;
  }
  u8(): number {
    return u8(this.buf, this.pos++);
  }
  u16(): number {
    const v = u16(this.buf, this.pos);
    this.pos += 2;
    return v;
  }
  u32(): number {
    const v = u32(this.buf, this.pos);
    this.pos += 4;
    return v;
  }
  skip(n: number): void {
    need(this.buf, this.pos, n);
    this.pos += n;
  }
  offset(size: 4 | 8): number {
    const v = this.sec.offsetAt(this.pos, size);
    this.skip(size);
    return v;
  }
  uleb(): number {
    let result = 0;
    let scale = 1;
    for (;;) {
      const b = this.u8();
      result += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) {
        return result;
      }
      scale *= 128;
      if (scale > 2 ** 63) {
        throw new Malformed();
      }
    }
  }
  sleb(): void {
    while (this.u8() & 0x80) {
      // Only ever skipped: no signed value this module keeps.
    }
  }
  cstring(): string {
    const end = this.buf.indexOf(0, this.pos);
    if (end < 0) {
      throw new Malformed();
    }
    const s = this.buf.toString("utf8", this.pos, end);
    this.pos = end + 1;
    return s;
  }
}

function cstringAt(sec: Section | undefined, off: number): string {
  if (!sec) {
    throw new Malformed();
  }
  return new Cursor(sec, off).cstring();
}

interface ElfSection {
  name: string;
  type: number;
  flags: number;
  offset: number;
  size: number;
  link: number;
  info: number;
}

/** Section headers of a little-endian ELF, or undefined for anything else. */
function elfSections(buf: Buffer): { is64: boolean; sections: ElfSection[] } | undefined {
  if (buf.length < 52 || buf.readUInt32BE(0) !== 0x7f454c46 || buf[5] !== 1) {
    return undefined;
  }
  const is64 = buf[4] === 2;
  if (!is64 && buf[4] !== 1) {
    return undefined;
  }
  const shoff = is64 ? Number(u64(buf, 0x28)) : u32(buf, 0x20);
  const shentsize = u16(buf, is64 ? 0x3a : 0x2e);
  let shnum = u16(buf, is64 ? 0x3c : 0x30);
  let shstrndx = u16(buf, is64 ? 0x3e : 0x32);
  if (shoff === 0 || shentsize < (is64 ? 64 : 40)) {
    return { is64, sections: [] };
  }
  // Past 0xff00 sections the real count and string-table index move into section 0.
  if (shnum === 0) {
    shnum = is64 ? Number(u64(buf, shoff + 32)) : u32(buf, shoff + 20);
  }
  if (shstrndx === 0xffff) {
    shstrndx = u32(buf, shoff + (is64 ? 44 : 28));
  }
  const raw: Array<Omit<ElfSection, "name"> & { nameOff: number }> = [];
  for (let i = 0; i < shnum; i++) {
    const h = shoff + i * shentsize;
    raw.push(
      is64
        ? {
          nameOff: u32(buf, h),
          type: u32(buf, h + 4),
          flags: Number(u64(buf, h + 8)),
          offset: Number(u64(buf, h + 24)),
          size: Number(u64(buf, h + 32)),
          link: u32(buf, h + 40),
          info: u32(buf, h + 44)
        }
        : {
          nameOff: u32(buf, h),
          type: u32(buf, h + 4),
          flags: u32(buf, h + 8),
          offset: u32(buf, h + 16),
          size: u32(buf, h + 20),
          link: u32(buf, h + 24),
          info: u32(buf, h + 28)
        }
    );
  }
  const strtab = raw[shstrndx];
  const sections = raw.map(({ nameOff, ...s }) => ({
    ...s,
    name: strtab ? cstringAt(new Section(bytesOf(buf, strtab)), nameOff) : ""
  }));
  return { is64, sections };
}

function bytesOf(buf: Buffer, s: { offset: number; size: number; type: number }): Buffer {
  if (s.type === SHT_NOBITS) {
    return Buffer.alloc(0);
  }
  need(buf, s.offset, s.size);
  return buf.subarray(s.offset, s.offset + s.size);
}

/** A section's contents, inflated when `SHF_COMPRESSED`; undefined for a compression it lacks. */
function contentsOf(buf: Buffer, s: ElfSection, is64: boolean): Buffer | undefined {
  const raw = bytesOf(buf, s);
  if ((s.flags & SHF_COMPRESSED) === 0) {
    return raw;
  }
  const hdr = is64 ? 24 : 12;
  if (u32(raw, 0) !== ELFCOMPRESS_ZLIB) {
    return undefined;
  }
  const size = is64 ? Number(u64(raw, 8)) : u32(raw, 4);
  if (size > MAX_BIN_BYTES) {
    return undefined;
  }
  return zlib.inflateSync(raw.subarray(hdr), { maxOutputLength: size });
}

/** S + A (RELA) or S + in-place (REL), per relocated offset of section `target`. */
function relocationsFor(
  buf: Buffer,
  elf: { is64: boolean; sections: ElfSection[] },
  target: number,
  targetData: Buffer
): Map<number, bigint> {
  const out = new Map<number, bigint>();
  const { is64, sections } = elf;
  for (const rs of sections) {
    if ((rs.type !== SHT_RELA && rs.type !== SHT_REL) || rs.info !== target) {
      continue;
    }
    const symtab = sections[rs.link];
    if (!symtab || symtab.type !== SHT_SYMTAB) {
      continue;
    }
    const syms = bytesOf(buf, symtab);
    const symSize = is64 ? 24 : 16;
    const symValue = (i: number): bigint =>
      is64 ? u64(syms, i * symSize + 8) : BigInt(u32(syms, i * symSize + 4));
    const rela = rs.type === SHT_RELA;
    const entSize = is64 ? (rela ? 24 : 16) : rela ? 12 : 8;
    const data = bytesOf(buf, rs);
    for (let e = 0; e + entSize <= data.length; e += entSize) {
      const offset = is64 ? Number(u64(data, e)) : u32(data, e);
      const sym = is64 ? Number(u64(data, e + 8) >> 32n) : u32(data, e + 4) >>> 8;
      let addend: bigint;
      if (rela) {
        addend = is64 ? i64(data, e + 16) : BigInt(data.readInt32LE(e + 8));
      } else if (offset + 4 <= targetData.length) {
        // REL keeps the addend in place; its width is the field's, which only the reader knows,
        // so 4 bytes is assumed: an 8-byte field in REL form is a 64-bit DWARF this never met.
        addend = BigInt(u32(targetData, offset));
      } else {
        continue;
      }
      out.set(offset, symValue(sym) + addend);
    }
  }
  return out;
}

function debugSections(buf: Buffer): DebugSections | undefined {
  const elf = elfSections(buf);
  if (!elf) {
    return undefined;
  }
  const out: DebugSections = {};
  const wanted: Record<string, Exclude<keyof DebugSections, "skipped">> = {
    ".debug_info": "info",
    ".debug_abbrev": "abbrev",
    ".debug_line": "line",
    ".debug_str": "str",
    ".debug_line_str": "lineStr"
  };
  elf.sections.forEach((s, index) => {
    const key = wanted[s.name];
    if (!key || out[key]) {
      return;
    }
    const data = contentsOf(buf, s, elf.is64);
    if (!data) {
      out.skipped = true;
    } else {
      // A compressed section's relocation offsets are into its inflated form, which `data` is.
      out[key] = new Section(data, relocationsFor(buf, elf, index, data));
    }
  });
  return out;
}

interface AttrSpec {
  name: number;
  form: number;
}
interface Abbrev {
  tag: number;
  attrs: AttrSpec[];
}

/** The abbreviation table at `off`, up to and including `code` (the root DIE's) only. */
function abbrevFor(sec: Section, off: number, code: number): Abbrev | undefined {
  const c = new Cursor(sec, off);
  for (;;) {
    const thisCode = c.uleb();
    if (thisCode === 0) {
      return undefined;
    }
    const tag = c.uleb();
    c.u8();
    const attrs: AttrSpec[] = [];
    for (;;) {
      const name = c.uleb();
      const form = c.uleb();
      if (name === 0 && form === 0) {
        break;
      }
      if (form === 0x21) {
        c.sleb();
      }
      attrs.push({ name, form });
    }
    if (thisCode === code) {
      return { tag, attrs };
    }
  }
}

interface UnitShape {
  version: number;
  offsetSize: 4 | 8;
  addressSize: number;
}

type FormValue = { str: string } | { num: number } | undefined;

/**
 * Read (or step over) one attribute value of `form`. Strings and numbers come back; blocks,
 * references and index forms (`strx`, which needs `.debug_str_offsets`) are skipped as undefined.
 */
function readForm(c: Cursor, form: number, u: UnitShape, secs: DebugSections): FormValue {
  switch (form) {
    case 0x01: c.skip(u.addressSize); return undefined;
    case 0x03: c.skip(c.u16()); return undefined;
    case 0x04: c.skip(c.u32()); return undefined;
    case 0x05: return { num: c.u16() };
    case 0x06: return { num: c.offset(4) };
    case 0x07: return { num: c.offset(8) };
    case 0x08: return { str: c.cstring() };
    case 0x09: c.skip(c.uleb()); return undefined;
    case 0x0a: c.skip(c.u8()); return undefined;
    case 0x0b: return { num: c.u8() };
    case 0x0c: c.skip(1); return undefined;
    case 0x0d: c.sleb(); return undefined;
    case 0x0e: return { str: cstringAt(secs.str, c.offset(u.offsetSize)) };
    case 0x0f: return { num: c.uleb() };
    case 0x10: c.skip(u.version <= 2 ? u.addressSize : u.offsetSize); return undefined;
    case 0x11: c.skip(1); return undefined;
    case 0x12: c.skip(2); return undefined;
    case 0x13: c.skip(4); return undefined;
    case 0x14: c.skip(8); return undefined;
    case 0x15: c.uleb(); return undefined;
    case 0x16: return readForm(c, c.uleb(), u, secs);
    case 0x17: return { num: c.offset(u.offsetSize) };
    case 0x18: c.skip(c.uleb()); return undefined;
    case 0x19: return undefined;
    case 0x1a: c.uleb(); return undefined;
    case 0x1b: c.uleb(); return undefined;
    case 0x1c: c.skip(4); return undefined;
    case 0x1d: c.skip(u.offsetSize); return undefined;
    case 0x1e: c.skip(16); return undefined;
    case 0x1f: return { str: cstringAt(secs.lineStr, c.offset(u.offsetSize)) };
    case 0x20: c.skip(8); return undefined;
    case 0x21: return undefined;
    case 0x22: c.uleb(); return undefined;
    case 0x23: c.uleb(); return undefined;
    case 0x24: c.skip(8); return undefined;
    case 0x25: c.skip(1); return undefined;
    case 0x26: c.skip(2); return undefined;
    case 0x27: c.skip(3); return undefined;
    case 0x28: c.skip(4); return undefined;
    case 0x29: c.skip(1); return undefined;
    case 0x2a: c.skip(2); return undefined;
    case 0x2b: c.skip(3); return undefined;
    case 0x2c: c.skip(4); return undefined;
    case 0x1f01: c.uleb(); return undefined;
    case 0x1f02: c.uleb(); return undefined;
    case 0x1f20: c.skip(u.offsetSize); return undefined;
    case 0x1f21: c.skip(u.offsetSize); return undefined;
    default: throw new Malformed();
  }
}

/** `unit_length`, switching to 64-bit DWARF on the escape. */
function unitLength(c: Cursor): { length: number; offsetSize: 4 | 8 } {
  const l = c.u32();
  if (l === 0xffffffff) {
    const length = Number(u64(c.buf, c.pos));
    c.skip(8);
    return { length, offsetSize: 8 };
  }
  if (l >= 0xfffffff0) {
    throw new Malformed();
  }
  return { length: l, offsetSize: 4 };
}

interface CompileUnit {
  compDir?: string;
  name?: string;
  stmtList?: number;
}

/**
 * Each compile unit's root DIE, as far as source paths go; a unit it cannot read is left out and
 * counted in `failed`.
 */
function compileUnits(secs: DebugSections): { units: CompileUnit[]; failed: number } {
  const out: CompileUnit[] = [];
  let failed = 0;
  const info = secs.info;
  const abbrev = secs.abbrev;
  if (!info || !abbrev) {
    return { units: out, failed };
  }
  let off = 0;
  while (off < info.data.length) {
    const c = new Cursor(info, off);
    // Known once the unit length is read, so a unit this cannot read is skipped, not the rest.
    let next = Number.NaN;
    try {
      const { length, offsetSize } = unitLength(c);
      next = c.pos + length;
      if (length === 0) {
        // Past the length field already, so only this empty unit is skipped.
        off = next;
        continue;
      }
      const version = c.u16();
      let addressSize: number;
      let abbrevOff: number;
      if (version >= 5) {
        const unitType = c.u8();
        addressSize = c.u8();
        abbrevOff = c.offset(offsetSize);
        // DW_UT_compile and DW_UT_partial have nothing more; skeleton and split carry a dwo_id.
        if (unitType === 4 || unitType === 5) {
          c.skip(8);
        } else if (unitType !== 1 && unitType !== 3) {
          off = next;
          continue;
        }
      } else if (version >= 2) {
        abbrevOff = c.offset(offsetSize);
        addressSize = c.u8();
      } else {
        off = next;
        continue;
      }
      const ab = abbrevFor(abbrev, abbrevOff, c.uleb());
      const unit: UnitShape = { version, offsetSize, addressSize };
      if (
        ab &&
        (ab.tag === DW_TAG_compile_unit ||
          ab.tag === DW_TAG_partial_unit ||
          ab.tag === DW_TAG_skeleton_unit)
      ) {
        const cu: CompileUnit = {};
        for (const a of ab.attrs) {
          const v = readForm(c, a.form, unit, secs);
          if (a.name === DW_AT_comp_dir && v && "str" in v) {
            cu.compDir = v.str;
          } else if (a.name === DW_AT_name && v && "str" in v) {
            cu.name = v.str;
          } else if (a.name === DW_AT_stmt_list && v && "num" in v) {
            cu.stmtList = v.num;
          }
        }
        out.push(cu);
      }
    } catch (e) {
      if (!(e instanceof Malformed)) {
        throw e;
      }
      failed++;
      // A unit length that did not even parse leaves `next` NaN: no way to the next unit.
    }
    if (!Number.isFinite(next) || next <= off) {
      break;
    }
    off = next;
  }
  return { units: out, failed };
}

interface LineHeader {
  version: number;
  /** For v5 index 0 is the comp_dir; for v2-4 index i holds include_directories[i] (0 unused). */
  dirs: string[];
  files: Array<{ name: string; dir: number }>;
}

/** v5's self-describing entry lists: each entry is a sequence of (content type, form). */
function lineEntries(
  c: Cursor,
  u: UnitShape,
  secs: DebugSections
): Array<{ path?: string; dir?: number }> {
  const fmt: Array<[number, number]> = [];
  const nfmt = c.u8();
  for (let i = 0; i < nfmt; i++) {
    fmt.push([c.uleb(), c.uleb()]);
  }
  const out: Array<{ path?: string; dir?: number }> = [];
  const count = c.uleb();
  // Every entry must consume input, so the count is bounded by the bytes left: a zero-width
  // entry format (none at all, or only flag_present / implicit_const forms) with a huge count
  // would otherwise allocate without end.
  if (count > c.buf.length - c.pos) {
    throw new Malformed();
  }
  for (let i = 0; i < count; i++) {
    const e: { path?: string; dir?: number } = {};
    const start = c.pos;
    for (const [type, form] of fmt) {
      const v = readForm(c, form, u, secs);
      if (type === DW_LNCT_path && v && "str" in v) {
        e.path = v.str;
      } else if (type === DW_LNCT_directory_index && v && "num" in v) {
        e.dir = v.num;
      }
    }
    if (c.pos === start) {
      throw new Malformed();
    }
    out.push(e);
  }
  return out;
}

function lineHeader(secs: DebugSections, off: number): LineHeader {
  const line = secs.line;
  if (!line) {
    throw new Malformed();
  }
  const c = new Cursor(line, off);
  const { offsetSize } = unitLength(c);
  const version = c.u16();
  if (version < 2 || version > 5) {
    throw new Malformed();
  }
  let addressSize = 0;
  if (version >= 5) {
    addressSize = c.u8();
    c.u8();
  }
  c.skip(offsetSize);
  c.u8();
  if (version >= 4) {
    c.u8();
  }
  c.skip(3);
  const opcodeBase = c.u8();
  c.skip(Math.max(0, opcodeBase - 1));
  if (version >= 5) {
    const u: UnitShape = { version, offsetSize, addressSize };
    const dirs = lineEntries(c, u, secs).map((d) => d.path ?? "");
    const files = lineEntries(c, u, secs)
      .filter((f) => f.path !== undefined)
      .map((f) => ({ name: f.path as string, dir: f.dir ?? 0 }));
    return { version, dirs, files };
  }
  const dirs = [""];
  for (let d = c.cstring(); d !== ""; d = c.cstring()) {
    dirs.push(d);
  }
  const files: LineHeader["files"] = [];
  for (let name = c.cstring(); name !== ""; name = c.cstring()) {
    const dir = c.uleb();
    c.uleb();
    c.uleb();
    files.push({ name, dir });
  }
  return { version, dirs, files };
}

/** Whether a path is spelled for Windows: a drive letter or a UNC prefix. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
}

function flavourOf(...parts: string[]): typeof path.posix {
  return parts.some(isWindowsPath) ? path.win32 : path.posix;
}

function isAbsoluteAny(p: string): boolean {
  return path.posix.isAbsolute(p) || isWindowsPath(p);
}

function filesOf(cu: CompileUnit, hdr: LineHeader): DebugFile[] {
  const out: DebugFile[] = [];
  // "" when nothing names one: joining onto it leaves a relative path, which is then skipped.
  const compDir = cu.compDir ?? (hdr.version >= 5 ? hdr.dirs[0] : undefined) ?? "";
  for (const f of hdr.files) {
    const rawDir = f.dir === 0 && hdr.version < 5 ? undefined : hdr.dirs[f.dir];
    // The `.asm` writer's spelling: the directory joined with "/" when the entry names one.
    // A v5 table's dir 0 is the comp_dir itself, which it prints bare as well.
    const spelled = rawDir && !(hdr.version >= 5 && f.dir === 0) ? `${rawDir}/${f.name}` : f.name;
    const p = flavourOf(compDir, rawDir ?? "", f.name);
    let full: string;
    if (isAbsoluteAny(f.name)) {
      full = f.name;
    } else {
      const dir = rawDir && isAbsoluteAny(rawDir) ? rawDir : p.join(compDir, rawDir ?? "");
      full = p.join(dir, f.name);
    }
    if (!isAbsoluteAny(full)) {
      // No comp_dir to anchor a relative name: nothing here names one file on any disk.
      continue;
    }
    out.push({ spelled, path: p.normalize(full) });
  }
  return out;
}

/**
 * The source files a kernel binary's DWARF names. Undefined for anything that is not an ELF
 * this reads; `files` is empty for an ELF without line tables, the "no debug info" case.
 */
export function readDebugInfo(buf: Buffer): KernelDebugInfo | undefined {
  let secs: DebugSections | undefined;
  try {
    secs = debugSections(buf);
  } catch (e) {
    if (e instanceof Malformed || e instanceof RangeError || (e as { code?: string }).code?.startsWith("Z_")) {
      return undefined;
    }
    throw e;
  }
  if (!secs) {
    return undefined;
  }
  const files: DebugFile[] = [];
  const seen = new Set<string>();
  const add = (f: DebugFile): void => {
    const key = `${f.spelled}\0${f.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      files.push(f);
    }
  };
  const tables = new Set<number>();
  let incomplete = secs.skipped === true;
  let cus: CompileUnit[];
  try {
    const read = compileUnits(secs);
    cus = read.units;
    incomplete ||= read.failed > 0;
  } catch (e) {
    if (!(e instanceof Malformed)) {
      throw e;
    }
    cus = [];
    incomplete = true;
  }
  for (const cu of cus) {
    if (cu.stmtList === undefined || tables.has(cu.stmtList)) {
      continue;
    }
    tables.add(cu.stmtList);
    try {
      filesOf(cu, lineHeader(secs, cu.stmtList)).forEach(add);
    } catch (e) {
      if (!(e instanceof Malformed)) {
        throw e;
      }
      incomplete = true;
    }
  }
  return { files, incomplete };
}

/** Separator-agnostic form for comparing names spelled on another OS. */
function slashed(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * The full path of the file the `.asm` source table names `recorded`: its own spelling first,
 * then the full path, then the one file whose path ends in it. Undefined when none or several
 * do: two `util.h` in different directories is exactly what this lookup is for, and guessing
 * between them would show the wrong one.
 */
export function debugPathOf(info: KernelDebugInfo, recorded: string): string | undefined {
  const want = slashed(recorded);
  const unique = (hits: DebugFile[]): string | undefined => {
    const paths = new Set(hits.map((f) => f.path));
    return paths.size === 1 ? hits[0].path : undefined;
  };
  const bySpelling = info.files.filter((f) => slashed(f.spelled) === want);
  if (bySpelling.length > 0) {
    return unique(bySpelling);
  }
  const normalized = slashed(flavourOf(recorded).normalize(recorded));
  const byPath = info.files.filter((f) => slashed(f.path) === normalized);
  if (byPath.length > 0) {
    return byPath[0].path;
  }
  const tail = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return unique(info.files.filter((f) => slashed(f.path).endsWith(tail)));
}

/** The kernel binary vtune-lite writes beside a kernel's `.asm`. */
export function binPathOf(asmPath: string): string {
  return asmPath.replace(/\.asm$/i, "") + ".bin";
}

export type KernelDebugLoad =
  /** No `.bin`: a vtune-lite from before it wrote one, so no warning, just no lookup. */
  | { state: "missing" }
  /** An ELF read whole, with no line tables: built without `-g`. */
  | { state: "none"; binPath: string; mtimeMs: number }
  /**
   * A `.bin` this cannot read: a read error, too large, not a little-endian ELF, or debug
   * information it could not parse. Nothing is known about `-g`, so the reader is not told to
   * rebuild; `reason` is for the log.
   */
  | { state: "unreadable"; binPath: string; mtimeMs: number; reason: string }
  | { state: "ok"; binPath: string; mtimeMs: number; info: KernelDebugInfo };

/** Parsed binaries kept; one capture's kernels are a handful of modules, hard-linked many times. */
const CACHE_LIMIT = 16;

/** What a parse of one file identity came to: its debug info, or why there is none to use. */
type Parsed = { info: KernelDebugInfo } | { none: true } | { unreadable: string };

/** Parse results by file identity, least recently used first. */
const cache = new Map<string, Parsed>();

/**
 * {@link readDebugInfo} of the `.bin` beside `asmPath`. The per-kernel `.bin` files of one module
 * are hard links of a single file, so a parse is cached by device, inode, mtime and size and
 * shared by every name it has: the stall report asks once per link click and the assembly view
 * once per source pane. A file system with no inode numbers (0) keys by path instead. A read
 * that failed is not cached: on a network mount it may be a one-off, and the key would keep it
 * until the file changed.
 */
export async function loadKernelDebugInfo(asmPath: string): Promise<KernelDebugLoad> {
  const binPath = binPathOf(asmPath);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(binPath);
  } catch {
    return { state: "missing" };
  }
  if (!st.isFile()) {
    return { state: "missing" };
  }
  const key = `${st.ino ? `${st.dev}:${st.ino}` : binPath}:${st.mtimeMs}:${st.size}`;
  let parsed = cache.get(key);
  if (parsed) {
    cache.delete(key);
  } else if (st.size > MAX_BIN_BYTES) {
    parsed = { unreadable: `${st.size} bytes, over the ${MAX_BIN_BYTES} read` };
  } else {
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(binPath);
    } catch (err) {
      return { state: "unreadable", binPath, mtimeMs: st.mtimeMs, reason: String(err) };
    }
    parsed = parseBin(buf);
  }
  cache.set(key, parsed);
  while (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value as string);
  }
  if ("info" in parsed) {
    return { state: "ok", binPath, mtimeMs: st.mtimeMs, info: parsed.info };
  }
  return "none" in parsed
    ? { state: "none", binPath, mtimeMs: st.mtimeMs }
    : { state: "unreadable", binPath, mtimeMs: st.mtimeMs, reason: parsed.unreadable };
}

function parseBin(buf: Buffer): Parsed {
  let read: KernelDebugInfo | undefined;
  try {
    read = readDebugInfo(buf);
  } catch (err) {
    return { unreadable: String(err) };
  }
  if (!read) {
    return { unreadable: "not a little-endian ELF, or its section headers do not parse" };
  }
  if (read.files.length > 0) {
    return { info: read };
  }
  return read.incomplete ? { unreadable: "its debug information does not parse" } : { none: true };
}
