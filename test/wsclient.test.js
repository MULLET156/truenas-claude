"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { connectWebSocket, probeFingerprint, normalizeFingerprint, encodeFrame, decodeFrame, PinError } = require("../core/wsclient");
const { startFakeTrueNAS } = require("./fake-truenas");

test("fingerprints in any common format are accepted", () => {
  const hex = "ab".repeat(32);
  const want = Array(32).fill("AB").join(":");
  assert.equal(normalizeFingerprint(hex), want);
  assert.equal(normalizeFingerprint(want.toLowerCase()), want);
  assert.equal(normalizeFingerprint(`SHA-256: ${want.replace(/:/g, " ")}`), want);
  assert.equal(normalizeFingerprint("sha256=" + hex), want);
  assert.equal(normalizeFingerprint("AB:CD"), null);
  assert.equal(normalizeFingerprint(""), null);
  assert.equal(normalizeFingerprint("zz".repeat(32)), null);
});

test("frames round-trip at every length size, masked and not", () => {
  for (const n of [0, 5, 125, 126, 200, 65535, 65536, 300000]) {
    const payload = Buffer.alloc(n, 0x61);
    for (const mask of [true, false]) {
      const f = decodeFrame(encodeFrame(0x1, payload, { mask }));
      assert.equal(f.opcode, 1);
      assert.equal(f.fin, true);
      assert.equal(f.payload.length, n);
      assert.ok(f.payload.equals(payload));
    }
  }
  // Incomplete frames wait for more bytes.
  const full = encodeFrame(0x1, Buffer.from("hello"));
  assert.equal(decodeFrame(full.subarray(0, 3)), null);
});

test("a wrong pin is refused before anything is sent", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  await assert.rejects(
    connectWebSocket({ host: nas.host, port: nas.port, fingerprint: "00".repeat(32) }),
    (e) => e instanceof PinError && e.fingerprint === nas.fingerprint && /doesn't match/.test(e.message)
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(nas.state.upgrades, 0, "no HTTP request may reach a NAS whose certificate doesn't match");
  assert.equal(nas.state.calls.length, 0);
});

test("no pin at all is refused", async () => {
  await assert.rejects(connectWebSocket({ host: "127.0.0.1", port: 1, fingerprint: "" }), PinError);
});

test("the right pin connects and messages flow", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  const c = await connectWebSocket({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint });
  assert.equal(c.info.fingerprint, nas.fingerprint);
  const reply = new Promise((r) => c.once("message", r));
  c.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.login_with_api_key", params: ["nope"] }));
  assert.deepEqual(JSON.parse(await reply), { jsonrpc: "2.0", id: 1, result: false });
  c.close();
});

test("probeFingerprint shows the certificate without logging in", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  const info = await probeFingerprint({ host: nas.host, port: nas.port });
  assert.equal(info.fingerprint, nas.fingerprint);
  assert.equal(info.subject, "localhost");
  assert.equal(nas.state.upgrades, 0);
});

test("a socket error after closing (as Windows does) doesn't crash", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  const c = await connectWebSocket({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint });
  c.close();
  c.sock.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  const c2 = await connectWebSocket({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint });
  c2.sock.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })); // no listener, still open
  assert.equal(c2.open, false);
});

test("certWarnings: TrueNAS's own certificate is fine; a router's expired one is flagged", () => {
  const { certWarnings } = require("../core/wsclient");
  const now = Date.UTC(2026, 11, 2);
  assert.deepEqual(certWarnings({ subject: "localhost", issuer: "localhost", valid_from: "May  2 18:14:41 2026 GMT", valid_to: "Jun  3 18:14:41 2027 GMT" }, { now }), []);
  assert.deepEqual(certWarnings({ subject: "truenas.local", issuer: "TrueNAS", valid_to: "Jun  3 18:14:41 2027 GMT" }, { now }), []);
  assert.deepEqual(certWarnings({ subject: "nas.example.org", issuer: "R11", valid_to: "Jun  3 18:14:41 2027 GMT" }, { now, expectedName: "nas.example.org" }), [], "a certificate naming the address is plausible");
  const w = certWarnings({ subject: "arista.example.com", issuer: "www.untangle.com", valid_from: "Dec 23 18:44:57 2022 GMT", valid_to: "Mar 23 18:44:57 2025 GMT" }, { now, expectedName: "mullet156.duckdns.org" });
  assert.equal(w.length, 2);
  assert.match(w[0], /expired on 2025-03-23/);
  assert.match(w[1], /doesn't look like a TrueNAS certificate.*arista\.example\.com.*untangle/);
});

test("connection errors are explained in plain words", () => {
  const { explainConnectError } = require("../core/wsclient");
  assert.match(explainConnectError({ code: "ERR_SSL_WRONG_VERSION_NUMBER" }, "home.example.org", 80), /without encryption.*port 80 is plain http/);
  assert.match(explainConnectError({ code: "ECONNREFUSED" }, "h", 443), /Nothing at h is listening on port 443/);
  assert.match(explainConnectError({ code: "ENOTFOUND" }, "h", 443), /couldn't be looked up/);
  assert.match(explainConnectError({ message: "No answer from h:443 within 8 s." }, "h", 443), /private network such as Tailscale or WireGuard, never by opening its web\/API port to the internet/);
  assert.match(explainConnectError({ code: "ERR_SSL_WRONG_VERSION_NUMBER" }, "mullet156.duckdns.org", 80), /port 80 is plain http.*Tailscale or WireGuard/);
  assert.ok(!/Tailscale/.test(explainConnectError({ code: "ERR_SSL_WRONG_VERSION_NUMBER" }, "192.168.1.200", 80)), "no VPN advice for a box on the local network");
});
