/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * All interactivity for the EU-stall report (src/stallReportPanel.ts): opening an
 * instruction's breakdown, which instruction is selected, lighting its producers, the
 * per-stall-type column toggle, register hover, and the hotspot chart's jump to a row. Each reaction is a plain class
 * toggled here, so it restyles exactly the elements it touches. `<details>` still drives
 * opening and closing, for the keyboard and screen-reader support that comes with it.
 *
 * The open breakdown is copied into a dock pinned to the bottom of the viewport
 * (`openInDock`, `#dock` in stallReport.css) rather than expanded under its row. The
 * dock is `position: fixed`, so no row ever moves. That matters more than it looks:
 * expanding in place shifts every row below, and on a 555-row kernel that shift cost
 * 1-2 seconds per click, spent rebuilding the platform accessibility tree for
 * everything that moved (not layout, paint, or script).
 *
 * Six delegated listeners cover the whole document, however many rows it holds.
 */
(function () {
  /** @type {Map<string, HTMLTableRowElement>} row key -> its <tr class="row">. */
  const rows = new Map();
  document.querySelectorAll("tr.row[data-key]").forEach((row) => {
    rows.set(row.dataset.key, row);
  });

  // A landmark, so the breakdown is reachable on its own rather than only as whatever
  // the summary that opened it is followed by.
  const dock = document.createElement("div");
  dock.id = "dock";
  dock.setAttribute("role", "region");
  dock.setAttribute("aria-label", "Instruction breakdown");
  document.body.appendChild(dock);
  const main = document.querySelector("main");

  /** The key of the row whose breakdown is in the dock, or null when it is empty. */
  let openKey = null;

  /**
   * Copy `row`'s breakdown into the dock, under a header naming the instruction. The
   * header reuses the row's own offset/instruction markup as-is, so a copied register
   * span still carries the class the hover handler below groups by, and a copied offset
   * link still opens its source line.
   */
  function openInDock(row) {
    const key = row.dataset.key;
    const breakdown = row.nextElementSibling?.querySelector(".detail");
    if (key === openKey || !breakdown) {
      return;
    }
    const offsetHtml = row.querySelector(".offset").innerHTML;
    const insHtml = row.querySelector(".ins").innerHTML;
    const block = document.createElement("div");
    block.className = "dock-block";
    block.innerHTML =
      "<div class=\"dock-block-header\">" +
      `<span class="dock-block-offset">${offsetHtml}</span>` +
      `<span class="dock-block-ins">${insHtml}</span>` +
      `<button type="button" class="dep-close" data-close="${key}" title="Close" ` +
      "aria-label=\"Close\">&#10005;</button></div>" +
      breakdown.outerHTML;
    // Replaces rather than appends: one instruction's breakdown is in the dock at a time.
    dock.replaceChildren(block);
    openKey = key;
    dock.classList.add("open");
    main?.classList.add("dock-reserved");
  }

  /** Empty the dock, if `key` is the row it is currently showing. */
  function closeInDock(key) {
    if (key !== openKey) {
      return;
    }
    dock.replaceChildren();
    openKey = null;
    dock.classList.remove("open");
    main?.classList.remove("dock-reserved");
  }

  /** The key of the currently selected row, or null when nothing is selected. */
  let selectedKey = null;
  /** The rows the current selection lit, so clearing needs no DOM query to find them. */
  let litRows = [];

  function clearHighlight() {
    litRows.forEach((row) => row.classList.remove("lit"));
    litRows = [];
  }

  function select(key) {
    const row = rows.get(key);
    if (!row) {
      return;
    }
    if (selectedKey && selectedKey !== key) {
      rows.get(selectedKey)?.classList.remove("selected");
    }
    clearHighlight();
    selectedKey = key;
    row.classList.add("selected");
    litRows = (row.dataset.waits ?? "")
      .split(",")
      .filter(Boolean)
      .map((waitKey) => rows.get(waitKey))
      .filter(Boolean);
    litRows.forEach((waitRow) => waitRow.classList.add("lit"));
  }

  /** Drop the mark and highlight, but only if `key` is the row that currently holds them. */
  function deselect(key) {
    if (selectedKey !== key) {
      return;
    }
    rows.get(key)?.classList.remove("selected");
    clearHighlight();
    selectedKey = null;
  }

  /**
   * Close whichever row is open, unless it is `key` itself. Done here rather than with a
   * `<details name>` group because a name groups one set of rows, while this panel can
   * hold a table per device: two devices' rows would each be their own group, and two
   * breakdowns could be open with only one of them marked.
   */
  function closeOtherRow(key) {
    if (openKey === null || openKey === key) {
      return;
    }
    const details = rows.get(openKey)?.querySelector("details");
    if (details) {
      details.open = false;
    }
  }

  // `toggle` does not bubble, but it does reach the capture phase on the way down to its
  // target, which is what lets one listener here cover every <details> in the document.
  document.addEventListener(
    "toggle",
    (e) => {
      // `toggle` fires only on an HTMLDetailsElement, so `e.target` is always one.
      const details = e.target;
      const row = details.closest("tr.row");
      if (row) {
        if (details.open) {
          // One instruction open at a time, across every device's table. Closing the
          // previous row fires this listener again for it, which is harmless: by then
          // `openKey` and `selectedKey` name this row, so both handlers below no-op.
          closeOtherRow(row.dataset.key);
          openInDock(row);
          select(row.dataset.key);
          if (pendingJump === row) {
            pendingJump = null;
            land(row);
          }
        } else {
          closeInDock(row.dataset.key);
          deselect(row.dataset.key);
        }
        return;
      }
      if (details.classList.contains("all-types")) {
        details.closest("table")?.classList.toggle("show-types", details.open);
      }
    },
    true
  );

  // The dock's close button: closing the row's <details> runs the listener above, which
  // clears the dock and the selection.
  document.addEventListener("click", (e) => {
    const button = e.target.closest?.(".dep-close");
    if (!button) {
      return;
    }
    const details = rows.get(button.dataset.close ?? "")?.querySelector("details");
    if (details) {
      details.open = false;
    }
  });

  // The hotspot chart: an offset there opens its row in the listing. Opening the row's
  // <details> runs the `toggle` listener above, so the dock and the selection follow as if
  // the row itself had been clicked. A hotspot is always sampled, so the listing toggle
  // never hides its row.
  //
  // `toggle` fires asynchronously, after the click, and only then does the dock reserve
  // its space at the bottom of the page. Scrolling at click time could clamp at the old
  // page end and leave the row under the dock, so a closed row lands from the listener.
  /** The row a hotspot click opened, until its `toggle` lands it. */
  let pendingJump = null;

  /** Bring `row` into view and move focus to it, so Tab and a screen reader continue there. */
  function land(row) {
    row.scrollIntoView({ block: "center" });
    row.querySelector("summary")?.focus({ preventScroll: true });
  }

  document.addEventListener("click", (e) => {
    const button = e.target.closest?.("button.hot-offset");
    const row = button ? rows.get(button.dataset.jump ?? "") : undefined;
    if (!row) {
      return;
    }
    const details = row.querySelector("details");
    if (details && !details.open) {
      pendingJump = row;
      details.open = true;
    } else {
      land(row);
    }
  });

  // Register highlighting: hovering one operand lights every other sampled occurrence of
  // the same register. `renderInstruction` already gives each qualifying span a second,
  // register-specific class (e.g. `d0-r5`) alongside the shared `reg` class; reading that
  // straight off the element is all the grouping this needs.
  //
  // `getElementsByClassName` rather than a `.${className}` selector: it is live, so it also
  // finds the copy of a register inside the dock, it parses no selector, and the class
  // name never has to be trusted as selector syntax.
  function setRegisterLit(e, on) {
    const el = e.target.closest?.(".reg");
    if (!el) {
      return;
    }
    const className = [...el.classList].find((c) => c !== "reg");
    if (className) {
      for (const n of document.getElementsByClassName(className)) {
        n.classList.toggle("reg-lit", on);
      }
    }
  }
  document.addEventListener("mouseover", (e) => setRegisterLit(e, true));
  document.addEventListener("mouseout", (e) => setRegisterLit(e, false));

  // The listing toggle: hide the instructions the sampler never caught. Panel-wide, not per
  // device: a multi-device report has a box per table, and they move together.
  function showUnsampled(show) {
    document.querySelectorAll("input.show-unsampled").forEach((box) => {
      box.checked = show;
    });
    document.querySelectorAll("section.device table").forEach((table) => {
      table.classList.toggle("hide-unsampled", !show);
    });
    // The dock outlives the row it was opened from, so a row about to be hidden closes
    // itself first; that runs the `toggle` listener above, clearing the dock and the marks.
    if (!show && openKey !== null && rows.get(openKey)?.classList.contains("unsampled")) {
      const details = rows.get(openKey)?.querySelector("details");
      if (details) {
        details.open = false;
      }
    }
  }

  document.addEventListener("change", (e) => {
    const input = e.target.closest?.("input.show-unsampled");
    if (!input) {
      return;
    }
    showUnsampled(input.checked);
  });

  // The heading's kernel name is one clipped line that opens in place on hover
  const kname = document.querySelector("h1 .kname");
  const knameText = kname?.querySelector(".kname-text");
  function markClipped() {
    if (kname && knameText) {
      kname.classList.toggle("clipped", knameText.scrollWidth > knameText.clientWidth);
    }
  }
  markClipped();
  window.addEventListener("resize", markClipped);
})();
