/**
 * Copyright (C) 2026 Intel Corporation
 *
 * SPDX-License-Identifier: MIT
 */

import { after, test } from "node:test";
import * as assert from "node:assert/strict";
import * as https from "node:https";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import type { Duplex } from "node:stream";
import {
  BACK_TO_TIMELINE_SOURCE,
  embeddedFlagScript,
  INJECTED_SCRIPT,
  IN_PAGE_ROUTE_SOURCE,
  injectScript,
  isUiDocumentPath,
  sanitizeHeaders,
  sanitizePerfettoSettings,
  settingsSeedScript,
  upstreamGet
} from "../src/perfettoProxy";

test("isUiDocumentPath matches the UI's documents, root and pinned build, and not their assets", () => {
  // The large-trace path pins the UI to the trace_processor's own build, so that document needs
  // the injected script exactly as the root one does.
  assert.equal(isUiDocumentPath("/"), true);
  assert.equal(isUiDocumentPath("/index.html"), true);
  assert.equal(isUiDocumentPath("/v58.2-add693d8b/"), true);
  assert.equal(isUiDocumentPath("/v58.2-add693d8b/index.html"), true);

  // Assets live under the same versioned directory and must stream through untouched: buffering
  // the WASM blob to splice HTML into it would corrupt it.
  assert.equal(isUiDocumentPath("/frontend_bundle.js"), false);
  assert.equal(isUiDocumentPath("/v58.2-add693d8b/frontend_bundle.js"), false);
  assert.equal(isUiDocumentPath("/v58.2-add693d8b/trace_processor.wasm"), false);
  assert.equal(isUiDocumentPath("/service_worker.js"), false);
  assert.equal(isUiDocumentPath("/assets/"), false);
});

test("injectScript splices the script before </body>", () => {
  const out = injectScript("<html><body><p>hi</p></body></html>");
  assert.ok(out.includes(INJECTED_SCRIPT));
  // The script must land inside the body, before its close tag.
  assert.ok(out.indexOf(INJECTED_SCRIPT) < out.indexOf("</body>"));
  assert.ok(out.startsWith("<html><body>"));
});

test("injectScript appends when there is no </body>", () => {
  const out = injectScript("<html>no body tag</html>");
  assert.ok(out.endsWith(INJECTED_SCRIPT));
});

test("INJECTED_SCRIPT pre-enables Perfetto's relax-CSP flag for non-9001 rpc_port", () => {
  // The injected bootstrap must seed the feature-flag override so the UI can
  // reach a trace_processor RPC server on the OS-assigned (non-9001) port
  // without the blocking "requires a flag change" dialog. Since we bind a new
  // proxy port each session and localStorage is per-origin, this must be set by
  // us, not the user.
  assert.ok(INJECTED_SCRIPT.includes("perfettoFeatureFlags"));
  assert.ok(INJECTED_SCRIPT.includes("cspAllowAnyWebsocketPort"));
  assert.ok(INJECTED_SCRIPT.includes("OVERRIDE_TRUE"));
});

test("INJECTED_SCRIPT pre-trusts the embedding origin to skip Perfetto's 'Open trace?' dialog", () => {
  // Perfetto checks localStorage["trustedOrigins"] before accepting a
  // postMessage-loaded trace and otherwise shows a blocking confirmation
  // dialog. Our webview's origin is a one-off "vscode-webview://..." host that
  // is never on that list and changes every session, so we seed it ourselves
  // the moment the trace-load message arrives, before Perfetto's own handler
  // (registered later, once its async bundle boots) gets to check it.
  assert.ok(INJECTED_SCRIPT.includes("trustedOrigins"));
  assert.ok(INJECTED_SCRIPT.includes("addEventListener"));
  assert.ok(INJECTED_SCRIPT.includes("evt.data.perfetto"));
  // Only our webview may be trusted, not any local page that frames the proxy.
  assert.ok(INJECTED_SCRIPT.includes("evt.source === window.parent"));
});

