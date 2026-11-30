"use strict";
/**
 * Claude tools for the office TrueNAS box. Every tool is named nas_…
 *
 * Safety (see README "Safety rules"):
 * - Read-only unless "Allow changes" is on; change tools say so and refuse otherwise.
 * - Only the methods in core/allowlist.js can be called; there's no "call anything" tool.
 * - Nothing reads, copies or lists files inside datasets.
 * - Every result goes through core/redact.js before Claude sees it.
 */

const crypto = require("node:crypto");
const { NasError } = require("./truenas");
const { probeFingerprint, normalizeFingerprint } = require("./wsclient");
const { redact, redactText } = require("./redact");
const { isGenericReadable, splitMethod } = require("./allowlist");

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const CHANGE_REPLACES = { ...CHANGE, destructiveHint: true };

const APP_NAME = /^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$/;
const DATASET_PATH = /^[A-Za-z0-9][A-Za-z0-9_.:-]*(\/[A-Za-z0-9_.:-]+)*$/;
const DATASET_CHILD = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const SNAP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const SEVERITY = { EMERGENCY: 0, ALERT: 1, CRITICAL: 2, ERROR: 3, WARNING: 4, NOTICE: 5, INFO: 6 };

function human(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return null;
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const prop = (p) => (p && typeof p === "object" ? p : null);
const propBytes = (p) => {
  const x = prop(p);
  if (!x) return null;
  const raw = x.parsed !== undefined && typeof x.parsed === "number" ? x.parsed : Number(x.rawvalue);
  return Number.isFinite(raw) ? raw : null;
};

function need(cond, message) {
  if (!cond) throw new NasError(message, { code: "EINVAL" });
}

function str(v, name, { required = true, max = 200 } = {}) {
  if (v === undefined || v === null || v === "") {
    need(!required, `${name} is required.`);
    return "";
  }
  need(typeof v === "string", `${name} must be text.`);
  const s = v.trim();
  need(s.length <= max, `${name} is too long.`);
  return s;
}

function int(v, name, { min, max, def }) {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  need(Number.isInteger(n) && n >= min && n <= max, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

function summarizeApp(a) {
  const w = a.active_workloads || {};
  const ports = [];
  for (const p of w.used_ports || []) for (const h of p.host_ports || []) ports.push(`${h.host_ip || "0.0.0.0"}:${h.host_port}->${p.container_port}/${p.protocol}`);
  return {
    name: a.name,
    state: a.state,
    custom_app: !!a.custom_app,
    version: a.human_version || a.version || null,
    upgrade_available: !!a.upgrade_available,
    image_updates_available: !!a.image_updates_available,
    images: w.images || [],
    containers: (w.container_details || []).map((c) => ({ service: c.service_name, image: c.image, state: c.state })),
    ports,
    host_folders: (w.volumes || []).filter((v) => (v.type || v.type_) === "bind").map((v) => `${v.source} -> ${v.destination}`),
  };
}

function buildTools(nas, { allowChanges = false, now = () => new Date(), appWait = { interval: 2000, timeout: 120000 } } = {}) {
  const changesOff = () => {
    if (!allowChanges) {
      throw new NasError('Changes are off. Turn on "Allow changes" in Claude → Settings → Extensions → TrueNAS → Configure, then ask again.', { code: "CHANGES_OFF" });
    }
  };

  async function getApp(name) {
    const rows = await nas.call("app.query", [[["name", "=", name]]]);
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function mustApp(name) {
    const a = await getApp(name);
    if (!a) {
      const all = await nas.call("app.query", [[], { select: ["name"] }]);
      throw new NasError(`There's no app named "${name}". Installed apps: ${(all || []).map((x) => x.name).join(", ") || "none"}.`, { code: "ENOENT" });
    }
    return a;
  }

  /** Poll until the app reaches one of `want` states (or a final bad one). */
  async function waitApp(name, want) {
    const start = Date.now();
    let a = null;
    for (;;) {
      a = await getApp(name);
      if (a && want.includes(a.state)) return { reached: true, app: a };
      if (a && a.state === "CRASHED" && !want.includes("CRASHED")) return { reached: false, app: a };
      if (Date.now() - start > appWait.timeout) return { reached: false, app: a };
      await new Promise((r) => setTimeout(r, appWait.interval));
    }
  }

  async function datasetExists(id) {
    const rows = await nas.call("pool.dataset.query", [[["id", "=", id]], { extra: { flat: true, retrieve_children: false, properties: ["used"], retrieve_user_props: false } }]);
    return Array.isArray(rows) && rows.length > 0;
  }

  const tools = [
    // ------------------------------------------------------------------ reading
    {
      name: "nas_connection_check",
      description:
        "Check the connection to the office TrueNAS: TrueNAS version, uptime, which TrueNAS user and role the API key has, the certificate fingerprint, and whether changes are allowed. If the fingerprint isn't set yet (or doesn't match), shows the one the NAS presents and how to copy it into the settings. Run this first when something doesn't work.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "Check TrueNAS connection", ...READ },
      run: async () => {
        const settings = { address: `${nas.host}:${nas.port}`, user_name: nas.username || null, api_key_set: nas.hasKey, fingerprint_set: nas.hasPin, allow_changes: allowChanges };
        if (!nas.host) return { connected: false, settings, problem: "The NAS address is empty in the extension settings." };
        if (!nas.hasPin) {
          let cert = null;
          try {
            cert = await probeFingerprint({ host: nas.host, port: nas.port });
          } catch (e) {
            return { connected: false, settings, problem: `Couldn't reach ${nas.host}:${nas.port} (${e.code || e.message}).` };
          }
          return {
            connected: false,
            settings,
            problem: "No certificate fingerprint in the settings yet, so the API key was NOT sent.",
            nas_certificate: cert,
            next_step:
              "Check this fingerprint is really the NAS's: on this PC open https://" +
              nas.host +
              " in Chrome, click the icon left of the address → Certificate details → SHA-256 fingerprint, and compare. If they match, copy it into Claude → Settings → Extensions → TrueNAS → Configure → Certificate fingerprint.",
          };
        }
        let s;
        try {
          s = await nas.ensure();
        } catch (e) {
          if (e.code === "PIN_MISMATCH") {
            return { connected: false, settings, problem: e.message, nas_presented_fingerprint: e.seen_fingerprint || null };
          }
          return { connected: false, settings, problem: e.message };
        }
        const [info, me] = await Promise.all([nas.call("system.info"), nas.call("auth.me").catch(() => null)]);
        const priv = (me && me.privilege) || {};
        return {
          connected: true,
          settings,
          truenas: { version: info.version, hostname: info.hostname, uptime: info.uptime, timezone: info.timezone },
          signed_in_as: me ? me.pw_name || me.username || null : null,
          roles: Array.isArray(priv.roles) ? priv.roles : null,
          privilege: priv.name || null,
          sign_in_method: s.auth_method,
          ...(s.auth_method === "auth.login_with_api_key"
            ? { note: "Signed in the older way (auth.login_with_api_key), which TrueNAS 27 removes. Fill in the TrueNAS user name in the settings to use auth.login_ex." }
            : {}),
          certificate: { fingerprint: s.fingerprint, ...(s.cert ? { valid_to: s.cert.valid_to } : {}) },
        };
      },
    },
    {
      name: "nas_system_info",
      description: "TrueNAS system details: version, hostname, uptime, memory, CPU cores, load, model, time zone, and whether a TrueNAS update is available.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "TrueNAS system info", ...READ },
      run: async () => {
        const info = await nas.call("system.info");
        let update = null;
        try {
          const u = await nas.call("update.status");
          const st = (u && u.status) || {};
          update = {
            current: st.current_version ? st.current_version.version || null : null,
            available: st.new_version ? st.new_version.version || null : null,
            train: st.current_version ? st.current_version.train || null : null,
            ...(u && u.error ? { error: u.error.reason } : {}),
          };
        } catch (e) {
          update = { unknown: e.message };
        }
        return {
          version: info.version,
          hostname: info.hostname,
          model: info.model,
          cores: info.cores,
          memory: human(info.physmem),
          load_average: info.loadavg,
          uptime: info.uptime,
          booted: info.boottime,
          timezone: info.timezone,
          ecc_memory: info.ecc_memory,
          update,
        };
      },
    },
    {
      name: "nas_alerts",
      description: "Current TrueNAS alerts (the bell icon), most serious first. Dismissed alerts are left out unless include_dismissed is true.",
      inputSchema: { type: "object", properties: { include_dismissed: { type: "boolean", description: "Include dismissed alerts." } }, additionalProperties: false },
      annotations: { title: "TrueNAS alerts", ...READ },
      run: async ({ include_dismissed = false } = {}) => {
        const list = (await nas.call("alert.list")) || [];
        const rows = list
          .filter((a) => include_dismissed || !a.dismissed)
          .map((a) => ({ level: a.level, alert: (a.formatted || a.text || "").trim(), kind: a.klass, since: a.datetime && (a.datetime.$date ? new Date(a.datetime.$date).toISOString() : a.datetime), dismissed: !!a.dismissed }))
          .sort((x, y) => (SEVERITY[x.level] ?? 9) - (SEVERITY[y.level] ?? 9));
        return { count: rows.length, alerts: rows };
      },
    },
    {
      name: "nas_pools",
      description: "Storage pools: health, status, size, used and free space, and the last scrub.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "TrueNAS pools", ...READ },
      run: async () => {
        const pools = (await nas.call("pool.query")) || [];
        return {
          pools: pools.map((p) => ({
            name: p.name,
            status: p.status,
            healthy: p.healthy,
            warning: p.warning,
            detail: p.status_detail || null,
            size: human(p.size),
            used: human(p.allocated),
            free: human(p.free),
            used_percent: p.size ? Math.round((p.allocated / p.size) * 1000) / 10 : null,
            last_scan: p.scan && p.scan.function ? { kind: p.scan.function, state: p.scan.state, finished: p.scan.end_time && p.scan.end_time.$date ? new Date(p.scan.end_time.$date).toISOString() : p.scan.end_time || null, errors: p.scan.errors } : null,
          })),
        };
      },
    },
    {
      name: "nas_datasets",
      description: "Space used by datasets under a path, e.g. TDCPOOL/APPS. Shows used, available, used by snapshots and quota for each dataset. Never shows what's inside them.",
      inputSchema: {
        type: "object",
        properties: {
          under: { type: "string", description: "Dataset to start from, e.g. TDCPOOL or TDCPOOL/APPS. Default: every pool." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Most datasets to list (default 100)." },
        },
        additionalProperties: false,
      },
      annotations: { title: "TrueNAS datasets", ...READ },
      run: async ({ under, limit } = {}) => {
        const root = str(under, "under", { required: false }).replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(!root || DATASET_PATH.test(root), "under must be a dataset name like TDCPOOL/APPS.");
        const max = int(limit, "limit", { min: 1, max: 500, def: 100 });
        const filters = root ? [["id", "^", root]] : [];
        const rows = (await nas.call("pool.dataset.query", [filters, { extra: { flat: true, retrieve_children: false, retrieve_user_props: false, properties: ["used", "available", "usedbysnapshots", "quota", "refquota", "compressratio"] } }])) || [];
        const picked = rows.filter((d) => !root || d.id === root || d.id.startsWith(root + "/")).sort((a, b) => a.id.localeCompare(b.id));
        if (root && !picked.length) throw new NasError(`There's no dataset ${root}.`, { code: "ENOENT" });
        return {
          count: picked.length,
          ...(picked.length > max ? { note: `Showing the first ${max} of ${picked.length}.` } : {}),
          datasets: picked.slice(0, max).map((d) => ({
            dataset: d.id,
            type: d.type,
            used: human(propBytes(d.used)),
            available: human(propBytes(d.available)),
            used_by_snapshots: human(propBytes(d.usedbysnapshots)),
            quota: propBytes(d.quota) ? human(propBytes(d.quota)) : null,
            compression_ratio: prop(d.compressratio) ? d.compressratio.value : null,
            encrypted: !!d.encrypted,
            locked: !!d.locked,
            mountpoint: d.mountpoint || null,
          })),
        };
      },
    },
    {
      name: "nas_snapshots",
      description: "ZFS snapshots, newest first, and the newest snapshot of each dataset (to see whether snapshots are being taken). Optionally only for one dataset (and its children).",
      inputSchema: {
        type: "object",
        properties: {
          dataset: { type: "string", description: "Only this dataset and its children, e.g. TDCPOOL/APPS/opendental-gateway." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "How many recent snapshots to list (default 20)." },
        },
        additionalProperties: false,
      },
      annotations: { title: "TrueNAS snapshots", ...READ },
      run: async ({ dataset, limit } = {}) => {
        const ds = str(dataset, "dataset", { required: false }).replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(!ds || DATASET_PATH.test(ds), "dataset must be a dataset name like TDCPOOL/APPS.");
        const max = int(limit, "limit", { min: 1, max: 200, def: 20 });
        const filters = ds ? [["dataset", "^", ds]] : [];
        let rows;
        try {
          rows = await nas.call("pool.snapshot.query", [filters, { extra: { properties: ["creation", "used", "referenced"] } }]);
        } catch (e) {
          if (e.code !== "EINVAL") throw e;
          rows = await nas.call("pool.snapshot.query", [filters]);
        }
        rows = (rows || []).filter((s) => !ds || s.dataset === ds || s.dataset.startsWith(ds + "/"));
        const created = (s) => {
          const c = s.properties && s.properties.creation;
          const raw = c ? Number(c.parsed && typeof c.parsed === "number" ? c.parsed : c.rawvalue) : NaN;
          return Number.isFinite(raw) ? new Date(raw * 1000).toISOString() : (c && c.value) || null;
        };
        const txg = (s) => Number(s.createtxg) || 0;
        rows.sort((a, b) => txg(b) - txg(a));
        const newest = new Map();
        for (const s of rows) if (!newest.has(s.dataset)) newest.set(s.dataset, s);
        const brief = (s) => ({ snapshot: s.name, created: created(s), used: human(propBytes(s.properties && s.properties.used)) });
        return {
          total: rows.length,
          recent: rows.slice(0, max).map(brief),
          newest_per_dataset: [...newest.values()].sort((a, b) => a.dataset.localeCompare(b.dataset)).slice(0, 200).map((s) => ({ dataset: s.dataset, ...brief(s) })),
        };
      },
    },
    {
      name: "nas_apps",
      description: "Installed TrueNAS apps: state (RUNNING, STOPPED, DEPLOYING, CRASHED), images, containers, ports, host folders, and whether an image or app update is available. Doesn't show app settings or environment variables.",
      inputSchema: { type: "object", properties: { name: { type: "string", description: "Only this app." } }, additionalProperties: false },
      annotations: { title: "TrueNAS apps", ...READ },
      run: async ({ name } = {}) => {
        const n = str(name, "name", { required: false, max: 60 });
        const rows = n ? [await mustApp(n)] : (await nas.call("app.query")) || [];
        return { count: rows.length, apps: rows.map(summarizeApp) };
      },
    },
    {
      name: "nas_app_logs",
      description:
        "The last lines of one app container's log (default 100, up to 500), with anything that looks like a key, token or password hidden. For an app with several containers, say which service; otherwise the first one is used.",
      inputSchema: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "App name, e.g. opendental-gateway." },
          service: { type: "string", description: "Container service name (from nas_apps) if the app has more than one." },
          lines: { type: "integer", minimum: 1, maximum: 500, description: "How many lines from the end (default 100)." },
        },
        required: ["app_name"],
        additionalProperties: false,
      },
      annotations: { title: "App logs", ...READ },
      run: async ({ app_name, service, lines } = {}) => {
        const name = str(app_name, "app_name", { max: 60 });
        const n = int(lines, "lines", { min: 1, max: 500, def: 100 });
        const svc = str(service, "service", { required: false, max: 100 });
        const a = await mustApp(name);
        if (!["RUNNING", "CRASHED", "DEPLOYING"].includes(a.state)) throw new NasError(`${name} is ${a.state}; TrueNAS only gives logs for a running, deploying or crashed app.`, { code: "STATE" });
        const containers = (a.active_workloads && a.active_workloads.container_details) || [];
        need(containers.length, `${name} has no containers right now.`);
        const c = svc ? containers.find((x) => x.service_name === svc) : containers[0];
        need(c, `${name} has no service "${svc}". Services: ${containers.map((x) => x.service_name).join(", ")}.`);
        const events = await nas.collectEvents(`app.container_log_follow:${JSON.stringify({ app_name: name, container_id: c.id, tail_lines: n })}`, { idleMs: 1500, maxMs: 12000, max: n });
        const out = events.slice(-n).map((e) => {
          const line = redactText(String(e.data || "").replace(/\s+$/, ""));
          return e.timestamp ? `${e.timestamp}  ${line}` : line;
        });
        return {
          app: name,
          service: c.service_name,
          ...(containers.length > 1 && !svc ? { other_services: containers.slice(1).map((x) => x.service_name) } : {}),
          lines: out.length,
          log: out,
          note: "Anything that looked like a key, token or password is shown as [hidden].",
        };
      },
    },
    {
      name: "nas_query",
      description:
        "Read-only lookup for anything the other nas_ tools don't cover. Calls <namespace>.query, .get_instance or .config for a fixed list of namespaces: pool, pool.dataset, pool.snapshot, pool.snapshottask, pool.scrub, disk, app, app.image, docker, service, interface, network.configuration, system.general, system.advanced, system.ntpserver, smart.test, sharing.smb, sharing.nfs, privilege, tunable, update. Anything secret is hidden.",
      inputSchema: {
        type: "object",
        properties: {
          method: { type: "string", description: "e.g. disk.query, service.query, pool.snapshottask.query, docker.config, app.image.query." },
          filters: { type: "array", description: 'For .query: TrueNAS query filters, e.g. [["name","=","nginx"]].' },
          select: { type: "array", items: { type: "string" }, description: "For .query: only these fields." },
          order_by: { type: "array", items: { type: "string" }, description: 'For .query: e.g. ["-name"].' },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "For .query: most rows (default 50)." },
          id: { description: "For .get_instance: the id." },
        },
        required: ["method"],
        additionalProperties: false,
      },
      annotations: { title: "TrueNAS read-only lookup", ...READ },
      run: async ({ method, filters, select, order_by, limit, id } = {}) => {
        const m = str(method, "method", { max: 80 });
        need(isGenericReadable(m), `nas_query can't call ${m}. It allows only .query, .get_instance or .config for the listed namespaces.`);
        const { verb } = splitMethod(m);
        let params = [];
        if (verb === "query") {
          need(filters === undefined || Array.isArray(filters), "filters must be a list.");
          const opts = { limit: int(limit, "limit", { min: 1, max: 200, def: 50 }) };
          if (select !== undefined) {
            need(Array.isArray(select) && select.every((s) => typeof s === "string"), "select must be a list of field names.");
            opts.select = select;
          }
          if (order_by !== undefined) {
            need(Array.isArray(order_by) && order_by.every((s) => typeof s === "string"), "order_by must be a list of field names.");
            opts.order_by = order_by;
          }
          params = [filters || [], opts];
        } else if (verb === "get_instance") {
          need(id !== undefined && id !== null && id !== "", "get_instance needs an id.");
          need(typeof id === "string" || typeof id === "number", "id must be text or a number.");
          params = [id];
        }
        const result = await nas.call(m, params);
        return { method: m, result };
      },
    },

    // ------------------------------------------------------------------ changes
    {
      name: "nas_app_restart",
      description:
        "CHANGE (needs Allow changes): restart an app (TrueNAS redeploy: its containers are recreated with the same settings), then wait until it's RUNNING again. The app is down for a short time: tell the user first, avoid clinic hours, state the exact change and wait for a yes.",
      inputSchema: { type: "object", properties: { app_name: { type: "string" } }, required: ["app_name"], additionalProperties: false },
      annotations: { title: "Restart an app", ...CHANGE },
      run: async ({ app_name } = {}) => {
        changesOff();
        const name = str(app_name, "app_name", { max: 60 });
        const before = await mustApp(name);
        const job = await nas.runJob("app.redeploy", [name], { timeout: 5 * 60 * 1000 });
        const after = await waitApp(name, ["RUNNING"]);
        return { app: name, done: after.reached, state_before: before.state, state_now: after.app ? after.app.state : "missing", job: job.id, ...(after.reached ? {} : { problem: `It didn't reach RUNNING within ${appWait.timeout / 1000} s. Check nas_app_logs.` }) };
      },
    },
    {
      name: "nas_app_stop",
      description: "CHANGE (needs Allow changes): stop an app and wait until it's STOPPED. Whatever the app does stops until it's started again: state the exact change and wait for a yes.",
      inputSchema: { type: "object", properties: { app_name: { type: "string" } }, required: ["app_name"], additionalProperties: false },
      annotations: { title: "Stop an app", ...CHANGE },
      run: async ({ app_name } = {}) => {
        changesOff();
        const name = str(app_name, "app_name", { max: 60 });
        const before = await mustApp(name);
        if (before.state === "STOPPED") return { app: name, done: true, state_now: "STOPPED", note: "It was already stopped." };
        const job = await nas.runJob("app.stop", [name], { timeout: 5 * 60 * 1000 });
        const after = await waitApp(name, ["STOPPED"]);
        return { app: name, done: after.reached, state_before: before.state, state_now: after.app ? after.app.state : "missing", job: job.id };
      },
    },
    {
      name: "nas_app_start",
      description: "CHANGE (needs Allow changes): start a stopped app and wait until it's RUNNING. State the exact change and wait for a yes.",
      inputSchema: { type: "object", properties: { app_name: { type: "string" } }, required: ["app_name"], additionalProperties: false },
      annotations: { title: "Start an app", ...CHANGE },
      run: async ({ app_name } = {}) => {
        changesOff();
        const name = str(app_name, "app_name", { max: 60 });
        const before = await mustApp(name);
        if (before.state === "RUNNING") return { app: name, done: true, state_now: "RUNNING", note: "It was already running." };
        const job = await nas.runJob("app.start", [name], { timeout: 5 * 60 * 1000 });
        const after = await waitApp(name, ["RUNNING"]);
        return { app: name, done: after.reached, state_before: before.state, state_now: after.app ? after.app.state : "missing", job: job.id, ...(after.reached ? {} : { problem: "It didn't reach RUNNING. Check nas_app_logs." }) };
      },
    },
    {
      name: "nas_app_update_image",
      description:
        "CHANGE (needs Allow changes): pull the newest version of an app's images (for example :latest) and redeploy it, then wait until it's RUNNING. Shows which images TrueNAS thinks are out of date first. The app is down briefly: avoid clinic hours, state the exact change and wait for a yes.",
      inputSchema: {
        type: "object",
        properties: { app_name: { type: "string" }, even_if_current: { type: "boolean", description: "Pull even if TrueNAS reports no newer image (its check can lag)." } },
        required: ["app_name"],
        additionalProperties: false,
      },
      annotations: { title: "Update an app's image", ...CHANGE_REPLACES },
      run: async ({ app_name, even_if_current = false } = {}) => {
        changesOff();
        const name = str(app_name, "app_name", { max: 60 });
        const before = await mustApp(name);
        let outdated = null;
        try {
          outdated = await nas.call("app.outdated_docker_images", [name]);
        } catch {
          outdated = null;
        }
        if (Array.isArray(outdated) && !outdated.length && !before.image_updates_available && !even_if_current) {
          return { app: name, done: false, note: "TrueNAS reports no newer image. Nothing was changed. Ask again with even_if_current to pull anyway.", images: (before.active_workloads || {}).images || [] };
        }
        const job = await nas.runJob("app.pull_images", [name, { redeploy: true }], { timeout: 15 * 60 * 1000, interval: 2000 });
        const after = await waitApp(name, ["RUNNING"]);
        return {
          app: name,
          done: after.reached,
          out_of_date_before: outdated,
          state_now: after.app ? after.app.state : "missing",
          image_updates_still_available: after.app ? !!after.app.image_updates_available : null,
          job: job.id,
          ...(after.reached ? {} : { problem: "It didn't reach RUNNING after the update. Check nas_app_logs." }),
        };
      },
    },
    {
      name: "nas_app_install_yaml",
      description:
        "CHANGE (needs Allow changes): install a new custom app from Docker Compose YAML (like Apps → Discover Apps → ⋮ → Install via YAML), then wait for it to be RUNNING. Before calling, show the user the complete YAML and get a clear yes; set approved_by_user only then. Never put keys or passwords in the YAML; they belong in a file in the app's dataset that the user makes themselves.",
      inputSchema: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "Lowercase letters, digits and dashes, e.g. tdc-dashboard." },
          yaml: { type: "string", description: "The complete compose YAML the user approved." },
          approved_by_user: { type: "boolean", description: "true only after the user saw this exact YAML and said yes." },
        },
        required: ["app_name", "yaml", "approved_by_user"],
        additionalProperties: false,
      },
      annotations: { title: "Install an app from YAML", ...CHANGE },
      run: async ({ app_name, yaml, approved_by_user } = {}) => {
        changesOff();
        const name = str(app_name, "app_name", { max: 40 });
        need(APP_NAME.test(name), "app_name must be lowercase letters, digits and dashes, starting with a letter (up to 40).");
        need(approved_by_user === true, "Show the user the complete YAML first and wait for a yes; then call again with approved_by_user: true.");
        need(typeof yaml === "string" && yaml.trim(), "yaml is required.");
        need(yaml.length <= 100000, "The YAML is too long.");
        need(/^\s*services\s*:/m.test(yaml), "The YAML needs a top-level services: section.");
        need(redactText(yaml) === yaml, "The YAML seems to contain a key, token or password. Take it out (put it in a file in the app's dataset instead) and try again.");
        if (await getApp(name)) throw new NasError(`An app named "${name}" already exists. Nothing was changed.`, { code: "EEXIST" });
        const job = await nas.runJob("app.create", [{ custom_app: true, app_name: name, custom_compose_config_string: yaml }], { timeout: 15 * 60 * 1000, interval: 2000 });
        const after = await waitApp(name, ["RUNNING"]);
        return {
          app: name,
          done: after.reached,
          state_now: after.app ? after.app.state : "missing",
          yaml_sha256: crypto.createHash("sha256").update(yaml).digest("hex"),
          job: job.id,
          ...(after.app ? { app_details: summarizeApp(after.app) } : {}),
          ...(after.reached ? {} : { problem: "It was installed but isn't RUNNING. Check nas_app_logs." }),
        };
      },
    },
    {
      name: "nas_dataset_create",
      description:
        "CHANGE (needs Allow changes): make a new dataset inside an existing one with TrueNAS's Apps preset (for an app's settings and data), e.g. parent TDCPOOL/APPS, name tdc-dashboard. Refuses if it already exists. State the exact dataset and wait for a yes.",
      inputSchema: {
        type: "object",
        properties: { parent: { type: "string", description: "Existing dataset, e.g. TDCPOOL/APPS." }, name: { type: "string", description: "New dataset's name (one level), e.g. tdc-dashboard." } },
        required: ["parent", "name"],
        additionalProperties: false,
      },
      annotations: { title: "Create an Apps dataset", ...CHANGE },
      run: async ({ parent, name } = {}) => {
        changesOff();
        const p = str(parent, "parent").replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        const n = str(name, "name", { max: 80 });
        need(DATASET_PATH.test(p), "parent must be a dataset name like TDCPOOL/APPS.");
        need(DATASET_CHILD.test(n), "name must be one level: letters, digits, dash, underscore, dot or colon.");
        const id = `${p}/${n}`;
        if (!(await datasetExists(p))) throw new NasError(`There's no dataset ${p}.`, { code: "ENOENT" });
        if (await datasetExists(id)) throw new NasError(`${id} already exists. Nothing was changed.`, { code: "EEXIST" });
        await nas.call("pool.dataset.create", [{ name: id, type: "FILESYSTEM", share_type: "APPS" }]);
        const ok = await datasetExists(id);
        return { dataset: id, done: ok, preset: "Apps", path: `/mnt/${id}`, ...(ok ? {} : { problem: "TrueNAS answered, but the dataset isn't there." }) };
      },
    },
    {
      name: "nas_snapshot_create",
      description:
        "CHANGE (needs Allow changes): take a ZFS snapshot of a dataset now (for example before updating an app), named claude-<date and time> unless a name is given. Only this dataset unless recursive is true. State the exact snapshot and wait for a yes.",
      inputSchema: {
        type: "object",
        properties: {
          dataset: { type: "string", description: "e.g. TDCPOOL/APPS/opendental-gateway" },
          name: { type: "string", description: "Snapshot name after the @ (default claude-YYYY-MM-DD_HH-MM)." },
          recursive: { type: "boolean", description: "Also snapshot the datasets inside it." },
        },
        required: ["dataset"],
        additionalProperties: false,
      },
      annotations: { title: "Take a snapshot", ...CHANGE },
      run: async ({ dataset, name, recursive = false } = {}) => {
        changesOff();
        const ds = str(dataset, "dataset").replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(DATASET_PATH.test(ds), "dataset must be a dataset name like TDCPOOL/APPS/opendental-gateway.");
        const d = now();
        const pad = (x) => String(x).padStart(2, "0");
        const snap = str(name, "name", { required: false, max: 100 }) || `claude-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
        need(SNAP_NAME.test(snap), "name may use letters, digits, dash, underscore, dot and colon.");
        need(typeof recursive === "boolean", "recursive must be true or false.");
        if (!(await datasetExists(ds))) throw new NasError(`There's no dataset ${ds}.`, { code: "ENOENT" });
        const id = `${ds}@${snap}`;
        const exists = await nas.call("pool.snapshot.query", [[["id", "=", id]]]);
        if (Array.isArray(exists) && exists.length) throw new NasError(`Snapshot ${id} already exists. Nothing was changed.`, { code: "EEXIST" });
        await nas.call("pool.snapshot.create", [{ dataset: ds, name: snap, recursive }]);
        const check = await nas.call("pool.snapshot.query", [[["id", "=", id]]]);
        const ok = Array.isArray(check) && check.length > 0;
        return { snapshot: id, recursive, done: ok, ...(ok ? {} : { problem: "TrueNAS answered, but the snapshot isn't there." }) };
      },
    },
  ];

  // Hide secrets in every answer, whatever the tool.
  return tools.map((t) => ({ ...t, run: async (args) => redact(await t.run(args || {})) }));
}

module.exports = { buildTools, human, summarizeApp, normalizeFingerprint };
