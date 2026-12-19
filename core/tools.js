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
const { probeFingerprint, normalizeFingerprint, certWarnings, explainConnectError } = require("./wsclient");
const { redact, redactText } = require("./redact");
const { isGenericReadable, splitMethod, REPLICATION_SAFE_FIELDS, KEYCHAIN_SAFE_FIELDS } = require("./allowlist");
const { filterEvents, formatLine } = require("./logs");
const { inventoryTool } = require("./inventory");
const { cloudTools } = require("./cloud");

const SUITE_APP = "dental-office-suite";
const LOG_STATES = ["RUNNING", "CRASHED", "DEPLOYING"];
const SNAPSHOT_MAX_AGE_HOURS = 26;
const KEEP_UNITS = ["HOUR", "DAY", "WEEK", "MONTH", "YEAR"];
const WEEKDAYS = { monday: "1", tuesday: "2", wednesday: "3", thursday: "4", friday: "5", saturday: "6", sunday: "7" };
const scheduleKey = (c) => (c ? ["minute", "hour", "dom", "month", "dow"].map((k) => String(c[k] ?? "*").replace(/^0+(\d)/, "$1")).join(" ") : "");

/** "daily" + "01:00" -> TrueNAS cron fields. */
function snapshotSchedule(frequency, time, weekday) {
  const f = String(frequency || "daily").toLowerCase();
  need(["hourly", "daily", "weekly"].includes(f), "frequency must be hourly, daily or weekly.");
  const t = String(time || (f === "hourly" ? "00:00" : "01:00")).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  need(m && Number(m[1]) <= 23 && Number(m[2]) <= 59, "time must be HH:MM in 24-hour time, e.g. 01:00 or 13:30.");
  const hh = m[1].padStart(2, "0");
  const mm = m[2];
  const base = { minute: mm, hour: f === "hourly" ? "*" : hh, dom: "*", month: "*", dow: "*", begin: "00:00", end: "23:59" };
  if (f === "weekly") {
    const d = WEEKDAYS[String(weekday || "sunday").toLowerCase()];
    need(d, "weekday must be a day name, e.g. sunday.");
    base.dow = d;
  }
  return base;
}

function describeSchedule(c) {
  if (!c) return null;
  const at = `${String(c.hour).padStart(2, "0")}:${String(c.minute).padStart(2, "0")}`;
  const day = Object.keys(WEEKDAYS).find((k) => WEEKDAYS[k] === String(c.dow));
  if (c.hour === "*" && c.dom === "*" && c.dow === "*") return `every hour at :${String(c.minute).padStart(2, "0")}`;
  if (c.dom === "*" && c.month === "*" && c.dow === "*") return `every day at ${at}`;
  if (day && c.dom === "*") return `every ${day[0].toUpperCase() + day.slice(1)} at ${at}`;
  return `${c.minute} ${c.hour} ${c.dom} ${c.month} ${c.dow} (minute hour day month weekday)`;
}

const RETENTION = ["SOURCE", "CUSTOM", "NONE"];
const REPLICATION_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:()-]{0,119}$/;

function replicationState(r, nowMs) {
  const st = (r && r.state) || {};
  const at = st.datetime ? Date.parse(toIso(st.datetime)) : NaN;
  return {
    last_state: st.state || null,
    last_run: Number.isFinite(at) ? new Date(at).toISOString() : null,
    last_run_age_hours: Number.isFinite(at) ? Math.round(((nowMs - at) / 3600000) * 10) / 10 : null,
    ...(st.last_snapshot ? { last_snapshot_sent: st.last_snapshot } : {}),
    ...(st.error ? { last_error: st.error } : {}),
    ...(r && r.job && r.job.state ? { running_job: { id: r.job.id, state: r.job.state, progress: r.job.progress ? r.job.progress.description || r.job.progress.percent : null } } : {}),
  };
}

function summarizeReplication(r, nowMs, sshName) {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    direction: r.direction,
    transport: r.transport,
    ...(sshName ? { ssh_connection: sshName } : {}),
    from: r.source_datasets,
    to: r.target_dataset,
    recursive: r.recursive,
    automatic: r.auto,
    runs: r.auto ? (Array.isArray(r.periodic_snapshot_tasks) && r.periodic_snapshot_tasks.length ? `right after snapshot task ${r.periodic_snapshot_tasks.map((t) => (typeof t === "object" ? t.id : t)).join(", ")}${r.restrict_schedule ? `, only ${describeSchedule(r.restrict_schedule)}` : ""}` : r.schedule ? describeSchedule(r.schedule) : "automatically") : "only when run by hand",
    keeps: r.retention_policy === "SOURCE" ? "the same snapshots as the source" : r.retention_policy === "NONE" ? "every snapshot (never deletes)" : r.retention_policy === "CUSTOM" ? `${r.lifetime_value} ${String(r.lifetime_unit || "").toLowerCase()}(s)` : r.retention_policy || null,
    ...(r.properties !== undefined ? { send_properties: r.properties } : {}),
    ...(r.encryption !== undefined ? { new_encryption_on_target: r.encryption } : {}),
    ...replicationState(r, nowMs),
  };
}

function summarizeTask(t) {
  return {
    id: t.id,
    dataset: t.dataset,
    recursive: t.recursive,
    enabled: t.enabled,
    schedule: describeSchedule(t.schedule),
    keep_for: t.lifetime_value ? `${t.lifetime_value} ${String(t.lifetime_unit || "").toLowerCase()}${t.lifetime_value === 1 ? "" : "s"}` : null,
    naming_schema: t.naming_schema,
    ...(Array.isArray(t.exclude) && t.exclude.length ? { exclude: t.exclude } : {}),
    last_state: t.state && typeof t.state === "object" ? t.state.state || null : t.state || null,
  };
}
// TrueNAS fills in encrypted, encryption_root, key_loaded/locked and mountpoint only when these ZFS
// properties are asked for (plugins/pool_/dataset.py). Leaving them out made 0.3.0 and earlier show
// encrypted: false for an encrypted dataset (issue #7).
const DATASET_PROPERTIES = ["used", "available", "usedbysnapshots", "quota", "refquota", "compressratio", "mountpoint", "encryption", "encryptionroot", "keystatus", "keyformat"];
const propText = (v) => (v && typeof v === "object" ? (v.value !== undefined ? v.value : v.rawvalue) : v);