test("INJECTED_SCRIPT relays Perfetto's settings as it writes them", () => {
  // The theme lives in localStorage["perfettoSettings"], which dies with the proxy's port, so
  // the writes have to be relayed out to be seeded back. Patched on Storage.prototype:
  // assigning to localStorage.setItem would store a key of that name instead.
  assert.ok(INJECTED_SCRIPT.includes("perfettoSettings"));
  assert.ok(INJECTED_SCRIPT.includes("Storage.prototype.setItem"));
  assert.ok(INJECTED_SCRIPT.includes("vtuneLitePerfettoSettings"));
});

test("sanitizePerfettoSettings canonicalizes a settings object and rejects anything else", () => {
  assert.equal(sanitizePerfettoSettings('{ "theme": "dark" }'), '{"theme":"dark"}');
  assert.equal(sanitizePerfettoSettings("{}"), "{}");
  // Perfetto's own store treats each of these as empty, so seeding one would be a lie.
  assert.equal(sanitizePerfettoSettings('["dark"]'), undefined);
  assert.equal(sanitizePerfettoSettings("null"), undefined);
  assert.equal(sanitizePerfettoSettings('"dark"'), undefined);
  assert.equal(sanitizePerfettoSettings("not json"), undefined);
  assert.equal(sanitizePerfettoSettings(undefined), undefined);
  assert.equal(sanitizePerfettoSettings({ theme: "dark" }), undefined);
  assert.equal(sanitizePerfettoSettings(`{"x":"${"y".repeat(64 * 1024)}"}`), undefined);
  // Idempotent, which is what makes `rememberSettings` able to compare the two forms.
  const once = sanitizePerfettoSettings('{ "theme": "dark" }');
  assert.equal(sanitizePerfettoSettings(once), once);
});

test("settingsSeedScript restores the saved settings, and escapes them", () => {
  const seed = settingsSeedScript('{"theme":"dark"}');
  assert.ok(seed.includes("localStorage.setItem"));
  assert.ok(seed.includes('{\\"theme\\":\\"dark\\"}'));
  // A value carrying a close tag must not end the script it is embedded in: the only
  // </script> left is the seed's own.
  const escaped = settingsSeedScript('{"theme":"</script>"}');
  assert.equal(escaped.split("</script>").length - 1, 1);
  // Nothing saved (or nothing usable) leaves Perfetto on its own defaults.
  assert.equal(settingsSeedScript(undefined), "");
  assert.equal(settingsSeedScript("not json"), "");
});

test("injectScript seeds the settings before the interception script", () => {
  const seed = settingsSeedScript('{"theme":"dark"}');
  const out = injectScript("<html><body></body></html>", '{"theme":"dark"}');
  // Order matters: seeding after the relay hook is installed would echo straight back out.
  assert.ok(out.indexOf(seed) >= 0);
  assert.ok(out.indexOf(seed) < out.indexOf(INJECTED_SCRIPT));
  assert.ok(out.indexOf(INJECTED_SCRIPT) < out.indexOf("</body>"));
});

test("sanitizeHeaders drops framing-blocking and CSP/HSTS headers", () => {
  const out = sanitizeHeaders({
    "content-type": "text/html",
    "content-security-policy": "default-src 'self'",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "strict-transport-security": "max-age=63072000",
    "cache-control": "no-store"
  });
  assert.equal(out["content-type"], "text/html");
  assert.equal(out["cache-control"], "no-store");
  assert.equal(out["content-security-policy"], undefined);
  assert.equal(out["x-frame-options"], undefined);
  assert.equal(out["cross-origin-opener-policy"], undefined);
  assert.equal(out["cross-origin-embedder-policy"], undefined);
  assert.equal(out["strict-transport-security"], undefined);
});

test("sanitizeHeaders is case-insensitive and lowercases keys", () => {
  const out = sanitizeHeaders({ "X-Frame-Options": "DENY", "Content-Type": "text/plain" });
  assert.equal(out["x-frame-options"], undefined);
  assert.equal(out["content-type"], "text/plain");
});

