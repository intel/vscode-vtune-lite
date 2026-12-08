/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * A browser-style back and forward history, used by the assembly view's Back and Forward
 * buttons to step between the kernels a reader opened, the shared-function links above all.
 * Kept free of `vscode` so the stepping rules are unit tested; the panel decides what
 * an entry is and how to show one.
 */

/** Entries kept; the oldest go first. A reading session never needs more, a leak would. */
export const MAX_NAV_ENTRIES = 50;

export class NavHistory<T> {
  private entries: T[] = [];
  private index = -1;

  /** `same` says when a new entry would only repeat the current one, which is then not added. */
  constructor(private readonly same: (a: T, b: T) => boolean, private readonly max = MAX_NAV_ENTRIES) {}

  /** The entry shown now, if any. */
  get current(): T | undefined {
    return this.index >= 0 ? this.entries[this.index] : undefined;
  }

  get canBack(): boolean {
    return this.index > 0;
  }

  get canForward(): boolean {
    return this.index < this.entries.length - 1;
  }

  /** Record a newly shown entry: what was ahead of the current one is dropped, as in a browser. */
  push(entry: T): void {
    const current = this.current;
    if (current !== undefined && this.same(current, entry)) {
      this.entries[this.index] = entry;
      return;
    }
    this.entries.splice(this.index + 1);
    this.entries.push(entry);
    if (this.entries.length > this.max) {
      this.entries.splice(0, this.entries.length - this.max);
    }
    this.index = this.entries.length - 1;
  }

  /** Replace the current entry, as when the reader moved within it before leaving it. */
  replaceCurrent(entry: T): void {
    if (this.index >= 0) {
      this.entries[this.index] = entry;
    }
  }

  /** Step back; the entry to show, or undefined at the start. */
  back(): T | undefined {
    if (!this.canBack) {
      return undefined;
    }
    this.index--;
    return this.entries[this.index];
  }

  /** Step forward; the entry to show, or undefined at the end. */
  forward(): T | undefined {
    if (!this.canForward) {
      return undefined;
    }
    this.index++;
    return this.entries[this.index];
  }
}