/** "ghcr.io/mullet156/tdc-dashboard:latest" -> { image: "ghcr.io/mullet156/tdc-dashboard", tag: "latest" } */
function splitImage(ref) {
  const r = String(ref || "");
  const at = r.indexOf("@");
  if (at >= 0) return { image: r.slice(0, at), tag: r.slice(at + 1) };
  const slash = r.lastIndexOf("/");
  const colon = r.lastIndexOf(":");
  return colon > slash ? { image: r.slice(0, colon), tag: r.slice(colon + 1) } : { image: r, tag: "latest" };
}

/** TrueNAS folds Docker's health into the state (plugins/apps/ix_apps/query.py). */
function healthOf(state) {
  if (state === "running") return "healthy (or no health check)";
  if (state === "starting") return "not healthy yet (starting, or failing its health check)";
  return null;
}

// One-shot containers (they run at start and exit), e.g. tdc-setup.
const ONE_SHOT = /(^|[-_])(setup|init|migrate|migrations?)($|[-_])/i;

function containerVerdict(c, problemCount, window) {
  const st = String(c.state || "").toLowerCase();
  if (st === "crashed") return "crashed";
  if (st === "exited") return ONE_SHOT.test(c.service_name || "") ? "OK (ran once at start and finished)" : "restarting (exited; Docker restarts it, or it was stopped)";
  if (st === "created" || st === "starting") return problemCount ? `restarting (${st}, with errors in ${window})` : `OK (${st === "created" ? "just created" : "starting up"})`;
  if (problemCount) return `errors in ${window}`;
  return "OK";
}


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

const toIso = (d) => (d && d.$date ? new Date(d.$date).toISOString() : typeof d === "string" || typeof d === "number" ? new Date(d).toISOString() : null);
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