/**
 * Certificate-validation security tests for the one off-host TLS connection the
 * extension makes: a local fixture server presents `upstreamGet` an expired,
 * not-yet-valid, corrupted, self-signed or wrong-hostname certificate, or one
 * issued through an untrusted intermediate CA, and it must refuse.
 *
 *
 * The tests drive the real `upstreamGet` rather than their own `https.request`,
 * so they fail if that function is ever made permissive. Each case asserts the
 * *specific* OpenSSL error code, not merely that something failed: a negative
 * test that does not pin the reason would pass for a fixture server that never
 * started. The positive controls exist for the same reason, and they matter more
 * than they look - without one, every refusal below is consistent with a totally
 * broken harness.
 *
 * Hermetic: no outbound network, so it runs offline and in CI.
 *
 * The tunnel cases print an RFC 6066 deprecation warning, because the fixture host
 * is the literal 127.0.0.1 and `upstreamGet` passes it as the TLS `servername`.
 * That is a test-only artifact: in production the host is a DNS name.
 */

/** Body the fixture server would serve, and which must never reach the caller. */
const SENTINEL = "SHOULD-NOT-BE-DELIVERED";

/** Every proxy variable `envProxy` consults, cleared so a test picks its own path. */
const PROXY_ENV_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"];

const opensslAvailable = ((): boolean => {
  try {
    execFileSync("openssl", ["version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();
const skip = opensslAvailable ? false : "openssl not on PATH";

/**
 * Minimal `openssl ca` config. `openssl req -x509` cannot backdate a certificate
 * (it has only `-days`, which must be positive), so the expired and not-yet-valid
 * fixtures have to be issued by `openssl ca`, which accepts explicit `-startdate` / `-enddate`.
 * `copy_extensions` carries the SAN over from the CSR; `unique_subject` lets the
 * same CSR be signed three times (valid, expired and not yet valid).
 */
const CA_CNF = `[ca]
default_ca = CA_default
[CA_default]
dir = ./ca
database = $dir/index.txt
new_certs_dir = $dir/newcerts
serial = $dir/serial
certificate = ./ca-cert.pem
private_key = ./ca-key.pem
default_md = sha256
policy = policy_anything
copy_extensions = copy
email_in_dn = no
rand_serial = no
unique_subject = no
[policy_anything]
commonName = optional
countryName = optional
stateOrProvinceName = optional
organizationName = optional
organizationalUnitName = optional
emailAddress = optional
`;

interface Fixtures {
  dir: string;
  ca: Buffer;
  leafKey: Buffer;
  good: Buffer;
  expired: Buffer;
  notYetValid: Buffer;
  wrongHostKey: Buffer;
  wrongHost: Buffer;
  selfSignedKey: Buffer;
  selfSigned: Buffer;
  corrupted: Buffer;
  /** A root the client does not trust unless a test hands it over as `ca`. */
  rogueCa: Buffer;
  /** Leaf followed by its intermediate, the chain a server sends; the intermediate is signed by `rogueCa`. */
  viaRogueIntermediate: Buffer;
}

/** `openssl ca` date (UTCTime, e.g. "271004085031Z") for `days` from now. */
function opensslDate(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z";
}

/**
 * Flip a byte deep inside the certificate's trailing signature. The result still
 * parses (so the fixture server loads and serves it) but the signature cannot
 * verify, which is the "corrupted certificate" case. Corrupting earlier bytes
 * would break DER parsing and the server would refuse to start, testing nothing.
 */
function corruptSignature(pem: Buffer): Buffer {
  const b64 = pem.toString("utf8").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Buffer.from(b64, "base64");
  der[der.length - 10] ^= 0xff;
  const body = der.toString("base64").replace(/(.{64})/g, "$1\n");
  return Buffer.from(`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`);
}

/** Mint the certificate set into a temp dir. Never committed: a checked-in private key would trip secret scanners. */
function generateFixtures(): Fixtures {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vtune-lite-tls-"));
  const run = (args: string[]): void => {
    execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  };
  fs.mkdirSync(path.join(dir, "ca", "newcerts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ca", "index.txt"), "");
  fs.writeFileSync(path.join(dir, "ca", "serial"), "1000\n");
  fs.writeFileSync(path.join(dir, "ca.cnf"), CA_CNF);

  // A throwaway CA, handed to the client as its only trust anchor. That is what lets
  // the expired and wrong-hostname cases fail for their own distinct reason instead
  // of all collapsing into "untrusted issuer" and proving one check three times.
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca-key.pem", "-out", "ca-cert.pem",
    "-days", "3650", "-subj", "/CN=vtune-lite-test-ca"]);
  // The IP SAN is load-bearing: Node will not match a DNS-only certificate against
  // an IP literal, so without it every case here would fail with ALTNAME_INVALID.
  run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf-key.pem", "-out", "leaf.csr",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
  run(["ca", "-batch", "-config", "ca.cnf", "-in", "leaf.csr", "-out", "leaf-good.pem", "-days", "30", "-notext"]);
  run(["ca", "-batch", "-config", "ca.cnf", "-in", "leaf.csr", "-out", "leaf-expired.pem",
    "-startdate", "200101000000Z", "-enddate", "200201000000Z", "-notext"]);
  // Dates relative to now: a fixed future date would one day be in the past and break this test.
  run(["ca", "-batch", "-config", "ca.cnf", "-in", "leaf.csr", "-out", "leaf-notyetvalid.pem",
    "-startdate", opensslDate(365), "-enddate", opensslDate(730), "-notext"]);
  run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "wrong-key.pem", "-out", "wrong.csr",
    "-subj", "/CN=wrong.example.invalid", "-addext", "subjectAltName=DNS:wrong.example.invalid"]);
  run(["ca", "-batch", "-config", "ca.cnf", "-in", "wrong.csr", "-out", "leaf-wronghost.pem", "-days", "30", "-notext"]);
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ss-key.pem", "-out", "leaf-selfsigned.pem",
    "-days", "30", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
  // A second, unrelated chain: rogue root -> intermediate -> the same leaf CSR. `x509 -req`
  // rather than `openssl ca`, because `ca.cnf` is bound to the trusted CA's key and files.
  fs.writeFileSync(path.join(dir, "ext.cnf"),
    "[intermediate]\nbasicConstraints = critical, CA:TRUE\nkeyUsage = critical, keyCertSign\n" +
    "[leaf]\nsubjectAltName = IP:127.0.0.1\n");
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "rogue-key.pem", "-out", "rogue-ca.pem",
    "-days", "3650", "-subj", "/CN=vtune-lite-untrusted-root"]);
  run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "int-key.pem", "-out", "int.csr",
    "-subj", "/CN=vtune-lite-untrusted-intermediate"]);
  run(["x509", "-req", "-in", "int.csr", "-CA", "rogue-ca.pem", "-CAkey", "rogue-key.pem", "-set_serial", "2000",
    "-days", "30", "-extfile", "ext.cnf", "-extensions", "intermediate", "-out", "int-cert.pem"]);
  run(["x509", "-req", "-in", "leaf.csr", "-CA", "int-cert.pem", "-CAkey", "int-key.pem", "-set_serial", "2001",
    "-days", "30", "-extfile", "ext.cnf", "-extensions", "leaf", "-out", "leaf-via-int.pem"]);

  const read = (f: string): Buffer => fs.readFileSync(path.join(dir, f));
  return {
    dir,
    ca: read("ca-cert.pem"),
    leafKey: read("leaf-key.pem"),
    good: read("leaf-good.pem"),
    expired: read("leaf-expired.pem"),
    notYetValid: read("leaf-notyetvalid.pem"),
    wrongHostKey: read("wrong-key.pem"),
    wrongHost: read("leaf-wronghost.pem"),
    selfSignedKey: read("ss-key.pem"),
    selfSigned: read("leaf-selfsigned.pem"),
    corrupted: corruptSignature(read("leaf-good.pem")),
    rogueCa: read("rogue-ca.pem"),
    viaRogueIntermediate: Buffer.concat([read("leaf-via-int.pem"), read("int-cert.pem")])
  };
}

