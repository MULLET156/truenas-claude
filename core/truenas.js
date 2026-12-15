"use strict";
/**
 * TrueNAS JSON-RPC 2.0 client over the pinned WebSocket (core/wsclient.js).
 *
 * - Every method is checked against core/allowlist.js before it is sent.
 * - Change methods are refused unless "Allow changes" is on.
 * - The API key is sent only after the certificate pin matched, and never logged.
 *
 * Signing in (TrueNAS 25.04 and newer, checked up to 27.0.1 / api v27_0_0): auth.login_ex
 * with mechanism API_KEY_PLAIN (needs the user name). auth.login_with_api_key is the fallback.
 *
 * Older TrueNAS (SCALE 22.12 – 24.10) has no /api/current, only the legacy /websocket
 * protocol ({"msg":"connect"} handshake, {"msg":"method"} calls). When /api/current is
 * refused the client switches to it automatically, and then it is READ-ONLY: every change
 * is refused, whatever the settings say. It exists to read an old NAS before it's rebuilt.
 */

const { connectWebSocket, normalizeFingerprint, PinError, explainConnectError } = require("./wsclient");
const { classify, REPLICATION_SAFE_FIELDS, KEYCHAIN_SAFE_FIELDS, ROLE_FOR, RESTORE_TEST_DATASET } = require("./allowlist");

const MODERN_PATH = "/api/current";
const LEGACY_PATH = "/websocket";

/** A legacy-protocol error ({error, errname, type, reason, extra}) in JSON-RPC 2.0 shape, for explain(). */
function fromLegacyError(e) {
  e = e || {};
  const errname = e.errname || "";
  const code = errname === "ENOMETHOD" || /method .* not found|no such method/i.test(String(e.reason || "")) ? -32601 : e.type === "VALIDATION" ? -32602 : -32001;
  return { code, message: e.reason || "error", data: { errname: errname === "ENOMETHOD" ? "" : errname, reason: e.reason, extra: e.extra } };
}

class NasError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = "NasError";
    Object.assign(this, extra);
  }
}

const JOB_DONE = new Set(["SUCCESS", "FAILED", "ABORTED"]);

/** Turn a TrueNAS JSON-RPC error into a plain sentence. */
function explain(method, err) {
  const d = (err && err.data) || {};
  const errname = d.errname || "";
  const reason = String(d.reason || err.message || "unknown error").trim();
  if (err.code === -32601) return new NasError(`This TrueNAS doesn't have ${method}. It may be a different TrueNAS version.`, { code: "METHOD_NOT_FOUND" });
  if (errname === "ENOTAUTHENTICATED") return new NasError("TrueNAS says the connector isn't signed in.", { code: "ENOTAUTHENTICATED" });
  if (errname === "EACCES" || errname === "EPERM" || /not authorized|permission denied/i.test(reason)) {
    const role = ROLE_FOR[method];
    return new NasError(
      role
        ? `The Claude user's role in TrueNAS doesn't allow ${method}: it needs the ${role} role. Add ${role} to the Claude user's privilege (Credentials → Groups → Privileges), or leave this out.`
        : `The Claude user's role in TrueNAS doesn't allow ${method}. Give that user a role that includes it (see docs/setup.md), or leave this out.`,
      { code: "EACCES", ...(role ? { missing_role: role } : {}) }
    );
  }
  if (err.code === -32602) {
    const details = Array.isArray(d.extra) ? d.extra.map((x) => (Array.isArray(x) ? `${x[0]}: ${x[1]}` : String(x))).join("; ") : "";
    return new NasError(`TrueNAS didn't accept the request for ${method}: ${details || reason}`, { code: "EINVAL" });
  }
  return new NasError(`TrueNAS: ${reason}`, { code: errname || "ERROR" });
}

