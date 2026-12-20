/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Controls for the perf metrics drilldown (src/perfDrilldownPanel.ts): the instance and
 * compare search boxes and the unit-sorted counter multi-select. The
 * charts, one per unit group with its own legend, are `chart.js` (`PerfChart.render`).
 *
 * The extension posts `{ type: "model", model, csvPath, asm }` for every selection of
 * instances and `{ type: "message", text }` when it cannot; this script posts `select`,
 * `search`, `openCsv` and `openAsm` back. A `search` is answered by `suggestions`, and a pick
 * the CSV cannot chart (a typed id it lacks) by `refused`, which leaves the chart as it was.
 * `pinned` comes with the model for a chart opened from a trace link: its instance box is then
 * fixed to the link's instance and only "Compare with" searches. From the tree, both do.
 * `asm` says which of the two charted instances have a disassembly in the run: only those get
 * an "Assembly" link. The model comes with none, and
 * `{ type: "asm", asm }` follows once the host has looked, so the chart is not held up. Which counters are ticked, which legend entries are hidden and whether a comparison
 * is overlaid on one chart are kept here, across models, so switching the compare instance
 * does not reset the reader's view.
 */
(function () {
  "use strict";
  const vscode = acquireVsCodeApi();

  const $ = (id) => document.getElementById(id);
  const kernelEl = $("kernel");
  const badgesEl = $("badges");
  const messageEl = $("message");
  const pickerNoteEl = $("picker-note");
  const chartEl = $("chart");
  const primaryEl = $("primary");
  const primaryClearEl = $("primary-clear");
  const compareEl = $("compare");
  const compareClearEl = $("compare-clear");
  const countersEl = $("counters");
  const layoutEl = $("layout");
  const overlayEl = $("overlay");
  const openAsmEl = $("open-asm");

  /** Wait this long after the last keystroke before searching, so typing "gemm" is one search. */
  const SEARCH_DELAY_MS = 120;
  /** The instance box's tooltip on a chart opened from a trace link. */
  const PINNED_TITLE = "Opened from a trace link for this instance. Click another kernel in the trace to chart it.";
  let model = null;
  /** Which charted instances the run holds a disassembly for; from the host, with the model. */
  let asm = { primary: false, compare: false };
  /** Counter names ticked; null until the first model, which selects everything. */
  let selected = null;
  /** The value of the Counters list's "All" row; a control character, so no counter is named it. */
  const ALL_COUNTERS = "\u0001all";
  let countersPending = false;
  const hidden = new Set();
  /** Charts folded away (by position and title), kept across models like the ticks. */
  const collapsed = new Set();
  /**
   * Draw a comparison on one chart, the compare instance dashed, instead of in two panes
   * (two panes is the default, the overlay an option). The control only shows while
   * there is a compare instance; the choice survives clearing and re-picking one.
   */
  let overlay = false;

  /**
   * Set a select's options and value. The options are rebuilt only when they changed, and the
   * value is set once the element has taken the new options in: a vscode-elements select reads
   * its slotted options asynchronously and resets the value while doing so, so a value set in
   * the same tick as the rebuild is lost and the field shows nothing.
   */
  async function fillSelect(select, options, value) {
    const key = JSON.stringify(options);
    if (select.dataset.optionsKey !== key) {
      select.dataset.optionsKey = key;
      while (select.firstChild) {
        select.removeChild(select.firstChild);
      }
      for (const o of options) {
        const opt = document.createElement("vscode-option");
        opt.value = o.value;
        opt.textContent = o.label;
        select.appendChild(opt);
      }
      await select.updateComplete;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    select.value = value;
  }

  function instanceLabel(c) {
    return "#" + c.globalInstanceId + "  " + c.kernel;
  }

  function count(n) {
    return n.toLocaleString("en-US");
  }

  /** 1st, 2nd, 3rd, 4th, 11th, 12th, 21st, 1,099th. A position, never written "#5" like an id. */
  function ordinal(n) {
    const tens = n % 100;
    const suffix = tens >= 11 && tens <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th";
    return count(n) + suffix;
  }

  /** The line under the controls: why a pick was not charted. Empty text hides it. */
  function setPickerNote(text) {
    pickerNoteEl.textContent = text;
    pickerNoteEl.classList.toggle("hidden", !text);
  }

  function textSpan(className, text) {
    const el = document.createElement("span");
    el.className = className;
    el.textContent = text;
    return el;
  }

  /**
   * A search box with a suggestion list, for one instance field. Typing asks the host, which
   * searches the whole CSV. Up and Down move through the list, Enter or a click picks, Escape
   * gives up. Enter on a bare id picks it without waiting for the list, e.g. "1234" then Enter.
   * `opts`: { field, input, list, current(), pick(id), clear() }. `current` is what the field
   * charts now, and `clear` what Enter in an empty box does (compare only). The host leaves the
   * charted instance out of the compare box's lists. `setFixed(true)` makes the box read-only:
   * it shows its instance and nothing else happens in it. `clearText()` empties it for a new search.
   */
  function makePicker(opts) {
    const input = opts.input;
    const list = opts.list;
    /** The page's tooltip, put back when the box stops being read-only. */
    const searchTitle = input.title;
    /** Read-only: the chart was opened from a trace link for this very instance. */
    let fixed = false;
    let seq = 0;
    let timer = 0;
    /** A search was asked for and its answer is not shown yet, so a click need not ask again. */
    let pending = false;
    let focused = false;
    /** True once the user typed, so a model arriving meanwhile does not overwrite the text. */
    let editing = false;
    /** The rows shown and the text they answer, so Enter never picks a row for older text. */
    let items = [];
    let itemsQuery = null;
    let active = -1;
    /** Enter was pressed on "gemm" before its list came back, so its first row is picked then. */
    let pickFirst = false;

    const text = () => String(input.value || "");

    // Keep the focus in the box, so pressing a row or the footer does not close the list.
    list.addEventListener("mousedown", (ev) => ev.preventDefault());

    // A screen reader focuses the inner <input>, so the combobox roles go there. The list is outside
    // the textfield's shadow DOM, where an id cannot reach, so it is linked as an element instead.
    input.updateComplete.then(() => {
      const inner = input.wrappedElement;
      inner.setAttribute("role", "combobox");
      inner.setAttribute("aria-autocomplete", "list");
      inner.setAttribute("aria-expanded", "false");
      inner.ariaControlsElements = [list];
    });

    /** Show or hide the list, and tell a screen reader which. */
    function expand(on) {
      list.classList.toggle("hidden", !on);
      input.wrappedElement?.setAttribute("aria-expanded", String(on));
    }

    function close() {
      // Also drop a search still on its way, so its late answer cannot reopen the list.
      clearTimeout(timer);
      seq += 1;
      pending = false;
      pickFirst = false;
      expand(false);
      setActive(-1);
    }

    /**
     * Show what the field charts now, unless the user is typing in it. A list open in the
     * focused box stays open, so a chart that arrives just after a pick does not shut it.
     */
    function sync() {
      if (editing) {
        return;
      }
      const c = opts.current();
      input.value = c ? instanceLabel(c) : "";
      if (!focused) {
        close();
      }
    }

    function ask(query, delay) {
      clearTimeout(timer);
      pending = true;
      // A new search means more typing after Enter, so Enter no longer applies.
      pickFirst = false;
      // Bumped now, not when the timer fires, so the answer to "gem" is dropped while "gemm" waits.
      const mine = ++seq;
      timer = setTimeout(() => {
        vscode.postMessage({ type: "search", field: opts.field, query: query, seq: mine });
      }, delay);
    }

    function setActive(i) {
      active = i;
      const rows = list.querySelectorAll(".suggest-row");
      rows.forEach((r, k) => {
        r.classList.toggle("active", k === i);
        r.setAttribute("aria-selected", String(k === i));
      });
      // Scroll the list only. scrollIntoView also slides the page left when the list runs past
      // the pane's right edge, e.g. with the side bar open.
      const row = rows[i];
      if (row && row.offsetTop < list.scrollTop) {
        list.scrollTop = row.offsetTop;
      } else if (row && row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
      }
      // The row a screen reader reads out. An older VS Code ignores this and reads only the box.
      if (input.wrappedElement) {
        input.wrappedElement.ariaActiveDescendantElement = rows[i] || null;
      }
    }

    function choose(c) {
      clearTimeout(timer);
      editing = false;
      close();
      if (c.kernel) {
        input.value = instanceLabel(c);
      }
      opts.pick(c.globalInstanceId);
    }

    /**
     * The gray line under the rows, always "Showing N of M ...". For example:
     * "Showing 100 of 1,300 instances of GEMM. Type an id or a kernel name to search all 2,600 instances."
     * Empty for a typed search that lists every match.
     */
    function footer(answer) {
      if (items.length === 0) {
        return answer.fallback
          ? "This capture has no other instance to compare with."
          : "No instance matches \"" + answer.query.trim() + "\".";
      }
      const showing = "Showing " + count(items.length) + " of " + count(answer.total) + " ";
      if (!answer.nearby && !answer.fallback) {
        return items.length < answer.total ? showing + "matches. Type more to narrow them down." : "";
      }
      // Nothing typed. The host names the charted kernel, and the compare box never lists the charted instance.
      const what = answer.fallback
        ? "instances of " + (opts.field === "compare" ? "other" : "all") + " kernels, since " + answer.kernel + " ran only once"
        : (opts.field === "compare" ? "other instances of " : "instances of ") + answer.kernel;
      return showing + what + ". Type an id or a kernel name to search all " + count(model.instanceCount) + " instances.";
    }

    /** Answer to the latest `search`; an older one, or one for a box left meanwhile, is dropped. */
    function show(answer) {
      if (answer.seq !== seq || !focused) {
        return;
      }
      pending = false;
      if (pickFirst && answer.matches.length > 0) {
        choose(answer.matches[0]);
        return;
      }
      const current = opts.current();
      items = answer.matches;
      itemsQuery = answer.query;
      while (list.firstChild) {
        list.removeChild(list.firstChild);
      }
      for (const c of items) {
        const row = document.createElement("div");
        row.className = "suggest-row" + (current && current.globalInstanceId === c.globalInstanceId ? " current" : "");
        row.setAttribute("role", "option");
        row.title = c.kernel;
        row.appendChild(textSpan("suggest-id", "#" + c.globalInstanceId));
        row.appendChild(textSpan("suggest-kernel", c.kernel));
        row.appendChild(textSpan("suggest-meta",
          ordinal(c.nth) + " of " + count(c.nthOf) + ", " +
          count(c.samples) + (c.samples === 1 ? " sample" : " samples") + ", device " + c.device));
        row.addEventListener("click", () => choose(c));
        list.appendChild(row);
      }
      const note = footer(answer);
      if (note) {
        list.appendChild(textSpan("suggest-footer", note));
      }
      expand(true);
      // Typing "gemm" then Enter takes the first match. With nothing typed, Enter does nothing.
      setActive(items.length > 0 && answer.query.trim() !== "" ? 0 : -1);
    }

    function enter() {
      // Before any typing the box shows the charted label, but its list answers "".
      const query = editing ? text() : "";
      if (active >= 0 && itemsQuery === query && items[active]) {
        choose(items[active]);
        return;
      }
      const typed = text().trim().replace(/^#/, "").trim();
      if (/^\d+$/.test(typed)) {
        choose({ globalInstanceId: Number(typed) });
      } else if (typed === "" && opts.clear) {
        editing = false;
        close();
        opts.clear();
      } else if (editing && typed !== "" && pending) {
        pickFirst = true;
      }
    }

    function setFixed(on) {
      fixed = on;
      // The textfield shows a no-entry cursor on its own when read-only.
      input.readonly = on;
      input.title = on ? PINNED_TITLE : searchTitle;
      if (on) {
        clearTimeout(timer);
        editing = false;
        close();
      }
    }

    /** Open the list of nearby instances, with the shown label selected so typing replaces it. */
    function openList() {
      // `wrappedElement` is the textfield's inner <input>.
      setTimeout(() => {
        if (!editing) {
          input.wrappedElement.select();
        }
      }, 0);
      ask("", 0);
    }

    /** Empty the box and list what is nearby, for a new search. The chart stays until a pick. */
    function clearText() {
      input.value = "";
      // Counts as typing, so a chart arriving meanwhile does not put the label back.
      editing = true;
      setPickerNote("");
      input.focus();
      ask("", 0);
    }

    input.addEventListener("focusin", () => {
      if (fixed) {
        return;
      }
      focused = true;
      openList();
    });
    // A pick keeps the focus in the box, so clicking it again fires no focusin. Open the list here.
    input.addEventListener("click", () => {
      if (!fixed && focused && !pending && list.classList.contains("hidden")) {
        openList();
      }
    });
    input.addEventListener("focusout", () => {
      focused = false;
      clearTimeout(timer);
      editing = false;
      sync();
    });
    input.addEventListener("input", () => {
      if (fixed) {
        return;
      }
      editing = true;
      setPickerNote("");
      ask(text(), SEARCH_DELAY_MS);
    });
    input.addEventListener("keydown", (ev) => {
      if (fixed) {
        return;
      }
      const open = !list.classList.contains("hidden");
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (open) {
          setActive(Math.min(active + 1, items.length - 1));
        } else {
          ask(editing ? text() : "", 0);
        }
      } else if (ev.key === "ArrowUp" && open) {
        ev.preventDefault();
        setActive(Math.max(active - 1, 0));
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        enter();
      } else if (ev.key === "Escape") {
        editing = false;
        sync();
        close();
      }
    });

    return { sync: sync, show: show, setFixed: setFixed, clearText: clearText };
  }

  /**
   * The pair last asked for, until its chart or a refusal comes back. A pick in one box while the
   * other box's pick is still loading builds on this, so it does not undo that pick.
   */
  let requested = null;

  /** The (primary, compare) pair the next pick changes one half of. */
  function wanted() {
    return requested || { primary: model.primary.globalInstanceId, compare: model.compare ? model.compare.globalInstanceId : null };
  }

  function select(primary, compare) {
    requested = { primary: primary, compare: compare };
    // Cleared by a new pick, not by a chart arriving: that chart can be an older pick still loading.
    setPickerNote("");
    vscode.postMessage({ type: "select", primary: primary, compare: compare });
  }

  const pickers = {
    primary: makePicker({
      field: "primary",
      input: primaryEl,
      list: $("primary-list"),
      current: () => (model ? model.primary : null),
      pick: (id) => {
        if (model) {
          // Picking the compare instance as the primary leaves nothing to compare with.
          const compare = wanted().compare;
          select(id, compare !== id ? compare : null);
        }
      }
    }),
    compare: makePicker({
      field: "compare",
      input: compareEl,
      list: $("compare-list"),
      current: () => (model ? model.compare || null : null),
      pick: (id) => {
        if (model) {
          select(wanted().primary, id);
        }
      },
      clear: clearCompare
    })
  };

  function clearCompare() {
    if (model && wanted().compare !== null) {
      select(wanted().primary, null);
    }
  }

  function setAsm(flags) {
    asm = { primary: Boolean(flags && flags.primary), compare: Boolean(flags && flags.compare) };
    openAsmEl.classList.toggle("hidden", !asm.primary);
  }

  function showModel(m, flags, pinned) {
    model = m;
    setAsm(flags);
    messageEl.classList.add("hidden");
    chartEl.classList.remove("hidden");
    kernelEl.textContent = m.primary.kernel;
    kernelEl.title = m.primary.kernel;

    while (badgesEl.firstChild) {
      badgesEl.removeChild(badgesEl.firstChild);
    }
    // `samples` is the instance's count in the CSV; `x` holds fewer points when it was thinned.
    const samples = m.primary.samples;
    const badges = [
      { text: "instance #" + m.primary.globalInstanceId },
      { text: "device " + m.primary.device },
      { text: samples.toLocaleString("en-US") + (samples === 1 ? " sample" : " samples") }
    ];
    const thinned = [m.primary, m.compare].filter((s) => s && s.samples > s.x.length);
    if (thinned.length > 0) {
      badges.push({
        text: "drawn as " + thinned[0].x.length.toLocaleString("en-US") + " points",
        title:
          "Over " + thinned[0].x.length.toLocaleString("en-US") + " samples, each series is drawn as the lowest and " +
          "highest value of each run of consecutive samples, so peaks and dips keep their height. " +
          "Hover values are those extremes, not every sample: Open CSV has them all."
      });
    }
    if (m.compare) {
      badges.push({ text: "vs #" + m.compare.globalInstanceId });
    }
    for (const b of badges) {
      const span = document.createElement("span");
      span.className = "badge";
      span.textContent = b.text;
      if (b.title) {
        span.title = b.title;
      }
      badgesEl.appendChild(span);
    }

    pickers.primary.setFixed(Boolean(pinned));
    pickers.primary.sync();
    pickers.compare.sync();
    primaryClearEl.classList.toggle("hidden", Boolean(pinned));
    compareClearEl.classList.toggle("hidden", !m.compare);

    layoutEl.classList.toggle("hidden", !m.compare);

    if (selected === null) {
      selected = new Set(m.counters.map((c) => c.name));
    }
    fillSelect(
      countersEl,
      [{ value: ALL_COUNTERS, label: "All" }].concat(m.counters.map((c) => ({ value: c.name, label: c.name }))),
      counterTicks()
    );
    draw();
  }

  /** The list's ticks for `selected`: the counters, plus "All" when none is left out. */
  function counterTicks() {
    const names = model.counters.map((c) => c.name);
    const ticked = names.filter((n) => selected.has(n));
    return ticked.length === names.length ? [ALL_COUNTERS].concat(ticked) : ticked;
  }

  /**
   * Reads the list after a change. Ticking "All" ticks every counter, unticking it unticks them
   * all, and touching a counter leaves "All" ticked only if nothing is left out.
   */
  function onCountersChange() {
    countersPending = false;
    if (!model) {
      return;
    }
    const names = model.counters.map((c) => c.name);
    const ticks = new Set(countersEl.value || []);
    const wasAll = names.every((n) => selected.has(n));
    const isAll = ticks.has(ALL_COUNTERS);
    const counters = names.filter((n) => ticks.has(n));
    if (isAll && !wasAll) {
      selected = new Set(names);
    } else if (!isAll && wasAll && counters.length === names.length) {
      selected = new Set();
    } else {
      selected = new Set(counters);
    }
    countersEl.value = counterTicks();
    draw();
  }

  function showMessage(text) {
    messageEl.textContent = text;
    messageEl.classList.remove("hidden");
    chartEl.classList.add("hidden");
  }

  function draw() {
    if (!model) {
      return;
    }
    window.PerfChart.render(chartEl, model, {
      selected: selected,
      hidden: hidden,
      collapsed: collapsed,
      overlay: overlay,
      asm: asm,
      onAsm: openAsm,
      onCollapse: (key) => {
        if (collapsed.has(key)) {
          collapsed.delete(key);
        } else {
          collapsed.add(key);
        }
        draw();
      },
      onToggle: (entry) => {
        window.PerfChart.toggleHidden(hidden, entry);
        draw();
      }
    });
  }

  // The face reads "N Selected" counting ticked rows, "All" among them; it should count counters.
  // `_renderLabel` is the vendored component's own (vscode-elements 2.5.1), its count the
  // template's single value.
  const renderCountersLabel = countersEl._renderLabel;
  countersEl._renderLabel = function () {
    const label = renderCountersLabel.call(this);
    if (label && Array.isArray(label.values) && label.values.length === 1 && (this.value || []).includes(ALL_COUNTERS)) {
      label.values[0] -= 1;
    }
    return label;
  };

  // The component's own select-all control fires one change per option while it is still
  // ticking them, so the list is read once, after it has settled.
  countersEl.addEventListener("change", () => {
    if (!countersPending) {
      countersPending = true;
      setTimeout(onCountersChange, 0);
    }
  });
  overlayEl.addEventListener("change", () => {
    overlay = Boolean(overlayEl.checked);
    draw();
  });

  // Not a focus target, so clearing does not open the compare box's list.
  compareClearEl.addEventListener("mousedown", (ev) => ev.preventDefault());
  compareClearEl.addEventListener("click", clearCompare);
  // The instance box cannot chart nothing, so its X only empties the box for a new search.
  primaryClearEl.addEventListener("mousedown", (ev) => ev.preventDefault());
  primaryClearEl.addEventListener("click", () => pickers.primary.clearText());

  function openAsm(which) {
    vscode.postMessage({ type: "openAsm", which: which });
  }
  openAsmEl.addEventListener("click", (ev) => {
    ev.preventDefault();
    openAsm("primary");
  });

  $("open-csv").addEventListener("click", (ev) => {
    ev.preventDefault();
    vscode.postMessage({ type: "openCsv" });
  });

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => draw(), 100);
  });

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
    // Each of these answers the last pick, so the next one builds on what is shown again.
    if (msg.type === "model" || msg.type === "refused" || msg.type === "message") {
      requested = null;
    }
    if (msg.type === "model" && msg.model) {
      showModel(msg.model, msg.asm, msg.pinned);
      acknowledge(msg.type);
    } else if (msg.type === "asm") {
      setAsm(msg.asm);
      // Only a compared pane's title depends on the flags; a lone chart has the header link.
      if (model && model.compare) {
        draw();
      }
      acknowledge(msg.type);
    } else if (msg.type === "suggestions") {
      const picker = pickers[msg.field];
      if (picker) {
        picker.show(msg);
      }
      acknowledge(msg.type);
    } else if (msg.type === "refused") {
      setPickerNote(msg.text || "");
      acknowledge(msg.type);
    } else if (msg.type === "message") {
      showMessage(msg.text || "");
      acknowledge(msg.type);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