// RSA keygen is slow, so mint once and share. Only built when openssl is present.
let cached: Fixtures | undefined;
function fixtures(): Fixtures {
  if (!cached) {
    cached = generateFixtures();
  }
  return cached;
}

after(() => {
  if (cached) {
    fs.rmSync(cached.dir, { recursive: true, force: true });
  }
});

interface Server {
  port: number;
  close: () => void;
}

/** An HTTPS server on loopback presenting `cert`, which would serve {@link SENTINEL}. */
async function startTlsServer(key: Buffer, cert: Buffer): Promise<Server> {
  const server = https.createServer({ key, cert, minVersion: "TLSv1.3" }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(SENTINEL);
  });
  // A client that rejects our certificate is the expected outcome, not a failure:
  // absorb the server-side handshake error so it does not surface as noise.
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      // The positive controls leave a keep-alive socket behind, which would hold
      // close() open and keep the test runner alive.
      server.closeAllConnections();
      server.close();
    }
  };
}

/**
 * An HTTP CONNECT proxy in front of `targetPort`, so a test can exercise the
 * tunnelled branch of `upstreamGet` (the one that calls `tls.connect` itself).
 * The requested CONNECT authority is ignored: the fixture port is already known,
 * and honouring it would add nothing to what is under test.
 */
