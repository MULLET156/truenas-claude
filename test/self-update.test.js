"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { tar } = require("../extension/server/tar");
const { createSelfUpdater, ASSET } = require("../extension/server/self-update");
const { startFakeTrueNAS } = require("./fake-truenas");
const { CORE } = require("../scripts/build");

const ROOT = path.join(__dirname, "..");
const BAKED = path.join(ROOT, "extension", "server");

/** A connector download for version v; mainJs replaces main.js (e.g. a broken one). */
function connectorTgz(v, mainJs) {
  const entries = [
    { name: "version.json", data: Buffer.from(JSON.stringify({ version: v })) },
    { name: "server/main.js", data: mainJs ? Buffer.from(mainJs) : fs.readFileSync(path.join(BAKED, "main.js")) },
    ...CORE.map((f) => ({ name: `server/core/${f}`, data: fs.readFileSync(path.join(ROOT, "core", f)) })),
  ];
  return zlib.gzipSync(tar(entries));
}

/** Fake GitHub: one latest release with the connector download and SHA256SUMS. */
async function fakeGitHub({ version, tgz, prerelease = false, badSum = false }) {
  const sum = badSum ? "0".repeat(64) : crypto.createHash("sha256").update(tgz).digest("hex");
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    const base = `http://127.0.0.1:${srv.address().port}`;
    if (req.url.endsWith("/releases/latest")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ tag_name: `v${version}`, prerelease, draft: false, assets: [
        { name: ASSET(version), browser_download_url: `${base}/dl/tgz` },
        { name: "SHA256SUMS", browser_download_url: `${base}/dl/sums` },
      ] }));
    }
    if (req.url === "/dl/tgz") return res.end(tgz);
    if (req.url === "/dl/sums") return res.end(`${sum}  ${ASSET(version)}\n`);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${srv.address().port}`, hits, close: () => new Promise((r) => srv.close(r)) };
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "nasself-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("self-update: downloads a newer release, uses it next start, confirms it", async (t) => {
  const dir = tmpDir(t);
  const gh = await fakeGitHub({ version: "9.9.9", tgz: connectorTgz("9.9.9") });
  t.after(gh.close);
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
  assert.equal(u.choose().version, "0.1.0");
  const s = await u.check();
  assert.equal(s.next, "9.9.9");
  assert.match(s.last_result, /9\.9\.9 downloaded/);
  assert.equal(fs.readFileSync(path.join(dir, "9.9.9", "server", "main.js"), "utf8"), fs.readFileSync(path.join(BAKED, "main.js"), "utf8"));

  // Next start: the new one, on trial until it has stayed up.
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
  const pick = u2.choose();
  assert.equal(pick.version, "9.9.9");
  assert.equal(pick.dir, path.join(dir, "9.9.9", "server"));
  assert.equal(u2.readState().trying, "9.9.9");
  u2.confirm();
  assert.equal(u2.readState().current, "9.9.9");
  assert.equal(u2.readState().trying, null);
  assert.equal((await u2.check()).last_result, "up to date");
});

test("self-update: refuses a bad checksum, a test build, and a version that fails its test start", async (t) => {
  for (const [name, opts, want] of [
    ["checksum", { version: "9.9.9", tgz: connectorTgz("9.9.9"), badSum: true }, /checksum mismatch/],
    ["prerelease", { version: "9.9.9", tgz: connectorTgz("9.9.9"), prerelease: true }, /up to date/],
    ["selftest", { version: "9.9.9", tgz: connectorTgz("9.9.9", "throw new Error('broken on purpose')") }, /failed its test start: [\s\S]*broken on purpose/],
    ["selftest exports", { version: "9.9.9", tgz: connectorTgz("9.9.9", "module.exports = {};") }, /failed its test start/],
    ["wrong version inside", { version: "9.9.9", tgz: connectorTgz("9.9.8") }, /doesn't match/],
  ]) {
    const dir = tmpDir(t);
    const gh = await fakeGitHub(opts);
    const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
    const s = await u.check();
    await gh.close();
    assert.match(s.last_result, want, name);
    assert.equal(s.next, undefined, name);
    assert.equal(u.choose().version, "0.1.0", name);
    assert.ok(!fs.existsSync(path.join(dir, "9.9.9")), name);
  }
});

test("self-update: when a separate test start can't run (inside Claude desktop), the new code is checked in-process", async (t) => {
  const dir = tmpDir(t);
  const gh = await fakeGitHub({ version: "9.9.9", tgz: connectorTgz("9.9.9") });
  t.after(gh.close);
  // nodeBin that isn't Node (like Claude desktop's own program): exits 1 with no output.
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api, nodeBin: process.platform === "win32" ? "cmd.exe" : "/bin/false" });
  const s = await u.check();
  assert.equal(s.next, "9.9.9", s.last_result);
  // A missing program counts the same.
  const dir2 = tmpDir(t);
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir2, api: gh.api, nodeBin: path.join(dir2, "no-such-program") });
  assert.equal((await u2.check()).next, "9.9.9");
});

test("self-update: a new version that doesn't start twice is dropped; failed() goes back", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "9.9.9", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "9.9.9", "version.json"), JSON.stringify({ version: "9.9.9" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "9.9.9" }));
  const mk = () => createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: "http://127.0.0.1:9" });
  assert.equal(mk().choose().version, "9.9.9"); // try 1, never confirmed
  assert.equal(mk().choose().version, "9.9.9"); // try 2, never confirmed
  const u = mk();
  assert.equal(u.choose().version, "0.1.0");
  assert.deepEqual(u.readState().bad, ["9.9.9"]);
  assert.match(u.readState().why["9.9.9"], /closed both times/);
  assert.equal(u.status().last_result, "rolled back");

  // A current version that won't even load: failed() marks it and picks the installed one.
  const dir2 = tmpDir(t);
  fs.mkdirSync(path.join(dir2, "8.0.0", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir2, "8.0.0", "version.json"), JSON.stringify({ version: "8.0.0" }));
  fs.writeFileSync(path.join(dir2, "state.json"), JSON.stringify({ current: "8.0.0" }));
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir2 });
  assert.equal(u2.choose().version, "8.0.0");
  const back = u2.failed("8.0.0", "boom");
  assert.equal(back.version, "0.1.0");
  assert.equal(back.dir, BAKED);
  assert.deepEqual(u2.readState().bad, ["8.0.0"]);
  assert.match(u2.readState().why["8.0.0"], /boom/);
});

test("self-update: a version that answers Claude Desktop's tool list is confirmed at once", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "9.9.9", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "9.9.9", "version.json"), JSON.stringify({ version: "9.9.9" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "9.9.9" }));
  const mk = () => createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: "http://127.0.0.1:9" });
  const u = mk();
  assert.equal(u.choose().version, "9.9.9");
  u.confirm(); // what main.js does after the first tools/list answer
  for (let i = 0; i < 3; i++) assert.equal(mk().choose().version, "9.9.9"); // quick restarts no longer drop it
  assert.equal(mk().readState().current, "9.9.9");
});

test("self-update: never downgrades below the installed version", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "0.0.5", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "0.0.5", "version.json"), JSON.stringify({ version: "0.0.5" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ current: "0.0.5" }));
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir });
  assert.equal(u.choose().version, "0.1.0");
});

test("launcher runs the downloaded version and shows it in the connection check", async (t) => {
  const dir = tmpDir(t);
  // A downloaded 99.0.0 whose code is the current main.js and core.
  const { untar } = require("../extension/server/tar");
  for (const f of untar(zlib.gunzipSync(connectorTgz("99.0.0")))) {
    fs.mkdirSync(path.dirname(path.join(dir, "99.0.0", f.name)), { recursive: true });
    fs.writeFileSync(path.join(dir, "99.0.0", f.name), f.data);
  }
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "99.0.0" }));
  const gh = await fakeGitHub({ version: "99.0.0", tgz: connectorTgz("99.0.0") });
  t.after(gh.close);
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());

  const p = spawn(process.execPath, [path.join(BAKED, "index.js")], {
    env: { ...process.env, NAS_ADDRESS: `${nas.host}:${nas.port}`, NAS_USERNAME: nas.user, NAS_API_KEY: nas.apiKey, NAS_CERT_FINGERPRINT: nas.fingerprint, NAS_UPDATE_DIR: dir, NAS_UPDATE_API: gh.api, NAS_AUTO_UPDATE: "true" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => p.kill());
  const replies = [];
  let buf = "";
  const got = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 15000);
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        replies.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        if (replies.length === 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });
  for (const m of [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { id: 2, method: "tools/call", params: { name: "nas_connection_check", arguments: {} } },
  ]) p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  await got;
  assert.equal(replies[0].result.serverInfo.version, "99.0.0");
  const check = JSON.parse(replies[1].result.content[0].text);
  assert.equal(check.connector.running, "99.0.0");
  assert.equal(check.connector.updates_itself, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).trying, "99.0.0");
});
