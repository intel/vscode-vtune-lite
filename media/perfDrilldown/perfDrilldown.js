/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * Controls for the perf metrics drilldown (src/perfDrilldownPanel.ts): the instance and
 * compare pickers and the unit-sorted counter multi-select. The
 * charts, one per unit group with its own legend, are `chart.js` (`PerfChart.render`).
 *
 * The extension posts `{ type: "model", model, csvPath, asm }` for every selection of
 * instances and `{ type: "message", text }` when it cannot; this script posts `select`,
 * `openCsv` and `openAsm` back. `asm` says which of the two charted instances have a
 * disassembly in the run: only those get an "Assembly" link. The model comes with none, and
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
  const candidatesNoteEl = $("candidates-note");
  const chartEl = $("chart");
  const primaryEl = $("primary");
  const compareEl = $("compare");
  const countersEl = $("counters");
  const layoutEl = $("layout");
  const overlayEl = $("overlay");
  const openAsmEl = $("open-asm");

  /** The compare picker's "nothing" entry: an empty value would render as a blank field. */
  const NO_COMPARE = "none";
  let model = null;
  /** Which charted instances the run holds a disassembly for; from the host, with the model. */
  let asm = { primary: false, compare: false };
  /** Counter names ticked; null until the first model, which selects everything. */
  let selected = null;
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
   * value is set once the element has taken the new options in: `vscode-single-select` reads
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
        if (o.description) {
          opt.description = o.description;
        }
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

  function setAsm(flags) {
    asm = { primary: Boolean(flags && flags.primary), compare: Boolean(flags && flags.compare) };
    openAsmEl.classList.toggle("hidden", !asm.primary);
  }

  function showModel(m, flags) {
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

    const candidates = m.candidates.map((c) => ({
      value: String(c.globalInstanceId),
      label: instanceLabel(c),
      description: c.samples + (c.samples === 1 ? " sample" : " samples") + ", device " + c.device
    }));
    // The host cuts a long capture's list to the charted kernel's instances: say so, or a
    // missing instance would look like a missing capture.
    const cut = m.candidateTotal > m.candidates.length;
    candidatesNoteEl.textContent = cut
      ? "Listing " + m.candidates.length.toLocaleString("en-US") + " of " + m.candidateTotal.toLocaleString("en-US") +
        " instances: this kernel's, nearest this one. Click another kernel in the trace to chart it."
      : "";
    candidatesNoteEl.classList.toggle("hidden", !cut);
    fillSelect(primaryEl, candidates, String(m.primary.globalInstanceId));
    fillSelect(
      compareEl,
      [{ value: NO_COMPARE, label: "(none)" }].concat(candidates.filter((c) => c.value !== String(m.primary.globalInstanceId))),
      m.compare ? String(m.compare.globalInstanceId) : NO_COMPARE
    );

    layoutEl.classList.toggle("hidden", !m.compare);

    if (selected === null) {
      selected = new Set(m.counters.map((c) => c.name));
    }
    fillSelect(
      countersEl,
      m.counters.map((c) => ({ value: c.name, label: c.name })),
      m.counters.map((c) => c.name).filter((n) => selected.has(n))
    );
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

  countersEl.addEventListener("change", () => {
    selected = new Set(countersEl.value || []);
    draw();
  });
  $("all").addEventListener("click", () => {
    if (model) {
      selected = new Set(model.counters.map((c) => c.name));
      countersEl.value = model.counters.map((c) => c.name);
      draw();
    }
  });
  $("none").addEventListener("click", () => {
    selected = new Set();
    countersEl.value = [];
    draw();
  });
  overlayEl.addEventListener("change", () => {
    overlay = Boolean(overlayEl.checked);
    draw();
  });

  function select() {
    const primary = Number(primaryEl.value);
    const compare = compareEl.value === NO_COMPARE || compareEl.value === "" ? null : Number(compareEl.value);
    if (Number.isFinite(primary)) {
      vscode.postMessage({ type: "select", primary: primary, compare: compare });
    }
  }
  primaryEl.addEventListener("change", select);
  compareEl.addEventListener("change", select);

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
    if (msg.type === "model" && msg.model) {
      showModel(msg.model, msg.asm);
      acknowledge(msg.type);
    } else if (msg.type === "asm") {
      setAsm(msg.asm);
      // Only a compared pane's title depends on the flags; a lone chart has the header link.
      if (model && model.compare) {
        draw();
      }
      acknowledge(msg.type);
    } else if (msg.type === "message") {
      showMessage(msg.text || "");
      acknowledge(msg.type);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
