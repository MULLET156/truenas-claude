#!/usr/bin/env node
"use strict";
/**
 * Build the release files into dist/ with no npm dependencies:
 *   dist/truenas.mcpb                       Claude desktop extension (install once)
 *   dist/truenas-connector-<version>.tar.gz what the installed extension downloads to update itself
 *   dist/SHA256SUMS                         checksums of both (the self-updater checks against it)
 *
 *   node scripts/build.js
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

// ------------------------------------------------------------------ tiny zip writer

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** entries: [{ name: "dir/file.txt", data: Buffer }] -> Buffer */
function zip(entries) {
  const DOS_TIME = 0; // 00:00:00
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // fixed date keeps builds reproducible
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: unix, v3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ------------------------------------------------------------------ build

const read = (p) => fs.readFileSync(path.join(ROOT, p));
const CORE = ["allowlist.js", "cloud.js", "hosts.js", "inventory.js", "logs.js", "mcp-stdio.js", "redact.js", "tools.js", "truenas.js", "update-check.js", "wsclient.js"];
const { tar } = require("../extension/server/tar");

function buildExtension() {
  const manifest = JSON.parse(read("extension/manifest.json"));
  const pkg = JSON.parse(read("package.json"));
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: extension/manifest.json ${manifest.version} vs package.json ${pkg.version}`);
  }
  const onDisk = fs.readdirSync(path.join(ROOT, "core")).filter((f) => f.endsWith(".js")).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify([...CORE].sort())) {
    throw new Error(`core/ has ${onDisk.join(", ")} but the build packs ${CORE.join(", ")}: update CORE in scripts/build.js`);
  }
  // The version goes in the description, not the name: Claude Desktop builds tool names from the
  // name (0.2.2's "TrueNAS 0.2.2" gave TrueNAS_0_2_2__nas_…), and they must stay the same across versions.
  manifest.description = `Version ${manifest.version}. ${String(manifest.description).replace(/^Version \d+\.\d+\.\d+\. /, "")}`;
  const entries = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") },
    { name: "server/index.js", data: read("extension/server/index.js") },
    { name: "server/main.js", data: read("extension/server/main.js") },
    { name: "server/self-update.js", data: read("extension/server/self-update.js") },
    { name: "server/tar.js", data: read("extension/server/tar.js") },
    ...CORE.map((f) => ({ name: `server/core/${f}`, data: read(`core/${f}`) })),
    { name: "README.md", data: read("extension/README.md") },
    { name: "LICENSE", data: read("LICENSE") },
  ];
  if (fs.existsSync(path.join(ROOT, "extension/icon.png"))) entries.push({ name: "icon.png", data: read("extension/icon.png") });
  return { data: zip(entries), names: entries.map((e) => e.name) };
}

/** What the self-updater downloads: version.json, server/main.js and server/core/ (never index.js). */
function buildConnectorTar() {
  const { version } = JSON.parse(read("package.json"));
  const entries = [
    { name: "version.json", data: Buffer.from(JSON.stringify({ version }) + "\n") },
    { name: "server/main.js", data: read("extension/server/main.js") },
    ...CORE.map((f) => ({ name: `server/core/${f}`, data: read(`core/${f}`) })),
  ];
  return { data: zlib.gzipSync(tar(entries), { level: 9 }), names: entries.map((e) => e.name), file: `truenas-connector-${version}.tar.gz` };
}

if (require.main === module) {
  fs.mkdirSync(DIST, { recursive: true });
  for (const old of fs.readdirSync(DIST)) if (/^truenas-connector-.*\.tar\.gz$/.test(old)) fs.rmSync(path.join(DIST, old));
  const files = [["truenas.mcpb", buildExtension().data]];
  const t = buildConnectorTar();
  files.push([t.file, t.data]);
  const sums = [];
  for (const [name, data] of files) {
    fs.writeFileSync(path.join(DIST, name), data);
    console.log(`dist/${name}  ${(data.length / 1024).toFixed(1)} KB`);
    sums.push(`${crypto.createHash("sha256").update(data).digest("hex")}  ${name}`);
  }
  fs.writeFileSync(path.join(DIST, "SHA256SUMS"), sums.join("\n") + "\n");
  console.log("dist/SHA256SUMS");
}

module.exports = { zip, crc32, buildExtension, buildConnectorTar, CORE };
