"use strict";
/**
 * A small WebSocket client (RFC 6455) over node:tls with certificate pinning.
 *
 * Why not Node's built-in WebSocket: TrueNAS uses its own self-signed certificate,
 * and the built-in client can neither accept nor pin one. Turning verification off
 * would let anyone on the network pretend to be the NAS and collect the API key.
 * Instead we compare the certificate's SHA-256 fingerprint with the one Ryan copied
 * into the settings, BEFORE a single byte is sent. No match, no connection.
 */

const tls = require("node:tls");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 32 * 1024 * 1024; // a TrueNAS answer bigger than this is refused

class PinError extends Error {
  constructor(message, fingerprint, cert = null) {
    super(message);
    this.name = "PinError";
    this.fingerprint = fingerprint; // what the NAS actually presented
    this.cert = cert; // its name, issuer and dates (describeCert), when known
  }
}

/** "AB:cd 12…" / "abcd12…" -> "AB:CD:12:…" (64 hex digits), or null if it isn't one. */
function normalizeFingerprint(fp) {
  const hex = String(fp || "")
    .replace(/^sha-?256\s*[:=]?\s*/i, "")
    .replace(/[^0-9a-f]/gi, "")
    .toUpperCase();
  if (hex.length !== 64) return null;
  return hex.match(/../g).join(":");
}

/** SHA-256 fingerprint of a DER certificate, as AB:CD:… */
function fingerprintOf(der) {
  return crypto.createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g).join(":");
}

/**
 * Open a TLS connection and read the server certificate's fingerprint, then close.
 * Sends nothing but the TLS handshake. Used to show Ryan which fingerprint to copy.
 */
function probeFingerprint({ host, port = 443, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: isIp(host) ? undefined : host, rejectUnauthorized: false });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`No answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    sock.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = sock.getPeerCertificate(false);
      const info = cert && cert.raw ? describeCert(cert) : null;
      sock.end();
      if (!info) return reject(new Error("The NAS did not present a certificate."));
      resolve(info);
    });
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function describeCert(cert) {
  return {
    fingerprint: fingerprintOf(cert.raw),
    subject: cert.subject && (cert.subject.CN || cert.subject.O) ? cert.subject.CN || cert.subject.O : null,
    issuer: cert.issuer && (cert.issuer.CN || cert.issuer.O) ? cert.issuer.CN || cert.issuer.O : null,
    ...(cert.subject && cert.subject.O && cert.subject.CN ? { organization: cert.subject.O } : {}),
    ...(cert.subjectaltname ? { alt_names: String(cert.subjectaltname) } : {}),
    valid_from: cert.valid_from || null,
    valid_to: cert.valid_to || null,
  };
}

// Words found in TrueNAS's own self-signed certificates ("localhost", "TrueNAS", iXsystems; FreeNAS on old boxes).
const TRUENAS_CERT = /localhost|truenas|freenas|ixsystems|ix-?systems|\bix\b/i;

/**
 * Reasons a certificate may not be the NAS's own (Ryan, 2026-12-02: a router answered on
 * the NAS's internet address with an expired "untangle" certificate). [] when it looks fine.
 * expectedName: the address used (a certificate naming it counts as plausible: someone may
 * have installed their own certificate for the NAS).
 */
function certWarnings(info, { now = Date.now(), expectedName = "" } = {}) {
  if (!info) return [];
  const out = [];
  const to = Date.parse(info.valid_to || "");
  const from = Date.parse(info.valid_from || "");
  if (Number.isFinite(to) && to < now) out.push(`This certificate expired on ${new Date(to).toISOString().slice(0, 10)}. TrueNAS keeps its own certificate current, so an expired one usually means another device answered.`);
  if (Number.isFinite(from) && from > now) out.push(`This certificate isn't valid until ${new Date(from).toISOString().slice(0, 10)}. Check the date and time on this PC and on the device.`);
  const text = [info.subject, info.issuer, info.organization, info.alt_names].filter(Boolean).join(" ");
  const name = String(expectedName || "").toLowerCase();
  const namesAddress = name && text.toLowerCase().includes(name);
  if (!TRUENAS_CERT.test(text) && !namesAddress) {
    out.push(`This doesn't look like a TrueNAS certificate (it's for "${info.subject || "?"}", issued by "${info.issuer || "?"}"). It may be a router, firewall or other device answering at this address, not the NAS.`);
  }
  return out;
}