async function startConnectProxy(targetPort: number): Promise<Server> {
  // The 'connect' event hands over a Duplex, not a net.Socket, so hold both as Duplex.
  const open = new Set<Duplex>();
  const server = http.createServer();
  server.on("connect", (_req, clientSocket, head) => {
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    open.add(clientSocket);
    open.add(upstream);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      for (const s of open) {
        s.destroy();
      }
      server.close();
    }
  };
}

/** Run `fn` with every proxy variable cleared, then `overrides` applied; always restored. */
async function withProxyEnv<T>(overrides: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const k of PROXY_ENV_VARS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  Object.assign(process.env, overrides);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

interface Outcome {
  /** The error code when the connection was refused, else undefined. */
  errorCode?: string;
  /** True if the response callback ran at all, i.e. any body became reachable. */
  delivered: boolean;
  body?: string;
}

/** Fetch from `127.0.0.1:port` through the real `upstreamGet`, recording which callback won. */
function fetchThrough(port: number, ca?: Buffer, timeoutMs = 15000): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    let delivered = false;
    const finish = (o: Outcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const timer = setTimeout(() => finish({ errorCode: "TEST_TIMEOUT", delivered }), timeoutMs);
    upstreamGet(
      "127.0.0.1",
      "/",
      { host: "127.0.0.1" },
      (res) => {
        delivered = true;
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => finish({ delivered: true, body }));
      },
      (err) => finish({ errorCode: (err as NodeJS.ErrnoException).code ?? err.message, delivered }),
      { port, ca }
    );
  });
}

/** Assert the fetch was refused for `expectedCode` and that no body was delivered. */
function assertRefused(outcome: Outcome, expectedCode: string): void {
  assert.equal(outcome.errorCode, expectedCode);
  // The heart of the test: refusing must mean nothing reached the caller. An error
  // alongside a delivered body would still be a security failure.
  assert.equal(outcome.delivered, false);
  assert.equal(outcome.body, undefined);
}

test("upstreamGet accepts a valid certificate (positive control for the direct path)", { skip }, async () => {
  // Without this, every refusal below is equally consistent with a fixture server
  // that never came up. It proves the body is really there to be taken.
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.good);
  try {
    const outcome = await withProxyEnv({}, () => fetchThrough(server.port, f.ca));
    assert.equal(outcome.errorCode, undefined);
    assert.equal(outcome.delivered, true);
    assert.equal(outcome.body, SENTINEL);
  } finally {
    server.close();
  }
});

test("upstreamGet refuses an expired certificate", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.expired);
  try {
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port, f.ca)), "CERT_HAS_EXPIRED");
  } finally {
    server.close();
  }
});

test("upstreamGet refuses a certificate that is not valid yet", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.notYetValid);
  try {
    // Same trusted CA and hostname as the good leaf; only its start date (a year from now) is wrong.
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port, f.ca)), "CERT_NOT_YET_VALID");
  } finally {
    server.close();
  }
});

