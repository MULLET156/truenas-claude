"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");
const { startFakeTrueNAS } = require("./fake-truenas");
const { buildExtension, CORE } = require("../scripts/build");

const ROOT = path.join(__dirname, "..");
const ENTRY = path.join(ROOT, "extension/server/index.js");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension/manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

/** Start the connector over stdio, send messages, collect replies and stderr. */
function session(env, msgs) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [ENTRY], { env: { ...process.env, NAS_CHECK_UPDATES: "false", NAS_AUTO_UPDATE: "false", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const want = msgs.filter((m) => m.id !== undefined).length;
    const got = [];
    let buf = "";
    let err = "";
    const timer = setTimeout(() => {
      p.kill();
      reject(new Error("timeout; got " + JSON.stringify(got) + err));
    }, 15000);
    p.stderr.on("data", (d) => (err += d));
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        got.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        if (got.length === want) {
          clearTimeout(timer);
          p.kill();
          resolve({ replies: Object.fromEntries(got.map((m) => [m.id, m])), stderr: err });
        }
      }
    });
    for (const m of msgs) p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  });
}
const call = (id, name, args = {}) => ({ id, method: "tools/call", params: { name, arguments: args } });
const text = (m) => JSON.parse(m.result.content[0].text);

test("one version number everywhere", () => {
  assert.equal(manifest.version, pkg.version);
  const log = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  assert.match(log, new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")} `, "m"), "CHANGELOG.md has an entry for this version");
});

test("the extension starts, lists exactly the manifest's tools, and answers", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  const env = { NAS_ADDRESS: `${nas.host}:${nas.port}`, NAS_USERNAME: nas.user, NAS_API_KEY: nas.apiKey, NAS_CERT_FINGERPRINT: nas.fingerprint, NAS_ALLOW_CHANGES: "${user_config.allow_changes}" };
  const { replies: r, stderr } = await session(env, [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    call(3, "nas_pools"),
    call(4, "nas_app_restart", { app_name: "opendental-gateway" }),
    call(5, "nas_connection_check"),
  ]);
  assert.equal(r[1].result.serverInfo.name, "truenas");
  assert.equal(r[1].result.serverInfo.version, pkg.version);
  assert.match(r[1].result.instructions, /clinic hours/);
  const listed = r[2].result.tools.map((x) => x.name).sort();
  assert.deepEqual(listed, manifest.tools.map((x) => x.name).sort(), "manifest tools match the server");
  for (const tool of r[2].result.tools) assert.ok(tool.annotations, tool.name);
  assert.equal(text(r[3]).pools[0].name, "TDCPOOL");
  assert.equal(r[4].result.isError, true, "changes are off when the setting was left blank");
  assert.match(text(r[4]).error, /Changes are off/);
  assert.equal(text(r[5]).connected, true);
  assert.ok(!stderr.includes(nas.apiKey), "the key is never logged");
  assert.match(stderr, /changes off; fingerprint set; key set/);
  for (const m of Object.values(r)) assert.ok(!JSON.stringify(m).includes(nas.apiKey));
});

test("the .mcpb has the manifest, the server and every core file", () => {
  const { data, names } = buildExtension();
  assert.deepEqual(names.slice(0, 2), ["manifest.json", "server/index.js"]);
  for (const f of CORE) assert.ok(names.includes(`server/core/${f}`), f);
  assert.ok(names.includes("README.md") && names.includes("LICENSE"));
  // A zip: check the end record and that the manifest inside matches.
  assert.equal(data.readUInt32LE(data.length - 22), 0x06054b50);
  const off = data.indexOf(Buffer.from("manifest.json")) + "manifest.json".length;
  const method = data.readUInt16LE(8);
  const csize = data.readUInt32LE(18);
  const body = data.subarray(off, off + csize);
  const inside = JSON.parse((method === 8 ? zlib.inflateRawSync(body) : body).toString("utf8"));
  assert.equal(inside.version, pkg.version);
  assert.equal(inside.display_name, "TrueNAS", "a plain name: Claude Desktop builds tool names from it, so it must not change between versions");
  assert.ok(inside.description.startsWith(`Version ${pkg.version}. `), "the version shows in the description");
  assert.equal(inside.name, "truenas", "the extension's id never changes (settings and tool names depend on it)");
});

test("the packed connector finds core/ next to main.js", () => {
  const src = fs.readFileSync(path.join(ROOT, "extension/server/main.js"), "utf8");
  assert.match(src, /require\(`\.\/core\/\$\{mod\}`\)/);
});

test("the self-update download holds main.js, every core file and its version", () => {
  const { buildConnectorTar } = require("../scripts/build");
  const { untar } = require("../extension/server/tar");
  const t = buildConnectorTar();
  assert.equal(t.file, `truenas-connector-${pkg.version}.tar.gz`);
  const files = Object.fromEntries(untar(zlib.gunzipSync(t.data)).map((f) => [f.name, f.data]));
  assert.equal(JSON.parse(files["version.json"]).version, pkg.version);
  assert.ok(files["server/main.js"]);
  assert.ok(!files["server/index.js"], "the launcher only changes with a reinstall");
  for (const f of CORE) assert.ok(files[`server/core/${f}`], f);
});