function createClient({
  host = "",
  port = 443,
  path = "/api/current",
  fingerprint = "",
  apiKey = "",
  username = "",
  allowChanges = false,
  allowRiskyChanges = false,
  timeoutMs = 30000,
  connect = connectWebSocket,
  log = () => {},
} = {}) {
  host = String(host || "").trim().replace(/^wss?:\/\//i, "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  let m;
  if ((m = /^([^:[\]]+):(\d+)$/.exec(host))) {
    host = m[1];
    port = Number(m[2]);
  } else if ((m = /^\[(.+)\](?::(\d+))?$/.exec(host))) {
    host = m[1];
    if (m[2]) port = Number(m[2]);
  }
  const pin = normalizeFingerprint(fingerprint);
  let conn = null;
  let connecting = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  const listeners = new Set(); // (method, params) => void for notifications
  let session = null; // { auth_method, api, fingerprint, cert }
  let legacy = false; // the old /websocket protocol (SCALE 22.12 – 24.10): read-only
  let handshake = null; // legacy: { resolve, reject } while waiting for "connected"

  function settingsProblem() {
    if (!host) return "The NAS address is empty in the extension settings.";
    if (!pin) return "The certificate fingerprint is missing in the extension settings. Run nas_connection_check to see the one the NAS presents.";
    if (!apiKey) return "The API key is empty in the extension settings.";
    return null;
  }

  function onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (legacy) {
      if (msg.msg === "connected" || msg.msg === "failed") {
        if (handshake) handshake[msg.msg === "connected" ? "resolve" : "reject"](msg);
        return;
      }
      if (msg.msg === "ping") {
        try {
          conn.send(JSON.stringify({ msg: "pong", id: msg.id }));
        } catch {
          /* closing */
        }
        return;
      }
      if (msg.msg === "result" && pending.has(String(msg.id))) {
        const p = pending.get(String(msg.id));
        pending.delete(String(msg.id));
        clearTimeout(p.timer);
        if (msg.error) p.reject(explain(p.method, fromLegacyError(msg.error)));
        else p.resolve(msg.result);
      }
      return; // legacy events aren't used
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(String(msg.id))) {
      const p = pending.get(String(msg.id));
      pending.delete(String(msg.id));
      clearTimeout(p.timer);
      if (msg.error) p.reject(explain(p.method, msg.error));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) for (const l of listeners) l(msg.method, msg.params);
  }

  function dropConnection(reason) {
    if (conn) {
      const c = conn;
      conn = null;
      session = null;
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new NasError(reason || "The connection to the NAS closed."));
      pending.delete(id);
    }
  }

  function rawCall(method, params = [], { timeout = timeoutMs } = {}) {
    if (!conn || !conn.open) return Promise.reject(new NasError("Not connected to the NAS."));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new NasError(`The NAS didn't answer ${method} within ${Math.round(timeout / 1000)} s.`));
      }, timeout);
      pending.set(String(id), { resolve, reject, timer, method });
      conn.send(JSON.stringify(legacy ? { id: String(id), msg: "method", method, params } : { jsonrpc: "2.0", id, method, params }));
    });
  }

  async function login() {
    if (username && !legacy) {
      try {
        // JSON-RPC params are positional: params[0] IS login_data (AuthLoginExArgs, api/v25_10_5/auth.py).
        const r = await rawCall("auth.login_ex", [{ mechanism: "API_KEY_PLAIN", username, api_key: apiKey, login_options: { user_info: false } }]);
        const type = r && r.response_type;
        if (type === "SUCCESS") return "auth.login_ex";
        if (type === "EXPIRED") throw new NasError("TrueNAS says the API key has expired. Make a new one (user menu → My API Keys) and put it in the extension settings.", { code: "EXPIRED" });
        if (type === "DENIED") throw new NasError("TrueNAS refused the sign-in for this user (DENIED). Check that the Claude user isn't locked or disabled and that its API key is allowed.", { code: "AUTH_ERR" });
        if (type === "OTP_REQUIRED") throw new NasError("TrueNAS wants a two-factor code for this user. Use a separate Claude user without two-factor for API keys.", { code: "OTP_REQUIRED" });
        throw new NasError("TrueNAS didn't accept the API key and user name. Check both in the extension settings (the user name is the TrueNAS user the key belongs to).", { code: "AUTH_ERR" });
      } catch (e) {
        // A TrueNAS without login_ex, or one that wants it in another shape: use the older sign-in.
        if (e.code !== "METHOD_NOT_FOUND" && e.code !== "EINVAL") throw e;
        log(`auth.login_ex ${e.code === "EINVAL" ? "refused the request" : "not available"}; using auth.login_with_api_key`);
      }
    }
    const ok = await rawCall("auth.login_with_api_key", [apiKey]);
    if (ok !== true) throw new NasError("TrueNAS didn't accept the API key. Check it in the extension settings, and that it hasn't been revoked or expired.", { code: "AUTH_ERR" });
    return "auth.login_with_api_key";
  }

  async function ensure() {
    if (conn && conn.open && session) return session;
    if (connecting) return connecting;
    const problem = settingsProblem();
    if (problem) throw new NasError(problem, { code: "SETTINGS" });
    connecting = (async () => {
      let c;
      const open = async (p) => {
        try {
          return await connect({ host, port, path: p, fingerprint: pin, timeoutMs: Math.min(timeoutMs, 15000) });
        } catch (e) {
          if (e instanceof PinError) throw new NasError(e.message, { code: "PIN_MISMATCH", seen_fingerprint: e.fingerprint, seen_cert: e.cert });
          if (e.code === "WS_REFUSED") throw Object.assign(new NasError(e.message, { code: "WS_REFUSED" }), { httpStatus: e.httpStatus });
          throw new NasError(explainConnectError(e, host, port), { code: "UNREACHABLE" });
        }
      };
      if (legacy) {
        try {
          c = await open(LEGACY_PATH);
        } catch (e) {
          if (e.code !== "WS_REFUSED") throw e;
          legacy = false; // upgraded since: back to the current API
          c = await open(path);
        }
      } else {
        try {
          c = await open(path);
        } catch (e) {
          // No /api/current: an older TrueNAS (SCALE 22.12 – 24.10). Use its /websocket, read-only.
          if (e.code !== "WS_REFUSED" || path !== MODERN_PATH) throw e;
          log(`${MODERN_PATH} refused (${e.httpStatus || "?"}); trying the older ${LEGACY_PATH} API (read-only)`);
          try {
            c = await open(LEGACY_PATH);
          } catch (e2) {
            throw e2.code === "WS_REFUSED" ? new NasError(`The NAS refused both ${MODERN_PATH} and ${LEGACY_PATH}. Is this a TrueNAS SCALE?`, { code: "WS_REFUSED" }) : e2;
          }
          legacy = true;
        }
      }
      conn = c;
      c.on("message", onMessage);
      c.on("close", () => {
        if (conn === c) dropConnection("The connection to the NAS closed.");
      });
      c.on("error", (e) => log(`connection error: ${e.message}`));
      try {
        if (legacy) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new NasError("The NAS didn't answer the connect message of its older API.")), Math.min(timeoutMs, 15000));
            handshake = {
              resolve: () => (clearTimeout(t), resolve()),
              reject: () => (clearTimeout(t), reject(new NasError("The NAS refused the connect message of its older API."))),
            };
            c.send(JSON.stringify({ msg: "connect", version: "1", support: ["1"] }));
          }).finally(() => (handshake = null));
        }
        const auth_method = await login();
        session = { auth_method, api: legacy ? `${LEGACY_PATH} (older TrueNAS: read-only)` : MODERN_PATH, legacy, fingerprint: c.info.fingerprint, cert: c.info.cert };
        return session;
      } catch (e) {
        dropConnection();
        throw e;
      }
    })();
    try {
      return await connecting;
    } finally {
      connecting = null;
    }
  }

  /** Call one allowed method. */
  async function call(method, params = [], opts = {}) {
    const kind = classify(method);
    if (!kind || kind === "login") throw new NasError(`The connector isn't allowed to call ${method}.`, { code: "NOT_ALLOWED" });
    if (kind === "inventory" && !(opts && opts.inventory === true)) {
      throw new NasError(`${method} is only used inside nas_inventory and the cloud backup tools, which keep just the safe fields.`, { code: "NOT_ALLOWED" });
    }
    if (method === "filesystem.listdir") {
      const p = String(params[0] || "");
      if (!/^\/mnt\/[^\0]+$/.test(p) || /(^|\/)\.\.?(\/|$)/.test(p) || /(^|\/)\.zfs(\/|$)/.test(p)) throw new NasError("Folders can only be counted under /mnt.", { code: "NOT_ALLOWED" });
    }
    if (method === "cloudsync.create" || method === "cloudsync.update" || method === "cloudsync.sync_onetime") {
      const t = (method === "cloudsync.update" ? params[1] : params[0]) || {};
      if (t.pre_script || t.post_script) throw new NasError("The connector never sets scripts on cloud tasks.", { code: "NOT_ALLOWED" });
      if (method === "cloudsync.sync_onetime") {
        const p = String(t.path || "");
        const ds = p.replace(/^\/mnt\//, "");
        if (t.direction !== "PULL" || t.transfer_mode !== "COPY" || !p.startsWith("/mnt/") || !RESTORE_TEST_DATASET.test(ds)) {
          throw new NasError("A one-time cloud run is only allowed to restore (copy, no deleting) into a restore-test-<date> dataset.", { code: "NOT_ALLOWED" });
        }
      } else {
        if (t.direction !== undefined && t.direction !== "PUSH") throw new NasError("The connector only makes backup (PUSH) cloud tasks.", { code: "NOT_ALLOWED" });
        if (method === "cloudsync.create" && t.direction !== "PUSH") throw new NasError("The connector only makes backup (PUSH) cloud tasks.", { code: "NOT_ALLOWED" });
        if (t.transfer_mode === "MOVE") throw new NasError("MOVE deletes the files on the NAS after upload; the connector never uses it.", { code: "NOT_ALLOWED" });
        const encOff = method === "cloudsync.create" ? t.encryption !== true : t.encryption === false;
        if (encOff && !allowRiskyChanges) {
          throw new NasError('A cloud backup without encryption is refused: the office NAS holds patient data. It needs "Allow risky changes" in the extension settings (and a good reason).', { code: "RISKY_OFF" });
        }
      }
    }
    if (method === "cloudsync.credentials.create") {
      const pr = (params[0] && params[0].provider) || {};
      if (pr.type !== "B2") throw new NasError("The connector only makes Backblaze B2 credentials.", { code: "NOT_ALLOWED" });
    }
    if (method === "pool.dataset.delete") {
      if (!RESTORE_TEST_DATASET.test(String(params[0] || ""))) throw new NasError("The connector may only delete restore-test-<date> datasets.", { code: "NOT_ALLOWED" });
    }
    if (method === "filesystem.getacl") {
      const p = String(params[0] || "");
      if (!/^\/mnt\/[^\0]+$/.test(p) || /(^|\/)\.\.?(\/|$)/.test(p)) throw new NasError("Permissions can only be read for a dataset's folder under /mnt.", { code: "NOT_ALLOWED" });
    }
    if (kind === "change" && legacy) {
      throw new NasError("This TrueNAS is an older version (SCALE 24.10 or earlier) that the connector only reads. Make changes on it in the TrueNAS web page, or after it's upgraded.", { code: "LEGACY_READ_ONLY" });
    }
    if (kind === "change" && !allowChanges) {
      throw new NasError('Changes are off. Turn on "Allow changes" in Claude → Settings → Extensions → TrueNAS → Configure, then try again.', { code: "CHANGES_OFF" });
    }
    if (method === "replication.query") {
      const sel = params[1] && params[1].select;
      if (!Array.isArray(sel) || !sel.length || sel.some((f) => !REPLICATION_SAFE_FIELDS.includes(f))) {
        throw new NasError("replication.query is only allowed with a select of safe fields (its rows hold the SSH credential).", { code: "NOT_ALLOWED" });
      }
    }
    if (method === "keychaincredential.query") {
      const filters = Array.isArray(params[0]) ? params[0] : [];
      const sel = params[1] && params[1].select;
      const sshOnly = filters.some((f) => Array.isArray(f) && f[0] === "type" && f[1] === "=" && f[2] === "SSH_CREDENTIALS");
      const okFilters = filters.every((f) => Array.isArray(f) && ((f[0] === "type" && f[1] === "=" && f[2] === "SSH_CREDENTIALS") || (["name", "id"].includes(f[0]) && f[1] === "=")));
      if (!sshOnly || !okFilters || !Array.isArray(sel) || !sel.length || sel.some((f) => !KEYCHAIN_SAFE_FIELDS.includes(f)) || (params[1] && params[1].extra)) {
        throw new NasError("keychaincredential.query is only allowed for SSH connections, and only their id and name.", { code: "NOT_ALLOWED" });
      }
    }
    if (method === "core.subscribe" && !/^app\.container_log_follow:/.test(String(params[0] || ""))) {
      throw new NasError("The connector may only subscribe to app logs.", { code: "NOT_ALLOWED" });
    }
    await ensure();
    if (kind === "change" && legacy) {
      throw new NasError("This TrueNAS is an older version (SCALE 24.10 or earlier) that the connector only reads. Make changes on it in the TrueNAS web page, or after it's upgraded.", { code: "LEGACY_READ_ONLY" });
    }
    return rawCall(method, params, opts && opts.timeout ? { timeout: opts.timeout } : {});
  }

  /**
   * Start a job method and follow it until it finishes. -> { id, state, result, error, progress }
   * Throws if it fails, unless { allowFail: true }.
   */
  async function runJob(method, params = [], { timeout = 5 * 60 * 1000, interval = 1000, allowFail = false } = {}) {
    const id = await call(method, params);
    if (typeof id !== "number") throw new NasError(`TrueNAS didn't start a job for ${method}.`);
    const start = Date.now();
    for (;;) {
      const jobs = await call("core.get_jobs", [[["id", "=", id]]]);
      const j = Array.isArray(jobs) ? jobs[0] : null;
      if (j && JOB_DONE.has(j.state)) {
        const out = { id, state: j.state, result: j.result, error: j.error || null, progress: j.progress ? j.progress.description : null };
        if (j.state !== "SUCCESS" && !allowFail) throw new NasError(`${method} ${j.state === "ABORTED" ? "was stopped" : "failed"}: ${j.error || "no reason given"}`, { code: "JOB_FAILED", job: out });
        return out;
      }
      if (Date.now() - start > timeout) {
        throw new NasError(`${method} is still running after ${Math.round(timeout / 1000)} s (job ${id}). Check the Jobs list in TrueNAS.`, { code: "JOB_TIMEOUT", job_id: id });
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  /**
   * Subscribe to an event, collect what arrives, unsubscribe.
   * Stops after `idleMs` without new events or `maxMs` in all, or at `max` events.
   */
  async function collectEvents(event, { idleMs = 1500, maxMs = 10000, max = 2000 } = {}) {
    await ensure();
    if (legacy) throw new NasError("Live app logs need TrueNAS 25.04 or newer; this NAS is older. Look at the logs in its web page.", { code: "LEGACY_READ_ONLY" });
    const short = event.split(":")[0];
    const got = [];
    let ident = null;
    let failure = null;
    let wake = () => {};
    let last = Date.now();
    const listener = (method, params) => {
      if (!params || typeof params.collection !== "string" || params.collection.split(":")[0] !== short) return;
      if (method === "collection_update" && params.fields) {
        got.push(params.fields);
        last = Date.now();
        if (got.length >= max) wake();
      } else if (method === "notify_unsubscribed" && params.error) {
        failure = new NasError(`TrueNAS: ${params.error.reason || "the log stream stopped"}`);
        wake();
      }
    };
    listeners.add(listener);
    try {
      ident = await call("core.subscribe", [event]);
      const start = Date.now();
      await new Promise((resolve) => {
        wake = resolve;
        const tick = setInterval(() => {
          const now = Date.now();
          if (now - last >= idleMs || now - start >= maxMs || got.length >= max || failure) {
            clearInterval(tick);
            resolve();
          }
        }, 100);
        last = Date.now();
      });
    } finally {
      listeners.delete(listener);
      if (ident) await rawCall("core.unsubscribe", [ident]).catch(() => {});
    }
    if (failure && !got.length) throw failure;
    return got;
  }

  return {
    host,
    port,
    allowChanges,
    allowRiskyChanges,
    hasPin: !!pin,
    hasKey: !!apiKey,
    username,
    call,
    runJob,
    collectEvents,
    ensure,
    session: () => session,
    isLegacy: () => legacy,
    close: () => dropConnection("closed"),
  };
}

module.exports = { createClient, NasError, explain, fromLegacyError };