test("upstreamGet refuses a certificate issued through an untrusted intermediate CA", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.viaRogueIntermediate);
  try {
    // Positive control: trusting the rogue root, the very same chain is accepted, so the
    // refusal below is about the untrusted root and not a malformed chain.
    const trusted = await withProxyEnv({}, () => fetchThrough(server.port, f.rogueCa));
    assert.equal(trusted.errorCode, undefined);
    assert.equal(trusted.body, SENTINEL);
    // The server sends the intermediate, but nothing the client trusts signed it.
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port, f.ca)), "UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
  } finally {
    server.close();
  }
});

test("upstreamGet refuses a corrupted certificate", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.corrupted);
  try {
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port, f.ca)), "CERT_SIGNATURE_FAILURE");
  } finally {
    server.close();
  }
});

test("upstreamGet refuses a self-signed certificate from an untrusted issuer", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.selfSignedKey, f.selfSigned);
  try {
    // No `ca` here: this is the real-world shape, where the host trust store has
    // never heard of whoever signed the certificate.
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port)), "DEPTH_ZERO_SELF_SIGNED_CERT");
  } finally {
    server.close();
  }
});

test("upstreamGet refuses a valid certificate issued for a different hostname", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.wrongHostKey, f.wrongHost);
  try {
    // Properly issued by the trusted CA and in date: the only defect is the name,
    // so this isolates the hostname check from the chain and validity checks.
    assertRefused(await withProxyEnv({}, () => fetchThrough(server.port, f.ca)), "ERR_TLS_CERT_ALTNAME_INVALID");
  } finally {
    server.close();
  }
});

test("upstreamGet accepts a valid certificate through a CONNECT proxy (positive control for the tunnel)", { skip }, async () => {
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.good);
  const proxy = await startConnectProxy(server.port);
  try {
    const outcome = await withProxyEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` }, () =>
      fetchThrough(server.port, f.ca));
    assert.equal(outcome.errorCode, undefined);
    assert.equal(outcome.body, SENTINEL);
  } finally {
    proxy.close();
    server.close();
  }
});

test("upstreamGet refuses a bad certificate tunnelled through a CONNECT proxy", { skip }, async () => {
  // The path that matters most. Here `upstreamGet` builds the tls.connect options
  // itself rather than inheriting https.request defaults, and it is the realistic
  // site of a regression: someone fighting a corporate proxy disables verification
  // to make it work. A malicious proxy must not be able to substitute a certificate.
  const f = fixtures();
  const server = await startTlsServer(f.leafKey, f.expired);
  const proxy = await startConnectProxy(server.port);
  try {
    const outcome = await withProxyEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` }, () =>
      fetchThrough(server.port, f.ca));
    assertRefused(outcome, "CERT_HAS_EXPIRED");
  } finally {
    proxy.close();
    server.close();
  }
});

type BackTarget = (hash: string, loaded: boolean) => { loaded: boolean; back: string | null };
const backTarget = new Function(`${BACK_TO_TIMELINE_SOURCE}; return vtuneLiteBackTarget;`)() as BackTarget;

test("back-to-timeline: no control on the timeline, and it records that a trace loaded", () => {
  assert.deepEqual(backTarget("#!/viewer?local_cache_key=abc&mode=embedded", false), { loaded: true, back: null });
  assert.deepEqual(backTarget("#!/viewer", true), { loaded: true, back: null });
});

test("back-to-timeline: leaving the timeline offers a way back that keeps the query", () => {
  const r = backTarget("#!/info/import_errors?local_cache_key=abc&mode=embedded", true);
  assert.deepEqual(r, { loaded: true, back: "#!/viewer?local_cache_key=abc&mode=embedded" });
  assert.deepEqual(backTarget("#!/info", true), { loaded: true, back: "#!/viewer" });
  assert.deepEqual(backTarget("#!/query?x=1", true).back, "#!/viewer?x=1");
});

