"use strict";
/**
 * A fake TrueNAS for tests: a TLS WebSocket server that speaks the JSON-RPC 2.0 API
 * (/api/current) closely enough for the connector. Made-up data only.
 *
 * opts.legacy: play an older SCALE (22.12) instead: only /websocket with the legacy
 * protocol ({"msg":"connect"}, {"msg":"method"}), apps on Kubernetes (chart.release.query).
 */

const tls = require("node:tls");
const crypto = require("node:crypto");
const { selfSigned } = require("./selfsigned");
const { encodeFrame, decodeFrame, WS_GUID } = require("../core/wsclient");

const API_KEY = "7-" + "Q".repeat(20) + "abc123XYZ".repeat(5); // made-up key in TrueNAS's id-secret shape
const USER = "claude";

function baseApps() {
  return [
    {
      name: "opendental-gateway",
      id: "opendental-gateway",
      state: "RUNNING",
      upgrade_available: false,
      latest_version: "1.0.0",
      image_updates_available: true,
      custom_app: true,
      migrated: false,
      human_version: "1.0.0",
      version: "1.0.0",
      metadata: {},
      notes: null,
      portals: {},
      active_workloads: {
        containers: 1,
        used_ports: [],
        used_host_ips: [],
        container_details: [{ id: "c".repeat(64), service_name: "opendental-gateway", image: "ghcr.io/mullet156/opendental-claude:latest", port_config: [], state: "running", volume_mounts: [] }],
        volumes: [{ source: "/mnt/TDCPOOL/APPS/opendental-gateway", destination: "/config", mode: "rw", type: "bind" }],
        images: ["ghcr.io/mullet156/opendental-claude:latest"],
        networks: [],
      },
    },
    {
      name: "web",
      id: "web",
      state: "STOPPED",
      upgrade_available: false,
      latest_version: null,
      image_updates_available: false,
      custom_app: true,
      migrated: false,
      human_version: "1.0.0",
      version: "1.0.0",
      metadata: {},
      notes: null,
      portals: {},
      active_workloads: { containers: 0, used_ports: [{ container_port: 80, protocol: "tcp", host_ports: [{ host_port: 8080, host_ip: "0.0.0.0" }] }], used_host_ips: [], container_details: [], volumes: [], images: ["nginx:1.27"], networks: [] },
    },
  ];
}

/** Python-style log timestamp, as TrueNAS sends it: "2026-12-02 16:52:01.123456+00:00". */
const pyTs = (ms) => new Date(ms).toISOString().replace("T", " ").replace(/\.(\d{3})Z$/, ".$1456+00:00");
const MIN = 60000;

/** A made-up Dental Office Suite: one app, one container per part, in assorted states. */
function suiteApp() {
  const c = (svc, state, image, id) => ({ id: id.repeat(64).slice(0, 64), service_name: svc, image, port_config: [], state, volume_mounts: [] });
  const containers = [
    c("tdc-setup", "exited", "ghcr.io/mullet156/tdc-dental-dashboard:latest", "1"),
    c("tdc-gateway", "running", "ghcr.io/mullet156/opendental-claude:latest", "2"),
    c("tdc-dashboard", "running", "ghcr.io/mullet156/tdc-dental-dashboard:latest", "3"),
    c("tdc-daysheet", "crashed", "ghcr.io/mullet156/tdc-dental-daysheet:1.4.2", "4"),
    c("tdc-voice", "starting", "ghcr.io/mullet156/tdc-voice-charting:latest", "5"),
    c("tdc-numbers", "running", "ghcr.io/mullet156/tdc-practice-numbers:latest", "6"),
    c("tdc-finder", "running", "ghcr.io/mullet156/tdc-treatment-finder:latest", "7"),
    c("tdc-insurance", "running", "ghcr.io/mullet156/tdc-insurance@sha256:" + "ab".repeat(32), "8"),
  ];
  return {
    name: "dental-office-suite",
    id: "dental-office-suite",
    state: "RUNNING",
    upgrade_available: false,
    latest_version: "1.0.0",
    image_updates_available: false,
    custom_app: true,
    migrated: false,
    human_version: "1.0.0",
    version: "1.0.0",
    metadata: {},
    notes: null,
    portals: {},
    active_workloads: {
      containers: containers.length,
      used_ports: [],
      used_host_ips: [],
      container_details: containers,
      volumes: [{ source: "/var/lib/docker/volumes/dental-office-suite_tdc-data/_data", destination: "/data", mode: "rw", type: "volume" }],
      images: [...new Set(containers.map((x) => x.image))],
      networks: [],
    },
  };
}

/** Made-up log lines per suite container, timed relative to now. */
function suiteLogs(nowMs) {
  const L = (minAgo, text) => ({ timestamp: pyTs(nowMs - minAgo * MIN), data: text + "\n" });
  return {
    ["1".repeat(64)]: [L(600, "setup: folders ready, owner 568"), L(600, "setup: done")],
    ["2".repeat(64)]: [L(300, "ERROR old problem from 5 hours ago"), L(30, "gateway listening on http://127.0.0.1:8787"), L(5, "GET /health 200 2ms")],
    ["3".repeat(64)]: [
      L(50, "dashboard listening on :3443"),
      L(40, "GET /daysheet?date=2026-12-02&patient=1432 200 12ms"),
      L(30, "error: fetch http://127.0.0.1:8787/v1/patients/1432 failed: ECONNREFUSED"),
      L(20, "WARN slow request /reports took 4200 ms"),
      L(10, "POST /api/notes 502 31ms sent to jane.doe@example.com, call (541) 555-0134"),
      L(9, "    at fetchGateway (/app/server/gateway.js:42:11)"),
      L(2, "GET /dashboard 200 8ms PatNum=1432"),
    ],
    ["4".repeat(64)]: [L(15, "daysheet starting"), L(14, "Error: Cannot find module './db'"), L(14, "    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)")],
    ["5".repeat(64)]: [L(1, "voice starting, waiting for gateway")],
    ["6".repeat(64)]: [L(45, "numbers listening on 127.0.0.1:3104"), L(3, "GET /numbers 200 5ms")],
    ["7".repeat(64)]: [L(30, "finder listening"), L(25, "request timeout after 30000 ms talking to gateway")],
    ["8".repeat(64)]: [L(20, "insurance listening"), L(1, "x".repeat(800))],
  };
}

