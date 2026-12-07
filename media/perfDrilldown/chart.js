/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

/**
 * SVG charts for the perf metrics drilldown (src/perfDrilldownPanel.ts). One chart per group
 * of the model (a few related counters of one unit, see perfDrilldown.ts:groupCounters), each
 * with its own Y axis and the group's selected counters overlaid. Lines through the samples,
 * or bars when the model says there is only one sample per X (a query capture). A `(bytes)`
 * chart is followed by a `(GB/s)` chart of the same counters, the values the host derived
 * over `GpuTime[ns]`, as upstream plots them.
 *
 * A compare instance gets a pane of its own beside the primary's: the two panes
 * share the Y scale, so equal heights are equal values, but each spans its own instance's
 * time, so a short instance is not a stub at the left edge of a long one. A counter keeps
 * its colour on both sides, one legend entry hides it on both, and hovering one pane places
 * the cursor at the same time in the other. The old overlay, the compare instance dashed on
 * the primary's chart, stays as an option (`opts.overlay`), and is what a bar chart always
 * draws, since grouped bars are already a side-by-side comparison.
 *
 * Built from DOM nodes, no innerHTML, so a kernel name is never interpreted as markup.
 * Exposes one global, `PerfChart`, for the module script beside it.
 */
(function () {
  "use strict";

  const NS = "http://www.w3.org/2000/svg";
  /** Category10 followed by the paler half of Category20, so a group of 20 repeats nothing. */
  const PALETTE = [
    "#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd",
    "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf",
    "#aec7e8", "#ffbb78", "#98df8a", "#ff9896", "#c5b0d5",
    "#c49c94", "#f7b6d2", "#c7c7c7", "#dbdb8d", "#9edae5"
  ];
  const MARGIN = { top: 10, right: 16, bottom: 40, left: 64 };
  const CHART_HEIGHT = 230;
  /** Point markers are drawn only up to this many samples; past it the line is enough. */
  const MARKER_LIMIT = 80;

  function el(name, attrs, text) {
    const node = document.createElementNS(NS, name);
    for (const k in attrs) {
      node.setAttribute(k, String(attrs[k]));
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function div(className, text) {
    const node = document.createElement("div");
    node.className = className;
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  /** "Nice" tick values across [lo, hi], about `count` of them. */
  function ticks(lo, hi, count) {
    if (!(hi > lo)) {
      return [lo];
    }
    const span = hi - lo;
    const step0 = Math.pow(10, Math.floor(Math.log10(span / count)));
    const err = (span / count) / step0;
    const step = step0 * (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1);
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step / 2; v += step) {
      out.push(Math.abs(v) < step / 1e6 ? 0 : v);
    }
    return out;
  }

  function fmt(v) {
    if (!Number.isFinite(v)) {
      return "-";
    }
    if (v === 0) {
      return "0";
    }
    const a = Math.abs(v);
    if (a >= 1e9) {
      return (v / 1e9).toFixed(a >= 1e10 ? 0 : 1) + "G";
    }
    if (a >= 1e6) {
      return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    }
    if (a >= 1e3) {
      return (v / 1e3).toFixed(a >= 1e4 ? 0 : 1) + "k";
    }
    if (a < 0.01) {
      return v.toExponential(1);
    }
    return Number.isInteger(v) ? String(v) : String(parseFloat(v.toPrecision(3)));
  }

  /** Full-precision value for the hover readout. */
  function fmtExact(v) {
    if (!Number.isFinite(v)) {
      return "-";
    }
    return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 4 });
  }

  function uniqueSorted(values) {
    return Array.from(new Set(values.filter(Number.isFinite))).sort((a, b) => a - b);
  }

  /**
   * The series one instance contributes to a chart: each selected counter of the group. With
   * `throughput`, the counter's host-derived `throughputGbps` is drawn instead of its values
   * and the label renamed; a counter without one is left out of that chart. `colorOf` is
   * shared by the instances of one chart, so a counter has the same colour on both sides of
   * a comparison whichever instance it is missing from. `overlaid` is the one-chart form of a
   * comparison: there each instance's line is a legend entry of its own, labelled with its
   * instance and the second dashed; split into panes, one entry per counter covers both.
   * `ix` and `name` (the label without its instance) are what `isHidden` and `toggleHidden`
   * read, so which lines are hidden does not depend on the layout drawing them.
   */
  function collect(inst, ix, group, opts, throughput, colorOf, overlaid) {
    const out = [];
    for (const name of group.counters) {
      if (!opts.selected.has(name)) {
        continue;
      }
      const series = inst.series.find((s) => s.name === name);
      if (!series || (throughput && !series.throughputGbps)) {
        continue;
      }
      const label = throughput ? name.replace(/\[[^\]]*\]\s*$/, "") + " [GB/s]" : name;
      if (!colorOf.has(label)) {
        colorOf.set(label, PALETTE[colorOf.size % PALETTE.length]);
      }
      out.push({
        key: overlaid ? ix + ":" + label : label,
        ix: ix,
        name: label,
        label: overlaid ? "#" + inst.globalInstanceId + " " + label : label,
        color: colorOf.get(label),
        dashed: overlaid && ix === 1,
        x: inst.x,
        y: throughput ? series.throughputGbps : series.values
      });
    }
    return out;
  }

  /** The largest finite value among `drawn`, 0 when there is none. */
  function maxY(drawn) {
    let yMax = 0;
    for (const d of drawn) {
      for (const y of d.y) {
        if (Number.isFinite(y) && y > yMax) {
          yMax = y;
        }
      }
    }
    return yMax;
  }

  /** The top of a Y axis that shows `yMax`: the last nice tick, or the value itself past it. */
  function yScaleFor(yMax) {
    if (yMax === 0) {
      yMax = 1;
    }
    const yTop = ticks(0, yMax, 5).pop();
    return yTop > yMax ? yTop : yMax;
  }

  /**
   * Draw one chart into `container`: the SVG and its hover readout. `drawn` are the series to
   * plot. `cfg`: { title, yLabel, yScaleMax? (shared across panes; else fitted to `drawn`),
   * instance? (the pane's instance, named in the accessible label), onHover?(xValue | null)
   * (a comparison's panes route their hovers through `render` so both cursors move together) }.
   * Returns { showAt(xValue), hide() }: the cursor and readout at the sample nearest an X value.
   */
  function drawChart(container, model, drawn, cfg) {
    const noop = { showAt: function () {}, hide: function () {} };
    const width = Math.max(320, container.clientWidth || 800);
    const height = CHART_HEIGHT;
    const plotW = width - MARGIN.left - MARGIN.right;
    const plotH = height - MARGIN.top - MARGIN.bottom;
    const svg = el("svg", {
      viewBox: "0 0 " + width + " " + height, width: width, height: height, role: "img",
      // The name a screen reader announces for the graphic: what is plotted, over what.
      "aria-label": cfg.title + (cfg.instance ? " for instance #" + cfg.instance.globalInstanceId : "") + ": " +
        drawn.length + " series in " + cfg.yLabel + " over " + model.xAxis.label
    });
    container.appendChild(svg);

    let xMin = Infinity, xMax = -Infinity;
    for (const d of drawn) {
      for (let i = 0; i < d.x.length; i++) {
        if (!Number.isFinite(d.y[i])) {
          continue;
        }
        if (d.x[i] < xMin) { xMin = d.x[i]; }
        if (d.x[i] > xMax) { xMax = d.x[i]; }
      }
    }
    if (drawn.length === 0 || !Number.isFinite(xMin)) {
      svg.appendChild(el("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "empty" },
        drawn.length === 0 ? "Every counter of this group is hidden." : "The selected counters have no values."));
      return noop;
    }
    const yScaleMax = cfg.yScaleMax || yScaleFor(maxY(drawn));

    const bars = model.bars;
    const slots = bars ? uniqueSorted(drawn.map((d) => d.x).reduce((a, b) => a.concat(b), [])) : null;
    const xs = bars
      ? (v) => MARGIN.left + (slots.indexOf(v) + 0.5) * (plotW / slots.length)
      : xMax > xMin
        ? (v) => MARGIN.left + ((v - xMin) / (xMax - xMin)) * plotW
        : () => MARGIN.left + plotW / 2;
    const ys = (v) => MARGIN.top + plotH - (v / yScaleMax) * plotH;

    const grid = el("g", { class: "grid" });
    for (const t of ticks(0, yScaleMax, 5)) {
      grid.appendChild(el("line", { x1: MARGIN.left, x2: MARGIN.left + plotW, y1: ys(t), y2: ys(t) }));
      grid.appendChild(el("text", { x: MARGIN.left - 6, y: ys(t) + 3, "text-anchor": "end" }, fmt(t)));
    }
    const xTickValues = bars ? slots : ticks(xMin, xMax, Math.min(8, Math.max(2, Math.floor(plotW / 90))));
    for (const t of xTickValues) {
      const x = xs(t);
      grid.appendChild(el("line", { x1: x, x2: x, y1: MARGIN.top + plotH, y2: MARGIN.top + plotH + 4 }));
      grid.appendChild(el("text", { x: x, y: MARGIN.top + plotH + 15, "text-anchor": "middle" }, fmt(t)));
    }
    svg.appendChild(grid);
    svg.appendChild(el("path", {
      class: "axis",
      d: "M" + MARGIN.left + " " + MARGIN.top + " V" + (MARGIN.top + plotH) + " H" + (MARGIN.left + plotW)
    }));
    svg.appendChild(el("text", { x: MARGIN.left + plotW / 2, y: height - 6, "text-anchor": "middle", class: "axis-label" }, model.xAxis.label));
    svg.appendChild(el("text", {
      x: 12, y: MARGIN.top + plotH / 2, "text-anchor": "middle", class: "axis-label",
      transform: "rotate(-90 12 " + (MARGIN.top + plotH / 2) + ")"
    }, cfg.yLabel));

    const plot = el("g", { class: "series" });
    // A slot shares its width among the series; one series alone still leaves gaps between slots.
    const barW = bars ? Math.min(60, Math.max(2, (plotW / slots.length) / (drawn.length + 1))) : 0;
    drawn.forEach((d, di) => {
      const g = el("g", { class: "s" });
      if (bars) {
        for (let i = 0; i < d.x.length; i++) {
          const y = d.y[i];
          if (!Number.isFinite(y)) {
            continue;
          }
          const cx = xs(d.x[i]) - (drawn.length * barW) / 2 + di * barW;
          g.appendChild(el("rect", {
            x: cx, y: ys(y), width: barW, height: Math.max(0, ys(0) - ys(y)),
            fill: d.color, "fill-opacity": d.dashed ? 0.5 : 0.9
          }));
        }
      } else {
        let path = "";
        let pen = false;
        for (let i = 0; i < d.x.length; i++) {
          const y = d.y[i];
          if (!Number.isFinite(y)) {
            pen = false; // a hole breaks the line rather than bridging it
            continue;
          }
          path += (pen ? "L" : "M") + xs(d.x[i]).toFixed(1) + " " + ys(y).toFixed(1);
          pen = true;
        }
        g.appendChild(el("path", {
          d: path, fill: "none", stroke: d.color, "stroke-width": 1.5,
          "stroke-dasharray": d.dashed ? "6 4" : "none"
        }));
        if (d.x.length <= MARKER_LIMIT) {
          for (let i = 0; i < d.x.length; i++) {
            if (Number.isFinite(d.y[i])) {
              g.appendChild(el("circle", { cx: xs(d.x[i]), cy: ys(d.y[i]), r: d.x.length === 1 ? 4 : 2.5, fill: d.color }));
            }
          }
        }
      }
      plot.appendChild(g);
    });
    svg.appendChild(plot);

    // Hover: a cursor line at the nearest sample and a readout of every drawn series there.
    // The target is an X value, not a pixel, so a pane of a comparison can place its cursor
    // at the time hovered in the other pane whatever its own time range is.
    const cursor = el("line", { class: "cursor", x1: 0, x2: 0, y1: MARGIN.top, y2: MARGIN.top + plotH, visibility: "hidden" });
    svg.appendChild(cursor);
    const readout = div("readout hidden");
    container.appendChild(readout);
    // The line's sample with a value nearest `xv`: a hole is skipped, so the readout never
    // shows NaN for a line that has values either side of it.
    const nearestIndex = (d, xv) => {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < d.x.length; i++) {
        const dist = Math.abs(d.x[i] - xv);
        if (Number.isFinite(d.y[i]) && dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      return best;
    };
    const hide = () => {
      cursor.setAttribute("visibility", "hidden");
      readout.classList.add("hidden");
    };
    // Each line's own first and last X with a value. Past either there is no matching sample:
    // the nearest one would be its first or last, and a readout row for it, or a cursor pinned
    // there, would read as a value at the hovered X when there is none. Per line, not per
    // chart, because an overlay draws instances of different lengths on one axis.
    const spans = drawn.map((d) => {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < d.x.length; i++) {
        if (Number.isFinite(d.y[i])) {
          lo = Math.min(lo, d.x[i]);
          hi = Math.max(hi, d.x[i]);
        }
      }
      return { lo: lo, hi: hi };
    });
    const showAt = (xv) => {
      while (readout.firstChild) {
        readout.removeChild(readout.firstChild);
      }
      // Each line's nearest sample, for the lines `xv` falls within. The cursor and the
      // readout's X are the one sample nearest `xv` over all of them, not the first line's:
      // lines with holes in different places would otherwise move the cursor as the hover
      // crosses them, since which line is "first" with a sample would change.
      const hits = [];
      let anchor = -1;
      drawn.forEach((d, k) => {
        if (!bars && (xv < spans[k].lo || xv > spans[k].hi)) {
          return;
        }
        const i = nearestIndex(d, xv);
        if (i < 0) {
          return;
        }
        hits.push({ d: d, i: i });
        if (anchor < 0 || Math.abs(d.x[i] - xv) < Math.abs(hits[anchor].d.x[hits[anchor].i] - xv)) {
          anchor = hits.length - 1;
        }
      });
      if (anchor < 0) {
        hide();
        return;
      }
      const anchorX = hits[anchor].d.x[hits[anchor].i];
      const cursorX = xs(anchorX);
      readout.appendChild(div("readout-x", model.xAxis.label + ": " + fmtExact(anchorX)));
      for (const h of hits) {
        const row = div("readout-row");
        const swatch = el("svg", { class: "readout-swatch", viewBox: "0 0 10 10" });
        swatch.appendChild(el("rect", { width: 10, height: 10, rx: 2, fill: h.d.color }));
        row.appendChild(swatch);
        row.appendChild(div("readout-label", h.d.label));
        row.appendChild(div("readout-value", fmtExact(h.d.y[h.i])));
        readout.appendChild(row);
      }
      cursor.setAttribute("x1", cursorX);
      cursor.setAttribute("x2", cursorX);
      cursor.setAttribute("visibility", "visible");
      readout.classList.remove("hidden");
      // Beside the cursor, flipping to its left in the right half so it never leaves the chart.
      const rect = svg.getBoundingClientRect();
      const px = (cursorX / width) * rect.width;
      readout.style.left = (px < rect.width / 2 ? px + 12 : px - 12 - readout.offsetWidth) + "px";
      readout.style.top = (rect.top - container.getBoundingClientRect().top + 8) + "px";
    };
    /** The X value under a pixel of the plot: the slot's value for bars, else the scale inverted. */
    const xValueAt = (x) => {
      if (bars) {
        const slot = Math.min(slots.length - 1, Math.max(0, Math.floor(((x - MARGIN.left) / plotW) * slots.length)));
        return slots[slot];
      }
      return xMax > xMin ? xMin + ((x - MARGIN.left) / plotW) * (xMax - xMin) : xMin;
    };
    const hover = cfg.onHover || ((xv) => (xv === null ? hide() : showAt(xv)));
    svg.addEventListener("mousemove", (ev) => {
      const rect = svg.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / rect.width) * width;
      hover(x < MARGIN.left || x > MARGIN.left + plotW ? null : xValueAt(x));
    });
    svg.addEventListener("mouseleave", () => hover(null));
    return { showAt: showAt, hide: hide };
  }

  /*
   * Which lines are hidden is one state across every layout, so ticking Overlay, adding or
   * clearing a compare instance, or a bar chart gaining one, never brings a hidden line back.
   * `hidden` holds a counter's name when it is hidden for every instance, and `<ix>:<name>`
   * when it is hidden for that instance alone, which only the overlay's per-line entries can
   * ask for. A line is hidden if either says so. A split or single chart's entry stands for
   * the counter: it reads "off" once every instance's line is hidden, and a click hides or
   * shows them all. An overlay entry stands for one line. Hiding the last visible line of a
   * counter collapses the per-instance keys back into its name, so the state stays canonical.
   */

  /** Whether instance `ix`'s line of counter `name` is hidden. */
  function isHidden(hidden, ix, name) {
    return hidden.has(name) || hidden.has(ix + ":" + name);
  }

  /**
   * "off" (every line hidden), "partial" (some) or "on". Counted over `e.slots`, the instances
   * that have a line for the counter: one without it (a compare instance missing a column) is
   * neither shown nor hidden, and counting it would call a fully hidden counter partial.
   */
  function entryState(hidden, e) {
    if (e.perLine) {
      return isHidden(hidden, e.ix, e.name) ? "off" : "on";
    }
    const off = e.slots.filter((k) => isHidden(hidden, k, e.name)).length;
    return off === e.slots.length ? "off" : off > 0 ? "partial" : "on";
  }

  /**
   * Apply a click on legend entry `e` to `hidden`, in place. The compare slot is 1 whatever
   * the instance in it, so a choice made for "the compare instance" outlives a change of which
   * instance that is, as the ticks do.
   */
  function toggleHidden(hidden, e) {
    const name = e.name;
    if (!e.perLine) {
      const hide = entryState(hidden, e) !== "off";
      hidden.delete(name);
      for (let k = 0; k < 2; k++) {
        hidden.delete(k + ":" + name);
      }
      if (hide) {
        hidden.add(name);
      }
      return;
    }
    if (isHidden(hidden, e.ix, name)) {
      if (hidden.has(name)) {
        // The counter was hidden as a whole: show this line, keep the others hidden.
        hidden.delete(name);
        for (const k of e.slots) {
          if (k !== e.ix) {
            hidden.add(k + ":" + name);
          }
        }
      }
      hidden.delete(e.ix + ":" + name);
      return;
    }
    hidden.add(e.ix + ":" + name);
    if (e.slots.every((k) => isHidden(hidden, k, name))) {
      for (const k of e.slots) {
        hidden.delete(k + ":" + name);
      }
      hidden.add(name);
    }
  }

  function legendFor(section, all, opts, onToggle) {
    const legend = div("legend");
    for (const e of all) {
      const state = entryState(opts.hidden, e);
      const item = document.createElement("button");
      item.type = "button";
      item.className = "legend-item" + (state === "off" ? " off" : state === "partial" ? " partial" : "");
      item.title = state === "off" ? "Show" : state === "partial" ? "Hidden for one instance: click to hide for both" : "Hide";
      const swatch = el("svg", { class: "swatch", viewBox: "0 0 24 8" });
      const stroke = el("line", { x1: 0, x2: 24, y1: 4, y2: 4, stroke: e.color, "stroke-width": 3 });
      if (e.dashed) {
        stroke.setAttribute("stroke-dasharray", "5 3");
      }
      swatch.appendChild(stroke);
      item.appendChild(swatch);
      const label = document.createElement("span");
      label.textContent = e.label;
      item.appendChild(label);
      item.addEventListener("click", () => onToggle(e));
      legend.appendChild(item);
    }
    section.appendChild(legend);
  }

  /**
   * The legend entries of a chart, primary's first: one per line when `overlaid`, else one
   * per counter standing for every instance's line of it.
   */
  function legendEntries(panes, overlaid) {
    // Which instances have a line for each counter, so one without it is not counted as shown.
    const slots = new Map();
    panes.forEach((p, ix) => p.series.forEach((s) => slots.set(s.name, (slots.get(s.name) || []).concat(ix))));
    const seen = new Set();
    const out = [];
    for (const p of panes) {
      for (const s of p.series) {
        if (!seen.has(s.key)) {
          seen.add(s.key);
          out.push(Object.assign({}, s, { perLine: overlaid, slots: slots.get(s.name) }));
        }
      }
    }
    return out;
  }

  /**
   * Render every unit group of `model` into `host` (emptied first): a titled section per
   * group holding the chart (or, for a compare instance, a pane per instance), the hover
   * readout and the legend, or the title alone when the group is collapsed. Groups with no
   * selected counter are skipped. `opts`: { selected: Set<string>, hidden: Set<string> (see
   * `toggleHidden`), collapsed: Set<string> of chart keys, overlay: boolean (draw a comparison
   * on one chart rather than in two panes), onToggle(entry), onCollapse(key) }.
   */
  function render(host, model, opts) {
    while (host.firstChild) {
      host.removeChild(host.firstChild);
    }
    const instances = [model.primary];
    if (model.compare) {
      instances.push(model.compare);
    }
    // Bars are grouped per X slot already, so a bar comparison is always the one-chart form.
    const overlaid = instances.length > 1 && (opts.overlay || model.bars);
    const split = instances.length > 1 && !overlaid;

    const chartFor = (group, throughput) => {
      const colorOf = new Map();
      const panes = instances.map((inst, ix) => ({
        inst: inst,
        series: collect(inst, ix, group, opts, throughput, colorOf, overlaid)
      }));
      if (panes.every((p) => p.series.length === 0)) {
        return null;
      }
      const title = throughput ? group.title.replace(/\s*\(bytes\)$/, "") + " throughput (GB/s)" : group.title;
      return { title: title, yLabel: throughput ? "GB/s" : group.unit, panes: panes, legend: legendEntries(panes, overlaid) };
    };
    const charts = [];
    for (const group of model.groups) {
      const chart = chartFor(group, false);
      if (!chart) {
        continue;
      }
      charts.push(chart);
      if (group.unit.toLowerCase() === "bytes") {
        const gbps = chartFor(group, true);
        if (gbps) {
          charts.push(gbps);
        }
      }
    }
    if (charts.length === 0) {
      host.appendChild(div("empty-note", "No counter selected."));
      return;
    }
    charts.forEach((c, i) => {
      // Keyed by position: two pieces of one category and unit share a title, and folding one
      // must not fold the other.
      const key = i + ":" + c.title;
      const folded = opts.collapsed.has(key);
      const section = div("chart-group" + (folded ? " collapsed" : ""));
      // The title is a button: click to fold the group away and read the others.
      const head = document.createElement("button");
      head.type = "button";
      head.className = "chart-title";
      head.appendChild(div("chart-caret", folded ? "\u25B8" : "\u25BE"));
      head.appendChild(div("chart-unit", c.title));
      head.appendChild(div("chart-count", c.legend.length + " series"));
      head.addEventListener("click", () => opts.onCollapse(key));
      section.appendChild(head);
      host.appendChild(section);
      if (folded) {
        return;
      }
      const visible = (p) => p.series.filter((d) => !isHidden(opts.hidden, d.ix, d.name));
      if (split) {
        // One Y scale for both panes, fitted to whatever is drawn on either, so the eye can
        // compare heights across the gap; each pane's X axis is its own instance's.
        const yScaleMax = yScaleFor(Math.max.apply(null, c.panes.map((p) => maxY(visible(p)))));
        const wrap = div("chart-panes");
        section.appendChild(wrap);
        const handles = [];
        const onHover = (xv) => handles.forEach((h) => (xv === null ? h.hide() : h.showAt(xv)));
        for (const p of c.panes) {
          const pane = div("chart-pane");
          wrap.appendChild(pane);
          const name = div("pane-title", "#" + p.inst.globalInstanceId + "  " + p.inst.kernel);
          name.title = p.inst.kernel;
          // With a disassembly in the run, the instance over its pane is the way to it.
          const which = p.inst === model.primary ? "primary" : "compare";
          if (opts.asm && opts.asm[which] && opts.onAsm) {
            name.classList.add("pane-title-link");
            name.title = p.inst.kernel + "\nClick to open this kernel's assembly";
            name.setAttribute("role", "link");
            name.tabIndex = 0;
            name.addEventListener("click", () => opts.onAsm(which));
            name.addEventListener("keydown", (ev) => {
              if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                opts.onAsm(which);
              }
            });
          }
          pane.appendChild(name);
          handles.push(drawChart(pane, model, visible(p), {
            title: c.title, yLabel: c.yLabel, yScaleMax: yScaleMax, instance: p.inst, onHover: onHover
          }));
        }
      } else {
        const drawn = c.panes.map(visible).reduce((a, b) => a.concat(b), []);
        drawChart(section, model, drawn, { title: c.title, yLabel: c.yLabel });
      }
      legendFor(section, c.legend, opts, opts.onToggle);
    });
  }

  window.PerfChart = { render: render, toggleHidden: toggleHidden };
})();