test("back-to-timeline: no control before a trace has loaded, or at the boot route", () => {
  assert.deepEqual(backTarget("#!/info/import_errors", false), { loaded: false, back: null });
  assert.deepEqual(backTarget("", true), { loaded: true, back: null });
  assert.deepEqual(backTarget("#!/", true), { loaded: true, back: null });
  assert.deepEqual(backTarget("#!/?mode=embedded", false), { loaded: false, back: null });
});

test("back-to-timeline: a reload on an info route still offers the way back via local_cache_key", () => {
  assert.deepEqual(backTarget("#!/info/import_errors?local_cache_key=abc&mode=embedded", false), {
    loaded: true,
    back: "#!/viewer?local_cache_key=abc&mode=embedded"
  });
});

test("INJECTED_SCRIPT watches hashchange and inlines the back-to-timeline helper", () => {
  assert.ok(INJECTED_SCRIPT.includes(BACK_TO_TIMELINE_SOURCE));
  assert.ok(INJECTED_SCRIPT.includes('addEventListener("hashchange"'));
  assert.ok(INJECTED_SCRIPT.includes('aria-label", "Back to timeline"'));
  assert.ok(INJECTED_SCRIPT.includes(":focus-visible"));
  // Perfetto's native primary button: radius 2px, padding 4px 8px, #3d5688 light and #598bed dark.
  assert.ok(INJECTED_SCRIPT.includes("padding:4px 8px"));
  assert.ok(INJECTED_SCRIPT.includes("border-radius:2px"));
  assert.ok(INJECTED_SCRIPT.includes("background:#3d5688"));
  assert.ok(INJECTED_SCRIPT.includes("pf-theme-provider--dark"));
  assert.ok(INJECTED_SCRIPT.includes("color:#222;background:#598bed"));
  assert.ok(INJECTED_SCRIPT.includes("--pf-font-compact"));
  assert.ok(INJECTED_SCRIPT.includes("vtune-lite-back-to-timeline"));
  // The injected source must parse: a stray backtick or escape would break the whole page.
  const m = /<script>([\s\S]*)<\/script>/.exec(INJECTED_SCRIPT);
  assert.ok(m);
  assert.doesNotThrow(() => new Function(m[1]));
});

test("embeddedFlagScript states the live embedded setting, or says nothing when unknown", () => {
  assert.ok(embeddedFlagScript(true).includes("window.vtuneLiteEmbedded=true"));
  assert.ok(embeddedFlagScript(false).includes("window.vtuneLiteEmbedded=false"));
  assert.equal(embeddedFlagScript(undefined), "");
});

test("injectScript puts the embedded flag ahead of the injected script", () => {
  const on = injectScript("<html><body></body></html>", undefined, true);
  assert.ok(on.indexOf("window.vtuneLiteEmbedded=true") < on.indexOf(INJECTED_SCRIPT));
  const off = injectScript("<html><body></body></html>", undefined, false);
  assert.ok(off.includes("window.vtuneLiteEmbedded=false"));
  assert.ok(!off.includes("window.vtuneLiteEmbedded=true"));
  assert.ok(!injectScript("<html><body></body></html>").includes("window.vtuneLiteEmbedded="));
});

test("INJECTED_SCRIPT trusts the embedder's flag, keeps nothing in storage, and falls back to the URL", () => {
  assert.ok(INJECTED_SCRIPT.includes('typeof window.vtuneLiteEmbedded === "boolean"'));
  assert.ok(!INJECTED_SCRIPT.includes("sessionStorage"));
});

function runIsEmbedded(flag: boolean | undefined, hashes: string[]): boolean {
  const m = /var urlSaysEmbedded = [\s\S]*?var isEmbedded = function \(\) \{[\s\S]*?\n    \};/.exec(INJECTED_SCRIPT);
  assert.ok(m);
  const win: Record<string, unknown> = { vtuneLiteEmbedded: flag, parent: {} };
  const loc = { hash: hashes[0], search: "" };
  const run = new Function("window", "location", m[0] + "\nreturn function () { return isEmbedded(); };")(win, loc) as () => boolean;
  let r = run();
  for (const h of hashes.slice(1)) {
    loc.hash = h;
    r = run();
  }
  return r;
}