const p = (bytes) => ({ parsed: bytes, rawvalue: String(bytes), value: `${bytes}B`, source: "NONE" });
// A dataset's ZFS properties; pool.dataset.query turns only the requested ones into fields (see datasetRow).
const ds = (id, used, { encryptionRoot = null, keyLoaded = true, compression = "LZ4" } = {}) => ({
  id,
  type: "FILESYSTEM",
  name: id,
  pool: id.split("/")[0],
  zfs: {
    used: p(used),
    available: p(5e12),
    usedbysnapshots: p(1000),
    quota: p(0),
    refquota: p(0),
    compressratio: { parsed: 1.5, rawvalue: "1.50", value: "1.50x", source: "NONE" },
    mountpoint: `/mnt/${id}`,
    compression,
    encryption: encryptionRoot ? "aes-256-gcm" : "off",
    encryptionroot: encryptionRoot,
    keystatus: encryptionRoot ? (keyLoaded ? "available" : "unavailable") : null,
    keyformat: encryptionRoot ? "hex" : "none",
  },
});

/**
 * Like TrueNAS 25.10 (plugins/pool_/dataset.py): with extra.properties, only those ZFS properties
 * are read, and encrypted/encryption_root/key_loaded/locked/mountpoint appear only when theirs were.
 */
function datasetRow(d, properties) {
  const want = (k) => !properties || properties.includes(k);
  const row = { id: d.id, type: d.type, name: d.name, pool: d.pool };
  for (const k of ["used", "available", "usedbysnapshots", "quota", "refquota", "compressratio"]) if (want(k)) row[k] = d.zfs[k];
  if (want("mountpoint")) row.mountpoint = d.zfs.mountpoint;
  if (d.userProps) row.user_properties = d.userProps;
  if (want("encryption")) row.encrypted = d.zfs.encryption !== "off";
  if (want("encryptionroot")) row.encryption_root = d.zfs.encryptionroot;
  if (want("keystatus")) row.key_loaded = d.zfs.keystatus === "available";
  if (want("keyformat")) row.key_format = { value: d.zfs.keyformat.toUpperCase() };
  if (want("compression")) row.compression = { value: d.zfs.compression || "LZ4", rawvalue: (d.zfs.compression || "lz4").toLowerCase() };
  if (want("recordsize")) row.recordsize = { value: "128K", rawvalue: "131072" };
  if ("encrypted" in row && "key_loaded" in row) row.locked = row.encrypted && !row.key_loaded;
  return row;
}
const snap = (dataset, name, txg, creation) => ({ id: `${dataset}@${name}`, name: `${dataset}@${name}`, snapshot_name: name, dataset, pool: dataset.split("/")[0], type: "SNAPSHOT", createtxg: String(txg), properties: { creation: { parsed: creation, rawvalue: String(creation), value: "date", source: "NONE" }, used: { parsed: 4096, rawvalue: "4096", value: "4K", source: "NONE" } } });

/** Apply TrueNAS-style query filters ([[field, op, value], …]) to rows. */
function filterRows(rows, filters = []) {
  return rows.filter((r) =>
    filters.every(([f, op, v]) => {
      const x = r[f];
      if (op === "=") return x === v;
      if (op === "^") return typeof x === "string" && x.startsWith(v);
      if (op === "in") return Array.isArray(v) && v.includes(x);
      return true;
    })
  );
}

