/* Copyright (C) 2026 Intel Corporation
   SPDX-License-Identifier: MIT

   The Running view: one row per live capture, with buttons that are always there rather
   than on hover, which is the whole reason this is a webview and not a tree.

   It owns two things the host does not: the DOM (built from posted state, so no
   run-controlled string is ever interpolated into HTML), and the tick. The elapsed time itself is
   the HOST's: each post carries `elapsedMs`, computed entirely on its clock, and this script only
   advances it. Nothing absolute crosses the boundary, so a webview running on another machine
   (Remote-SSH, WSL, a dev container) cannot mix its clock with the host's; the host still stays
   quiet until a run appears, ends or changes state. */
(function () {
  "use strict";

  var vscode = acquireVsCodeApi();
  /** The last state the host posted. Its clocks are advanced in place once a second. */
  var runs = [];
  /** Rows in the DOM, keyed by session: the node, its state span, and the shape it was built for. */
  var drawn = Object.create(null);
  /** The session order those rows are in, so a change of shape is told from a change of content. */
  var drawnOrder = "";
  /** The clock interval, or null while no row has a clock to show. */
  var clockTimer = null;

  window.addEventListener("message", function (evt) {
    // Only the extension host posts here, and VS Code serves it from this document's own origin
    // (the parent frame is not `evt.source`: the content sits one frame deeper). Anything else is
    // not ours to act on.
    if (evt.origin !== window.location.origin) {
      return;
    }
    var msg = evt.data;
    if (msg && msg.type === "state") {
      runs = Array.isArray(msg.runs) ? msg.runs : [];
      // Anchor the host's duration against THIS clock, on every post: from here on the row's
      // clock advances by increments measured here, and no two clocks are ever compared. Every
      // post re-anchors, so any rate difference between the two is bounded by the gap between
      // posts instead of accumulating.
      var arrived = Date.now();
      runs.forEach(function (run) {
        run.anchor = arrived - (run.elapsedMs || 0);
      });
      render();
      // Tell the host this message got past the origin check and was handled: the one proof, short of
      // a screenshot, that host-to-webview delivery works in a real host (test/integration/webviewDelivery.test.ts).
      vscode.postMessage({ type: "rendered", of: msg.type });
    }
  });

  /**
   * `00:42`, `12:07`, `1:02:03`, from an anchor in THIS clock (see the message handler).
   *
   * The clamp stays, but it now guards only against this clock stepping backwards mid-session --
   * it used to mask a row whose anchor was in the future because the host's clock was ahead.
   */
  function elapsed(anchor) {
    var total = Math.max(0, Math.floor((Date.now() - anchor) / 1000));
    var s = total % 60;
    var m = Math.floor(total / 60) % 60;
    var h = Math.floor(total / 3600);
    var pad = function (n) {
      return n < 10 ? "0" + n : String(n);
    };
    return h ? h + ":" + pad(m) + ":" + pad(s) : pad(m) + ":" + pad(s);
  }

  /**
   * One action: a codicon and nothing else, as the tree's inline actions were, with the name
   * on the tooltip. The difference that matters is not the look but the visibility: these do
   * not wait for a hover, which is why the rows are a webview at all.
   */
  function button(type, icon, title) {
    var b = document.createElement("button");
    b.className = "action";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.appendChild(iconEl(icon));
    b.addEventListener("click", function () {
      vscode.postMessage({ type: type, session: b.dataset.session });
    });
    return b;
  }

  function iconEl(name) {
    var i = document.createElement("span");
    i.className = "codicon codicon-" + name;
    return i;
  }

  function row(run) {
    var el = document.createElement("div");
    el.className = "run " + run.state;

    var head = document.createElement("div");
    head.className = "head";
    head.appendChild(iconEl(run.state === "paused" ? "debug-pause" : run.state === "stopped" ? "circle-slash" : "pulse"));

    // The label opens the run's terminal, which is where the workload is printing.
    var name = document.createElement("button");
    name.className = "name";
    name.textContent = run.label;
    name.title = run.appCommand + "\nsession " + run.session + "\nresults " + run.resultDir +
      "\nterminal " + run.terminalName +
      "\n\nThe state shown is the last one requested; vtune-lite cannot report it back.";
    name.addEventListener("click", function () {
      vscode.postMessage({ type: "showTerminal", session: run.session });
    });
    head.appendChild(name);

    var state = document.createElement("span");
    state.className = "state";
    state.textContent = stateText(run);
    head.appendChild(state);

    // On the row, right-aligned, where a tree's inline actions sit. Which buttons exist is the
    // host's call (canPause/canResume/canStop/canKill in sessionControlCore.ts), so the state
    // machine lives in one place. `canKill` excludes the other three, so the row's controls
    // *swap* once the session is over rather than emptying out: what is left to decide by then
    // is the workload, which vtune-lite leaves running on purpose.
    var actions = document.createElement("div");
    actions.className = "actions";
    if (run.canResume) {
      actions.appendChild(withSession(button("resume", "debug-continue", "Resume collection"), run));
    }
    if (run.canPause) {
      actions.appendChild(withSession(button("pause", "debug-pause", "Pause collection"), run));
    }
    if (run.canStop) {
      actions.appendChild(withSession(button("stop", "debug-stop", "Stop collection and flush the results"), run));
    }
    if (run.canKill) {
      var kill = withSession(button("kill", "trash", "Kill the workload (collection has already stopped)"), run);
      // The one destructive action here, so it says so on hover rather than looking like the
      // three that only ever affected collection.
      kill.classList.add("kill");
      actions.appendChild(kill);
    }
    head.appendChild(actions);
    el.appendChild(head);
    // The state span is handed back so the clock can be advanced without rebuilding any of this.
    return { el: el, stateEl: state };
  }

  function withSession(el, run) {
    el.dataset.session = run.session;
    return el;
  }

  /**
   * A row's whole appearance except its clock. Only a change here needs new nodes; the clock never
   * does, which is the difference the render below is built around.
   */
  function signature(run) {
    return JSON.stringify([
      run.state,
      run.label,
      run.appCommand,
      run.resultDir,
      run.terminalName,
      run.canPause,
      run.canResume,
      run.canStop,
      run.canKill
    ]);
  }

  /** A stopped session has no clock left to run: what is left is the workload, which vtune-lite
   *  deliberately leaves alone. */
  function stateText(run) {
    return run.state === "stopped"
      ? "stopped, waiting for the workload to exit"
      : run.state + " " + elapsed(run.anchor);
  }

  /**
   * Draw the posted state, **reusing every node it can**.
   *
   * The first version rebuilt the whole list once a second, which cost more than it looked like.
   * A node under the pointer or holding focus was destroyed and replaced, so: a `mousedown` on a
   * button whose `mouseup` landed on its replacement produced no `click` at all (the two targets
   * share no ancestor once the first is detached), which swallowed roughly a click in ten; `:hover`
   * was not reapplied to the replacement under a stationary pointer, so the highlight blinked; and
   * keyboard focus fell to `<body>` within a second of arriving, which left the buttons unusable
   * without a mouse -- in a view that exists precisely so they need no hover.
   *
   * So the only thing a tick touches is the one text node that changes.
   */
  function render() {
    var list = document.getElementById("runs");
    var order = runs
      .map(function (run) {
        return run.session;
      })
      .join(",");
    if (order !== drawnOrder) {
      // A run appeared or ended, so the list's shape changed: build it whole. Reordering the
      // existing nodes instead would be a remove plus an insert for each, which drops focus just
      // as a rebuild does. This runs only when the host posted, never on a tick.
      list.textContent = "";
      drawn = Object.create(null);
      runs.forEach(function (run) {
        var made = row(run);
        drawn[run.session] = { el: made.el, stateEl: made.stateEl, sig: signature(run) };
        list.appendChild(made.el);
      });
      drawnOrder = order;
    } else {
      runs.forEach(function (run) {
        var cur = drawn[run.session];
        var sig = signature(run);
        if (cur.sig === sig) {
          cur.stateEl.textContent = stateText(run);
          return;
        }
        // The buttons or the label really did change (a state moved, say, so Pause becomes
        // Resume). Replace this row alone: every other row's nodes, and any focus in them, stay.
        var made = row(run);
        list.replaceChild(made.el, cur.el);
        drawn[run.session] = { el: made.el, stateEl: made.stateEl, sig: sig };
      });
    }
    ensureClock();
  }

  /** Advance the clocks. Text only, no node replaced, so a click or a focus in flight survives. */
  function tick() {
    var ticking = false;
    runs.forEach(function (run) {
      var cur = drawn[run.session];
      if (!cur || run.state === "stopped") {
        return;
      }
      cur.stateEl.textContent = stateText(run);
      ticking = true;
    });
    if (!ticking) {
      stopClock();
    }
  }

  /**
   * Run the clock only while some row has one. A view of nothing but stopped rows used to keep
   * redrawing itself every second until the workload exited, which was work with no output and
   * kept the focus-stealing alive in the one state whose only button is Kill.
   */
  function ensureClock() {
    var needed = runs.some(function (run) {
      return run.state !== "stopped";
    });
    if (!needed) {
      stopClock();
      return;
    }
    if (clockTimer === null) {
      clockTimer = setInterval(tick, 1000);
    }
  }

  function stopClock() {
    if (clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  vscode.postMessage({ type: "ready" });
})();
