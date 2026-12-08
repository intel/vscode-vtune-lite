/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import * as cp from "child_process";
import * as http from "http";
import * as net from "net";

/**
 * Budget for the `POST /status` probe alone. Bounded because it runs after the port is open,
 * where the only thing being waited out is the HTTP layer coming up behind the bind.
 */
const STATUS_PROBE_MS = 15000;

/**
 * One local `trace_processor server http` process, which serves a trace too large for the
 * browser's WASM memory limit. The caller owns an instance per large-trace tab (see
 * `perfettoPanel.ts`), so several can run at once; each instance holds a single child, and
 * starting one stops the child it already had.
 */
export class TraceServer {
  private child: cp.ChildProcess | undefined;
  private port: number | undefined;

  isRunning(port: number): boolean {
    return this.child !== undefined && this.port === port;
  }

  /**
   * Spawn `trace_processor server http --port <port> [--additional-cors-origins
   * <origin>] <trace>` and wait until it can answer. Returns false on spawn failure, on the
   * child going away before it is ready, or on `cancelled` turning true.
   *
   * The wait has no time limit on purpose, because the port opens only once the whole trace is
   * parsed and nothing here can predict how long that takes. ARCHITECTURE.md section 8 has the
   * reasoning and the numbers.
   *
   * `corsOrigin`, when set, is added to the RPC server's origin allowlist. By
   * default trace_processor only accepts `https://ui.perfetto.dev` and 403s any
   * other origin. When link interception is on we load Perfetto from the local
   * proxy origin instead, so its RPC calls would be rejected — passing that
   * proxy origin here lets large-trace RPC and link interception coexist.
   */
  async start(
    binary: string,
    port: number,
    tracePath: string,
    log: (msg: string) => void,
    corsOrigin?: string,
    cancelled?: () => boolean
  ): Promise<boolean> {
    this.stop();
    const args = ["server", "http", "--port", String(port)];
    if (corsOrigin) {
      args.push("--additional-cors-origins", corsOrigin);
    }
    args.push(tracePath);
    log(`$ ${binary} ${args.join(" ")}`);

    let child: cp.ChildProcess;
    try {
      child = cp.spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      log(`trace_processor spawn failed: ${String(err)}`);
      return false;
    }
    this.child = child;
    this.port = port;
    child.stdout?.on("data", (d: Buffer) => log(`[tp] ${d.toString().trimEnd()}`));
    child.stderr?.on("data", (d: Buffer) => log(`[tp] ${d.toString().trimEnd()}`));
    // `gone` ends the open-ended wait below when this child will never answer. It hangs off
    // `close`, not `exit`: a failed spawn (async ENOENT, so past the catch above) emits
    // `error` and `close` but never `exit`, and the wait would poll a port nobody will bind.
    let gone = false;
    child.on("error", (err) => {
      gone = true;
      log(`[tp] error: ${err.message}`);
    });
    child.on("close", () => (gone = true));
    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = undefined;
        this.port = undefined;
      }
      log(`trace_processor exited (${code ?? "signal"})`);
    });

    // A bare TCP connect (waitForPort) is not enough: trace_processor accepts
    // the connection before its HTTP layer + trace load are actually ready to
    // answer, and Perfetto's own readiness probe (`POST /status`) does NOT
    // retry on failure — it just silently falls back to the plain home page,
    // which looks like the large-trace tab "did nothing" (confirmed live: a
    // real run hit ERR_CONNECTION_REFUSED on this exact probe). Wait for a
    // real HTTP response from `/status` instead, so the webview never race
    // the server's own startup.
    //
    // Only the port wait is open-ended (the parse is what delays the bind); `/status` then
    // answers within milliseconds of it, so that one keeps a bound.
    const startedAt = Date.now();
    let ok =
      (await waitForPort(
        port,
        () => gone || this.child !== child || cancelled?.() === true
      )) && (await waitForHttpStatus(port, STATUS_PROBE_MS));
    // Re-checked, because the waits above can still succeed after a cancel: the port opening on
    // the very next poll would otherwise hand back a server the user has already given up on.
    if (ok && cancelled?.()) {
      ok = false;
    }
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (!ok) {
      log(`trace_processor did not become ready (${elapsed}s)`);
      this.stop();
      return false;
    }
    log(`trace_processor ready after ${elapsed}s`);
    return true;
  }

  stop(): void {
    if (this.child) {
      this.child.kill();
      this.child = undefined;
      this.port = undefined;
    }
  }
}

/**
 * Ask the OS for a free loopback TCP port (bind to port 0, read the assigned
 * port, release it). Used to give each large-trace `trace_processor` server its
 * own port so multiple large traces can run concurrently. There is an inherent
 * race — the port could be taken between release and re-bind — but it is tiny in
 * practice and the caller surfaces a spawn failure if it loses.
 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

/**
 * Resolve true once `127.0.0.1:port` accepts a TCP connection, or false once `giveUp` says to
 * stop. There is no deadline: the caller waits out a trace parse of unknown length, so `giveUp`
 * (checked between attempts) is the only way out, and it must eventually say yes.
 */
export function waitForPort(port: number, giveUp: () => boolean): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const attempt = (): void => {
      const socket = net.connect({ host: "127.0.0.1", port });
      let settled = false;
      const retry = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        if (giveUp()) {
          resolve(false);
        } else {
          setTimeout(attempt, 200);
        }
      };
      socket.once("connect", () => {
        // Same guard as `retry`: a connect racing the timeout must not report an open port.
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        resolve(true);
      });
      socket.once("error", retry);
      // Insurance against a connect that answers neither way (a dropped SYN): with no deadline
      // left, that would hang this promise for good.
      socket.setTimeout(1000, retry);
    };
    attempt();
  });
}

/**
 * Resolve true once `POST http://127.0.0.1:<port>/status` returns any HTTP
 * response, or false on timeout. This is the exact readiness probe Perfetto's
 * UI itself makes (`HttpRpcEngine.checkConnection`) before it will connect to
 * the RPC server — a bare TCP accept (see {@link waitForPort}) is not enough,
 * since trace_processor can accept a connection before its HTTP layer (and
 * the trace load it does at startup) is actually ready to answer requests.
 */
export function waitForHttpStatus(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<boolean>((resolve) => {
    const attempt = (): void => {
      const req = http.request(
        { host: "127.0.0.1", port, path: "/status", method: "POST", timeout: 2000 },
        (res) => {
          res.resume();
          resolve(true);
        }
      );
      req.on("error", () => {
        if (Date.now() > deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, 200);
        }
      });
      req.on("timeout", () => req.destroy());
      req.end();
    };
    attempt();
  });
}
