/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The model the assembly view renders: one kernel's listing, read from its `.asm` alone,
 * with each instruction split into register tokens and its source location parsed. The
 * extension host builds it and posts it to the page as JSON; the page only draws. Keeping
 * the model this plain is what lets the same page run under the standalone viewer later,
 * where a browser-side parser builds the identical shape.
 *
 * No `vscode` dependency, so `test/asmListing.test.ts` runs it under plain Node.
 */

import { AsmToken, tokenizeInstruction } from "./genAsm";
import { KernelAsm, KernelRef, SharedIndexEntry, buildListing, isSharedHost } from "./kernelAsm";
import { libraryOf } from "./sourceLibrary";
import { SourceRef, bareKernelName, parseSourceRef } from "./stallCsv";

/**
 * Rows the page is asked to draw at most. The stall report's figure (`MAX_ROWS`), kept as
 * its own constant because that one lives in a `vscode`-bound module. The assembly view has
 * fewer elements per row, so the same cap is comfortable; there is no virtualisation.
 */
export const MAX_ASM_ROWS = 5000;

/** One instruction as the page draws it. */
export interface AsmListingRow {
  /** IGA's instruction id. */
  id: number;
  /** `0x%08x`, the CSV's spelling, which is also how producers are referenced. */
  offset: string;
  /** The instruction text split into plain and register pieces; joined, it is the text. */
  tokens: AsmToken[];
  /** Source location, when the kernel was built with line tables. */
  source?: SourceRef;
  /** Basic-block label that opens at this row, e.g. `L368`. */
  label?: string;
  /** Offsets of the instructions this one reads from, from IGA's Defs. */
  dependsOn: string[];
}

export interface AsmListing {
  /** Demangled kernel name, bare of the trace's decorations. */
  kernel: string;
  device: number;
  pid: number;
  kernelId: number;
  /** Whether any row carries a source location. */
  hasSource: boolean;
  /** True when rows were dropped to stay within the cap. */
  truncated: boolean;
  /** Total instructions in the file, before any cap. */
  instructionCount: number;
  /** Source files named, in order of first appearance. */
  files: string[];
  /**
   * The library each of {@link files} belongs to, for those that are not the application's
   * own (`sourceLibrary.libraryOf`): a name such as "SYCL", or "library code". The page tags
   * the rows compiled from such a file.
   */
  libraries: Record<string, string>;
  /** The file the source pane opens on ({@link initialSourceFile}); absent without sources. */
  initialFile?: string;
  rows: AsmListingRow[];
  /**
   * True for the pseudo-kernel holding the module's shared functions
   * (`kernelAsm.SHARED_HOST_KERNEL`): the page titles it as such rather than as a kernel.
   */
  sharedHost: boolean;
  /**
   * The shared functions this kernel calls, drawn after its own rows. Their rows carry the
   * pseudo-kernel's offsets, which overlap the kernel's own, so the page keys rows per section.
   */
  shared?: AsmSharedCalls;
  /** In the pseudo-kernel's view: where each function starts, and the kernels calling it. */
  sharedIndex?: SharedIndexEntry[];
}

/** The shared functions a kernel calls, and the pseudo-kernel they live in. */
export interface AsmSharedCalls {
  /** The pseudo-kernel, by name and id in this kernel's process (same device and pid). */
  host: KernelRef;
  functions: AsmSharedFunction[];
  /** Shared instructions in the file, before any cap. */
  instructionCount: number;
}

/** One called function: its range in the pseudo-kernel and its instructions. */
export interface AsmSharedFunction {
  name: string;
  start: number;
  end: number;
  /** `id` is -1 and `dependsOn` empty: the caller's `.asm` carries neither for these. */
  rows: AsmListingRow[];
}