function buildTools(nas, { allowChanges = false, allowRiskyChanges = false, cloudSecrets = {}, now = () => new Date(), appWait = { interval: 2000, timeout: 120000 }, restoreWait } = {}) {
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

  /** The dataset that holds an app's data: …/<app name> (as INSTALL.md makes it), else a /mnt bind folder. */
  async function findAppDataset(appName) {
    const rows = (await nas.call("pool.dataset.query", [[["type", "in", ["FILESYSTEM", "VOLUME"]]], { extra: { flat: true, retrieve_children: false, retrieve_user_props: false, properties: ["used"] } }])) || [];
    const ids = rows.map((d) => d.id);
    const named = ids.filter((id) => id.split("/").pop() === appName).sort((a, b) => a.length - b.length);
    if (named.length) return { dataset: named[0], found_by: `dataset named ${appName}` };
    const a = await getApp(appName);
    const sources = a ? ((a.active_workloads || {}).volumes || []).map((v) => String(v.source || "")).filter((x) => x.startsWith("/mnt/")) : [];
    for (const src of sources) {
      const path = src.slice(5);
      const best = ids.filter((id) => path === id || path.startsWith(id + "/")).sort((x, y) => y.length - x.length)[0];
      if (best) return { dataset: best, found_by: `folder used by ${appName}` };
    }
    throw new NasError(`Couldn't find the dataset holding ${appName}. Give the dataset, e.g. TDCPOOL/${appName}.`, { code: "ENOENT" });
  }

  /** Raw log events of one container (oldest first). */
  function readLog(appName, c, tail, { idleMs = 1500, maxMs = 12000 } = {}) {
    return nas.collectEvents(`app.container_log_follow:${JSON.stringify({ app_name: appName, container_id: c.id, tail_lines: tail })}`, { idleMs, maxMs, max: tail });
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
            return { connected: false, settings, problem: explainConnectError(e, nas.host, nas.port) };
          }
          const warnings = certWarnings(cert, { now: now().getTime(), expectedName: nas.host });
          return {
            connected: false,
            settings,
            problem: "No certificate fingerprint in the settings yet, so the API key was NOT sent.",
            nas_certificate: cert,
            ...(warnings.length
              ? {
                  warnings,
                  next_step:
                    "Do NOT paste this fingerprint into the settings: it probably isn't the NAS. Check the address: the NAS's own address on its network, or for a NAS at another place its address on a private network such as Tailscale or WireGuard. Never open TrueNAS's web/API port to the internet (a port forward on the router) to reach it. Only if you're sure this is the NAS (for example you installed your own certificate on it) compare it in Chrome and paste it.",
                }
              : {
                  next_step:
                    "Check this fingerprint is really the NAS's: on this PC open https://" +
                    nas.host +
                    " in Chrome, click the icon left of the address → Certificate details → SHA-256 fingerprint, and compare. If they match, copy it into Claude → Settings → Extensions → TrueNAS → Configure → Certificate fingerprint.",
                }),
          };
        }
        let s;
        try {
          s = await nas.ensure();
        } catch (e) {
          if (e.code === "PIN_MISMATCH") {
            const warnings = certWarnings(e.seen_cert, { now: now().getTime(), expectedName: nas.host });
            return {
              connected: false,
              settings,
              problem: e.message,
              nas_presented_fingerprint: e.seen_fingerprint || null,
              ...(e.seen_cert ? { nas_presented_certificate: e.seen_cert } : {}),
              ...(warnings.length ? { warnings, next_step: "Don't replace the fingerprint in the settings with this one: the certificate that answered doesn't look like the NAS's." } : {}),
            };
          }
          return { connected: false, settings, problem: e.message };
        }
        const [info, me] = await Promise.all([nas.call("system.info"), nas.call("auth.me").catch(() => null)]);
        let priv = (me && me.privilege) || {};
        // For API-key sign-ins TrueNAS may leave the roles out of auth.me: work them out from the
        // privileges of the groups this user is in (gids from auth.me).
        if (me && !Array.isArray(priv.roles)) {
          const gids = new Set([me.pw_gid, ...(Array.isArray(me.grouplist) ? me.grouplist : [])].filter((g) => g !== undefined && g !== null));
          try {
            const privs = (await nas.call("privilege.query", [[], { select: ["name", "local_groups", "roles"] }])) || [];
            const mine = privs.filter((pv) => (pv.local_groups || []).some((g) => gids.has(g.gid)));
            if (mine.length) priv = { name: mine.map((pv) => pv.name).join(", "), roles: [...new Set(mine.flatMap((pv) => pv.roles || []))] };
          } catch {
            /* the role may not allow privilege.query; leave it unknown */
          }
        }
        return {
          connected: true,
          settings,
          truenas: { version: info.version, hostname: info.hostname, uptime: info.uptime, timezone: info.timezone },
          signed_in_as: me ? me.pw_name || me.username || null : null,
          roles: Array.isArray(priv.roles) ? priv.roles : null,
          privilege: priv.name || null,
          sign_in_method: s.auth_method,
          api: s.api,
          ...(s.legacy
            ? { read_only: "This is an older TrueNAS (SCALE 24.10 or earlier) using its older API: the connector only reads it, whatever \"Allow changes\" says. nas_inventory lists everything needed to rebuild it." }
            : s.auth_method === "auth.login_with_api_key"
            ? { note: "Signed in the older way (auth.login_with_api_key), which TrueNAS is phasing out. Fill in the TrueNAS user name in the settings to use auth.login_ex." }
            : {}),
          certificate: { fingerprint: s.fingerprint, ...(s.cert ? { valid_to: s.cert.valid_to } : {}) },
          ...(s.cert && Date.parse(s.cert.valid_to) < now().getTime()
            ? { certificate_warning: `The NAS's certificate expired on ${new Date(Date.parse(s.cert.valid_to)).toISOString().slice(0, 10)}. The connection is still pinned and safe, but renew it in TrueNAS (Credentials → Certificates) and then paste the new fingerprint.` }
            : {}),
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
      description: "Space used by datasets under a path, e.g. TDCPOOL/APPS. Shows used, available, used by snapshots, quota and encryption (encrypted, which dataset holds the key: encryption_root, and whether it's locked) for each dataset. Never shows what's inside them.",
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
        // A filter is needed: without one, retrieve_children false only returns the pool roots (TrueNAS 25.10).
        const filters = root ? [["id", "^", root]] : [["type", "in", ["FILESYSTEM", "VOLUME"]]];
        const rows = (await nas.call("pool.dataset.query", [filters, { extra: { flat: true, retrieve_children: false, retrieve_user_props: false, properties: DATASET_PROPERTIES } }])) || [];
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
            encrypted: typeof d.encrypted === "boolean" ? d.encrypted : null,
            encryption_root: d.encrypted ? propText(d.encryption_root) || null : null,
            locked: typeof d.locked === "boolean" ? d.locked : null,
            mountpoint: propText(d.mountpoint) || null,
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
      name: "nas_backup_check",
      description:
        "Backups at a glance for one dataset (default: the one holding dental-office-suite): its periodic snapshot tasks (schedule, how long snapshots are kept, last result), the newest snapshot and its age, and each replication (copy to another TrueNAS) task with its last run, result and how old that run is. Warns when there's no snapshot task, the newest snapshot is more than 26 hours old, or a replication failed, is off, never ran, or last copied more than 26 hours ago.",
      inputSchema: {
        type: "object",
        properties: {
          dataset: { type: "string", description: "e.g. TDCPOOL/dental-office-suite. Default: found from the app." },
          app_name: { type: "string", description: "App whose dataset to check when no dataset is given (default dental-office-suite)." },
        },
        additionalProperties: false,
      },
      annotations: { title: "Backup check", ...READ },
      run: async ({ dataset, app_name } = {}) => {
        let ds = str(dataset, "dataset", { required: false }).replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        const appName = str(app_name, "app_name", { required: false, max: 60 }) || SUITE_APP;
        need(!ds || DATASET_PATH.test(ds), "dataset must be a dataset name like TDCPOOL/dental-office-suite.");
        let found_by = "given";
        if (!ds) {
          ({ dataset: ds, found_by } = await findAppDataset(appName));
        } else if (!(await datasetExists(ds))) {
          throw new NasError(`There's no dataset ${ds}.`, { code: "ENOENT" });
        }
        const warnings = [];

        const tasks = ((await nas.call("pool.snapshottask.query")) || []).filter((t) => t.dataset === ds || (t.recursive && ds.startsWith(t.dataset + "/")));
        const enabledTasks = tasks.filter((t) => t.enabled);
        if (!enabledTasks.length) warnings.push(tasks.length ? "The snapshot task for this dataset is turned off." : "No periodic snapshot task covers this dataset, so no automatic snapshots are taken.");
        for (const t of enabledTasks) {
          const st = t.state && t.state.state;
          if (st === "ERROR") warnings.push(`Snapshot task ${t.id} last failed: ${(t.state && t.state.error) || "no reason given"}.`);
        }

        let snaps;
        try {
          snaps = await nas.call("pool.snapshot.query", [[["dataset", "=", ds]], { extra: { properties: ["creation", "used"] } }]);
        } catch (e) {
          if (e.code !== "EINVAL") throw e;
          snaps = await nas.call("pool.snapshot.query", [[["dataset", "=", ds]]]);
        }
        snaps = (snaps || []).filter((x) => x.dataset === ds);
        const createdMs = (x) => {
          const c = x.properties && x.properties.creation;
          const raw = c ? Number(c.parsed && typeof c.parsed === "number" ? c.parsed : c.rawvalue) : NaN;
          return Number.isFinite(raw) ? raw * 1000 : null;
        };
        snaps.sort((a, b) => (Number(b.createtxg) || 0) - (Number(a.createtxg) || 0));
        const newest = snaps[0] || null;
        let newestInfo = null;
        if (!newest) warnings.push("This dataset has no snapshots at all.");
        else {
          const ms = createdMs(newest);
          const ageH = ms === null ? null : Math.round(((now().getTime() - ms) / 3600000) * 10) / 10;
          newestInfo = { snapshot: newest.name, created: ms === null ? null : new Date(ms).toISOString(), age_hours: ageH };
          if (ageH !== null && ageH > SNAPSHOT_MAX_AGE_HOURS) warnings.push(`The newest snapshot is ${ageH} hours old (more than ${SNAPSHOT_MAX_AGE_HOURS}).`);
        }

        let replication = [];
        try {
          const reps = (await nas.call("replication.query", [[], { select: REPLICATION_SAFE_FIELDS }])) || [];
          replication = reps
            .filter((r) => (r.source_datasets || []).some((src) => src === ds || ((r.recursive || false) && ds.startsWith(src + "/"))))
            .map((r) => summarizeReplication(r, now().getTime()));
          for (const r of replication) {
            if (!r.enabled) warnings.push(`Replication "${r.name}" is turned off.`);
            else if (r.last_state === "ERROR") warnings.push(`Replication "${r.name}" last failed${r.last_error ? `: ${r.last_error}` : ""}.`);
            else if (!r.last_run) warnings.push(`Replication "${r.name}" hasn't run yet.`);
            else if (r.last_run_age_hours > SNAPSHOT_MAX_AGE_HOURS) warnings.push(`Replication "${r.name}" last copied ${r.last_run_age_hours} hours ago (more than ${SNAPSHOT_MAX_AGE_HOURS}).`);
          }
        } catch (e) {
          replication = null;
          warnings.push(`Couldn't read replication tasks (${e.message}).`);
        }

        return {
          dataset: ds,
          found_by,
          verdict: warnings.length ? "needs a look" : "OK",
          warnings,
          snapshot_tasks: tasks.map((t) => ({
            id: t.id,
            dataset: t.dataset,
            recursive: t.recursive,
            enabled: t.enabled,
            schedule: t.schedule ? `${t.schedule.minute} ${t.schedule.hour} ${t.schedule.dom} ${t.schedule.month} ${t.schedule.dow} (minute hour day month weekday)` : null,
            keep_for: t.lifetime_value ? `${t.lifetime_value} ${String(t.lifetime_unit || "").toLowerCase()}` : null,
            last_state: t.state ? t.state.state || null : null,
            last_run: t.state && t.state.datetime ? toIso(t.state.datetime) : null,
          })),
          snapshots: snaps.length,
          newest_snapshot: newestInfo,
          replication,
          ...(replication && !replication.length ? { note: "No replication task copies this dataset anywhere else (snapshots alone don't protect against losing the NAS)." } : {}),
        };
      },
    },
    {
      name: "nas_app_logs",
      description:
        "The last lines of one container's log (default 100, up to 500), newest last, each cut at 500 characters, with keys, tokens, passwords, query strings, patient/appointment numbers, emails and phone numbers hidden. For an app with several containers (like dental-office-suite), give the service (e.g. tdc-dashboard); without one, this lists the services so you can ask the user which. Optional grep (case-insensitive text to keep, e.g. error or timeout) and since_minutes (only lines from the last N minutes).",
      inputSchema: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "App name, e.g. dental-office-suite." },
          service: { type: "string", description: "Container service name (from nas_apps or nas_suite_check), e.g. tdc-dashboard. Needed when the app has more than one." },
          lines: { type: "integer", minimum: 1, maximum: 500, description: "How many lines from the end (default 100)." },
          grep: { type: "string", description: "Keep only lines containing this text (any case), e.g. error, timeout, 502." },
          since_minutes: { type: "integer", minimum: 1, maximum: 10080, description: "Only lines from the last N minutes (by the log's own timestamps)." },
        },
        required: ["app_name"],
        additionalProperties: false,
      },
      annotations: { title: "App logs", ...READ },
      run: async ({ app_name, service, lines, grep, since_minutes } = {}) => {
        const name = str(app_name, "app_name", { max: 60 });
        const n = int(lines, "lines", { min: 1, max: 500, def: 100 });
        const svc = str(service, "service", { required: false, max: 100 });
        const needle = str(grep, "grep", { required: false, max: 100 });
        const since = int(since_minutes, "since_minutes", { min: 1, max: 10080, def: null });
        const a = await mustApp(name);
        if (!LOG_STATES.includes(a.state)) throw new NasError(`${name} is ${a.state}; TrueNAS only gives logs for a running, deploying or crashed app.`, { code: "STATE" });
        const containers = (a.active_workloads && a.active_workloads.container_details) || [];
        need(containers.length, `${name} has no containers right now.`);
        if (!svc && containers.length > 1) {
          return {
            app: name,
            needs_service: true,
            question: `${name} has ${containers.length} parts. Which one's log do you want?`,
            services: containers.map((x) => ({ service: x.service_name, state: x.state })),
          };
        }
        const c = svc ? containers.find((x) => x.service_name === svc) : containers[0];
        need(c, `${name} has no service "${svc}". Services: ${containers.map((x) => x.service_name).join(", ")}.`);
        // With a filter, read further back so there's enough left after filtering.
        const tail = needle || since ? Math.min(5000, Math.max(n * 20, 2000)) : n;
        const events = await readLog(name, c, tail);
        const kept = filterEvents(events, { grep: needle, sinceMs: since ? now().getTime() - since * 60000 : null }).slice(-n);
        return {
          app: name,
          service: c.service_name,
          ...(needle ? { grep: needle } : {}),
          ...(since ? { since_minutes: since } : {}),
          lines: kept.length,
          log: kept.map(formatLine),
          note: "Keys, tokens, passwords, query strings, patient and appointment numbers, emails and phone numbers are shown as [hidden]. Lines are cut at 500 characters.",
        };
      },
    },
    {
      name: "nas_suite_check",
      description:
        "One-call health check of the Dental Office Suite (or another multi-container app): for every part (tdc-dashboard, tdc-gateway, tdc-daysheet, …) its state, image and tag, whether TrueNAS reports it healthy, the last lines that look like problems (error, warn, failed, timeout, refused, crash, stack trace, HTTP 5xx) newest first, and a one-line verdict: OK, restarting, crashed or errors in the last hour. Start here when something in the suite isn't working.",
      inputSchema: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "Default dental-office-suite." },
          minutes: { type: "integer", minimum: 5, maximum: 1440, description: "How far back to look for problem lines (default 60)." },
          problem_lines: { type: "integer", minimum: 1, maximum: 50, description: "Most problem lines per part (default 20)." },
        },
        additionalProperties: false,
      },
      annotations: { title: "Dental Office Suite check", ...READ },
      run: async ({ app_name, minutes, problem_lines } = {}) => {
        const name = str(app_name, "app_name", { required: false, max: 60 }) || SUITE_APP;
        const mins = int(minutes, "minutes", { min: 5, max: 1440, def: 60 });
        const maxLines = int(problem_lines, "problem_lines", { min: 1, max: 50, def: 20 });
        const a = await mustApp(name);
        const containers = (a.active_workloads && a.active_workloads.container_details) || [];
        const sinceMs = now().getTime() - mins * 60000;
        const window = mins === 60 ? "the last hour" : `the last ${mins} minutes`;
        const logsOk = LOG_STATES.includes(a.state);
        const parts = [];
        for (const c of [...containers].sort((x, y) => String(x.service_name).localeCompare(String(y.service_name)))) {
          let problems = [];
          let logNote = null;
          if (!logsOk) logNote = `no logs: the app is ${a.state}`;
          else {
            try {
              problems = filterEvents(await readLog(name, c, 1000, { idleMs: 800, maxMs: 8000 }), { sinceMs, problemsOnly: true }).reverse();
            } catch (e) {
              logNote = `couldn't read its log: ${e.message}`;
            }
          }
          const { image, tag } = splitImage(c.image);
          const verdict = containerVerdict(c, problems.length, window);
          parts.push({
            service: c.service_name,
            verdict,
            state: c.state,
            health: healthOf(c.state),
            image,
            tag,
            up_for: null,
            restart_count: null,
            problems_in_window: problems.length,
            problem_lines: problems.slice(0, maxLines).map(formatLine),
            ...(logNote ? { log_note: logNote } : {}),
          });
        }
        const bad = parts.filter((p) => !p.verdict.startsWith("OK"));
        return {
          app: name,
          app_state: a.state,
          summary: !parts.length ? `${name} has no containers (it's ${a.state}).` : bad.length ? `${bad.length} of ${parts.length} parts need a look: ${bad.map((p) => `${p.service} (${p.verdict})`).join(", ")}.` : `All ${parts.length} parts look OK.`,
          image_updates_available: !!a.image_updates_available,
          looked_back: window,
          parts,
          note: "TrueNAS 25.10 doesn't report how long each container has been up or how often it restarted (up_for and restart_count stay empty). 'starting' means running but not yet reported healthy. Problem lines have keys, query strings, patient numbers, emails and phone numbers hidden.",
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

    inventoryTool(nas, READ),

    // ------------------------------------------------------------------ changes
    {
      name: "nas_app_restart",
      description:
        "CHANGE (needs Allow changes): restart a whole app (TrueNAS redeploy: ALL its containers are recreated with the same settings), then wait until it's RUNNING again. TrueNAS 25.10 can't restart just one container: for dental-office-suite this restarts every part (Dashboard, gateway, Daysheet, Finder, Voice, Numbers, Insurance…), so everyone loses the suite for a few seconds to a minute. Tell the user that, avoid clinic hours, state the exact change and wait for a yes.",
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
      description: "CHANGE (needs Allow changes): stop a whole app (every container; for dental-office-suite, every part of the suite) and wait until it's STOPPED. Whatever the app does stops until it's started again: state the exact change and wait for a yes.",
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
        "CHANGE (needs Allow changes): pull the newest version of an app's images (for example :latest) and redeploy it (all its containers restart), then wait until it's RUNNING. Shows which images TrueNAS thinks are out of date first. The app is down briefly: avoid clinic hours, state the exact change and wait for a yes.",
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
    {
      name: "nas_snapshot_task_create",
      description:
        "CHANGE (needs Allow changes): set up a periodic snapshot task (Data Protection → Periodic Snapshot Tasks), e.g. TDCPOOL/APPS, recursive, daily at 01:00, keep 2 weeks. Refuses if the dataset already has a task with the same schedule. State the exact task (dataset, children or not, when, how long kept) and wait for a yes. Needs the SNAPSHOT_TASK_WRITE role.",
      inputSchema: {
        type: "object",
        properties: {
          dataset: { type: "string", description: "e.g. TDCPOOL/APPS" },
          recursive: { type: "boolean", description: "Also snapshot the datasets inside it (default false)." },
          frequency: { type: "string", enum: ["hourly", "daily", "weekly"], description: "Default daily." },
          time: { type: "string", description: "HH:MM, 24-hour (default 01:00; for hourly only the minutes count)." },
          weekday: { type: "string", enum: Object.keys(WEEKDAYS), description: "For weekly (default sunday)." },
          keep_value: { type: "integer", minimum: 1, maximum: 1000, description: "How long to keep each snapshot (number; default 2)." },
          keep_unit: { type: "string", enum: KEEP_UNITS, description: "HOUR, DAY, WEEK, MONTH or YEAR (default WEEK)." },
          naming_schema: { type: "string", description: "Default auto-%Y-%m-%d_%H-%M." },
          exclude: { type: "array", items: { type: "string" }, description: "Child datasets to leave out (recursive only)." },
        },
        required: ["dataset"],
        additionalProperties: false,
      },
      annotations: { title: "Create a periodic snapshot task", ...CHANGE },
      run: async ({ dataset, recursive = false, frequency, time, weekday, keep_value, keep_unit, naming_schema, exclude } = {}) => {
        changesOff();
        const ds = str(dataset, "dataset").replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(DATASET_PATH.test(ds), "dataset must be a dataset name like TDCPOOL/APPS.");
        need(typeof recursive === "boolean", "recursive must be true or false.");
        const schedule = snapshotSchedule(frequency, time, weekday);
        const lifetime_value = int(keep_value, "keep_value", { min: 1, max: 1000, def: 2 });
        const lifetime_unit = String(keep_unit || "WEEK").toUpperCase();
        need(KEEP_UNITS.includes(lifetime_unit), `keep_unit must be one of ${KEEP_UNITS.join(", ")}.`);
        const schema = str(naming_schema, "naming_schema", { required: false, max: 200 }) || "auto-%Y-%m-%d_%H-%M";
        need(["%Y", "%m", "%d", "%H", "%M"].every((x) => schema.includes(x)), "naming_schema must contain %Y, %m, %d, %H and %M.");
        need(exclude === undefined || (Array.isArray(exclude) && exclude.every((x) => typeof x === "string" && DATASET_PATH.test(x))), "exclude must be a list of dataset names.");
        need(!exclude || !exclude.length || recursive, "exclude only makes sense with recursive: true.");
        if (!(await datasetExists(ds))) throw new NasError(`There's no dataset ${ds}.`, { code: "ENOENT" });
        const existing = ((await nas.call("pool.snapshottask.query")) || []).filter((t) => t.dataset === ds);
        const same = existing.find((t) => scheduleKey(t.schedule) === scheduleKey(schedule));
        if (same) throw new NasError(`${ds} already has a snapshot task with this schedule (task ${same.id}: ${describeSchedule(same.schedule)}). Nothing was changed.`, { code: "EEXIST" });
        const data = { dataset: ds, recursive, lifetime_value, lifetime_unit, naming_schema: schema, schedule, enabled: true, allow_empty: true, ...(exclude && exclude.length ? { exclude } : {}) };
        const created = await nas.call("pool.snapshottask.create", [data]);
        const id = created && created.id;
        const check = id !== undefined ? await nas.call("pool.snapshottask.query", [[["id", "=", id]]]) : [];
        const task = Array.isArray(check) && check[0];
        return {
          done: !!task,
          task: task ? summarizeTask(task) : null,
          ...(existing.length ? { other_tasks_on_this_dataset: existing.map(summarizeTask) } : {}),
          ...(task ? {} : { problem: "TrueNAS answered, but the task isn't there." }),
        };
      },
    },
    {
      name: "nas_snapshot_task_update",
      description:
        "CHANGE (needs Allow changes): turn a periodic snapshot task on or off, or change how long its snapshots are kept. Snapshots already taken keep the removal date they had, so a shorter keep never deletes existing snapshots early. Find the task id with nas_backup_check. State the exact change and wait for a yes. There's no delete tool.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Task id (from nas_backup_check)." },
          enabled: { type: "boolean" },
          keep_value: { type: "integer", minimum: 1, maximum: 1000 },
          keep_unit: { type: "string", enum: KEEP_UNITS },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { title: "Change a periodic snapshot task", ...CHANGE },
      run: async ({ id, enabled, keep_value, keep_unit } = {}) => {
        changesOff();
        need(Number.isInteger(id) && id > 0, "id must be the task's number.");
        need(enabled !== undefined || keep_value !== undefined || keep_unit !== undefined, "Say what to change: enabled, keep_value or keep_unit.");
        need(enabled === undefined || typeof enabled === "boolean", "enabled must be true or false.");
        const rows = await nas.call("pool.snapshottask.query", [[["id", "=", id]]]);
        const before = Array.isArray(rows) && rows[0];
        if (!before) throw new NasError(`There's no snapshot task ${id}.`, { code: "ENOENT" });
        const data = {};
        if (enabled !== undefined) data.enabled = enabled;
        if (keep_value !== undefined) data.lifetime_value = int(keep_value, "keep_value", { min: 1, max: 1000 });
        if (keep_unit !== undefined) {
          data.lifetime_unit = String(keep_unit).toUpperCase();
          need(KEEP_UNITS.includes(data.lifetime_unit), `keep_unit must be one of ${KEEP_UNITS.join(", ")}.`);
        }
        // Keep the removal dates of snapshots already taken (TrueNAS: fixate_removal_date).
        if (data.lifetime_value !== undefined || data.lifetime_unit !== undefined) data.fixate_removal_date = true;
        await nas.call("pool.snapshottask.update", [id, data]);
        const after = ((await nas.call("pool.snapshottask.query", [[["id", "=", id]]])) || [])[0];
        return { done: !!after, before: summarizeTask(before), after: after ? summarizeTask(after) : null, ...(data.fixate_removal_date ? { note: "Snapshots already taken keep their old removal date; the new keep applies to new snapshots." } : {}) };
      },
    },
    {
      name: "nas_replication_task_create",
      description:
        "CHANGE (needs Allow changes): set up a replication task that copies snapshots from this TrueNAS to another one (Data Protection → Replication Tasks). Push only, over an SSH connection that the user already made in TrueNAS (picked by name; this tool never creates, changes or shows SSH keys or credentials). By default it runs right after the snapshot task that covers the source, keeps the same snapshots as the source, and keeps the source's encryption (sent as is, still locked with the source's key; no new keys). Refuses if a task already copies the same source to the same target. State the exact task (name, from, to, SSH connection, when, what's kept) and wait for a yes. Needs the REPLICATION_TASK_WRITE role.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "A name for the task, e.g. office to home: APPS." },
          source_datasets: { type: "array", items: { type: "string" }, minItems: 1, description: 'Datasets on this TrueNAS to copy, e.g. ["TDCPOOL/APPS"].' },
          recursive: { type: "boolean", description: "Also copy the datasets inside them (default false)." },
          target_dataset: { type: "string", description: "Where the copies go on the other TrueNAS, e.g. BACKUP/tdc." },
          ssh_connection: { type: "string", description: "Name of the SSH connection made in TrueNAS (Credentials → Backup Credentials → SSH Connections)." },
          periodic_snapshot_task: { type: "integer", description: "Snapshot task id to copy from (default: the one that covers the source; see nas_backup_check)." },
          only_at: {
            type: "object",
            description: "Optional: only run at this time, e.g. { frequency: daily, time: 02:00 }. Default: right after each snapshot.",
            properties: { frequency: { type: "string", enum: ["hourly", "daily", "weekly"] }, time: { type: "string" }, weekday: { type: "string", enum: Object.keys(WEEKDAYS) } },
            additionalProperties: false,
          },
          retention: { type: "string", enum: RETENTION, description: "SOURCE (default: keep the same snapshots as the source), CUSTOM (keep_value + keep_unit) or NONE (never delete on the target)." },
          keep_value: { type: "integer", minimum: 1, maximum: 1000, description: "For CUSTOM retention." },
          keep_unit: { type: "string", enum: KEEP_UNITS, description: "For CUSTOM retention." },
        },
        required: ["name", "source_datasets", "target_dataset", "ssh_connection"],
        additionalProperties: false,
      },
      annotations: { title: "Create a replication task", ...CHANGE },
      run: async ({ name, source_datasets, recursive = false, target_dataset, ssh_connection, periodic_snapshot_task, only_at, retention, keep_value, keep_unit } = {}) => {
        changesOff();
        const taskName = str(name, "name", { max: 120 });
        need(REPLICATION_NAME.test(taskName), "name may use letters, digits, spaces and - _ . : ( ).");
        need(Array.isArray(source_datasets) && source_datasets.length >= 1 && source_datasets.length <= 20, "source_datasets must be a list of 1 to 20 datasets.");
        const sources = [...new Set(source_datasets.map((x) => str(x, "source dataset").replace(/^\/?mnt\//, "").replace(/\/+$/, "")))];
        for (const x of sources) need(DATASET_PATH.test(x), `${x} isn't a dataset name like TDCPOOL/APPS.`);
        const target = str(target_dataset, "target_dataset").replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(DATASET_PATH.test(target), "target_dataset must be a dataset name on the other TrueNAS, like BACKUP/tdc.");
        need(typeof recursive === "boolean", "recursive must be true or false.");
        const sshName = str(ssh_connection, "ssh_connection", { max: 120 });
        const policy = String(retention || "SOURCE").toUpperCase();
        need(RETENTION.includes(policy), `retention must be one of ${RETENTION.join(", ")}.`);
        let lifetime = {};
        if (policy === "CUSTOM") {
          const v = int(keep_value, "keep_value", { min: 1, max: 1000, def: null });
          const u = String(keep_unit || "").toUpperCase();
          need(v && KEEP_UNITS.includes(u), "CUSTOM retention needs keep_value and keep_unit (e.g. 1 MONTH).");
          lifetime = { lifetime_value: v, lifetime_unit: u };
        } else need(keep_value === undefined && keep_unit === undefined, "keep_value and keep_unit are only for CUSTOM retention.");
        const restrict = only_at ? snapshotSchedule(only_at.frequency, only_at.time, only_at.weekday) : null;

        // The SSH connection: read-only, only its id and name.
        const conns = (await nas.call("keychaincredential.query", [[["type", "=", "SSH_CREDENTIALS"]], { select: KEYCHAIN_SAFE_FIELDS }])) || [];
        const conn = conns.find((c) => c.name === sshName) || conns.find((c) => String(c.name).toLowerCase() === sshName.toLowerCase());
        if (!conn) {
          throw new NasError(`There's no SSH connection named "${sshName}" on this TrueNAS. SSH connections: ${conns.map((c) => c.name).join(", ") || "none"}. Make one in TrueNAS (Credentials → Backup Credentials → SSH Connections); this tool won't.`, { code: "ENOENT" });
        }

        for (const x of sources) if (!(await datasetExists(x))) throw new NasError(`There's no dataset ${x}.`, { code: "ENOENT" });

        // The snapshot task(s) whose snapshots get copied.
        const tasks = (await nas.call("pool.snapshottask.query")) || [];
        let taskIds;
        if (periodic_snapshot_task !== undefined) {
          need(Number.isInteger(periodic_snapshot_task), "periodic_snapshot_task must be a task id.");
          const t = tasks.find((x) => x.id === periodic_snapshot_task);
          if (!t) throw new NasError(`There's no snapshot task ${periodic_snapshot_task}.`, { code: "ENOENT" });
          taskIds = [t.id];
        } else {
          taskIds = [];
          for (const x of sources) {
            const t = tasks.filter((k) => k.enabled && (k.dataset === x || (k.recursive && x.startsWith(k.dataset + "/")))).sort((a, b) => b.dataset.length - a.dataset.length)[0];
            if (!t) throw new NasError(`No snapshot task covers ${x}, so there'd be nothing to copy. Set one up first (nas_snapshot_task_create), or name one with periodic_snapshot_task.`, { code: "ENOENT" });
            if (!taskIds.includes(t.id)) taskIds.push(t.id);
          }
        }

        // Same source and same target already copied?
        const existing = (await nas.call("replication.query", [[], { select: REPLICATION_SAFE_FIELDS }])) || [];
        const key = (list) => [...list].sort().join("|");
        const dup = existing.find((r) => r.target_dataset === target && key(r.source_datasets || []) === key(sources));
        if (dup) throw new NasError(`Replication "${dup.name}" (task ${dup.id}) already copies ${sources.join(", ")} to ${target}. Nothing was changed.`, { code: "EEXIST" });

        const data = {
          name: taskName,
          direction: "PUSH",
          transport: "SSH",
          ssh_credentials: conn.id,
          source_datasets: sources,
          target_dataset: target,
          recursive,
          periodic_snapshot_tasks: taskIds,
          auto: true,
          ...(restrict ? { restrict_schedule: restrict } : {}),
          retention_policy: policy,
          ...lifetime,
          // Keep the source's encryption: send properties, no new encryption, no keys.
          properties: true,
          encryption: false,
          readonly: "SET",
          allow_from_scratch: false,
          enabled: true,
        };
        const created = await nas.call("replication.create", [data]);
        const id = created && created.id;
        const back = id !== undefined ? ((await nas.call("replication.query", [[["id", "=", id]], { select: REPLICATION_SAFE_FIELDS }])) || [])[0] : null;
        return {
          done: !!back,
          task: back ? summarizeReplication(back, now().getTime(), conn.name) : null,
          note: "Encrypted datasets are sent as they are: the copy stays encrypted with the source's key (TrueNAS keeps it locked on the other box until that key is loaded). Keep the key export somewhere safe, off both NAS boxes.",
          ...(back ? {} : { problem: "TrueNAS answered, but the task isn't there." }),
        };
      },
    },
    {
      name: "nas_replication_run",
      description:
        "CHANGE (needs Allow changes): run one replication task now (copy the latest snapshots to the other TrueNAS), wait for it, and return the result. The first run copies everything and can take a long time; it keeps running in TrueNAS if this stops waiting. Find the task with nas_backup_check. State which task and wait for a yes. Needs REPLICATION_TASK_WRITE.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Replication task id (or give name)." },
          name: { type: "string", description: "Replication task name (or give id)." },
          wait_minutes: { type: "integer", minimum: 1, maximum: 120, description: "How long to wait for it to finish (default 30)." },
        },
        additionalProperties: false,
      },
      annotations: { title: "Run a replication task now", ...CHANGE },
      run: async ({ id, name, wait_minutes } = {}) => {
        changesOff();
        need((id !== undefined) !== (name !== undefined && name !== ""), "Give the task's id or its name (one of them).");
        const waitMin = int(wait_minutes, "wait_minutes", { min: 1, max: 120, def: 30 });
        const all = (await nas.call("replication.query", [[], { select: REPLICATION_SAFE_FIELDS }])) || [];
        const task = id !== undefined ? all.find((r) => r.id === id) : all.find((r) => r.name === name) || all.find((r) => String(r.name).toLowerCase() === String(name).toLowerCase());
        if (!task) throw new NasError(`There's no replication task ${id !== undefined ? id : `"${name}"`}. Tasks: ${all.map((r) => `${r.id} ${r.name}`).join(", ") || "none"}.`, { code: "ENOENT" });
        if (!task.enabled) throw new NasError(`Replication "${task.name}" is turned off. Nothing was run.`, { code: "STATE" });
        if (task.state && task.state.state === "RUNNING") throw new NasError(`Replication "${task.name}" is already running.`, { code: "STATE" });
        let job;
        try {
          job = await nas.runJob("replication.run", [task.id], { timeout: waitMin * 60000, interval: 5000, allowFail: true });
        } catch (e) {
          if (e.code !== "JOB_TIMEOUT") throw e;
          return { task: task.name, done: false, still_running: true, job: e.job_id, note: `Still copying after ${waitMin} minutes; it carries on in TrueNAS. Check later with nas_backup_check.` };
        }
        const after = ((await nas.call("replication.query", [[["id", "=", task.id]], { select: REPLICATION_SAFE_FIELDS }])) || [])[0];
        return {
          task: task.name,
          done: job.state === "SUCCESS",
          result: job.state,
          ...(job.error ? { error: job.error } : {}),
          job: job.id,
          ...(after ? { now: replicationState(after, now().getTime()) } : {}),
        };
      },
    },
  ];

  tools.push(...cloudTools(nas, { allowChanges, allowRiskyChanges, secrets: cloudSecrets, now, READ, CHANGE, ...(restoreWait !== undefined ? { restoreWait } : {}) }));

  // Hide secrets in every answer, whatever the tool.
  return tools.map((t) => ({ ...t, run: async (args) => redact(await t.run(args || {})) }));
}

module.exports = { snapshotSchedule, describeSchedule, buildTools, human, summarizeApp, normalizeFingerprint, splitImage, containerVerdict, SUITE_APP };