const isIp = (h) => /^[\d.]+$/.test(h) || h.includes(":");

const PRIVATE_NETWORK = " A TrueNAS at another place should be reached over a private network such as Tailscale or WireGuard, never by opening its web/API port to the internet.";

/** A connection error in plain words. */
function explainConnectError(e, host, port) {
  const code = (e && e.code) || "";
  const msg = String((e && e.message) || "");
  if (/WRONG_VERSION_NUMBER|wrong version number|EPROTO|packet length too long|unknown protocol/i.test(code + " " + msg)) {
    return `${host}:${port} answered without encryption (plain web, http), so it isn't TrueNAS's secure API. TrueNAS's API uses https, normally port 443: leave the port off the address${port === 80 ? " (port 80 is plain http)" : ""}.${/^[\d.]+$/.test(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(host) ? "" : PRIVATE_NETWORK}`;
  }
  if (code === "ECONNREFUSED") return `Nothing at ${host} is listening on port ${port}. Is that the right address and port, and is the NAS on?`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `The name ${host} couldn't be looked up. Check the address for typos.`;
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return `${host} can't be reached from this PC's network.${PRIVATE_NETWORK}`;
  if (code === "ECONNRESET") return `${host}:${port} closed the connection straight away; it may not be a TrueNAS, or something in between blocks it.`;
  if (/No answer/.test(msg) || code === "ETIMEDOUT") return `No answer from ${host}:${port}. The NAS may be off, or not reachable from this network.${PRIVATE_NETWORK}`;
  return `Couldn't reach ${host}:${port} (${code || msg}).`;
}

/**
 * Connect, check the pin, do the WebSocket handshake. Resolves with a WsConnection.
 * opts: { host, port=443, path="/api/current", fingerprint (required), timeoutMs }
 */
