/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * The assembly view (src/asmViewPanel.ts): one kernel's instruction listing beside the source
 * it was compiled from, after Compiler Explorer's layout. Rows and source lines that belong
 * to the same source line share a colour band; selecting a row lights the rows it reads from
 * (IGA's Defs) and scrolls the pane to its line; selecting a source line lights the rows it
 * compiled to; hovering a register lights every use of it.
 *
 * The host posts `{ type: "listing", listing }` once, then `{ type: "source", file, path,
 * lines, stale, outside }` or `{ type: "sourceUnavailable", file, reason, path }` for each file this asks
 * for with `readSource`, and `{ type: "noDebugInfo", bin, unreadable? }` when the kernel's
 * binary carries no debug information, or none this can read. This posts `openSource` (jump to
 * the editor), `chooseSourceFile` (the shown file is outside the workspace, so the user may pick
 * another copy, from where the lookup led), `confirmSource` ("Show anyway" for a file outside the
 * workspace that is not named like source), `chooseSourceFolder`, `openAsmFile`, `openKernelAsm`
 * (another kernel's view, by kernel id) and `ready`.
 * `openKernelAsm` and `navigate` carry the tab's view state, which the host posts back as
 * `restore` when Back or Forward returns to it.
 *
 * A kernel that calls shared (non-inlined) functions gets each one's instructions after its
 * own, under a heading. Those rows carry the shared pseudo-kernel's offsets, which overlap the
 * kernel's, so every row is keyed by its section as well as its offset. The pseudo-kernel's own
 * view gets a heading where each function starts, naming the kernels that call it. Everything the host sends is drawn through `textContent`, so a
 * kernel name or an instruction is never interpreted as markup. No styles are set from here:
 * the stylesheet carries the bands as classes.
 */
(function () {
  "use strict";
  const vscode = acquireVsCodeApi();

  const $ = (id) => document.getElementById(id);
  const kernelEl = $("kernel");
  const badgesEl = $("badges");
  const noteEl = $("note");
  const messageEl = $("message");
  const filePick = $("file-pick");
  const filesEl = $("files");
  const toggleSource = $("toggle-source");
  const sourcePane = $("source");
  const listingPane = $("listing");
  const sourceTitle = $("source-title");
  const sourceStatus = $("source-status");
  const sourceAction = $("source-action");
  const sourceOutside = $("source-outside");
  const sourceLines = $("source-lines");
  const rowsEl = $("rows");
  const sharedNav = $("shared-nav");
  const navBack = $("nav-back");
  const navForward = $("nav-forward");

  /** Distinct hues the stylesheet knows (`.band-0` to `.band-11`). */
  const BANDS = 12;

  let listing = null;
  /** `file:line` -> band index, in order of first appearance. */
  const bands = new Map();
  /** `section|offset` -> row element; the kernel's own rows are section "". */
  const rowByKey = new Map();
  /** `section|offset` -> the row's model. */
  const modelByKey = new Map();
  /** Shared function name -> its heading row, for the navigation links. */
  const headingByName = new Map();
  /** `file:line` -> row elements. */
  const rowsBySource = new Map();
  /** The file in the pane, and the lines received per file (so switching back is free). */
  let currentFile = null;
  const sourceCache = new Map();
  let selected = null;
  let lit = [];
  let sourceHidden = false;

  function clear(el) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function el(name, className, text) {
    const node = document.createElement(name);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function sourceKey(ref) {
    return ref ? `${ref.file}:${ref.line}` : null;
  }

  function sourceLabel(ref) {
    return ref.column ? `${ref.file}:${ref.line}:${ref.column}` : `${ref.file}:${ref.line}`;
  }

  function bandOf(key) {
    if (!bands.has(key)) {
      bands.set(key, bands.size % BANDS);
    }
    return bands.get(key);
  }

  /** Identifier characters only, so a register name cannot escape the class selector. */
  function regClass(reg) {
    return "reg-" + String(reg).replace(/[^A-Za-z0-9_-]/g, "");
  }

  function showMessage(text) {
    messageEl.textContent = text;
    messageEl.classList.toggle("hidden", !text);
  }

  // ----- the listing -----

  function hex(n) {
    return `0x${n.toString(16)}`;
  }

  function rangeText(f) {
    return `[${hex(f.start)}-${hex(f.end)})`;
  }

  /**
   * A link to another kernel's assembly view; the host checks the id against the listing. `fn`,
   * the shared function the link is under, is where that view opens: its code in the pseudo-kernel,
   * or its section in a caller.
   */
  function kernelLink(name, kernelId, fn) {
    const link = el("a", "kernlink", name);
    link.href = "#";
    link.title = fn
      ? `Show ${fn} in the assembly of ${name} (kernel id ${kernelId})`
      : `Open the assembly of ${name} (kernel id ${kernelId})`;
    link.dataset.kernelId = String(kernelId);
    if (fn) {
      link.dataset.fn = fn;
    }
    return link;
  }

  /** A link that scrolls to a shared function's heading in this listing. */
  function functionLink(name) {
    const link = el("a", "fnlink", name);
    link.href = "#";
    link.title = "Go to its instructions";
    link.dataset.fn = name;
    return link;
  }

  /** A full-width row heading a shared function's instructions. */
  function headingRow(name, parts) {
    const tr = el("tr", "fnhead");
    const cell = el("td");
    cell.colSpan = 3;
    for (const part of parts) {
      cell.appendChild(typeof part === "string" ? document.createTextNode(part) : part);
    }
    tr.appendChild(cell);
    headingByName.set(name, tr);
    rowsEl.appendChild(tr);
  }

  /** The header line listing the shared functions: called ones, or the pseudo-kernel's own. */
  function showSharedNav(model) {
    clear(sharedNav);
    const parts = [];
    if (model.shared) {
      parts.push("Calls shared functions ");
      model.shared.functions.forEach((f, i) => {
        parts.push(i > 0 ? ", " : "", functionLink(f.name));
      });
      parts.push(" in ", kernelLink("Shared functions", model.shared.host.kernelId), ".");
    } else if (model.sharedIndex && model.sharedIndex.length > 0) {
      parts.push("Functions IGC did not inline, shared by the kernels that call them: ");
      model.sharedIndex.forEach((f, i) => {
        parts.push(i > 0 ? ", " : "", functionLink(f.name));
      });
      parts.push(". Their samples are reported here, not under the calling kernels.");
    }
    for (const part of parts) {
      sharedNav.appendChild(typeof part === "string" ? document.createTextNode(part) : part);
    }
    sharedNav.classList.toggle("hidden", parts.length === 0);
  }

  function showListing(model) {
    listing = model;
    bands.clear();
    rowByKey.clear();
    modelByKey.clear();
    headingByName.clear();
    rowsBySource.clear();
    selected = null;
    lit = [];
    // The pseudo-kernel's name is IGC's, not the reader's: it is titled by what it holds.
    kernelEl.textContent = model.sharedHost ? "Shared functions" : model.kernel;
    kernelEl.title = model.kernel;
    clear(badgesEl);
    const sharedCount = model.shared ? model.shared.instructionCount : 0;
    const shownCount = model.rows.length + (model.shared ? model.shared.functions.reduce((n, f) => n + f.rows.length, 0) : 0);
    for (const text of [
      `device ${model.device}`,
      `pid ${model.pid}`,
      `kernel id ${model.kernelId}`,
      `${model.instructionCount.toLocaleString("en-US")} instructions`,
      ...(sharedCount > 0 ? [`+${sharedCount.toLocaleString("en-US")} shared`] : [])
    ]) {
      badgesEl.appendChild(el("span", "badge", text));
    }
    noteEl.textContent = model.truncated
      ? `Showing the first ${shownCount.toLocaleString("en-US")} instructions; the listing has ${(model.instructionCount + sharedCount).toLocaleString("en-US")}.`
      : "";
    noteEl.classList.toggle("hidden", !model.truncated);
    showSharedNav(model);

    clear(rowsEl);
    // The pseudo-kernel's index, in offset order: each function's heading goes before its first row.
    const index = (model.sharedIndex || []).slice().sort((a, b) => a.start - b.start);
    const indexHeading = (f, suffix) => {
      const parts = [`${f.name} ${rangeText(f)}, called by `];
      if (f.callers.length === 0) {
        parts.push("no sampled kernel");
      }
      f.callers.forEach((c, i) => {
        parts.push(i > 0 ? ", " : "", kernelLink(c.kernel, c.kernelId, f.name));
      });
      headingRow(f.name, suffix ? [...parts, suffix] : parts);
    };
    let nextFn = 0;
    for (const row of model.rows) {
      const at = parseInt(row.offset, 16);
      while (nextFn < index.length && index[nextFn].start <= at) {
        indexHeading(index[nextFn++]);
      }
      appendRow(model, "", row);
    }
    // A big module's pseudo-kernel can go past the row cap. Its later functions still get a
    // heading, so a link to one lands somewhere that says why its code is not shown.
    while (nextFn < index.length) {
      indexHeading(index[nextFn++], model.truncated ? " (past the listing cap: use Open .asm to see its instructions)" : "");
    }
    if (model.shared) {
      model.shared.functions.forEach((f, i) => {
        headingRow(f.name, [
          `Shared function ${f.name} ${rangeText(f)}, offsets in `,
          kernelLink("Shared functions", model.shared.host.kernelId, f.name),
          f.rows.length === 0
            ? model.truncated ? " (past the listing cap: use Open .asm to see its instructions)" : " (instructions not shown)"
            : ""
        ]);
        for (const row of f.rows) {
          appendRow(model, `s${i}`, row);
        }
      });
    }

    // The source pane: the application's first file (the host's `initialFile`), or nothing to show.
    clear(filesEl);
    for (const file of model.files) {
      const option = el("option", undefined, file);
      option.value = file;
      filesEl.appendChild(option);
    }
    filePick.classList.toggle("hidden", model.files.length < 2);
    toggleSource.classList.toggle("hidden", !model.hasSource);
    sourceCache.clear();
    currentFile = null;
    if (model.hasSource) {
      document.body.classList.toggle("no-source", sourceHidden);
      selectFile(model.initialFile || model.files[0]);
    } else {
      document.body.classList.add("no-source");
    }
  }

  /** One instruction row; `section` is "" for the kernel's own and `s<i>` for a shared function. */
  function appendRow(model, section, row) {
    if (row.label) {
      const labelRow = el("tr", "blocklabel");
      const cell = el("td", undefined, `${row.label}:`);
      cell.colSpan = 3;
      labelRow.appendChild(cell);
      rowsEl.appendChild(labelRow);
    }
    const tr = el("tr", "row");
    tr.dataset.offset = row.offset;
    tr.tabIndex = 0;
    const srcKey = sourceKey(row.source);
    if (srcKey) {
      tr.classList.add("band", `band-${bandOf(srcKey)}`);
      tr.dataset.source = srcKey;
      if (!rowsBySource.has(srcKey)) {
        rowsBySource.set(srcKey, []);
      }
      rowsBySource.get(srcKey).push(tr);
    }
    tr.appendChild(el("td", "offset", row.offset));
    const instr = el("td", "instr");
    for (const token of row.tokens) {
      if (token.reg) {
        instr.appendChild(el("span", `reg ${regClass(token.reg)}`, token.text));
      } else {
        instr.appendChild(document.createTextNode(token.text));
      }
    }
    tr.appendChild(instr);
    const src = el("td", "src");
    if (row.source) {
      const link = el("a", "srclink", sourceLabel(row.source));
      link.href = "#";
      link.title = "Open in the editor";
      link.dataset.file = row.source.file;
      link.dataset.line = String(row.source.line);
      if (row.source.column) {
        link.dataset.column = String(row.source.column);
      }
      src.appendChild(link);
      // Not the application's own line: say whose, or a kernel's exit reads as the reader's
      // closing brace. The row keeps its band and its link.
      const library = (model.libraries || {})[row.source.file];
      if (library) {
        const tag = el("span", "lib-tag", library);
        tag.title =
          library === "library code"
            ? "Compiled from a library or system header, not from the application's own sources"
            : `Compiled from ${library}'s sources, not from the application's own`;
        src.appendChild(tag);
      }
    }
    tr.appendChild(src);
    const key = `${section}|${row.offset}`;
    tr.dataset.key = key;
    if (section) {
      tr.classList.add("shared");
    }
    rowByKey.set(key, tr);
    modelByKey.set(key, row);
    rowsEl.appendChild(tr);
  }

  // ----- the source pane -----

  function selectFile(file) {
    currentFile = file;
    filesEl.value = file;
    sourceTitle.textContent = file;
    const cached = sourceCache.get(file);
    if (cached) {
      showSource(cached);
    } else {
      setSourceStatus("Looking for the file…", null);
      clear(sourceLines);
      vscode.postMessage({ type: "readSource", file });
    }
  }

  function setSourceStatus(text, action) {
    sourceStatus.textContent = text;
    if (action) {
      sourceAction.textContent = action.label;
      sourceAction.dataset.action = action.type;
      sourceAction.classList.remove("hidden");
    } else {
      sourceAction.classList.add("hidden");
      delete sourceAction.dataset.action;
    }
  }

  function showSource(source) {
    clear(sourceLines);
    sourceOutside.classList.toggle("hidden", !(source.kind === "text" && source.outside));
    if (source.kind !== "text") {
      const path = source.path ? ` (${source.path})` : "";
      switch (source.reason) {
        case "not-found":
          setSourceStatus("Not found beside the application, under the source folder or in the workspace.", {
            type: "chooseSourceFolder",
            label: "Choose source folder…"
          });
          break;
        case "ambiguous":
          setSourceStatus("Several files of this name are in the workspace. Open a source link to pick one.", null);
          break;
        // The capture named a file outside the workspace that is not source code: the host asks.
        case "untrusted":
          setSourceStatus(`Outside the workspace and not a source file${path}.`, { type: "confirmSource", label: "Show anyway" });
          break;
        case "too-large":
          setSourceStatus(`Too large to show here${path}. A source link opens it in the editor.`, null);
          break;
        default:
          setSourceStatus(`Cannot read the file${path}.`, null);
          break;
      }
      return;
    }
    // A file found on disk is today's: one edited since the capture may not match its rows. One
    // outside the workspace may be another copy than the user means, so they can point at theirs.
    setSourceStatus(
      source.stale ? `${source.path} (changed since the capture: lines may not match)` : source.path,
      source.outside ? { type: "chooseSourceFile", label: "Choose source file…" } : null
    );
    source.lines.forEach((text, i) => {
      const line = i + 1;
      const li = el("li");
      li.dataset.line = String(line);
      const key = `${currentFile}:${line}`;
      if (rowsBySource.has(key)) {
        li.classList.add("band", "has-asm", `band-${bandOf(key)}`);
        li.tabIndex = 0;
        li.title = `${rowsBySource.get(key).length} instruction(s)`;
      }
      li.appendChild(el("span", "ln", String(line)));
      li.appendChild(el("span", "code", text));
      sourceLines.appendChild(li);
    });
    // Scrolled to, not only marked: a row selected in another file is what asked for this text,
    // and it arrived after `selectRow` looked for the line, so nothing has shown it yet.
    if (selected) {
      markSourceLine(selected.dataset.source, true);
    }
  }

  /**
   * The kernel was built without debug information, or its binary cannot be read. A listing with
   * no source table would hide the pane, which says nothing; the pane stays, saying why it is
   * empty and, when that is known, what fixes it.
   */
  function showNoDebugInfo(bin, unreadable) {
    const where = bin ? ` (${bin})` : "";
    const text = unreadable
      ? `Cannot read the debug information in this kernel's binary${where}. The VTune Lite log says why.`
      : `No debug information in this kernel's binary${where}. Rebuild it with -g to see its source.`;
    if (currentFile) {
      showMessage(text);
      return;
    }
    toggleSource.classList.remove("hidden");
    document.body.classList.toggle("no-source", sourceHidden);
    sourceTitle.textContent = "";
    clear(sourceLines);
    sourceOutside.classList.add("hidden");
    setSourceStatus(text, null);
  }

  function markSourceLine(key, scroll) {
    for (const li of sourceLines.querySelectorAll("li.selected")) {
      li.classList.remove("selected");
    }
    if (!key || !key.startsWith(`${currentFile}:`)) {
      return;
    }
    const line = key.slice(currentFile.length + 1);
    const li = sourceLines.querySelector(`li[data-line="${line}"]`);
    if (li) {
      li.classList.add("selected");
      if (scroll) {
        li.scrollIntoView({ block: "center" });
      }
    }
  }

  // ----- selection -----

  function clearHighlight() {
    if (selected) {
      selected.classList.remove("selected");
      selected = null;
    }
    for (const row of lit) {
      row.classList.remove("lit");
    }
    lit = [];
    for (const row of rowsEl.querySelectorAll("tr.row.same-source")) {
      row.classList.remove("same-source");
    }
  }

  /** Select one instruction: it, its producers, and its source line. */
  function selectRow(row, scrollSource) {
    clearHighlight();
    selected = row;
    row.classList.add("selected");
    const model = modelByKey.get(row.dataset.key);
    // Producers are the kernel's own (a shared row has none), so they are looked up there.
    for (const offset of model ? model.dependsOn : []) {
      const producer = rowByKey.get(`|${offset}`);
      if (producer) {
        producer.classList.add("lit");
        lit.push(producer);
      }
    }
    const key = row.dataset.source;
    if (key) {
      const [file] = splitKey(key);
      if (file !== currentFile && listing.files.includes(file)) {
        selectFile(file);
      }
      markSourceLine(key, scrollSource);
    } else {
      markSourceLine(null, false);
    }
  }

  /** Select a source line: every instruction it compiled to. */
  function selectSourceLine(li) {
    clearHighlight();
    const key = `${currentFile}:${li.dataset.line}`;
    const rows = rowsBySource.get(key) || [];
    rows.forEach((row, i) => {
      row.classList.add("same-source");
      if (i === 0) {
        row.scrollIntoView({ block: "center" });
      }
    });
    markSourceLine(key, false);
  }

  function splitKey(key) {
    const at = key.lastIndexOf(":");
    return [key.slice(0, at), key.slice(at + 1)];
  }

  // ----- events -----

  /** The links of the shared-function headings and the header line. */
  function followLink(e) {
    const kern = e.target.closest("a.kernlink");
    if (kern) {
      e.preventDefault();
      const message = { type: "openKernelAsm", kernelId: Number(kern.dataset.kernelId), view: viewState() };
      if (kern.dataset.fn) {
        message.fn = kern.dataset.fn;
      }
      vscode.postMessage(message);
      return true;
    }
    const fn = e.target.closest("a.fnlink");
    if (fn) {
      e.preventDefault();
      showFunction(fn.dataset.fn, false);
      return true;
    }
    return false;
  }
  sharedNav.addEventListener("click", followLink);

  /**
   * What the tab shows, posted as the reader leaves it (a kernel link, Back, Forward) so a step
   * back here can put it back with {@link restoreView}.
   */
  function viewState() {
    return {
      row: selected ? selected.dataset.key : undefined,
      file: currentFile || undefined,
      listingTop: listingPane.scrollTop,
      sourceTop: sourcePane.scrollTop
    };
  }

  /**
   * Put back a {@link viewState}: the row selected then, the file in the pane, and where both
   * panes were scrolled. A row is selected without scrolling, since the positions follow.
   */
  function restoreView(view) {
    const row = typeof view.row === "string" ? rowByKey.get(view.row) : undefined;
    if (row) {
      selectRow(row, false);
    } else {
      clearHighlight();
      markSourceLine(null, false);
    }
    // The reader may have picked another file after selecting the row.
    if (typeof view.file === "string" && view.file !== currentFile && listing && listing.files.includes(view.file)) {
      selectFile(view.file);
    }
    listingPane.scrollTop = Number(view.listingTop) || 0;
    sourcePane.scrollTop = Number(view.sourceTop) || 0;
  }

  /**
   * Scroll to a shared function's heading. With `select`, also select its first instruction, which
   * brings its source line into the pane: what a link from another kernel's listing is for.
   */
  function showFunction(name, select) {
    const heading = headingByName.get(name);
    if (!heading) {
      return;
    }
    heading.scrollIntoView({ block: "start" });
    if (!select) {
      return;
    }
    // The first instruction after the heading; a block label row may come before it.
    for (let next = heading.nextElementSibling; next && !next.classList.contains("fnhead"); next = next.nextElementSibling) {
      if (next.classList.contains("row")) {
        selectRow(next, true);
        return;
      }
    }
  }

  rowsEl.addEventListener("click", (e) => {
    if (followLink(e)) {
      return;
    }
    const link = e.target.closest("a.srclink");
    if (link) {
      e.preventDefault();
      vscode.postMessage({ type: "openSource", ref: refOf(link) });
      return;
    }
    const row = e.target.closest("tr.row");
    if (row) {
      selectRow(row, true);
    }
  });
  rowsEl.addEventListener("keydown", (e) => {
    const row = e.target.closest("tr.row");
    if (!row) {
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      selectRow(row, true);
      const link = e.key === "Enter" ? row.querySelector("a.srclink") : null;
      if (link) {
        vscode.postMessage({ type: "openSource", ref: refOf(link) });
      }
    }
  });
  sourceLines.addEventListener("click", (e) => {
    const li = e.target.closest("li.has-asm");
    if (li) {
      selectSourceLine(li);
    }
  });
  sourceLines.addEventListener("keydown", (e) => {
    const li = e.target.closest("li.has-asm");
    if (li && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      selectSourceLine(li);
    }
  });
  function refOf(link) {
    const ref = { file: link.dataset.file, line: Number(link.dataset.line) };
    if (link.dataset.column) {
      ref.column = Number(link.dataset.column);
    }
    return ref;
  }

  // Register hover: every span of the same register lights, in both lit and plain rows.
  function setRegisterLit(e, on) {
    const span = e.target.closest ? e.target.closest(".reg") : null;
    if (!span) {
      return;
    }
    const className = [...span.classList].find((c) => c.startsWith("reg-"));
    if (className) {
      for (const n of document.getElementsByClassName(className)) {
        n.classList.toggle("reg-lit", on);
      }
    }
  }
  rowsEl.addEventListener("mouseover", (e) => setRegisterLit(e, true));
  rowsEl.addEventListener("mouseout", (e) => setRegisterLit(e, false));

  filesEl.addEventListener("change", () => selectFile(filesEl.value));
  toggleSource.addEventListener("click", () => {
    sourceHidden = !sourceHidden;
    document.body.classList.toggle("no-source", sourceHidden);
    toggleSource.textContent = sourceHidden ? "Show source" : "Hide source";
  });
  sourceAction.addEventListener("click", () => {
    const type = sourceAction.dataset.action;
    if (type && currentFile) {
      setSourceStatus("…", null);
      vscode.postMessage({ type, file: currentFile });
    }
  });
  $("open-asm").addEventListener("click", () => vscode.postMessage({ type: "openAsmFile" }));
  // The history spans every assembly tab, so the host keeps it and says when a step is possible.
  navBack.addEventListener("click", () => vscode.postMessage({ type: "navigate", dir: "back", view: viewState() }));
  navForward.addEventListener("click", () =>
    vscode.postMessage({ type: "navigate", dir: "forward", view: viewState() })
  );

  /**
   * Tell the host a message got past the origin check and was handled: the one proof, short of a
   * screenshot, that host-to-webview delivery works in a real host
   * (test/integration/webviewDelivery.test.ts). Called from the branches that handled a message
   * only, so a type this script does not know is never acked.
   */
  function acknowledge(type) {
    vscode.postMessage({ type: "rendered", of: type });
  }

  window.addEventListener("message", (ev) => {
    // Only the extension host posts here, and VS Code serves it from this document's own origin
    // (the parent frame is not `evt.source`: the content sits one frame deeper). Anything else is
    // not ours to act on.
    if (ev.origin !== window.location.origin) {
      return;
    }
    const msg = ev.data || {};
    if (msg.type === "listing" && msg.listing) {
      showMessage("");
      showListing(msg.listing);
      if (typeof msg.focus === "string") {
        showFunction(msg.focus, true);
      }
      acknowledge(msg.type);
    } else if (msg.type === "source" && msg.file) {
      const source = {
        kind: "text",
        path: msg.path,
        lines: msg.lines || [],
        stale: msg.stale === true,
        outside: msg.outside === true
      };
      sourceCache.set(msg.file, source);
      if (msg.file === currentFile) {
        showSource(source);
      }
      acknowledge(msg.type);
    } else if (msg.type === "sourceUnavailable" && msg.file) {
      sourceCache.delete(msg.file);
      if (msg.file === currentFile) {
        showSource({ kind: "unavailable", reason: msg.reason, path: msg.path });
      }
      acknowledge(msg.type);
    } else if (msg.type === "noDebugInfo") {
      showNoDebugInfo(typeof msg.bin === "string" ? msg.bin : "", msg.unreadable === true);
      acknowledge(msg.type);
    } else if (msg.type === "focus" && typeof msg.fn === "string") {
      showFunction(msg.fn, true);
      acknowledge(msg.type);
    } else if (msg.type === "restore" && msg.view) {
      restoreView(msg.view);
      acknowledge(msg.type);
    } else if (msg.type === "nav") {
      navBack.disabled = msg.back !== true;
      navForward.disabled = msg.forward !== true;
      acknowledge(msg.type);
    } else if (msg.type === "message") {
      showMessage(msg.text || "");
      acknowledge(msg.type);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
