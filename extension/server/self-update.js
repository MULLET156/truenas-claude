"use strict";
/**
 * Keeps the TrueNAS connector up to date by itself (Ryan, 2026-12-02; same design as the Open Dental connector's), so it only
 * has to be installed once. Claude Desktop doesn't update extensions installed from a
 * file, so this does it itself:
 *
 *  - At start and once a day it asks GitHub for the latest REGULAR release (never test
 *    builds). A newer one's truenas-connector-<version>.tar.gz is downloaded, checked
 *    against the release's SHA256SUMS, unpacked into the update folder and test-started
 *    (main.js --selftest). It is used the next time Claude Desktop starts the connector.
 *  - A new version that fails to start twice is marked bad and the one before is used.
 *  - Only GitHub is contacted, with nothing about the office. The NAS is never contacted by
 *    the test start (its address and key are blanked for it).
 *
 * The update folder: %LOCALAPPDATA%\TrueNAS Connector (Windows), ~/Library/Application
 * Support/TrueNAS Connector (Mac), ~/.local/share/truenas-connector (Linux); NAS_UPDATE_DIR sets it.
 *
 * This file and index.js ship only inside the .mcpb and never change by themselves.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { untar, safeName } = require("./tar");

const DAY = 24 * 60 * 60 * 1000;
const ASSET = (v) => `truenas-connector-${v}.tar.gz`;

function compareVersions(a, b) {
  const p = (v) => (/^\d+\.\d+\.\d+$/.test(String(v)) ? String(v).split(".").map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

function defaultUpdateDir(env = process.env) {
  if (env.NAS_UPDATE_DIR) return env.NAS_UPDATE_DIR;
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "TrueNAS Connector");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "TrueNAS Connector");
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "truenas-connector");
}

const versionIn = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "version.json"), "utf8")).version;
  } catch {
    return null;
  }
};

function createSelfUpdater({
  installedVersion, // the version inside the .mcpb
  bakedDir, // the folder holding the .mcpb's main.js
  updateDir = defaultUpdateDir(),
  repo = "MULLET156/truenas-claude",
  api = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  nodeBin = process.execPath,
  now = () => Date.now(),
  startupMs = 20000, // how long a new version must stay up to count as working
  log = () => {},
} = {}) {
  api = String(api).replace(/\/+$/, "");
  const stateFile = path.join(updateDir, "state.json");
  let running = installedVersion;
  let checking = null;
  let lastCheckAt = 0;

  const readState = () => {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return { current: null, staged: null, trying: null, tries: 0, bad: [], why: {}, lastCheck: null, result: null, ...s, why: (s && s.why) || {} };
    } catch {
      return { current: null, staged: null, trying: null, tries: 0, bad: [], why: {}, lastCheck: null, result: null };
    }
  };
  const writeState = (s) => {
    try {
      fs.mkdirSync(updateDir, { recursive: true });
      fs.writeFileSync(stateFile + ".tmp", JSON.stringify(s, null, 2));
      fs.renameSync(stateFile + ".tmp", stateFile);
    } catch (e) {
      log(`couldn't save update state: ${e.message}`);
    }
  };
  const usable = (v, s) => v && !s.bad.includes(v) && compareVersions(v, installedVersion) > 0 && versionIn(path.join(updateDir, v)) === v;

  /** Pick what to run now: { dir (holds main.js), version }. */
  function choose() {
    const s = readState();
    // The last start of a new version never got going: count it; twice is bad.
    if (s.trying && s.tries >= 2) {
      log(`v${s.trying} didn't start twice; going back`);
      s.bad = [...new Set([...s.bad, s.trying])];
      s.why[s.trying] = "it was started twice and closed both times before it answered Claude Desktop";
      if (s.staged === s.trying) s.staged = null;
      s.trying = null;
      s.tries = 0;
      s.result = "rolled back";
      writeState(s);
    }
    let pick = null;
    if (usable(s.trying, s)) pick = s.trying;
    else if (usable(s.staged, s) && compareVersions(s.staged, s.current || "0.0.0") > 0) pick = s.staged;
    if (pick) {
      s.tries = (s.trying === pick ? s.tries : 0) + 1;
      s.trying = pick;
      writeState(s);
      running = pick;
      return { dir: path.join(updateDir, pick, "server"), version: pick, trying: true };
    }
    if (usable(s.current, s)) {
      running = s.current;
      return { dir: path.join(updateDir, s.current, "server"), version: s.current, trying: false };
    }
    if (s.trying) {
      s.trying = null;
      s.tries = 0;
      writeState(s);
    }
    running = installedVersion;
    return { dir: bakedDir, version: installedVersion, trying: false };
  }

  /** The picked version failed to load: mark it bad and say what to run instead. */
  function failed(version, why) {
    const s = readState();
    log(`v${version} failed to load (${why}); using the one before`);
    s.bad = [...new Set([...s.bad, version])];
    s.why[version] = `it failed to load: ${String(why).slice(0, 200)}`;
    if (s.trying === version) s.trying = null;
    if (s.staged === version) s.staged = null;
    if (s.current === version) s.current = null;
    s.tries = 0;
    s.result = "rolled back";
    writeState(s);
    return choose();
  }

  /** The running version works (it answered Claude Desktop, or stayed up): make it the one to use, and tidy old folders. */
  function confirm() {
    const s = readState();
    if (s.trying !== running) return;
    s.current = running;
    s.trying = null;
    s.tries = 0;
    if (s.staged && compareVersions(s.staged, running) <= 0) s.staged = null;
    s.result = `updated to ${running}`;
    writeState(s);
    log(`now on v${running}`);
    try {
      for (const name of fs.readdirSync(updateDir)) {
        if (/^\d+\.\d+\.\d+(\.tmp)?$/.test(name) && name !== s.current && name !== s.staged) fs.rmSync(path.join(updateDir, name), { recursive: true, force: true });
      }
    } catch {}
  }

  /**
   * Test-start a downloaded main.js; null when it works, else why not.
   * Inside Claude desktop the connector may run on the app's own runtime, where
   * process.execPath is the app, not Node (0.24.x failed every update that way): so ask
   * that runtime to act as Node (ELECTRON_RUN_AS_NODE), and if a separate start can't run
   * at all, load the new code here and build its tools without connecting instead.
   */
  function selfTest(mainJs) {
    const t = spawnSync(nodeBin, [mainJs, "--selftest"], {
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NAS_ADDRESS: "", NAS_API_KEY: "" },
    });
    if (t.status === 0 && /^ok \d+/.test(String(t.stdout).trim())) return null;
    const out = `${t.stderr || ""}${t.stdout || ""}`.trim();
    // A real failure of the new code shows as a Node error; anything else means the separate start couldn't run here.
    if (t.status !== null && !t.error && /Error|Cannot find module/.test(out)) return out.slice(0, 300);
    try {
      const m = require(mainJs);
      if (typeof m.run !== "function" || typeof m.buildAll !== "function") return "main.js doesn't export run() and buildAll()";
      const { tools } = m.buildAll();
      if (!Array.isArray(tools) || !tools.length || tools.some((x) => !x.name || typeof x.run !== "function")) return "its tools didn't build";
      log(`v-test: separate start unavailable here (${t.error ? t.error.code || t.error.message : `exit ${t.status}${t.signal ? " " + t.signal : ""}`}); checked in-process instead`);
      return null;
    } catch (e) {
      return e.message.slice(0, 300);
    }
  }

  async function download(url) {
    const res = await fetchImpl(url, { headers: { "User-Agent": `truenas-connector/${running}` }, signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function checkNow() {
    const s0 = readState();
    let result;
    try {
      const res = await fetchImpl(`${api}/repos/${repo}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `truenas-connector/${running}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const rel = await res.json();
      const v = String(rel.tag_name || "").replace(/^v/, "");
      const have = [running, s0.staged, s0.current].filter(Boolean).reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
      if (rel.prerelease || rel.draft || !/^\d+\.\d+\.\d+$/.test(v) || compareVersions(v, have) <= 0) {
        result = "up to date";
      } else if (s0.bad.includes(v)) {
        result = `skipping v${v} (it didn't work here${s0.why && s0.why[v] ? `: ${s0.why[v]}` : ""}). Installing that version's truenas.mcpb by hand clears this.`;
      } else {
        const asset = (n) => (rel.assets || []).find((a) => a.name === n);
        const tgzA = asset(ASSET(v));
        const sumsA = asset("SHA256SUMS");
        if (!tgzA || !sumsA) throw new Error(`v${v} has no connector download yet`);
        const [tgz, sums] = await Promise.all([download(tgzA.browser_download_url), download(sumsA.browser_download_url)]);
        const want = String(sums)
          .split(/\r?\n/)
          .map((l) => l.trim().split(/\s+/))
          .find((p) => p[1] === ASSET(v) || p[1] === `*${ASSET(v)}`);
        const got = crypto.createHash("sha256").update(tgz).digest("hex");
        if (!want || want[0].toLowerCase() !== got) throw new Error(`checksum mismatch for ${ASSET(v)}`);
        const dest = path.join(updateDir, v);
        const tmp = dest + ".tmp";
        fs.rmSync(tmp, { recursive: true, force: true });
        for (const f of untar(zlib.gunzipSync(tgz))) {
          const rel2 = safeName(f.name);
          if (!rel2) throw new Error(`unsafe file name in download: ${f.name}`);
          fs.mkdirSync(path.dirname(path.join(tmp, rel2)), { recursive: true });
          fs.writeFileSync(path.join(tmp, rel2), f.data);
        }
        if (versionIn(tmp) !== v) throw new Error("the download's version doesn't match the release");
        const failed = selfTest(path.join(tmp, "server", "main.js"));
        if (failed) {
          fs.rmSync(tmp, { recursive: true, force: true });
          const s = readState();
          s.bad = [...new Set([...s.bad, v])];
          s.why[v] = `its test start failed: ${String(failed).slice(0, 200)}`;
          writeState(s);
          throw new Error(`v${v} failed its test start: ${failed}`);
        }
        fs.rmSync(dest, { recursive: true, force: true });
        fs.renameSync(tmp, dest);
        const s = readState();
        s.staged = v;
        writeState(s);
        result = `v${v} downloaded; used the next time Claude Desktop starts`;
        log(result);
      }
    } catch (e) {
      result = `check failed: ${e.message}`;
      log(`update ${result}`);
    }
    lastCheckAt = now();
    const s = readState();
    s.lastCheck = new Date(lastCheckAt).toISOString();
    s.result = result;
    writeState(s);
    return status();
  }

  /** Check GitHub (one at a time). */
  function check() {
    if (!checking) checking = checkNow().finally(() => (checking = null));
    return checking;
  }

  /** Check in the background if the last check is older than maxAgeMs. */
  function checkSoon(maxAgeMs) {
    if (!checking && now() - lastCheckAt > maxAgeMs) check().catch(() => {});
  }

  function status() {
    const s = readState();
    return {
      running,
      installed: installedVersion,
      updates_itself: true,
      ...(s.staged && compareVersions(s.staged, running) > 0 ? { next: s.staged, next_note: "Downloaded; used the next time Claude Desktop starts (quit and reopen it to switch now)." } : {}),
      last_check: s.lastCheck,
      last_result: s.result,
    };
  }

  /** After start: confirm a new version once it has stayed up, check now and then daily. */
  function start() {
    const t1 = setTimeout(confirm, startupMs);
    if (t1.unref) t1.unref();
    check().catch(() => {});
    const t2 = setInterval(() => check().catch(() => {}), DAY);
    if (t2.unref) t2.unref();
  }

  return { choose, failed, confirm, check, checkSoon, status, start, readState };
}

module.exports = { createSelfUpdater, defaultUpdateDir, compareVersions, ASSET };