async function startFakeTrueNAS(opts = {}) {
  // opts.cert: { cn, issuer, notBefore, notAfter } to play another device (e.g. a router).
  const cert = opts.cert ? selfSigned(opts.cert.cn, opts.cert) : selfSigned("localhost");
  const nowMs = opts.nowMs ?? Date.now();
  const state = {
    calls: [], // { method, params, authed }
    connections: 0,
    upgrades: 0,
    loginExists: opts.loginEx !== false,
    deny: new Set(opts.deny || []),
    apps: [...baseApps(), ...(opts.noSuite ? [] : [suiteApp()])],
    datasets: [ds("TDCPOOL", 2e12), ds("TDCPOOL/APPS", 1e9), ds("TDCPOOL/APPS/opendental-gateway", 5e6), ds("TDCPOOL/APPSX", 1), ds("TDCPOOL/dental-office-suite", 3e9), ds("TDCPOOL/APPS/dental-office-suite", 2e9, { encryptionRoot: "TDCPOOL/APPS/dental-office-suite" }), ds("TDCPOOL/APPS/dental-office-suite/gateway", 1e6, { encryptionRoot: "TDCPOOL/APPS/dental-office-suite" }), ds("TDCPOOL/APPS/locked-one", 1e6, { encryptionRoot: "TDCPOOL/APPS/locked-one", keyLoaded: false })],
    snapshots: [
      snap("TDCPOOL/APPS", "auto-1", 100, 1764300000),
      snap("TDCPOOL/APPS/opendental-gateway", "auto-2", 205, 1764400000),
      snap("TDCPOOL/APPS", "auto-3", 300, 1764500000),
      snap("TDCPOOL/dental-office-suite", "auto-old", 400, Math.floor((nowMs - 50 * 3600000) / 1000)),
      snap("TDCPOOL/dental-office-suite", "auto-new", 500, Math.floor((nowMs - (opts.suiteSnapshotHours ?? 3) * 3600000) / 1000)),
    ],
    snapshotTasks: opts.snapshotTasks ?? [
      { id: 1, dataset: "TDCPOOL/dental-office-suite", recursive: true, lifetime_value: 30, lifetime_unit: "DAY", enabled: true, exclude: [], naming_schema: "auto-%Y-%m-%d_%H-%M", allow_empty: true, schedule: { minute: "0", hour: "0", dom: "*", month: "*", dow: "*", begin: "00:00", end: "23:59" }, vmware_sync: false, state: { state: "FINISHED", datetime: { $date: nowMs - 3 * 3600000 } } },
      { id: 2, dataset: "TDCPOOL/APPS", recursive: false, lifetime_value: 2, lifetime_unit: "WEEK", enabled: true, exclude: [], naming_schema: "auto-%Y-%m-%d_%H-%M", allow_empty: true, schedule: { minute: "0", hour: "*", dom: "*", month: "*", dow: "*" }, vmware_sync: false, state: { state: "FINISHED" } },
    ],
    replications: opts.replications ?? [
      { id: 1, name: "suite to backup box", direction: "PUSH", transport: "SSH", ssh_credentials: { id: 3, name: "backup box", type: "SSH_CREDENTIALS", attributes: { host: "10.0.0.9", private_key: 2, remote_host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEEXAMPLEEXAMPLE" } }, source_datasets: ["TDCPOOL/dental-office-suite"], target_dataset: "backup/suite", recursive: true, enabled: true, auto: true, state: { state: "FINISHED", datetime: { $date: nowMs - 2 * 3600000 } } },
    ],
    containerLogs: suiteLogs(nowMs),
    // Made-up keychain: an SSH connection (whose attributes must never leave the NAS) and a key pair.
    keychain: [
      { id: 3, name: "home-nas", type: "SSH_CREDENTIALS", attributes: { host: "100.64.0.9", port: 22, username: "replicator", private_key: 2, remote_host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKE", connect_timeout: 10 } },
      { id: 2, name: "home-nas key", type: "SSH_KEY_PAIR", attributes: { private_key: "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----", public_key: "ssh-ed25519 AAAAFAKE" } },
    ],
    replicationRunResult: opts.replicationRunResult || "SUCCESS",
    jobs: new Map(),
    subscriptions: [],
    nextJob: 1,
    logLines: opts.logLines || ["starting gateway v0.17.0", "listening on http://127.0.0.1:8787", `OD_CUSTOMER_KEY=${"Zq8".repeat(12)}`, `Authorization: Bearer ${"tok".repeat(10)}`],
    failJob: opts.failJob || null,
    // Made-up files (names only, no contents) for counting; what the cloud holds after a push.
    files: new Map([
      ["/mnt/TDCPOOL/APPS/opendental-gateway/config/settings.json", { size: 1200 }],
      ["/mnt/TDCPOOL/APPS/opendental-gateway/config/notes.txt", { size: 300 }],
      ["/mnt/TDCPOOL/APPS/opendental-gateway/data/a.db", { size: 50000 }],
      ["/mnt/TDCPOOL/office/letter.txt", { size: 999 }],
    ]),
    remoteFiles: new Map(),
    cloudCreds: opts.cloudCreds ?? [{ id: 1, name: "b2", provider: { type: "B2", account: "fakeaccount", key: "K00" + "x".repeat(28) } }],
    cloudTasks: opts.cloudTasks ?? [{ id: 1, description: "to cloud", direction: "PUSH", transfer_mode: "SYNC", path: "/mnt/TDCPOOL/office", enabled: true, attributes: { bucket: "tdc-backup", folder: "/office" }, credentials: 1, encryption: true, filename_encryption: true, encryption_password: "FakeCloudPass1", encryption_salt: "FakeCloudSalt1", snapshot: false, transfers: null, bwlimit: [], exclude: [], pre_script: "", post_script: "", schedule: { minute: "0", hour: "2", dom: "*", month: "*", dow: "*" }, job: { id: 7, method: "cloudsync.sync", state: "FAILED", time_started: { $date: nowMs - 9 * 3600000 }, time_finished: { $date: nowMs - 8 * 3600000 }, progress: { percent: 10, description: "3 / 30, 1.0 MiB / 10 MiB, 1 MiB/s, ETA -" }, error: "[EFAULT] Failed to copy: 401 unauthorized bad_auth_token\nfile list follows /mnt/TDCPOOL/office/letter.txt" }, locked: false }],
  };
  state.remoteFiles = new Map([...state.files]);
  const cloudRow = (t) => ({ ...t, credentials: { ...(state.cloudCreds.find((c) => c.id === t.credentials) || { id: t.credentials, name: "?", provider: { type: "B2" } }) } });

  function startJob(method, effect) {
    const id = state.nextJob++;
    state.jobs.set(id, { id, method, state: "RUNNING", polls: 0, effect });
    return id;
  }

  function app(name) {
    return state.apps.find((a) => a.name === name);
  }

  function err(code, message, data) {
    return { code, message, data };
  }
  const callError = (errname, reason, errno = 22) => err(-32001, "Method call error", { error: errno, errname, reason, extra: null });

  const handlers = {
    "auth.login_ex": ([d], sess) => {
      if (!state.loginExists) return { error: err(-32601, "Method does not exist") };
      // Validated like TrueNAS 25.10 (AuthLoginExArgs): params[0] is login_data itself.
      if (opts.loginExInvalid || !d || typeof d !== "object" || !d.mechanism) {
        return { error: err(-32602, "Invalid params", { error: 22, errname: "EINVAL", reason: "Field required", extra: [["auth.login_ex.login_data.mechanism", "Field required", 22]] }) };
      }
      if (d.mechanism === "API_KEY_PLAIN" && d.username === USER && d.api_key === API_KEY) {
        sess.authed = true;
        return { result: { response_type: "SUCCESS", user_info: null, authenticator: "LEVEL_1" } };
      }
      return { result: { response_type: "AUTH_ERR" } };
    },
    "auth.login_with_api_key": ([key], sess) => {
      sess.authed = key === API_KEY;
      return { result: sess.authed };
    },
    "auth.me": () => ({
      result: {
        pw_name: USER,
        pw_uid: 3000,
        pw_gid: 3000,
        grouplist: [3000, 951],
        ...(opts.meWithoutPrivilege ? {} : { privilege: { name: "claude", roles: ["READONLY_ADMIN", "APPS_WRITE"] } }),
        attributes: {},
        two_factor_config: { secret_configured: false, secret: "should-never-show" },
        account_attributes: [],
      },
    }),
    "privilege.query": ([filters = [], options = {}]) => {
      let rows = [
        { id: 1, name: "Local Administrator", local_groups: [{ gid: 544, name: "builtin_administrators" }], roles: ["FULL_ADMIN"], web_shell: true },
        { id: 2, name: "Read-Only Administrator", local_groups: [{ gid: 951, name: "truenas_readonly_administrators" }], roles: ["READONLY_ADMIN"], web_shell: false },
      ];
      if (options.select) rows = rows.map((r) => Object.fromEntries(options.select.filter((k) => k in r).map((k) => [k, r[k]])));
      return { result: rows };
    },
    "system.info": () => ({ result: { version: "25.10.8", hostname: "truenas", physmem: 34359738368, model: "Test CPU", cores: 8, physical_cores: 4, loadavg: [0.1, 0.2, 0.3], uptime: "3 days", uptime_seconds: 259200, boottime: { $date: 1764200000000 }, timezone: "America/Los_Angeles", ecc_memory: true } }),
    "system.version": () => ({ result: "TrueNAS-25.10.8" }),
    "update.status": () => ({ result: { code: "NORMAL", status: { current_version: { train: "TrueNAS-SCALE-Goldeye", profile: "GENERAL", matches_profile: true, version: "25.10.8" }, new_version: null }, error: null, update_download_progress: null } }),
    "alert.list": () => ({
      result: [
        { uuid: "a1", level: "INFO", formatted: "Info alert", klass: "X", dismissed: false, datetime: { $date: 1764000000000 } },
        { uuid: "a2", level: "CRITICAL", formatted: "Pool TDCPOOL is DEGRADED", klass: "ZpoolCapacity", dismissed: false, datetime: { $date: 1764100000000 } },
        { uuid: "a3", level: "WARNING", formatted: "Old dismissed", klass: "Y", dismissed: true, datetime: { $date: 1763000000000 } },
      ],
    }),
    "pool.query": () => ({ result: [{ id: 1, name: "TDCPOOL", guid: "1", status: "ONLINE", path: "/mnt/TDCPOOL", healthy: true, warning: false, status_code: "OK", status_detail: null, size: 4e12, allocated: 1e12, free: 3e12, scan: { function: "SCRUB", state: "FINISHED", end_time: { $date: 1764000000000 }, errors: 0 }, topology: { data: [{ type: "MIRROR", status: "ONLINE", children: [{ type: "DISK", disk: "sda", status: "ONLINE" }, { type: "DISK", disk: "sdb", status: "ONLINE" }] }], log: [], cache: [], spare: [], special: [], dedup: [] } }] }),
    // Like TrueNAS 25.10 (dataset_query_utils.py): retrieve_children false with NO filters only walks the pool roots.
    "pool.dataset.query": ([filters = [], options = {}]) => ({
      result: filterRows(options.extra && options.extra.retrieve_children === false && !filters.length ? state.datasets.filter((d) => !d.id.includes("/")) : state.datasets, filters).map((d) => datasetRow(d, options.extra && options.extra.properties)),
    }),
    "pool.dataset.create": ([data]) => {
      if (data.share_type !== "APPS" && !/\/restore-test-/.test(data.name)) return { error: callError("EINVAL", "expected APPS preset in tests") };
      const d = ds(data.name, 0);
      if (data.user_properties) d.userProps = Object.fromEntries(data.user_properties.map((u) => [u.key, { value: u.value, rawvalue: u.value, source: "LOCAL" }]));
      state.datasets.push(d);
      return { result: datasetRow(d) };
    },
    "pool.snapshot.query": ([filters = []]) => ({ result: filterRows(state.snapshots, filters) }),
    "pool.snapshot.create": ([data]) => {
      const s = snap(data.dataset, data.name, 999, Math.floor(Date.now() / 1000));
      state.snapshots.push(s);
      return { result: s };
    },
    "app.query": ([filters = [], options = {}]) => {
      let rows = filterRows(state.apps, filters).map((a) => JSON.parse(JSON.stringify(a)));
      if (options.extra && options.extra.retrieve_config) for (const r of rows) r.config = { env: { SECRET: "x" } };
      if (options.select) rows = rows.map((r) => Object.fromEntries(options.select.map((k) => [k, r[k]])));
      return { result: rows };
    },
    "app.config": () => ({ result: { environment: { OD_CUSTOMER_KEY: "leak" } } }),
    "app.outdated_docker_images": ([name]) => ({ result: app(name) && app(name).image_updates_available ? app(name).active_workloads.images : [] }),
    "app.redeploy": ([name]) => (app(name) ? { result: startJob("app.redeploy", () => (app(name).state = "RUNNING")) } : { error: callError("ENOENT", `${name} not found`, 2) }),
    "app.stop": ([name]) => ({ result: startJob("app.stop", () => (app(name).state = "STOPPED")) }),
    "app.start": ([name]) => ({ result: startJob("app.start", () => (app(name).state = "RUNNING")) }),
    "app.pull_images": ([name]) =>
      ({
        result: startJob("app.pull_images", () => {
          app(name).image_updates_available = false;
          app(name).state = "RUNNING";
        }),
      }),
    "app.create": ([data]) =>
      ({
        result: startJob("app.create", () => {
          const a = JSON.parse(JSON.stringify(baseApps()[1]));
          Object.assign(a, { name: data.app_name, id: data.app_name, state: "RUNNING" });
          state.apps.push(a);
        }),
      }),
    "core.get_jobs": ([filters = []]) => {
      if (!(filters[0] && filters[0][0] === "id")) {
        // Other filters (method, state): a plain filter over every job, no state change.
        return { result: filterRows([...state.jobs.values()], filters) };
      }
      const id = filters[0] && filters[0][2];
      const j = state.jobs.get(id);
      if (!j) return { result: [] };
      j.polls++;
      if (j.state === "RUNNING" && j.polls >= 2) {
        if (state.failJob === j.method) {
          j.state = "FAILED";
          j.error = j.failError || "[EFAULT] pull failed";
          if (j.onFail) j.onFail();
        } else {
          j.effect();
          j.state = "SUCCESS";
        }
      }
      return { result: [{ id: j.id, method: j.method, state: j.state, result: null, error: j.error || null, progress: j.progress || { percent: 50, description: "working" }, arguments: j.arguments }] };
    },
    "core.subscribe": ([event], sess) => {
      const ident = `sub-${state.nextJob++}`;
      const arg = JSON.parse(event.slice(event.indexOf(":") + 1));
      state.subscriptions.push(arg);
      let lines = state.containerLogs[arg.container_id] || state.logLines.map((l) => ({ data: l + "\n", timestamp: "2026-11-29 03:00:00+00:00" }));
      if (arg.tail_lines) lines = lines.slice(-arg.tail_lines);
      setTimeout(() => {
        for (const fields of lines) sess.send({ jsonrpc: "2.0", method: "collection_update", params: { msg: "added", collection: event, fields } });
      }, 20);
      return { result: ident };
    },
    "pool.snapshottask.query": ([filters = []]) => ({ result: filterRows(state.snapshotTasks, filters) }),
    "pool.snapshottask.create": ([data]) => {
      // Like TrueNAS: the dataset must exist and the schedule needs cron fields.
      if (!state.datasets.some((d) => d.id === data.dataset)) return { error: callError("EINVAL", `${data.dataset} does not exist`) };
      if (!data.schedule || data.schedule.minute === undefined) return { error: callError("EINVAL", "schedule required") };
      const task = { id: Math.max(0, ...state.snapshotTasks.map((t) => t.id)) + 1, exclude: [], allow_empty: true, enabled: true, vmware_sync: false, ...data, state: { state: "PENDING" } };
      state.snapshotTasks.push(task);
      return { result: task };
    },
    "pool.snapshottask.update": ([id, data]) => {
      const task = state.snapshotTasks.find((t) => t.id === id);
      if (!task) return { error: callError("ENOENT", `task ${id} not found`, 2) };
      const { fixate_removal_date, ...rest } = data;
      state.lastFixate = fixate_removal_date;
      Object.assign(task, rest);
      return { result: task };
    },
    "keychaincredential.query": ([filters = [], options = {}]) => {
      let rows = filterRows(state.keychain, filters).map((r) => JSON.parse(JSON.stringify(r)));
      if (options.select) rows = rows.map((r) => Object.fromEntries(options.select.filter((k) => k in r).map((k) => [k, r[k]])));
      return { result: rows };
    },
    "replication.create": ([data]) => {
      if (data.direction !== "PUSH" || data.transport !== "SSH") return { error: callError("EINVAL", "fake: push over SSH only") };
      const cred = state.keychain.find((k) => k.id === data.ssh_credentials && k.type === "SSH_CREDENTIALS");
      if (!cred) return { error: callError("EINVAL", "ssh_credentials: not found") };
      const tasks = (data.periodic_snapshot_tasks || []).map((id) => state.snapshotTasks.find((t) => t.id === id));
      if (tasks.some((t) => !t)) return { error: callError("EINVAL", "periodic snapshot task not found") };
      const r = { id: Math.max(0, ...state.replications.map((x) => x.id)) + 1, ...data, ssh_credentials: cred, periodic_snapshot_tasks: tasks, state: { state: "PENDING" }, job: null };
      state.replications.push(r);
      return { result: r };
    },
    "replication.run": ([id]) => {
      const r = state.replications.find((x) => x.id === id);
      if (!r) return { error: callError("ENOENT", `replication ${id} not found`, 2) };
      const jobId = state.nextJob++;
      const ok = state.replicationRunResult === "SUCCESS";
      state.jobs.set(jobId, {
        id: jobId,
        method: "replication.run",
        state: "RUNNING",
        polls: 0,
        effect: () => (r.state = { state: "FINISHED", datetime: { $date: nowMs }, last_snapshot: "TDCPOOL/APPS@auto-new" }),
        onFail: () => (r.state = { state: "ERROR", datetime: { $date: nowMs }, error: "fake: connection refused by home-nas" }),
        failError: "[EFAULT] fake: connection refused by home-nas",
      });
      if (!ok) state.failJob = "replication.run";
      return { result: jobId };
    },
    "replication.query": ([filters = [], options = {}]) => {
      let rows = filterRows(state.replications, filters).map((r) => JSON.parse(JSON.stringify(r)));
      // Like TrueNAS: periodic_snapshot_tasks come back as full task entries.
      if (options.select) rows = rows.map((r) => Object.fromEntries(options.select.filter((k) => k in r).map((k) => [k, r[k]])));
      return { result: rows };
    },
    "core.unsubscribe": () => ({ result: null }),
  };

  // ---- inventory reads (nas_inventory). Rows carry made-up secrets that must never come out.
  const FAKE_HASH = "$6$" + "Hh1".repeat(15);
  const FAKE_PEM = "-----BEGIN PRIVATE KEY-----\nFAKEFAKEFAKE\n-----END PRIVATE KEY-----";
  Object.assign(handlers, {
    "system.general.config": () => ({ result: { timezone: "America/Los_Angeles", language: "en", kbdmap: "us", ui_httpsport: 443, ui_port: 80, ui_httpsredirect: true, ui_certificate: { id: 1, privatekey: FAKE_PEM } } }),
    "disk.query": () => ({ result: [{ name: "sda", serial: "FAKE0001", model: "Test HDD", size: 4e12, type: "HDD", rotationrate: 7200, pool: "TDCPOOL" }, { name: "sdb", serial: "FAKE0002", model: "Test HDD", size: 4e12, type: "HDD", rotationrate: 7200, pool: "TDCPOOL" }] }),
    "docker.config": () => ({ result: { pool: "TDCPOOL", nvidia: false, address_pools: [] } }),
    "user.query": ([filters = []]) => ({
      result: filterRows(
        [
          { id: 1, uid: 0, username: "root", builtin: true, unixhash: FAKE_HASH },
          { id: 70, uid: 3000, username: "claude", full_name: "Claude", builtin: false, group: { bsdgrp_group: "claude" }, groups: [40], home: "/var/empty", shell: "/usr/sbin/nologin", locked: false, smb: false, password_disabled: true, unixhash: "*", smbhash: "*", sshpubkey: null, email: "nobody@example.invalid" },
          { id: 71, uid: 3001, username: "frontdesk", full_name: "Front Desk", builtin: false, group: { bsdgrp_group: "staff" }, groups: [41], home: "/mnt/TDCPOOL/home/frontdesk", shell: "/usr/bin/bash", locked: false, smb: true, password_disabled: false, unixhash: FAKE_HASH, smbhash: "AABBCCDDEEFF00112233445566778899", sshpubkey: "ssh-ed25519 AAAAFAKEFAKE frontdesk", email: "frontdesk@example.invalid" },
        ],
        filters
      ),
    }),
    "group.query": ([filters = []]) => ({ result: filterRows([{ id: 1, gid: 0, name: "root", group: "root", builtin: true, users: [1] }, { id: 41, gid: 3100, name: "staff", group: "staff", builtin: false, smb: true, sudo_commands: [], users: [71] }], filters) }),
    "filesystem.getacl": ([path]) =>
      path.endsWith("/APPS")
        ? { result: { path, acltype: "NFS4", trivial: false, uid: 0, gid: 0, user: "root", group: "root", acl: [{ tag: "owner@", id: null, who: "root", type: "ALLOW", perms: { BASIC: "FULL_CONTROL" }, flags: { BASIC: "INHERIT" } }, { tag: "GROUP", id: 3100, who: "staff", type: "ALLOW", perms: { BASIC: "MODIFY" }, flags: { BASIC: "INHERIT" } }] } }
        : { result: { path, acltype: "POSIX1E", trivial: true, uid: 568, gid: 568, user: "apps", group: "apps", acl: [] } },
    "sharing.smb.query": () => ({ result: [{ id: 1, name: "office", path: "/mnt/TDCPOOL/office", enabled: true, purpose: "DEFAULT_SHARE", comment: "", ro: false, browsable: true, guestok: false, auxsmbconf: "password server = hunter2" }] }),
    "smb.config": () => ({ result: { netbiosname: "TDCTRUENAS", workgroup: "WORKGROUP", description: "", enable_smb1: !!opts.legacy, guest: "nobody", bindip: [] } }),
    "sharing.nfs.query": () => ({ result: [] }),
    "nfs.config": () => ({ result: { servers: 4, protocols: ["NFSV3", "NFSV4"] } }),
    "service.query": () => ({ result: [{ service: "cifs", enable: true, state: "RUNNING" }, { service: "ssh", enable: false, state: "STOPPED" }, { service: "ups", enable: true, state: "RUNNING" }] }),
    "ups.config": () => ({ result: { mode: "MASTER", identifier: "ups", driver: "usbhid-ups", port: "auto", monuser: "upsmon", monpwd: "FakeUpsPassword123", shutdown: "BATT", shutdowntimer: 30 } }),
    "pool.scrub.query": () => ({ result: [] }),
    "smart.test.query": () => ({ result: [{ id: 1, type: "SHORT", desc: "weekly", all_disks: true, disks: [], schedule: { hour: "3", dom: "*", month: "*", dow: "0" } }] }),
    // ---- Cloud Sync (25.10 shapes: credentials.provider is an object holding the keys).
    "cloudsync.query": ([filters = []]) => ({ result: filterRows(state.cloudTasks.map(cloudRow), filters) }),
    "cloudsync.credentials.query": () => ({ result: state.cloudCreds.map((c) => ({ ...c, provider: { ...c.provider } })) }),
    "cloudsync.list_buckets": ([id]) => {
      const c = state.cloudCreds.find((x) => x.id === id);
      if (!c) return { error: callError("ENOENT", "credential not found") };
      return { result: [{ Name: "tdc-backup", Path: "tdc-backup", IsDir: true, IsBucket: true }, { Name: "tdc-other", Path: "tdc-other", IsDir: true, IsBucket: true }] };
    },
    "cloudsync.list_directory": ([data]) => {
      const key = `${data.attributes.bucket}/${String(data.attributes.folder).replace(/^\/+/, "")}`;
      const n = (opts.remoteFolders || { "tdc-backup/office": 5 })[key];
      if (n === undefined) return { error: callError("EFAULT", "directory not found") };
      return { result: Array.from({ length: n }, (_, i) => ({ Name: `enc${i}`, IsDir: false, Size: 10 })) };
    },
    "cloudsync.credentials.create": ([data]) => {
      if (!data || !data.provider || data.provider.type !== "B2" || !data.provider.account || !data.provider.key) return { error: callError("EINVAL", "provider: invalid") };
      if (data.provider.key === "bad-key") return { error: callError("EINVAL", "B2 says: 401 unauthorized bad_auth_token " + data.provider.key) };
      const c = { id: state.cloudCreds.length + 10, name: data.name, provider: { ...data.provider } };
      state.cloudCreds.push(c);
      return { result: c };
    },
    "cloudsync.create": ([data]) => {
      const cred = state.cloudCreds.find((x) => x.id === data.credentials);
      if (!cred) return { error: callError("EINVAL", "credentials: not found") };
      if (data.encryption && !data.encryption_password) return { error: callError("EINVAL", "encryption_password: required") };
      const t = { id: state.cloudTasks.length + 20, transfers: null, bwlimit: [], exclude: [], include: [], pre_script: "", post_script: "", args: "", enabled: true, snapshot: false, encryption: false, filename_encryption: false, encryption_password: "", encryption_salt: "", description: "", ...data, credentials: cred.id, job: null, locked: false };
      state.cloudTasks.push(t);
      return { result: cloudRow(t) };
    },
    "cloudsync.update": ([id, data]) => {
      const t = state.cloudTasks.find((x) => x.id === id);
      if (!t) return { error: callError("ENOENT", "not found") };
      Object.assign(t, data);
      return { result: cloudRow(t) };
    },
    "cloudsync.sync": ([id, options = {}]) => {
      const t = state.cloudTasks.find((x) => x.id === id);
      if (!t) return { error: callError("ENOENT", "not found") };
      const jid = startJob("cloudsync.sync", () => {
        if (!options.dry_run) state.remoteFiles = new Map([...state.files].filter(([p]) => p.startsWith(t.path + "/")));
      });
      const j = state.jobs.get(jid);
      j.arguments = [id, options];
      j.progress = { percent: 42, description: "12 / 40, 1.234 GiB / 5.000 GiB, 10.000 MiB/s, ETA 6m30s, checks: 3 / 3" };
      t.job = j;
      return { result: jid };
    },
    "cloudsync.sync_onetime": ([data, options = {}]) => {
      const jid = startJob("cloudsync.sync_onetime", () => {
        const src = state.cloudTasks.find((x) => x.credentials === data.credentials && x.attributes.bucket === data.attributes.bucket);
        const base = src ? src.path : "/mnt/TDCPOOL";
        const inc = data.include || [];
        for (const [p, f] of state.remoteFiles) {
          const rel = p.slice(base.length);
          const ok = !inc.length || inc.some((i) => (i.endsWith("/**") ? rel.startsWith(i.slice(0, -2)) : rel === i));
          if (ok && !(opts.restoreDrops && opts.restoreDrops.includes(rel))) state.files.set(data.path + rel, { ...f });
        }
      });
      const j = state.jobs.get(jid);
      j.arguments = [{ ...data, encryption_password: data.encryption_password ? "********" : "", encryption_salt: data.encryption_salt ? "********" : "" }, options];
      j.progress = { percent: 0, description: "Starting" };
      state.lastOnetime = data;
      return { result: jid };
    },
    "filesystem.listdir": ([path]) => {
      const isDir = path === "/mnt" || state.datasets.some((d) => `/mnt/${d.id}` === path) || [...state.files.keys()].some((p) => p.startsWith(path + "/"));
      if (!isDir) return { error: callError("ENOENT", `Directory ${path} does not exist`, 2) };
      const kids = new Map();
      for (const [p, f] of state.files) {
        if (!p.startsWith(path + "/")) continue;
        const rest = p.slice(path.length + 1).split("/");
        const child = `${path}/${rest[0]}`;
        if (rest.length === 1) kids.set(child, { name: rest[0], path: child, type: "FILE", size: f.size, is_ctldir: false });
        else if (!kids.has(child)) kids.set(child, { name: rest[0], path: child, type: "DIRECTORY", size: 4096, is_ctldir: false });
      }
      for (const d of state.datasets) {
        const mp = `/mnt/${d.id}`;
        if (mp.startsWith(path + "/") && !mp.slice(path.length + 1).includes("/") && !kids.has(mp)) kids.set(mp, { name: mp.split("/").pop(), path: mp, type: "DIRECTORY", size: 4096, is_ctldir: false });
      }
      kids.set(`${path}/.zfs`, { name: ".zfs", path: `${path}/.zfs`, type: "DIRECTORY", size: 0, is_ctldir: true });
      return { result: [...kids.values()] };
    },
    "pool.dataset.delete": ([id, o = {}]) => {
      const before = state.datasets.length;
      state.datasets = state.datasets.filter((d) => d.id !== id && !(o.recursive && d.id.startsWith(id + "/")));
      for (const p of [...state.files.keys()]) if (p.startsWith(`/mnt/${id}/`)) state.files.delete(p);
      return before === state.datasets.length ? { error: callError("ENOENT", `${id} not found`, 2) } : { result: true };
    },
    "rsynctask.query": () => ({ result: [] }),
    "cronjob.query": () => ({ result: [{ id: 1, description: "nightly", user: "root", enabled: true, command: "curl -H 'Authorization: Bearer FAKEFAKEFAKEFAKE' https://example.invalid", schedule: { minute: "0", hour: "1", dom: "*", month: "*", dow: "*" } }] }),
    "certificate.query": () => ({ result: [{ id: 1, name: "truenas_default", common: "localhost", san: ["DNS:localhost"], issuer: "external", from: "Mon Jan 1 2026", until: "Wed Jan 1 2027", privatekey: FAKE_PEM, certificate: "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----" }] }),
    "network.configuration.config": () => ({ result: { hostname: "tdctruenas", domain: "local", nameserver1: "192.168.1.1", ipv4gateway: "192.168.1.1", httpproxy: "" } }),
    "interface.query": () => ({ result: [{ name: "eno1", type: "PHYSICAL", ipv4_dhcp: false, mtu: 1500, aliases: [{ type: "INET", address: "192.168.1.200", netmask: 24 }] }] }),
  });
  if (opts.legacy) {
    // SCALE 22.12: no Docker apps, apps on Kubernetes, an ix-applications dataset.
    delete handlers["app.query"];
    delete handlers["docker.config"];
    delete handlers["auth.login_ex"];
    handlers["system.version"] = () => ({ result: "TrueNAS-SCALE-22.12.4.2" });
    handlers["system.info"] = () => ({ result: { version: "TrueNAS-SCALE-22.12.4.2", hostname: "homenas", physmem: 17179869184, model: "Old CPU", cores: 4, timezone: "America/Los_Angeles" } });
    handlers["pool.query"] = () => ({ result: [{ id: 1, name: "tank", status: "ONLINE", healthy: true, size: 8e12, allocated: 7e12, free: 1e12, topology: { data: [{ type: "STRIPE", status: "ONLINE", children: [], disk: "sda" }].map((v) => ({ ...v, type: "DISK" })), log: [], cache: [], spare: [], special: [], dedup: [] }, scan: { function: "SCRUB", state: "FINISHED", errors: 0 } }] });
    state.datasets = [ds("tank", 7e12), ds("tank/media", 6e12, { compression: "OFF" }), ds("tank/ix-applications", 1e9), ds("tank/ix-applications/releases/plex", 1e8), ds("tank/backups", 1e11)];
    state.snapshotTasks = [];
    state.replications = [];
    handlers["cloudsync.query"] = () => ({ result: [] });
    handlers["kubernetes.config"] = () => ({ result: { pool: "tank", cluster_cidr: "172.16.0.0/16" } });
    handlers["chart.release.query"] = () => ({
      result: [
        { id: "plex", name: "plex", status: "ACTIVE", catalog: "TRUENAS", catalog_train: "charts", human_version: "1.32_1.7.6", chart_metadata: { name: "plex", version: "1.7.6", description: "Plex" }, update_available: true, config: { image: { repository: "plexinc/pms-docker", tag: "1.32" }, plexConfig: { claimToken: "claim-FAKEFAKEFAKEFAKE" }, environmentVariables: [{ name: "PASS", value: "/mnt/secret" }], persistence: { media: { hostPath: "/mnt/tank/media", mountPath: "/media" }, config: { type: "ixVolume" } }, plexNetwork: { webPort: 32400 } } },
      ],
    });
  }

  const sockets = new Set();
  const server = tls.createServer({ key: cert.key, cert: cert.cert }, (sock) => {
    state.connections++;
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const sess = { authed: false, send: (obj) => sock.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj)), { mask: false })) };
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head);
        if (!(opts.legacy ? /^GET \/websocket HTTP\/1\.1/ : /^GET \/api\/current HTTP\/1\.1/).test(head) || !key) {
          sock.end("HTTP/1.1 404 Not Found\r\n\r\n");
          return;
        }
        state.upgrades++;
        upgraded = true;
        const accept = crypto.createHash("sha1").update(key[1] + WS_GUID).digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
      for (;;) {
        const f = decodeFrame(buf);
        if (!f) return;
        buf = buf.subarray(f.length);
        if (f.opcode === 0x8) {
          sock.end();
          return;
        }
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.payload.toString("utf8"));
        if (opts.legacy) {
          // Legacy protocol: connect first, then {"msg":"method"} calls answered with {"msg":"result"}.
          if (msg.msg === "connect") {
            sess.connected = msg.version === "1";
            sess.send(sess.connected ? { msg: "connected", session: "fake-session" } : { msg: "failed", version: "1" });
            continue;
          }
          if (msg.msg !== "method" || !sess.connected || msg.jsonrpc) {
            sock.end();
            return;
          }
          const { id, method, params = [] } = msg;
          state.calls.push({ method, params, authed: sess.authed });
          let out;
          const legacyErr = (errname, reason, type = null, extra = null) => ({ error: { error: 22, errname, type, reason, trace: null, extra } });
          if (state.deny.has(method)) out = legacyErr("EACCES", "Not authorized");
          else if (!handlers[method]) out = legacyErr("ENOMETHOD", `Method ${method} not found`);
          else if (!sess.authed && !method.startsWith("auth.login")) out = legacyErr("ENOTAUTHENTICATED", "Not authenticated");
          else {
            const r = handlers[method](params, sess);
            out = r.error ? legacyErr(r.error.data && r.error.data.errname, r.error.data ? r.error.data.reason : r.error.message, r.error.code === -32602 ? "VALIDATION" : null) : { result: r.result };
          }
          sess.send({ id, msg: "result", ...out });
          continue;
        }
        const { id, method, params = [] } = msg;
        state.calls.push({ method, params, authed: sess.authed });
        let out;
        if (state.deny.has(method)) out = { error: callError("EACCES", "Not authorized", 13) };
        else if (!handlers[method]) out = { error: err(-32601, "Method does not exist") };
        else if (!sess.authed && !method.startsWith("auth.login")) out = { error: callError("ENOTAUTHENTICATED", "Not authenticated", 13) };
        else out = handlers[method](params, sess);
        sess.send({ jsonrpc: "2.0", id, ...out });
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    host: "127.0.0.1",
    fingerprint: cert.fingerprint,
    nowMs,
    apiKey: API_KEY,
    user: USER,
    state,
    methods: () => state.calls.map((c) => c.method),
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
    server,
  };
}

module.exports = { startFakeTrueNAS, API_KEY, USER };