test("isEmbedded: mode=embedded in the current URL wins over a flag turned off (F5 after toggling)", () => {
  assert.equal(runIsEmbedded(false, ["#!/viewer?mode=embedded&local_cache_key=k"]), true);
  assert.equal(runIsEmbedded(true, ["#!/viewer?local_cache_key=k"]), true);
});

test("isEmbedded: a page loaded with mode=embedded stays embedded after Perfetto drops it from the route", () => {
  assert.equal(runIsEmbedded(false, ["#!/viewer?mode=embedded", "#!/settings"]), true);
  assert.equal(runIsEmbedded(false, ["#!/viewer", "#!/settings"]), false);
});

test("isEmbedded: flag off and no mode=embedded in the URL (new tab) shows nothing", () => {
  assert.equal(runIsEmbedded(false, ["#!/viewer?local_cache_key=k"]), false);
  assert.equal(runIsEmbedded(false, [""]), false);
});

test("the button's centring rule is scoped to the top bar, not the data-float fallback", () => {
  assert.ok(INJECTED_SCRIPT.includes('.pf-topbar > #'));
  assert.ok(!/"#" \+ BACK_ID \+ "\+\*/.test(INJECTED_SCRIPT));
});

test("INJECTED_SCRIPT puts the button in Perfetto's top bar and re-inserts it on redraws", () => {
  assert.ok(INJECTED_SCRIPT.includes('document.querySelector(".pf-topbar")'));
  assert.ok(INJECTED_SCRIPT.includes("new MutationObserver"));
  assert.ok(INJECTED_SCRIPT.includes("childList: true, subtree: true"));
  assert.ok(INJECTED_SCRIPT.includes("backObserver.disconnect()"));
  // A flex item that takes layout space, with a floating fallback only when there is no top bar.
  assert.ok(INJECTED_SCRIPT.includes("flex:none"));
  assert.ok(INJECTED_SCRIPT.includes("[data-float]"));
});

const inPage = new Function(`${IN_PAGE_ROUTE_SOURCE}; return vtuneLiteIsInPageRoute;`)() as (
  href: string,
  loc: { origin: string; pathname: string; search: string },
) => boolean;
const proxyLoc = { origin: "http://127.0.0.1:46013", pathname: "/", search: "" };

test("in-page route: Overview/Import Errors/Metadata/Statistics tabs stay inside the webview", () => {
  for (const tab of ["overview", "import_errors", "metadata", "stats"]) {
    assert.equal(inPage(`http://127.0.0.1:46013/#!/info/${tab}`, proxyLoc), true);
  }
  assert.equal(inPage("http://127.0.0.1:46013/#!/info/stats?local_cache_key=abc", proxyLoc), true);
  assert.equal(
    inPage("http://127.0.0.1:46013/?x=1#!/viewer", { ...proxyLoc, search: "?x=1" }),
    true,
  );
});

test("in-page route: other links are still relayed to the embedder", () => {
  assert.equal(inPage("https://perfetto.dev/docs", proxyLoc), false);
  assert.equal(inPage("http://127.0.0.1:46014/#!/info/overview", proxyLoc), false);
  assert.equal(inPage("http://127.0.0.1:46013/other#!/info/overview", proxyLoc), false);
  assert.equal(inPage("http://127.0.0.1:46013/?x=1#!/viewer", proxyLoc), false);
  assert.equal(inPage("http://127.0.0.1:46013/", proxyLoc), false);
  assert.equal(inPage("http://127.0.0.1:46013/#section", proxyLoc), false);
});

test("INJECTED_SCRIPT leaves in-page route links to Perfetto's router", () => {
  assert.ok(INJECTED_SCRIPT.includes("vtuneLiteIsInPageRoute(a.href, location)"));
  // A middle click, or a modified click, on such a link is swallowed, so the webview does not
  // open it in a new tab or window.
  assert.ok(INJECTED_SCRIPT.includes('evt.type === "auxclick" || evt.ctrlKey || evt.metaKey || evt.shiftKey || evt.altKey'));
});
