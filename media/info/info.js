/* Copyright (C) 2026 Intel Corporation
   SPDX-License-Identifier: MIT

   Renderer for the two listings (src/infoPanel.ts). The host parses and posts a model; this file
   draws it, filters it, and posts back the picked value.

   Two things shape the code. Every row is built with DOM calls and `textContent`, never a string
   of HTML, so a device name or vendor description can hold anything. And the metric listing is
   big (a real capture is 160 groups, 2812 metrics), so metric rows exist only while their group is
   expanded and a filter stops building at MAX_FILTER_ROWS. */
(function () {
  "use strict";

  var vscode = acquireVsCodeApi();

  /** Metric rows built in one filtered render, before the rest stay collapsed. */
  var MAX_FILTER_ROWS = 400;

  /** The posted model, plus what the reader has done to it since. */
  var state = {
    kind: "none",
    raw: "",
    /** The flag a selection fills, or null when no launcher is listening. */
    pickFlag: null,
    devices: [],
    groups: [],
    /** Device indices ticked in the table. */
    picked: {},
    /** Group names ticked in the listing. */
    pickedGroups: {},
    /** The "different domain only" toggle, off until asked for. */
    domainFilter: false,
    /** Group index -> expanded. Absent is "not touched", which a search auto-expands; an entry is
     *  the reader's own choice and outranks that. */
    expanded: {},
    showRaw: false
  };

  var els = {};
  ["status", "tools", "picks", "search", "domain-filter", "count", "copy", "note", "diagnostics",
    "body", "raw", "raw-toggle"]
    .forEach(function (id) {
      var found = document.getElementById(id);
      if (!found) {
        console.error("info: missing element " + id);
      }
      els[id] = found;
    });

  /** Tolerates a missing element, as the launcher's `bindById` does: throwing out of this IIFE
   *  would leave a blank panel. */
  function bind(id, ev, fn) {
    if (els[id]) {
      els[id].addEventListener(ev, fn);
    }
  }

  window.addEventListener("message", function (evt) {
    // Only the extension host posts here, and VS Code serves it from this document's own origin
    // (the parent frame is not `evt.source`: the content sits one frame deeper). Anything else is
    // not ours to act on.
    if (evt.origin !== window.location.origin) {
      return;
    }
    var msg = evt.data;
    if (!msg) {
      return;
    }
    if (msg.type === "running") {
      onRunning(msg);
    } else if (msg.type === "devices") {
      onDevices(msg);
    } else if (msg.type === "groups") {
      onGroups(msg);
    } else if (msg.type === "raw") {
      onRaw(msg);
    } else if (msg.type === "disown") {
      onDisown();
    } else {
      return;
    }
    // Tell the host this message got past the origin check and was handled: the one proof, short of
    // a screenshot, that host-to-webview delivery works in a real host (test/integration/webviewDelivery.test.ts).
    vscode.postMessage({ type: "rendered", of: msg.type });
  });

  bind("search", "input", renderBody);
  bind("raw-toggle", "click", function () {
    state.showRaw = !state.showRaw;
    applyRawToggle();
  });
  bind("copy", "click", function () {
    // The captured text, not the table: it is what goes into a bug report.
    vscode.postMessage({ type: "copy", text: state.raw });
  });
  bind("domain-filter", "click", function () {
    state.domainFilter = !state.domainFilter;
    updateDomainFilter();
    renderBody();
  });

  // The capture can finish before this file loads, so the host replays its last message.
  vscode.postMessage({ type: "ready" });

  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) {
      e.className = className;
    }
    if (text !== undefined) {
      e.textContent = text;
    }
    return e;
  }

  function show(element, visible) {
    element.classList.toggle("hidden", !visible);
  }

  /**
   * `text` in a span of `className`, every occurrence of the lower-cased `query` wrapped in a
   * `.match` span, so a reader can see WHY a row survived the filter: it may have matched a
   * description rather than a name.
   *
   * Spans and `textContent`, never a string of HTML, as everywhere else here: a vendor's description
   * can hold anything and there is no escaping rule left to get wrong.
   */
  function highlighted(className, text, query) {
    var host = el("span", className);
    // Lower-cased once: this runs for every rendered name and description on every keystroke.
    var haystack = query ? text.toLowerCase() : "";
    var at = 0;
    var found = query ? haystack.indexOf(query) : -1;
    if (found < 0) {
      host.textContent = text;
      return host;
    }
    while (found >= 0) {
      if (found > at) {
        host.appendChild(el("span", null, text.slice(at, found)));
      }
      host.appendChild(el("span", "match", text.slice(found, found + query.length)));
      at = found + query.length;
      found = haystack.indexOf(query, at);
    }
    if (at < text.length) {
      host.appendChild(el("span", null, text.slice(at)));
    }
    return host;
  }

  /** Reset everything a previous result left behind: a refresh reuses this tab. */
  function reset(kind, msg) {
    state.kind = kind;
    state.raw = msg && msg.raw !== undefined ? msg.raw : (msg && msg.text) || "";
    state.pickFlag = (msg && msg.pickFlag) || null;
    state.devices = (msg && msg.devices) || [];
    state.groups = (msg && msg.groups) || [];
    // Pre-ticked from what the flag already holds, so reopening a listing and adding one entry adds
    // to the selection instead of replacing it: a pick posts the whole selection, and a blank start
    // would silently drop everything set before. Only marks state, so nothing is posted back yet.
    state.picked = {};
    state.pickedGroups = {};
    var unlisted = -1;
    (((msg && msg.selected) || "").split(",")).forEach(function (entry) {
      var name = entry.trim();
      if (!name) {
        return;
      }
      if (kind === "devices") {
        // An index, as --devices-to-sample takes it. One this listing does not show cannot be
        // sampled either, so it is dropped rather than carried as a row for absent hardware.
        if (state.devices.some(function (d) { return String(d.index) === name; })) {
          state.picked[Number(name)] = true;
        }
        return;
      }
      state.pickedGroups[name] = true;
      // A group vtune-lite accepts but never printed, or one replayed from another machine, gets a row
      // of its own, as setOptions does in the launcher: only rendered rows reach postPick, so without
      // it the next tick would drop the value instead of adding to it. Negative index, since
      // state.expanded is keyed by it and every printed group owns a non-negative one.
      if (!state.groups.some(function (g) { return g.name === name; })) {
        state.groups = state.groups.concat([
          { index: unlisted--, name: name, description: "", metrics: [], unlisted: true }
        ]);
      }
    });
    state.domainFilter = false;
    state.expanded = {};
    state.showRaw = false;
    els.search.value = "";
    els.body.textContent = "";
    els.picks.textContent = "";
    show(els.picks, false);
    show(els["domain-filter"], false);
    els.raw.textContent = "";
    els.diagnostics.textContent = "";
    show(els.diagnostics, false);
    show(els.note, false);
    // Undo what a previous `applyRawToggle` left behind, or a refresh after "Show raw output"
    // renders the new listing into a still-hidden #body. Not applyRawToggle() itself: that would
    // re-show the note this just hid.
    show(els.body, true);
    show(els.raw, false);
    els["raw-toggle"].textContent = "Show raw output";
  }

  /** The exit code line, which is only ever worth showing when it is not success. */
  function setStatus(msg) {
    var code = msg.code;
    var failed = code !== 0 && code !== undefined && code !== null;
    els.status.textContent = failed ? "exit " + code : "";
    els.status.classList.toggle("err", failed);
  }

  function onRunning(msg) {
    reset("running", msg);
    els.status.textContent = "Running " + msg.flag + "\u2026";
    els.status.classList.remove("err");
    show(els.tools, false);
    show(els["raw-toggle"], false);
    show(els.raw, false);
  }

  function onRaw(msg) {
    reset("raw", msg);
    setStatus(msg);
    show(els.tools, false);
    show(els["raw-toggle"], false);
    els.raw.textContent = msg.text;
    show(els.raw, true);
  }

  function onDevices(msg) {
    reset("devices", msg);
    setStatus(msg);
    renderDiagnostics(msg.diagnostics);
    setNote(
      "The index of a device here is the id --devices-to-sample takes. " +
        "This listing carries no driver or PCI device id: vtune-lite does not print them."
    );
    show(els.search, false);
    show(els.tools, true);
    show(els["raw-toggle"], true);
    renderBody();
    renderPicks();
  }

  function onGroups(msg) {
    reset("groups", msg);
    setStatus(msg);
    renderDiagnostics(msg.diagnostics);
    var domains = state.groups.some(function (group) {
      return group.domain !== undefined;
    });
    // Only what explains the greying. The listing's other caveats (it describes one device, and
    // only time-based groups) are in the parsers and the docs, not on screen.
    setNote(
      domains
        ? "Two groups sharing a domain cannot be collected together, so selecting one greys the rest of its domain."
        : "This vtune-lite reports no metric group domains, so only one group can be collected at a time."
    );
    show(els.search, true);
    // Both: the placeholder goes on the first keystroke, leaving a screen reader nothing to announce.
    els.search.placeholder = "Search groups, metrics and descriptions";
    els.search.setAttribute("aria-label", "Search metric groups, metrics and descriptions");
    show(els.tools, true);
    show(els["raw-toggle"], true);
    // Shown whenever a selection is possible, even where no domains are reported: there it narrows to
    // nothing, which is the truthful answer (one group at a time) rather than a missing control.
    show(els["domain-filter"], !!state.pickFlag);
    updateDomainFilter();
    renderBody();
    renderPicks();
  }

  /** The toggle's label, pressed state and whether it can do anything yet. */
  function updateDomainFilter() {
    var button = els["domain-filter"];
    var any = state.groups.some(pickedGroup);
    // Sentence case, as every other control here and in VS Code's own UI.
    button.textContent = "Filter available";
    button.setAttribute("aria-pressed", state.domainFilter ? "true" : "false");
    button.classList.toggle("pressed", state.domainFilter);
    button.disabled = !any;
    button.title = any
      ? "Hide the groups that cannot be collected beside the selection, keeping the selection itself"
      : "Select a group first";
  }

  /**
   * The launcher this listing was opened from has closed (Run disposes it like a dialog), so nothing
   * can take a selection. The listing stays readable; only the "use this" controls go, rather than
   * staying up and doing nothing when clicked.
   */
  function onDisown() {
    if (!state.pickFlag) {
      return;
    }
    state.pickFlag = null;
    show(els["domain-filter"], false);
    // Rebuilt, not hidden with a class: the checkboxes are made during the render, and this keeps the
    // search text and the expanded groups as they are.
    renderBody();
    renderPicks();
  }

  function setNote(text) {
    els.note.textContent = text;
    show(els.note, true);
  }

  /** vtune-lite's own `[LEVEL] …` lines, unchanged: on these flags they are the only failure
     signal, both of them exiting 0 whatever happened. */
  function renderDiagnostics(diagnostics) {
    if (!diagnostics || !diagnostics.length) {
      return;
    }
    diagnostics.forEach(function (line) {
      els.diagnostics.appendChild(el("li", null, line));
    });
    show(els.diagnostics, true);
  }

  function applyRawToggle() {
    els["raw-toggle"].textContent = state.showRaw ? "Show the listing" : "Show raw output";
    els.raw.textContent = state.showRaw ? state.raw : "";
    show(els.raw, state.showRaw);
    show(els.body, !state.showRaw);
    show(els.tools, !state.showRaw);
    show(els.note, !state.showRaw);
  }

  /**
   * Send what is selected, comma separated as `--devices-to-sample` and `-g` both document. There is
   * no "Use" button: selecting IS the action, so this runs on every tick, untick and chip removal,
   * and an empty selection sends "" to clear the flag rather than leave a stale one.
   */
  function postPick() {
    if (!state.pickFlag) {
      return;
    }
    var picked =
      state.kind === "devices"
        ? state.devices.filter(pickedDevice).map(function (d) {
            return String(d.index);
          })
        : state.groups.filter(pickedGroup).map(function (g) {
            return g.name;
          });
    vscode.postMessage({ type: "pick", flag: state.pickFlag, value: picked.join(",") });
  }

  function pickedDevice(device) {
    return !!state.picked[device.index];
  }

  function pickedGroup(group) {
    return !!state.pickedGroups[group.name];
  }

  function renderBody() {
    els.body.textContent = "";
    if (state.kind === "devices") {
      renderDevices();
    } else if (state.kind === "groups") {
      renderGroups();
    }
  }

  // ---- Devices -------------------------------------------------------------

  function renderDevices() {
    var table = el("table");
    var head = el("tr");
    ["", "#", "Name", "PCI address"].forEach(function (label) {
      head.appendChild(el("th", null, label));
    });
    table.appendChild(head);
    state.devices.forEach(function (device) {
      table.appendChild(deviceRow(device));
    });
    els.body.appendChild(table);
    els.count.textContent =
      state.devices.length + (state.devices.length === 1 ? " device" : " devices");
  }

  function deviceRow(device) {
    var row = el("tr");
    var check = document.createElement("input");
    check.type = "checkbox";
    check.checked = !!state.picked[device.index];
    check.setAttribute("aria-label", "Select device " + device.index);
    check.addEventListener("change", function () {
      state.picked[device.index] = check.checked;
      row.classList.toggle("picked", check.checked);
      renderPicks();
      postPick();
    });
    // Without a launcher listening there is nothing a selection could fill.
    check.disabled = !state.pickFlag;
    var cell = el("td");
    cell.appendChild(check);
    row.appendChild(cell);
    row.appendChild(el("td", "num", String(device.index)));
    row.appendChild(el("td", null, device.name));
    // Both forms: as vtune-lite printed it, and the padded one lspci and sysfs show.
    var pci = el("td", "mono", device.address);
    pci.title = "As printed: " + device.bdf;
    row.appendChild(pci);
    row.classList.toggle("picked", !!state.picked[device.index]);
    return row;
  }

  // ---- The selection, as chips ---------------------------------------------

  /**
   * The current selection above the search bar, each chip removing itself. With no "Use" button the
   * chips are the only account of what has been sent, so they are also the undo.
   */
  function renderPicks() {
    els.picks.textContent = "";
    var chips =
      state.kind === "devices"
        ? state.devices.filter(pickedDevice).map(function (d) {
            return { label: "Device #" + d.index + " " + d.name, remove: removeDevice(d) };
          })
        : state.groups.filter(pickedGroup).map(function (g) {
            return { label: g.name, remove: removeGroup(g) };
          });
    show(els.picks, !!state.pickFlag && chips.length > 0);
    if (!state.pickFlag) {
      return;
    }
    updateDomainFilter();
    els.picks.appendChild(el("span", "picks-label", "Selected:"));
    chips.forEach(function (chip) {
      var el_ = el("span", "pick-chip");
      el_.appendChild(el("span", "pick-name", chip.label));
      var x = el("button", "pick-remove", "×");
      x.type = "button";
      x.title = "Remove " + chip.label;
      x.setAttribute("aria-label", "Remove " + chip.label);
      x.addEventListener("click", chip.remove);
      el_.appendChild(x);
      els.picks.appendChild(el_);
    });
  }

  function removeDevice(device) {
    return function () {
      state.picked[device.index] = false;
      renderBody();
      renderPicks();
      postPick();
    };
  }

  function removeGroup(group) {
    return function () {
      state.pickedGroups[group.name] = false;
      renderBody();
      renderPicks();
      postPick();
    };
  }

  // ---- Metric groups -------------------------------------------------------

  /**
   * The domains the selection has claimed, as a map of key -> the group holding it. A group with no
   * printed domain goes in one shared "unknown" bucket, which is what confines a shipped build to a
   * single group: it prints none, so all groups collide. `domain === 0` is a domain, hence the
   * `!== undefined` test rather than a truthy one.
   */
  function claimedDomains() {
    var claimed = {};
    state.groups.filter(pickedGroup).forEach(function (group) {
      claimed[domainKey(group)] = group.name;
    });
    return claimed;
  }

  function domainKey(group) {
    return group.domain !== undefined ? "d" + group.domain : "unknown";
  }

  /** The selected group that stops this one being added, or "" when nothing does. */
  function blockedBy(group, claimed) {
    var owner = claimed[domainKey(group)];
    return owner && owner !== group.name ? owner : "";
  }

  function matchesMetric(metric, query) {
    return (
      metric.name.toLowerCase().indexOf(query) >= 0 ||
      metric.description.toLowerCase().indexOf(query) >= 0
    );
  }

  function matchesGroup(group, query) {
    return (
      group.name.toLowerCase().indexOf(query) >= 0 ||
      group.description.toLowerCase().indexOf(query) >= 0
    );
  }

  function renderGroups() {
    var query = els.search.value.trim().toLowerCase();
    var totalMetrics = 0;
    var shownGroups = 0;
    var rowBudget = MAX_FILTER_ROWS;
    var truncated = false;

    var claimed = claimedDomains();
    state.groups.forEach(function (group) {
      totalMetrics += group.metrics.length;
      var groupHit = !query || matchesGroup(group, query);
      // A group stays visible when it or any metric matches: the group names carry few words, so
      // searching descriptions is what makes this useful.
      var metrics = query && !groupHit
        ? group.metrics.filter(function (m) {
            return matchesMetric(m, query);
          })
        : group.metrics;
      if (query && !groupHit && metrics.length === 0) {
        return;
      }
      // With the filter on, what cannot be added goes: a group whose domain ANOTHER selection has
      // claimed. The selected ones stay, so the table still shows what is being collected.
      if (state.domainFilter && blockedBy(group, claimed)) {
        return;
      }
      shownGroups++;
      // Filtering auto-expands so a match needs no click, with a budget so a one-letter query does
      // not build thousands of rows. An explicit toggle outranks both: otherwise a click on an
      // auto-expanded group would appear to do nothing, and one group's rows are what was asked for.
      var chosen = state.expanded[group.index];
      var explicit = chosen !== undefined;
      var expand = explicit ? chosen : query && rowBudget > 0;
      var rows = [];
      if (expand) {
        rows = query && !explicit ? metrics.slice(0, rowBudget) : metrics;
        if (query && !explicit) {
          rowBudget -= rows.length;
          truncated = truncated || rows.length < metrics.length;
        }
      } else if (query && !explicit) {
        // Budget spent, so this group stays collapsed. Counted as truncation, or a query spread
        // thinly over many groups draws collapsed groups with no line saying why.
        truncated = true;
      }
      els.body.appendChild(groupSection(group, metrics.length, expand, rows, query, claimed));
    });

    if (shownGroups === 0) {
      // Only ever reachable with a query: the filter always leaves the selection itself visible.
      els.body.appendChild(el("p", "empty", query ? "Nothing matches " + query : "Nothing to show"));
    }
    // Says which narrowing is in force, so a short list never looks like the whole listing. Counted
    // over what vtune-lite printed: a row carried in for an already-selected group it never listed is
    // not part of the tool's answer and would inflate the total.
    var printed = state.groups.filter(function (g) { return !g.unlisted; }).length;
    if (query) {
      els.count.textContent = shownGroups + " of " + printed + " groups match";
    } else if (state.domainFilter) {
      // The selection plus what can join it, so "shown" rather than "can be added".
      els.count.textContent = shownGroups + " of " + printed + " groups shown";
    } else {
      els.count.textContent =
        printed + " groups, " + totalMetrics + (totalMetrics === 1 ? " metric" : " metrics");
    }
    if (truncated) {
      els.body.appendChild(
        el("p", "empty", "Only the first " + MAX_FILTER_ROWS + " matching metrics are shown; narrow the search.")
      );
    }
  }

  /**
   * One group: its checkbox, a header line that expands it, and its metric rows when expanded.
   * `matching` is how many metrics the current filter left, `claimed` the domains already taken.
   */
  function groupSection(group, matching, expand, rows, query, claimed) {
    var section = el("div", "group");
    var head = el("div", "group-head");

    if (state.pickFlag) {
      head.appendChild(groupCheckbox(group, claimed));
      section.classList.toggle("blocked", !!blockedBy(group, claimed));
      section.classList.toggle("picked", pickedGroup(group));
    }

    var toggle = el("button", "group-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", expand ? "true" : "false");
    toggle.appendChild(el("span", "twisty", expand ? "\u25be" : "\u25b8"));
    toggle.appendChild(highlighted("group-name", group.name, query));
    toggle.appendChild(highlighted("group-desc", group.description, query));
    toggle.addEventListener("click", function () {
      state.expanded[group.index] = !expand;
      // Re-rendered rather than toggling a class: the rows do not exist yet, which is what keeps
      // the DOM small on a 2800-metric listing.
      renderBody();
    });
    head.appendChild(toggle);

    var count = query && matching !== group.metrics.length
      ? matching + " of " + group.metrics.length + " metrics"
      : group.metrics.length + (group.metrics.length === 1 ? " metric" : " metrics");
    head.appendChild(el("span", "group-count", count));
    if (group.domain !== undefined) {
      head.appendChild(el("span", "chip domain", "domain " + group.domain));
    }
    section.appendChild(head);

    if (expand) {
      section.appendChild(metricsTable(rows, query));
    }
    return section;
  }

  /**
   * A group's checkbox, greyed when another selected group has claimed its domain. Its own row is
   * never blocked by itself, so unticking always works; the chips are the other way out.
   */
  function groupCheckbox(group, claimed) {
    var owner = blockedBy(group, claimed);
    var check = document.createElement("input");
    check.type = "checkbox";
    check.className = "group-check";
    check.checked = pickedGroup(group);
    check.disabled = !!owner;
    check.setAttribute("aria-label", "Select " + group.name);
    // Two reasons, and they are not the same thing: a shared domain number, or a tool that printed
    // no domains at all and so cannot promise any pair is collectable.
    check.title = !owner
      ? ""
      : group.domain === undefined
        ? "This vtune-lite reports no metric group domains, so only one group can be collected at a time"
        : "Same domain (" + group.domain + ") as " + owner + ", so the two cannot be collected together";
    check.addEventListener("change", function () {
      state.pickedGroups[group.name] = check.checked;
      // A tick changes what every other row may do, so the list is redrawn, not just this row.
      renderBody();
      renderPicks();
      postPick();
    });
    return check;
  }

  /**
   * One group's metrics as a table, the same shape the device listing uses, so the two read alike. A
   * header per group rather than one for the panel: a table is built only while its group is
   * expanded, and several can be open at once.
   */
  function metricsTable(rows, query) {
    var table = el("table", "metrics");
    var head = el("tr");
    ["Name", "Unit", "Result type", "Metric type", "Description"].forEach(function (label) {
      head.appendChild(el("th", null, label));
    });
    table.appendChild(head);
    rows.forEach(function (metric) {
      table.appendChild(metricRow(metric, query));
    });
    return table;
  }

  /** A cell holding one element, for the columns whose text can carry a search highlight. */
  function cell(className, child) {
    var td = el("td", className);
    td.appendChild(child);
    return td;
  }

  function metricRow(metric, query) {
    var row = el("tr", "metric");
    row.appendChild(cell("metric-name", highlighted(null, metric.name, query)));
    // Empty rather than a dash when a metric has no unit: the column already says what is missing.
    row.appendChild(el("td", "metric-unit", metric.units || ""));
    row.appendChild(el("td", "metric-type", metric.resultType));
    row.appendChild(el("td", "metric-type", metric.metricType));
    row.appendChild(cell("metric-desc", highlighted(null, metric.description, query)));
    return row;
  }
})();