function connectWebSocket({ host, port = 443, path = "/api/current", fingerprint, timeoutMs = 10000 }) {
  const pin = normalizeFingerprint(fingerprint);
  if (!pin) return Promise.reject(new PinError("No valid certificate fingerprint in the settings.", null));

  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(val);
    };
    // rejectUnauthorized is off ONLY because the CA check can't work for a self-signed
    // certificate; the fingerprint check below replaces it and runs before anything is sent.
    const sock = tls.connect({ host, port, servername: isIp(host) ? undefined : host, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] });
    const timer = setTimeout(() => finish(new Error(`No answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    sock.once("error", (e) => finish(e));

    sock.once("secureConnect", () => {
      const cert = sock.getPeerCertificate(false);
      if (!cert || !cert.raw) return finish(new PinError("The NAS did not present a certificate.", null));
      const seen = fingerprintOf(cert.raw);
      if (seen !== pin) {
        return finish(
          new PinError(
            "The NAS's certificate doesn't match the fingerprint in the settings, so nothing was sent. " +
              "If the certificate was changed on purpose (for example renewed in TrueNAS), copy the new fingerprint into the settings; otherwise something on the network may be pretending to be the NAS.",
            seen,
            describeCert(cert)
          )
        );
      }

      const key = crypto.randomBytes(16).toString("base64");
      const hostHeader = (host.includes(":") ? `[${host}]` : host) + (port === 443 ? "" : `:${port}`);
      sock.write(
        `GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: truenas-claude\r\n\r\n`
      );

      let head = Buffer.alloc(0);
      const onData = (chunk) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) {
          if (head.length > 16384) finish(new Error("The NAS sent a bad WebSocket answer."));
          return;
        }
        sock.removeListener("data", onData);
        const lines = head.subarray(0, end).toString("latin1").split("\r\n");
        const status = /^HTTP\/1\.1 (\d{3})/.exec(lines[0]);
        if (!status || status[1] !== "101") {
          const e = new Error(`The NAS refused the WebSocket connection (${lines[0] || "no status"}). Is ${path} the right API address?`);
          e.code = "WS_REFUSED";
          e.httpStatus = status ? Number(status[1]) : 0;
          return finish(e);
        }
        const headers = {};
        for (const l of lines.slice(1)) {
          const i = l.indexOf(":");
          if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
        }
        const expect = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
        if (headers["sec-websocket-accept"] !== expect) return finish(new Error("The NAS sent a bad WebSocket answer."));
        const conn = new WsConnection(sock, { fingerprint: seen, cert: describeCert(cert) });
        finish(null, conn);
        const rest = head.subarray(end + 4);
        if (rest.length) conn._onData(rest);
      };
      sock.on("data", onData);
    });
  });
}

class WsConnection extends EventEmitter {
  constructor(sock, info) {
    super();
    this.sock = sock;
    this.info = info;
    this.open = true;
    this._buf = Buffer.alloc(0);
    this._frag = null; // { opcode, parts: [], size }
    sock.on("data", (d) => this._onData(d));
    sock.on("close", () => this._closed());
    // Errors after we've closed (Windows often resets the socket) don't matter, and an
    // error with nobody listening must not crash the extension.
    sock.on("error", (e) => {
      if (this.open && this.listenerCount("error")) this.emit("error", e);
      this._closed();
    });
    sock.setNoDelay(true);
  }

  send(text) {
    if (!this.open) throw new Error("connection closed");
    this.sock.write(encodeFrame(0x1, Buffer.from(String(text), "utf8")));
  }

  close() {
    if (!this.open) return;
    try {
      this.sock.write(encodeFrame(0x8, Buffer.from([0x03, 0xe8]))); // 1000 normal
    } catch {
      /* already gone */
    }
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 1000).unref();
    this._closed();
  }

  _fail(err) {
    if (this.open && this.listenerCount("error")) this.emit("error", err);
    this.sock.destroy();
    this._closed();
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit("close");
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      const f = decodeFrame(this._buf);
      if (f === null) return;
      if (f.error) {
        this._fail(new Error(f.error));
        return;
      }
      this._buf = this._buf.subarray(f.length);
      this._frame(f);
      if (!this.open) return;
    }
  }

  _frame({ fin, opcode, payload }) {
    if (opcode === 0x9) {
      // ping -> pong
      try {
        this.sock.write(encodeFrame(0xa, payload));
      } catch {
        /* ignore */
      }
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x8) {
      this.close();
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) return this.emit("message", payload.toString("utf8"));
      this._frag = { opcode, parts: [payload], size: payload.length };
      return;
    }
    if (opcode === 0x0 && this._frag) {
      this._frag.parts.push(payload);
      this._frag.size += payload.length;
      if (this._frag.size > MAX_MESSAGE) {
        this._fail(new Error("message too large"));
        return;
      }
      if (fin) {
        const msg = Buffer.concat(this._frag.parts).toString("utf8");
        this._frag = null;
        this.emit("message", msg);
      }
    }
  }
}

/** Client frames are always masked (RFC 6455 §5.3). */
function encodeFrame(opcode, payload, { mask = true } = {}) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  if (!mask) return Buffer.concat([header, payload]);
  header[1] |= 0x80;
  const m = crypto.randomBytes(4);
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) out[i] = payload[i] ^ m[i & 3];
  return Buffer.concat([header, m, out]);
}

/** -> null (need more bytes) | { fin, opcode, payload, length } | { error } */
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE)) return { error: "message too large" };
    len = Number(big);
    off = 10;
  }
  if (len > MAX_MESSAGE) return { error: "message too large" };
  let mask = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    mask = buf.subarray(off, off + 4);
    off += 4;
  }
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (mask) {
    const p = Buffer.alloc(len);
    for (let i = 0; i < len; i++) p[i] = payload[i] ^ mask[i & 3];
    payload = p;
  }
  return { fin, opcode, payload, length: off + len };
}

module.exports = { certWarnings, explainConnectError, describeCert, connectWebSocket, probeFingerprint, normalizeFingerprint, fingerprintOf, encodeFrame, decodeFrame, PinError, WS_GUID };