/** Build the view's model from a parsed `.asm`, keeping at most `limit` rows. */
export function buildAsmListing(asm: KernelAsm, limit = MAX_ASM_ROWS): AsmListing {
  const listing = buildListing([], asm);
  const files: string[] = [];
  const libraries: Record<string, string> = {};
  let hasSource = false;
  /** Parse a row's source and record its file. */
  const sourceOf = (text: string | undefined): SourceRef | undefined => {
    const source = parseSourceRef(text ?? "NA");
    if (source) {
      hasSource = true;
      if (!files.includes(source.file)) {
        files.push(source.file);
        const library = libraryOf(source.file);
        if (library) {
          libraries[source.file] = library;
        }
      }
    }
    return source;
  };
  const rows: AsmListingRow[] = [];
  for (const { row, label } of listing.rows.slice(0, limit)) {
    rows.push({
      id: idOf(asm, row.offset),
      offset: row.offset,
      tokens: tokenizeInstruction(row.instruction),
      source: sourceOf(row.source),
      label,
      dependsOn: row.dependsOn.map((d) => d.offset)
    });
  }
  let truncated = listing.rows.length > limit;

  let shared: AsmSharedCalls | undefined;
  if (asm.sharedHost && asm.calls) {
    // The call list is what the kernel calls; a section is matched to it by name and range, so
    // a call whose section is missing still shows as called, with no rows.
    let room = Math.max(0, limit - rows.length);
    let instructionCount = 0;
    const functions = asm.calls.map((call): AsmSharedFunction => {
      const section = asm.sharedFunctions?.find(
        (f) => f.name === call.name && f.start === call.start && f.end === call.end
      );
      const instructions = section?.instructions ?? [];
      instructionCount += instructions.length;
      const kept = instructions.slice(0, room);
      room -= kept.length;
      if (kept.length < instructions.length) {
        truncated = true;
      }
      return {
        name: call.name,
        start: call.start,
        end: call.end,
        rows: kept.map((i) => ({
          id: -1,
          offset: i.offset,
          tokens: tokenizeInstruction(i.text),
          source: sourceOf(i.source),
          dependsOn: []
        }))
      };
    });
    shared = { host: asm.sharedHost, functions, instructionCount };
  }

  const model: AsmListing = {
    kernel: bareKernelName(asm.kernel),
    device: asm.device ?? 0,
    pid: asm.pid ?? 0,
    kernelId: asm.kernelId ?? 0,
    hasSource,
    truncated,
    instructionCount: listing.rows.length,
    files,
    libraries,
    initialFile: initialSourceFile(files, libraries),
    rows,
    sharedHost: isSharedHost(asm.kernel)
  };
  if (shared) {
    model.shared = shared;
  }
  if (asm.sharedIndex) {
    model.sharedIndex = asm.sharedIndex;
  }
  return model;
}

/**
 * The file the source pane shows first: the first one that is the application's own, else
 * the first named. A kernel whose opening instructions are attributed to a library's header
 * would otherwise open on that header, which is not what the reader came for and, being
 * outside the workspace, is often a "Choose source file…" notice rather than any text.
 */
export function initialSourceFile(files: readonly string[], libraries: Record<string, string>): string | undefined {
  return files.find((file) => libraries[file] === undefined) ?? files[0];
}

/**
 * Whether `kernelId` is one the listing links to: the pseudo-kernel its shared functions live
 * in, or a caller its index names. Anything else the page posts is ignored, not opened.
 */
export function isLinkedKernel(listing: AsmListing, kernelId: unknown): kernelId is number {
  if (typeof kernelId !== "number") {
    return false;
  }
  return (
    listing.shared?.host.kernelId === kernelId ||
    (listing.sharedIndex ?? []).some((f) => f.callers.some((c) => c.kernelId === kernelId))
  );
}

/**
 * `fn` when it names a shared function of the listing (one it calls, or one its index lists),
 * else undefined. A link names the function to show in the kernel it opens, and the page could
 * post any string, so only a name both listings know is passed on.
 */
export function linkedFunction(listing: AsmListing, fn: unknown): string | undefined {
  if (typeof fn !== "string") {
    return undefined;
  }
  const known =
    (listing.shared?.functions ?? []).some((f) => f.name === fn) ||
    (listing.sharedIndex ?? []).some((f) => f.name === fn);
  return known ? fn : undefined;
}

/**
 * What a tab showed when the reader left it for another: the selected row (`section|offset`),
 * the file in the source pane and both panes' scroll positions. Back and Forward put it back,
 * so a step returns to the view as it was, not to a function's first instruction.
 */
export interface AsmViewState {
  row?: string;
  file?: string;
  listingTop: number;
  sourceTop: number;
}

/**
 * `state` as an {@link AsmViewState} of `listing`, or undefined when it is not one. The page
 * posts it, so the row must be a key's shape, the file one the listing names and the scroll
 * positions finite; a field that fails is dropped, and both positions default to the top.
 */
export function viewStateOf(listing: AsmListing, state: unknown): AsmViewState | undefined {
  if (typeof state !== "object" || state === null) {
    return undefined;
  }
  const s = state as Record<string, unknown>;
  const top = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const view: AsmViewState = { listingTop: top(s.listingTop), sourceTop: top(s.sourceTop) };
  if (typeof s.row === "string" && /^(s\d+)?\|0x[0-9a-fA-F]+$/.test(s.row)) {
    view.row = s.row;
  }
  if (typeof s.file === "string" && listing.files.includes(s.file)) {
    view.file = s.file;
  }
  return view;
}

/** The IGA id behind a listing row, found by its offset (the merge keeps file order). */
function idOf(asm: KernelAsm, offset: string): number {
  return asm.instructions.find((i) => i.offset === offset)?.id ?? -1;
}
