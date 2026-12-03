"use strict";
/**
 * Make a throw-away self-signed certificate in memory for the tests (no openssl,
 * no files, no npm). ECDSA P-256, signed with SHA-256, valid for a day.
 */

const crypto = require("node:crypto");

function len(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
function oid(str) {
  const p = str.split(".").map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const b = [v & 0x7f];
    let x = v >> 7;
    while (x > 0) {
      b.unshift(0x80 | (x & 0x7f));
      x >>= 7;
    }
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
function int(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0) b = b.subarray(1); // DER integers are minimal
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
function utcTime(d) {
  const p = (x) => String(x).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, "ascii"));
}
const name = (cn) => seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(cn, "utf8")))));

function selfSigned(cn = "truenas-test", { issuer = cn, notBefore = Date.now() - 365 * 86400000, notAfter = Date.now() + 365 * 86400000 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const alg = seq(oid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))), // v3
    int(crypto.randomBytes(8)),
    alg,
    name(issuer),
    seq(utcTime(new Date(notBefore)), utcTime(new Date(notAfter))),
    name(cn),
    spki
  );
  const sig = crypto.sign("sha256", tbs, privateKey);
  const der = seq(tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  return {
    cert: certPem,
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    der,
    fingerprint: crypto.createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g).join(":"),
  };
}

module.exports = { selfSigned };
