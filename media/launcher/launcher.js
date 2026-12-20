/* Copyright (C) 2026 Intel Corporation
   SPDX-License-Identifier: MIT

   Launcher form: renders the vtune-lite flag schema into controls, enforces
   mutual-exclusion (conflictsWith) and dependency (requires) constraints, shows
   a live command preview, and posts the composed run request to the host. */
(function () {
  "use strict";

  var vscode = acquireVsCodeApi();
  /** The preview's --result-dir value, placeholder included (see setPreview). */
  var resultDirPreview = "";
  var PLACEHOLDER = "<timestamp>";
  /**
   * The two halves of whether the host will inject a `--session`: the capability (the flag has to
   * be in the schema, and the control channel is Linux or a container) and the setting. Nothing in
   * this form changes the answer, so it is a value per schema push rather than a per-render check.
   * The name itself is invented at launch, so the preview shows only that it will be there.
   */
  var sessionPossible = false;
  var sessionSettingEnabled = false;
  /**
   * Flags the host wants ticked for the reader, each as `{ withFlags, note }`: the flags it is
   * ticked with and the line shown under it while ticked (src/launcherDefaults.ts):
   * `--capture-assembly` with `-q` and `-k`. Applied in
   * `applyTickedWith`, on the moment one of those turns on, so the reader can untick it after.
   */
  var tickedWith = {};
  var SESSION_FLAG = "--session";
  var SESSION_PLACEHOLDER = "<session>";
  var schema = null;
  /** flag name -> { action, label }: the listing panel that can fill that flag (see the host's
   *  `listingLinks`). Empty until the schema arrives. */
  var listingLinks = {};
  var controls = {}; // flag name -> { flag, checkboxEl, valueEl, linkEl, noteEl, row, groupId, matchText }
  var groupEls = {}; // group id -> section element
  var tocEls = {}; // group id -> toc link element
  var openMenu = null;

  var SVG_NS = "http://www.w3.org/2000/svg";
  var ICON_FOLDER =
    '<path fill="currentColor" d="M1.5 3.4c0-.5.4-.9.9-.9h2.8c.24 0 .47.1.64.27l.87.87h5.79c.5 0 .9.4.9.9V13c0 .28-.22.5-.5.5H1.5V3.4Z"/>';
  var ICON_GEAR =
    '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M9.1 1H6.9l-.4 2.06c-.43.18-.83.41-1.2.7l-1.96-.8-1.1 1.9 1.56 1.36a5.6 5.6 0 0 0 0 1.38L2.24 9l1.1 1.9 1.96-.8c.37.29.77.52 1.2.7L6.9 13h2.2l.4-2.06c.43-.18.83-.41 1.2-.7l1.96.8 1.1-1.9-1.56-1.36a5.6 5.6 0 0 0 0-1.38L13.76 5l-1.1-1.9-1.96.8a5.5 5.5 0 0 0-1.2-.7L9.1 1Zm-1.1 4.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z"/>';

  /**
   * Tell the host a message got past the origin check and was handled: the one proof, short of a
   * screenshot, that host-to-webview delivery works in a real host
   * (test/integration/webviewDelivery.test.ts). Called from the branches that handled a message
   * only, so a type this script does not know is never acked.
   */
  function acknowledge(type) {
    vscode.postMessage({ type: "rendered", of: type });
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
    if (msg.type === "schema") {
      schema = msg.schema;
      // The setting's value is the field's default; the reader may then edit it for
      // this launch only, so it is never written back.
      setSetupCommand(msg.setupCommand);
      resultDirPreview = msg.resultDirPreview || "";
      listingLinks = msg.listingLinks || {};
      sessionPossible = Boolean(msg.sessionPossible);
      sessionSettingEnabled = Boolean(msg.sessionEnabled);
      tickedWith = msg.tickedWith || {};
      render();
      acknowledge(msg.type);
    } else if (msg.type === "sessionEnabled") {
      // `vtuneLite.session.enabled` changed under an open form. Only the preview's `--session`
      // depends on it, so the preview alone is recomputed: `render()` would rebuild every control
      // and lose whatever the reader has typed, and no gating changed, so `updateAll()` has
      // nothing else to do.
      sessionSettingEnabled = Boolean(msg.enabled);
      updatePreview();
      acknowledge(msg.type);
    } else if (msg.type === "tickedWith") {
      // The setting changed under an open form. A flag newly on the list is ticked now if its
      // prerequisite already is; one taken off the list keeps whatever the reader sees.
      var before = tickedWith;
      tickedWith = msg.tickedWith || {};
      for (var added in tickedWith) {
        if (!before[added] && controls[added]) {
          controls[added].tickedOn = false;
        }
      }
      updateAll();
      acknowledge(msg.type);
    } else if (msg.type === "seed") {
      applySeed(msg.flags || {}, msg.appCommand || "");
      setSetupCommand(msg.setupCommand);
      acknowledge(msg.type);
    } else if (msg.type === "pathPicked") {
      var c = controls[msg.flag];
      if (c && c.valueEl) {
        selectValue(c, msg.value);
        updateAll();
      }
      acknowledge(msg.type);
    } else if (msg.type === "setFlag") {
      setFlagValue(msg.flag, msg.value);
      acknowledge(msg.type);
    } else if (msg.type === "metricGroups") {
      setDynamicChoices(msg);
      acknowledge(msg.type);
    }
  });

  /**
   * Fill one control from a value picked in a listing panel. Through updateAll, so the requires
   * gating, the conflicts and the -g pin still have the last word over a pick.
   */
  function setFlagValue(flag, value) {
    var c = controls[flag];
    if (!c || !c.valueEl || typeof value !== "string") {
      return;
    }
    selectValue(c, value);
    updateAll();
    // A search may be hiding the row just filled, making the pick look like it did nothing.
    if (c.row.classList.contains("hidden")) {
      document.getElementById("search").value = "";
      applySearch();
    }
    c.row.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function isSelect(el) {
    return isSingleSelect(el) || isMultiSelect(el);
  }

  function isSingleSelect(el) {
    return !!el && el.tagName === "VSCODE-SINGLE-SELECT";
  }

  function isMultiSelect(el) {
    return !!el && el.tagName === "VSCODE-MULTI-SELECT";
  }

  /** Add one option, as a selected one when `selected` (see {@link setOptions}). */
  function appendOption(selectEl, value, label, selected) {
    var opt = document.createElement("vscode-option");
    opt.setAttribute("value", value);
    if (selected) {
      opt.setAttribute("selected", "");
    }
    opt.textContent = label;
    selectEl.appendChild(opt);
    return opt;
  }

  /** A `creatable` option sets only the property, ours only the attribute. */
  function optionValue(opt) {
    return typeof opt.value === "string" ? opt.value : opt.getAttribute("value") || "";
  }

  function options(selectEl) {
    return Array.prototype.slice.call(selectEl.querySelectorAll("vscode-option"));
  }

  /**
   * One control's value as the command line spells it: a comma-separated list for a multi-select,
   * whose `.value` is an ARRAY, and the trimmed text for everything else. Every read goes through
   * here, so no caller has to know which kind it is holding.
   */
  function controlValue(c) {
    if (!c.valueEl) {
      return "";
    }
    if (isMultiSelect(c.valueEl)) {
      return (c.valueEl.value || []).join(",");
    }
    return String(c.valueEl.value || "").trim();
  }

  /** The names in a `-g`-shaped value, empty entries dropped. */
  function valueList(value) {
    return String(value || "")
      .split(",")
      .map(function (name) {
        return name.trim();
      })
      .filter(Boolean);
  }

  /**
   * Rebuild a select's option list from `choices` ({name, domain?}), selecting `selected` (a
   * comma-separated value), and appending any selected name the choices lack: a group replayed from
   * another machine, or a pick that beat the list.
   *
   * Marking an option `selected` as it is built is the only way to choose one; assigning `.value`
   * does not survive a rebuild. This and {@link selectValue} own every write to these controls, for
   * the traps in ARCHITECTURE.md section 6. A single-select gets our "(not set)" option first,
   * because its face renders the selected option's label and would otherwise sit empty; a
   * multi-select needs none, its empty state being a "0 Selected" badge.
   */
  function setOptions(selectEl, choices, selected) {
    var wanted = valueList(selected);
    var listed = {};
    selectEl.textContent = "";
    if (!isMultiSelect(selectEl)) {
      appendOption(selectEl, "", "(not set)", wanted.length === 0);
    }
    choices.forEach(function (choice) {
      listed[choice.name] = true;
      var opt = appendOption(selectEl, choice.name, choice.name, wanted.indexOf(choice.name) >= 0);
      if (choice.description) {
        // The component shows the active option's `description` in the dropdown, so browsing explains
        // each group in vtune-lite's own words. `greyClashingOptions` folds it into the hover title too.
        opt.setAttribute("description", choice.description);
      }
    });
    wanted.forEach(function (name) {
      if (!listed[name]) {
        appendOption(selectEl, name, name, true);
      }
    });
    selectEl.value = isMultiSelect(selectEl) ? wanted : wanted[0] || "";
  }

  /**
   * Choose `value` (comma-separated) without rebuilding the list: an option per name the list lacks,
   * exactly the chosen ones marked `selected`, the valueless option `creatable` makes from an empty
   * entry dropped, and the domain greying re-applied. For a single-select "" is our "(not set)".
   */
  function selectValue(c, value) {
    if (!isSelect(c.valueEl)) {
      c.valueEl.value = value;
      return;
    }
    var multi = isMultiSelect(c.valueEl);
    var wanted = valueList(value);
    // A single-select holds one name ("" being "(not set)"); a multi-select holds the whole list.
    var targets = multi ? wanted : [wanted[0] || ""];
    var found = {};
    options(c.valueEl).forEach(function (opt, i) {
      // A single-select's index 0 is our "(not set)"; anything else valueless came from `creatable`.
      if (optionValue(opt) === "" && (multi || i > 0)) {
        opt.remove();
        return;
      }
      var isValue = targets.indexOf(optionValue(opt)) >= 0;
      opt.toggleAttribute("selected", isValue);
      if (isValue) {
        found[optionValue(opt)] = true;
      }
    });
    targets.forEach(function (name) {
      if (name && !found[name]) {
        appendOption(c.valueEl, name, name, true);
      }
    });
    var next = multi ? wanted : wanted[0] || "";
    // Guarded: the component's own `change` handler calls this with what it just selected, so an
    // unconditional write would recurse if it re-dispatched `change`.
    if (controlValue(c) !== wanted.join(",")) {
      c.valueEl.value = next;
    }
    greyClashingOptions(c);
  }

  /**
   * The names of `value` that can be collected together: the first claimant of a domain wins, a later
   * clash is dropped. The greying alone is not enough, because `vscode-multi-select`'s option click
   * calls `toggleOptionSelected` without testing `disabled` (its single-select twin does), so a click
   * on a greyed row selects it anyway. A value that arrived whole and already clashed (a replay of
   * `-g A,B`) is left alone until the reader touches the control: trimming it would rewrite their run.
   */
  function collectableOnly(c, value) {
    var claimed = {};
    var kept = [];
    valueList(value).forEach(function (name) {
      var key = domainKey(c, name);
      if (claimed[key] === undefined) {
        claimed[key] = name;
        kept.push(name);
      }
    });
    return kept.join(",");
  }

  /**
   * Grey the options that cannot join the current selection: one group per L0 domain, with every group
   * whose domain vtune-lite did not print sharing one null bucket, which is what holds a shipped build
   * to a single group. Cosmetic alone (see {@link collectableOnly}), but it shows the reason.
   */
  function greyClashingOptions(c) {
    if (!isMultiSelect(c.valueEl)) {
      return;
    }
    var chosen = valueList(controlValue(c));
    var claimed = {};
    chosen.forEach(function (name) {
      claimed[domainKey(c, name)] = name;
    });
    options(c.valueEl).forEach(function (opt) {
      var name = optionValue(opt);
      var key = domainKey(c, name);
      var owner = claimed[key];
      var blocked = !!owner && owner !== name;
      opt.disabled = blocked;
      // Two reasons, not the same thing: a shared domain number, or a tool that printed no domains at
      // all. The group's own description follows, so a hover explains the option either way.
      var reason = !blocked
        ? ""
        : key === "unknown"
          ? "This vtune-lite reports no metric group domains, so only one group can be collected"
          : "Same domain as " + owner + ", so the two cannot be collected together";
      opt.title = [reason, opt.getAttribute("description") || ""].filter(Boolean).join("\n");
    });
  }

  /** A group's domain as a map key: its number, or one shared bucket for "vtune-lite did not say". */
  function domainKey(c, name) {
    var choices = c.choices || [];
    for (var i = 0; i < choices.length; i++) {
      // Not `choices[i].domain ||`: domain 0 is a domain.
      if (choices[i].name === name && choices[i].domain !== undefined) {
        return "d" + choices[i].domain;
      }
    }
    return "unknown";
  }

  /**
   * Fill a `choicesFrom` control with the list the host captured from the tool, keeping whatever
   * was already chosen: a seeded replay, the stall pin or an earlier pick.
   */
  function setDynamicChoices(msg) {
    var c = controls[msg.flag];
    if (!c || !isSelect(c.valueEl)) {
      return;
    }
    // Domains mean a vtune-lite whose -g takes a list. Set here, not at render: the answer needs a
    // capture, and the form has to paint before that finishes.
    c.choices = msg.groups || [];
    setOptions(c.valueEl, c.choices, controlValue(c));
    // setOptions only builds, and nothing else in this path calls selectValue.
    greyClashingOptions(c);
    // A failed list still leaves the field usable: it takes a typed name, since vtune-lite accepts
    // groups its own listing never prints, and an old build with no `--metric-list` captures fine.
    // The listing itself is what is gone, so `updateAll` disables its link.
    c.listFailed = !!msg.failed;
    c.statusText = msg.failed ? "vtune-lite could not list the metric groups; type one instead" : "";
    c.statusDetail = msg.failed ? msg.detail || "" : "";
    // Carried on the link as well as the note: a disabled button shows no title in Chromium, but the
    // attribute is what puts it back when a later list succeeds.
    if (c.linkEl) {
      c.linkEl.title = msg.failed
        ? c.statusText + (c.statusDetail ? ": " + c.statusDetail : "")
        : c.linkEl.getAttribute("data-title") || "";
    }
    updateAll();
  }

  // bindById(id, ev, fn) is equivalent to document.getElementById(id).addEventListener(ev, fn),
  // with an added null check for getElementById() return value,
  // logs err instead of throwing
  function bindById(id, ev, fn) {
    var elem = document.getElementById(id);
    if (elem) {
      elem.addEventListener(ev, fn);
    } else {
      console.error("launcher: missing element " + id);
    }
  }

  bindById("run", "click", onRun);

  bindById("copy-command", "click", function () {
    // Not the preview text: that carries a placeholder for the result directory, so the
    // extension composes the runnable command from the same form values instead.
    var appEl = document.getElementById("app-command");
    vscode.postMessage({
      type: "copyCommand",
      appCommand: appEl ? appEl.value.trim() : "",
      flags: gatherFlags(),
      setupCommand: setupCommandValue()
    });
    flashCopied();
  });
  bindById("app-command", "input", updatePreview);
  bindById("search", "input", applySearch);
  bindById("reset-all", "click", resetAll);
  document.addEventListener("click", function (e) {
    if (openMenu && !openMenu.contains(e.target) && !(e.target.closest && e.target.closest(".gear"))) {
      closeMenu();
    }
  });

  vscode.postMessage({ type: "ready" });

  function el(tag, className) {
    var e = document.createElement(tag);
    if (className) {
      e.className = className;
    }
    return e;
  }

  function svg(inner) {
    var s = document.createElementNS(SVG_NS, "svg");
    s.setAttribute("viewBox", "0 0 16 16");
    s.setAttribute("width", "16");
    s.setAttribute("height", "16");
    s.setAttribute("aria-hidden", "true");
    s.innerHTML = inner;
    return s;
  }

  function render() {
    controls = {};
    groupEls = {};
    tocEls = {};
    var listEl = document.getElementById("groups");
    var tocEl = document.getElementById("toc");
    if (listEl) {
      listEl.textContent = "";
    } else {
      console.error("launcher: missing #groups element");
    }
    if (tocEl) {
      tocEl.textContent = "";
    } else {
      console.error("launcher: missing #toc element");
    }
    schema.groups.forEach(function (group) {
      var flags = schema.flags.filter(function (f) {
        return f.group === group.id && !f.hidden && f.type !== "action";
      });
      if (flags.length === 0) {
        return;
      }
      var section = el("section", "group");
      section.dataset.group = group.id;
      var h = el("h2");
      h.textContent = group.label;
      section.appendChild(h);
      flags.forEach(function (flag) {
        section.appendChild(renderFlag(flag, group.id));
      });
      listEl.appendChild(section);
      groupEls[group.id] = section;

      var link = el("a");
      link.textContent = group.label;
      link.addEventListener("click", function () {
        section.scrollIntoView({ block: "start", behavior: "smooth" });
      });
      tocEl.appendChild(link);
      tocEls[group.id] = link;
    });
    setupScrollspy();
    updateAll();
  }

  function renderFlag(flag, groupId) {
    var isBool = flag.type === "bool";
    var row = el("div", "flag");

    var bar = el("span", "modified-bar");
    row.appendChild(bar);

    var gear = document.createElement("vscode-icon");
    gear.className = "gear";
    gear.setAttribute("name", "gear");
    gear.setAttribute("action-icon", "");
    // `label`, not `aria-label`: with `action-icon` the component renders its own shadow <button>
    // and names it from this attribute, so a title alone leaves a keyboard-reachable button unnamed.
    gear.setAttribute("label", "More actions");
    gear.setAttribute("title", "More actions");
    gear.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleGearMenu(gear, controls[flag.name]);
    });
    row.appendChild(gear);

    var main = el("div", "flag-main");
    var nameText = flag.alias ? flag.name + " (" + flag.alias + ")" : flag.name;

    var checkboxEl = null;
    var valueEl = null;
    var linkEl = null;
    var clearEl = null;

    if (isBool) {
      // One unit: "[ ] --call-logging (-c)" then the description indented below.
      row.classList.add("bool");
      checkboxEl = document.createElement("vscode-checkbox");
      checkboxEl.className = "flag-check";
      checkboxEl.setAttribute("label", nameText);
      checkboxEl.addEventListener("change", updateAll);
      checkboxEl.addEventListener("input", updateAll);
      main.appendChild(checkboxEl);
      if (flag.help) {
        var bdesc = el("div", "flag-desc");
        bdesc.textContent = flag.help;
        main.appendChild(bdesc);
      }
    } else {
      var nameEl = el("div", "flag-name");
      nameEl.textContent = nameText;
      main.appendChild(nameEl);
      if (flag.help) {
        var vdesc = el("div", "flag-desc");
        vdesc.textContent = flag.help;
        main.appendChild(vdesc);
      }
      var control = el("div", "flag-control");
      // A `choicesFrom` flag gets the select even while empty, its list arriving later. The schema
      // carries plain names, a listing adds domains, so both use the one choice shape.
      var choices = (flag.choices || []).map(function (name) {
        return { name: name };
      });
      if (choices.length || flag.choicesFrom) {
        // A multi-select from the start, never upgraded later, so the control does not change under
        // the reader's hands. Safe on a tool that takes one group: with no domains reported every
        // group shares the null bucket, so picking one greys the rest and no list can be built.
        valueEl = document.createElement(
          flag.choicesFrom ? "vscode-multi-select" : "vscode-single-select"
        );
        if (flag.choicesFrom) {
          // `creatable` is not optional: the component reports the selected option and never the
          // typed text, so it is the only way a group vtune-lite accepts but never printed gets in.
          valueEl.setAttribute("combobox", "");
          valueEl.setAttribute("creatable", "");
        }
        setOptions(valueEl, choices, "");
        valueEl.addEventListener("change", function () {
          // Adopt what the component selected, minus what cannot be collected beside the rest: a
          // multi-select toggles a greyed option regardless. Also tidies up after `creatable`.
          var c = controls[flag.name];
          selectValue(c, collectableOnly(c, controlValue(c)));
          updateAll();
        });
      } else {
        valueEl = document.createElement("vscode-textfield");
        valueEl.setAttribute("type", flag.type === "int" ? "number" : "text");
        if (flag.default !== undefined) {
          valueEl.setAttribute("placeholder", String(flag.default));
        } else if (flag.valueHint) {
          valueEl.setAttribute("placeholder", flag.valueHint);
        }
        valueEl.addEventListener("input", updateAll);
        valueEl.addEventListener("change", updateAll);
        if (flag.type === "path") {
          var browse = document.createElement("vscode-icon");
          browse.setAttribute("slot", "content-after");
          browse.setAttribute("name", "folder-opened");
          browse.setAttribute("action-icon", "");
          browse.setAttribute("label", "Browse for a path");
          browse.setAttribute("title", "Browse\u2026");
          browse.addEventListener("click", function () {
            vscode.postMessage({ type: "pickPath", flag: flag.name, pathKind: flag.pathKind || "file" });
          });
          valueEl.appendChild(browse);
        }
      }
      valueEl.className = "value";
      control.appendChild(valueEl);
      if (isMultiSelect(valueEl)) {
        // The component's own "Deselect all" is inside the open dropdown, so emptying the field
        // means opening it first. This sits beside the field, where the selection is visible.
        clearEl = document.createElement("vscode-icon");
        clearEl.className = "value-clear";
        clearEl.setAttribute("name", "clear-all");
        clearEl.setAttribute("action-icon", "");
        // No `role` or `aria-label` on the host: the shadow <button> is the real control (tabbable,
        // and its click reaches this listener), so a role here would nest one button in another and
        // the name would sit on a wrapper the keyboard never lands on.
        clearEl.setAttribute("label", "Clear the selection");
        clearEl.setAttribute("title", "Clear the selection");
        clearEl.addEventListener("click", function () {
          selectValue(controls[flag.name], "");
          updateAll();
        });
        control.appendChild(clearEl);
      }
      linkEl = listingLink(flag.name);
      if (linkEl) {
        // Lays the row out as flex; see .flag-control.with-link.
        control.classList.add("with-link");
        control.appendChild(linkEl);
      }
      main.appendChild(control);
    }

    var note = el("div", "note");
    main.appendChild(note);
    row.appendChild(main);

    var matchText = (flag.name + " " + (flag.alias || "") + " " + (flag.help || "")).toLowerCase();
    controls[flag.name] = {
      flag: flag,
      row: row,
      checkboxEl: checkboxEl,
      valueEl: valueEl,
      linkEl: linkEl,
      clearEl: clearEl,
      noteEl: note,
      groupId: groupId,
      matchText: matchText,
      requiresBlocked: false,
      /** Whether a flag this one is ticked with was on at the last `applyTickedWith`. */
      tickedOn: false,
      /** Set once the host answers `choicesFrom`: there is no listing to open when it could not. */
      listFailed: false,
      /** {name, domain?} per choice: the domains are what `greyClashingOptions` reads. */
      choices: choices || [],
      // Every `choicesFrom` flag must get an answer from the host, success or failure, or this
      // line never clears.
      statusText: flag.choicesFrom ? "Loading the list from vtune-lite\u2026" : "",
      statusDetail: ""
    };
    return row;
  }

  /**
   * The link beside a flag a listing can fill, null for every other flag. A button rather than an
   * anchor: there is no URL, and a button is already keyboard-operable.
   */
  function listingLink(flagName) {
    var listing = listingLinks[flagName];
    if (!listing) {
      return null;
    }
    var link = el("button", "flag-link");
    link.type = "button";
    link.textContent = listing.label;
    link.title = "Run vtune-lite " + listing.action + " and pick a value from what it reports";
    // Kept for `setDynamicChoices`, which overwrites the title with vtune-lite's reason on a failure
    // and has to be able to put this back.
    link.setAttribute("data-title", link.title);
    link.addEventListener("click", function () {
      var c = controls[flagName];
      vscode.postMessage({
        type: "action",
        name: listing.action,
        setupCommand: setupCommandValue(),
        // A value cannot land in a disabled or pinned control, so the panel opens read-only there
        // rather than take picks `updateAll` would wipe.
        pickable: !!c && !!c.valueEl && !c.valueEl.disabled,
        // What the field holds now, so the listing opens with it already ticked. A pick posts the
        // whole selection, so starting blank would turn "add one more" into "replace them all".
        value: c ? controlValue(c) : ""
      });
    });
    return link;
  }

  function rawSet(c) {
    if (c.checkboxEl) {
      return c.checkboxEl.checked;
    }
    if (c.valueEl) {
      return controlValue(c) !== "";
    }
    return false;
  }

  function isActive(name) {
    var c = controls[name];
    return !!(c && !c.flag.unavailable && !c.requiresBlocked && rawSet(c));
  }

  /**
   * Whether Run will invent a `--session` for this form: the host's capability and the setting,
   * both of them the host's to decide. The mirror of sessionControlCore.sessionControlSupported,
   * kept in step with it by hand the way this preview is kept in step with composeArgs. Ticking
   * `--start-paused` used to force it on here as well; it no longer does, because with a session
   * vtune-lite ignores the in-application resume such a run may be relying on.
   */
  function sessionWanted() {
    return sessionPossible && sessionSettingEnabled;
  }

  /**
   * Tick each `tickedWith` flag on the moment one of the flags it goes with turns on (or at
   * once, for a flag that goes with none). Only on that edge, remembered in `tickedOn`: the
   * reader's untick must survive every later `updateAll`, which runs per keystroke.
   */
  function applyTickedWith() {
    for (var name in tickedWith) {
      var c = controls[name];
      if (!c || !c.checkboxEl) {
        continue;
      }
      var withFlags = tickedWith[name].withFlags || [];
      var on = withFlags.length === 0 || withFlags.some(isActive);
      if (on && !c.tickedOn) {
        c.checkboxEl.checked = true;
      }
      c.tickedOn = on;
    }
  }

  function updateAll() {
    var name, c;
    applyTickedWith();
    // Pass 1: dependency (requires) gating.
    for (name in controls) {
      c = controls[name];
      var req = c.flag.requires;
      c.requiresBlocked = !!(req && req.length && !req.some(isActive));
    }
    // Pass 2: mutual-exclusion (conflictsWith).
    var conflictOwner = {};
    for (name in controls) {
      if (!isActive(name)) {
        continue;
      }
      (controls[name].flag.conflictsWith || []).forEach(function (other) {
        if (!conflictOwner[other]) {
          conflictOwner[other] = name;
        }
      });
    }
    // Apply.
    for (name in controls) {
      c = controls[name];
      // Unavailable (set by the extension, e.g. metric modes with no groups) is
      // a hard block that outranks the requires/conflicts gating.
      var unavailable = !!c.flag.unavailable;
      var blockedByReq = c.requiresBlocked;
      var blockedByConflict = !!conflictOwner[name] && !rawSet(c);
      var disabled = unavailable || blockedByReq || blockedByConflict;
      // A locked value (e.g. -g pinned to EuStallSampling while --stall-sampling is
      // on) forces the value and makes the field read-only. Unlike the disabled
      // cases above, the flag stays active, but the preview and composeArgs leave it
      // off the command line, as the flag that pins it already implies it.
      var lock = c.flag.lockedValue;
      var locked = !!(lock && isActive(lock.whenFlag));
      // Only when it differs: this runs per keystroke and selectValue walks the option list, which
      // the metric groups make long.
      if (locked && c.valueEl && controlValue(c) !== lock.value) {
        selectValue(c, lock.value);
      }
      if (disabled) {
        if (c.checkboxEl) {
          c.checkboxEl.checked = false;
        }
        if (c.valueEl && controlValue(c) !== "") {
          selectValue(c, "");
        }
      }
      if (c.checkboxEl) {
        c.checkboxEl.disabled = disabled;
      }
      if (c.valueEl) {
        c.valueEl.disabled = disabled || locked;
      }
      // Nothing to clear, or nothing that may be changed: a pinned or blocked field owns its value.
      if (c.clearEl) {
        c.clearEl.classList.toggle("hidden", disabled || locked || controlValue(c) === "");
      }
      // Disabled with its control, and again when the list could not be read: a link opening a picker
      // that cannot pick, or a listing with nothing to show, offers a choice that is not there. The
      // field's note keeps the reason either way, a disabled button having no hoverable title.
      if (c.linkEl) {
        c.linkEl.disabled = disabled || locked || c.listFailed;
      }
      c.row.classList.toggle("disabled", disabled);
      c.row.classList.toggle("locked", locked && !disabled);
      c.row.classList.toggle("set", isActive(name));
      // One element, error color by default. A still-loading list shares it but is styled down and
      // ranked last, so a blocked or pinned control explains itself first.
      var neutral = false;
      if (unavailable) {
        c.noteEl.textContent = c.flag.unavailableReason || "Unavailable";
      } else if (blockedByReq) {
        c.noteEl.textContent = "Requires " + (c.flag.requires || []).join(" or ");
      } else if (blockedByConflict) {
        c.noteEl.textContent = "Conflicts with " + conflictOwner[name];
      } else if (locked) {
        c.noteEl.textContent = lock.reason;
      } else {
        // A list still loading, or one that could not be read: both are status, not a problem with
        // the value, so both are styled down and neither stops a run.
        // Or the note of a flag the form ticked for the reader, while it is ticked: what a
        // default they did not choose does (`--capture-assembly` writes the kernels' assembly).
        var tickedNote =
          tickedWith[name] && c.checkboxEl && c.checkboxEl.checked ? tickedWith[name].note : "";
        c.noteEl.textContent = c.statusText || tickedNote || "";
        neutral = true;
      }
      c.noteEl.classList.toggle("info", neutral);
      c.noteEl.title = neutral ? c.statusDetail || "" : "";
    }
    updateCount();
    updatePreview();
  }

  function updateCount() {
    var n = 0, name;
    for (name in controls) {
      if (isActive(name)) {
        n++;
      }
    }
    document.getElementById("count").textContent =
      n === 0 ? "No flags set" : n + (n === 1 ? " flag set" : " flags set");
    document.getElementById("reset-all").classList.toggle("hidden", n === 0);
  }

  function resetFlag(c) {
    if (c.checkboxEl) {
      c.checkboxEl.checked = false;
    }
    // Its default may be "ticked" (`tickedWith`): forget the edge so `updateAll` applies it again.
    c.tickedOn = false;
    if (c.valueEl) {
      selectValue(c, "");
    }
  }

  function resetAll() {
    for (var name in controls) {
      resetFlag(controls[name]);
    }
    updateAll();
  }

  // Pre-fill the form from a seed (e.g. a replay): set the app command, then for
  // each seeded flag set its control (checkbox or value). Clears controls not in
  // the seed so the form reflects exactly the seeded run.
  function applySeed(flags, appCommand) {
    if (!schema) {
      return;
    }
    document.getElementById("app-command").value = appCommand || "";
    for (var name in controls) {
      var c = controls[name];
      var has = Object.prototype.hasOwnProperty.call(flags, name);
      if (c.checkboxEl) {
        c.checkboxEl.checked = has;
      }
      if (c.valueEl) {
        var v = flags[name];
        var seeded = has && typeof v !== "boolean" ? String(v) : "";
        // A replayed run can name a metric group this machine's list does not carry: captured on
        // another GPU, or captured here before the list could be read. Without its own option the
        // select would silently keep nothing and the flag would vanish from the command.
        selectValue(c, seeded);
      }
    }
    // A replay shows the run as it was: a flag the form would tick, but that run did not carry,
    // stays unticked. So the edge counts as already taken for whatever the seed turned on.
    for (var ticked in tickedWith) {
      var withFlags = tickedWith[ticked].withFlags || [];
      if (controls[ticked]) {
        controls[ticked].tickedOn =
          withFlags.length === 0 ||
          withFlags.some(function (w) {
            return Object.prototype.hasOwnProperty.call(flags, w);
          });
      }
    }
    updateAll();
  }

  /**
   * Normalise the one value the launch normalises: `--session`, trimmed, and dropped when nothing is
   * left. The mirror of `commandCompose.trimmedSessionFlag`, kept in step with it by hand like the
   * rest of this preview.
   *
   * Without it the preview lied twice for a whitespace-only field: it showed `--session '   '`, and
   * the presence of that value suppressed the `<session>` placeholder for the name the run really
   * gets. A padded name showed padded while the run used the trimmed one.
   *
   * The host trims again on arrival, and must: a webview is a separate renderer and its word is not
   * evidence (`flagValidate`, ARCHITECTURE section 6). This copy exists so the form AGREES with what
   * the host will do, not so the host can skip doing it.
   */
  function trimmedSessionFlag(flags) {
    var typed = flags[SESSION_FLAG];
    if (typeof typed !== "string") {
      return flags;
    }
    var trimmed = typed.trim();
    if (trimmed === "") {
      delete flags[SESSION_FLAG];
    } else {
      flags[SESSION_FLAG] = trimmed;
    }
    return flags;
  }

  function gatherFlags() {
    var flags = {};
    for (var name in controls) {
      var c = controls[name];
      if (!isActive(name)) {
        continue;
      }
      if (c.flag.type === "bool") {
        flags[name] = true;
      } else {
        var v = controlValue(c);
        if (!v && c.flag.default !== undefined) {
          v = String(c.flag.default);
        }
        if (v) {
          flags[name] = v;
        }
      }
    }
    return trimmedSessionFlag(flags);
  }

  function quote(s) {
    if (s === "") {
      return "''";
    }
    return /^[A-Za-z0-9_./:=,+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
  }

  /**
   * Quote a --result-dir preview the way `quote` does every other value, without
   * quoting the placeholder inside it: a base holding a space has to look like the one
   * argument it becomes, and `~` is left bare because a quoted tilde would not expand.
   */
  function quotePreviewPath(value) {
    var i = value.indexOf(PLACEHOLDER);
    if (i < 0) {
      return quote(value);
    }
    var base = value.slice(0, i);
    return /^[A-Za-z0-9_~./:=,+\\-]*$/.test(base) ? value : quote(base) + PLACEHOLDER;
  }

  /** Confirm a copy landed: the icon becomes a tick for a moment. */
  function flashCopied() {
    var icon = document.getElementById("copy-command");
    icon.setAttribute("name", "check");
    setTimeout(function () {
      icon.setAttribute("name", "copy");
    }, 1200);
  }

  /**
   * Write `parts` into the preview, joined by spaces. `placeholders` maps a part's index
   * to the `{ token, title }` inside it that the run invents (the result folder, the
   * session name); each gets its own span so the invented half can look invented.
   */
  function setPreview(parts, placeholders) {
    var pv = document.getElementById("preview");
    pv.textContent = "";
    parts.forEach(function (part, i) {
      if (i > 0) {
        pv.appendChild(document.createTextNode(" "));
      }
      var placeholder = placeholders[i];
      if (placeholder) {
        var base = part.slice(0, part.indexOf(placeholder.token));
        if (base) {
          pv.appendChild(document.createTextNode(base));
        }
        var ph = document.createElement("span");
        ph.className = "ph";
        ph.textContent = placeholder.token;
        ph.title = placeholder.title;
        pv.appendChild(ph);
      } else {
        pv.appendChild(document.createTextNode(part));
      }
    });
  }

  function updatePreview() {
    if (!schema) {
      return;
    }
    var flags = gatherFlags();
    var parts = ["vtune-lite"];
    schema.flags.forEach(function (f) {
      if (!(f.name in flags)) {
        return;
      }
      // Pinned by another flag that implies it, so composeArgs leaves it out too.
      if (f.lockedValue && f.lockedValue.whenFlag in flags) {
        return;
      }
      if (f.type === "bool") {
        parts.push(f.name);
      } else {
        parts.push(f.name, quote(String(flags[f.name])));
      }
    });
    var hasOutput = ["--result-dir", "--output", "--output-dir-path"].some(function (n) {
      return n in flags;
    });
    // The injected --result-dir: the base is known (a setting, else a temp dir), only
    // the folder inside it is named at launch, so only that part reads as a placeholder.
    var placeholders = {};
    if (!hasOutput) {
      parts.push("--result-dir");
      placeholders[parts.length] = {
        token: PLACEHOLDER,
        title: "A fresh folder, named when the run starts"
      };
      parts.push(quotePreviewPath(resultDirPreview));
    }
    // The injected --session, in the order composeArgs injects it (after --result-dir):
    // the name is invented at launch, and is what the run's pause/resume/stop act on.
    if (sessionWanted() && !(SESSION_FLAG in flags)) {
      parts.push(SESSION_FLAG);
      placeholders[parts.length] = {
        token: SESSION_PLACEHOLDER,
        title: "A name generated at launch, so the run can be paused, resumed and stopped"
      };
      parts.push(SESSION_PLACEHOLDER);
    }
    var app = document.getElementById("app-command").value.trim();
    if (app) {
      parts.push(app);
    }
    setPreview(parts, placeholders);
    var runBtn = document.getElementById("run");
    runBtn.disabled = !app;
    runBtn.title = app ? "" : "Enter an application command first";
  }

  function onRun() {
    var appCommand = document.getElementById("app-command").value.trim();
    if (!appCommand) {
      return;
    }
    var flags = gatherFlags();
    vscode.postMessage({
      type: "run",
      appCommand: appCommand,
      flags: flags,
      setupCommand: setupCommandValue()
    });
  }

  /** The setup-command field's text, trimmed. Empty means run no setup command. */
  function setupCommandValue() {
    return document.getElementById("setup-command").value.trim();
  }

  /** Seed the setup-command field, leaving it empty when the setting is unset. */
  function setSetupCommand(value) {
    document.getElementById("setup-command").value = value || "";
  }

  function closeMenu() {
    if (openMenu) {
      openMenu.remove();
      openMenu = null;
    }
  }

  function copyText(c) {
    if (c.flag.type === "bool") {
      return c.flag.name;
    }
    var v = controlValue(c);
    return v ? c.flag.name + " " + v : c.flag.name;
  }

  function toggleGearMenu(anchor, c) {
    if (openMenu && openMenu.dataset.for === c.flag.name) {
      closeMenu();
      return;
    }
    closeMenu();
    var menu = el("div", "menu");
    menu.dataset.for = c.flag.name;
    function item(text, fn) {
      var mi = el("div", "menu-item");
      mi.textContent = text;
      mi.addEventListener("click", function () {
        fn();
        closeMenu();
      });
      menu.appendChild(mi);
    }
    item("Reset to default", function () {
      resetFlag(c);
      updateAll();
    });
    item("Copy flag", function () {
      vscode.postMessage({ type: "copy", text: c.flag.name });
    });
    item("Copy flag and value", function () {
      vscode.postMessage({ type: "copy", text: copyText(c) });
    });
    document.body.appendChild(menu);
    var r = anchor.getBoundingClientRect();
    menu.style.top = r.bottom + 2 + "px";
    menu.style.left = Math.max(4, r.right - menu.offsetWidth) + "px";
    openMenu = menu;
  }

  function applySearch() {
    var q = document.getElementById("search").value.trim().toLowerCase();
    var name;
    for (name in controls) {
      var c = controls[name];
      c.row.classList.toggle("hidden", !(!q || c.matchText.indexOf(q) >= 0));
    }
    for (var id in groupEls) {
      var anyVisible = false;
      for (name in controls) {
        if (controls[name].groupId === id && !controls[name].row.classList.contains("hidden")) {
          anyVisible = true;
          break;
        }
      }
      groupEls[id].classList.toggle("hidden", !anyVisible);
      if (tocEls[id]) {
        tocEls[id].classList.toggle("hidden", !anyVisible);
      }
    }
  }

  function setActiveToc(id) {
    for (var g in tocEls) {
      tocEls[g].classList.toggle("active", g === id);
    }
  }

  function setupScrollspy() {
    var list = document.getElementById("groups");
    var handler = function () {
      var current = null;
      var listTop = list.getBoundingClientRect().top;
      for (var id in groupEls) {
        if (groupEls[id].classList.contains("hidden")) {
          continue;
        }
        if (groupEls[id].getBoundingClientRect().top - listTop <= 8) {
          current = id;
        }
      }
      if (current) {
        setActiveToc(current);
      }
    };
    list.addEventListener("scroll", handler);
    handler();
  }
})();
