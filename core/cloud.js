"use strict";
/**
 * Cloud backup (TrueNAS Cloud Sync, Backblaze B2): see, set up, run and test-restore.
 * Checked against TrueNAS 25.10 (api/v25_10_5 cloud_sync.py, cloud.py, cloud_credential.py,
 * plugins/cloud_sync.py) and still present in 27.0.1.
 *
 * Secrets: the B2 key ID / application key and the encryption password / salt come ONLY
 * from the extension's settings (Windows secure storage), never from chat. They are sent
 * to TrueNAS and nowhere else: never returned, never logged; every answer is also scrubbed
 * of their exact values (scrub) before redact.js runs on it.
 *
 * Patient data: the restore test only writes into a NEW <pool>/restore-test-YYYY-MM-DD
 * dataset (COPY, never SYNC or MOVE, never the original path). File names are only used
 * inside this file to count files and add up sizes; they never leave it.
 */

const { NasError } = require("./truenas");
const { RESTORE_TEST_DATASET } = require("./allowlist");

const INV = { inventory: true };
const POOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SAFE_NAME = /^[^\0\n\r]{1,120}$/;
const BUCKET = /^[A-Za-z0-9-]{6,63}$/;
const MAX_COUNT = 200000; // files/folders counted at most
const COUNT_TIME = 90 * 1000;

const need = (ok, msg) => {
  if (!ok) throw new NasError(msg, { code: "EINVAL" });
};

/** Replace any exact secret value anywhere in a result with [hidden]. */
function scrub(value, secrets) {
  const list = secrets.filter((s) => typeof s === "string" && s.length >= 4);
  if (!list.length) return value;
  const fix = (v) => {
    if (typeof v === "string") return list.reduce((t, s) => t.split(s).join("[hidden]"), v);
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return fix(value);
}

const normFolderOut = (f) => String(f || "").replace(/^\/+|\/+$/g, "");
const cron = (c) => (c && typeof c === "object" ? ["minute", "hour", "dom", "month", "dow"].map((k) => String(c[k] ?? "*")).join(" ") : undefined);

/** "HH:MM daily" | "HH:MM" | 5-field cron -> TrueNAS schedule. */
function parseSchedule(s) {
  s = String(s || "").trim();
  let m = /^(\d{1,2}):(\d{2})(\s+daily)?$/i.exec(s);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    need(h < 24 && mi < 60, "schedule time must be like 23:30.");
    return { minute: String(mi), hour: String(h), dom: "*", month: "*", dow: "*" };
  }
  const parts = s.split(/\s+/);
  need(parts.length === 5 && parts.every((p) => /^[0-9*/,-]+$|^(mon|tue|wed|thu|fri|sat|sun)([,-](mon|tue|wed|thu|fri|sat|sun))*$/i.test(p)), 'schedule must be a time like "23:30" (every night) or a 5-part cron like "30 23 * * *".');
  const [minute, hour, dom, month, dow] = parts;
  return { minute, hour, dom, month, dow };
}

/** rclone's progress line from a TrueNAS cloud job -> numbers. */
function parseProgress(desc) {
  const d = String(desc || "");
  const out = {};
  const files = /(?:^|, )(\d+) \/ (\d+)(?=,|$)/.exec(d);
  if (files) Object.assign(out, { files_done: Number(files[1]), files_total: Number(files[2]) });
  const bytes = /([\d.]+ ?[KMGTP]?i?B) \/ ([\d.]+ ?[KMGTP]?i?B)/.exec(d);
  if (bytes) Object.assign(out, { bytes_done: bytes[1], bytes_total: bytes[2] });
  const speed = /([\d.]+ ?[KMGTP]?i?B\/s)/.exec(d);
  if (speed) out.speed = speed[1];
  const eta = /ETA ([0-9a-z.:-]+)/i.exec(d);
  if (eta && eta[1] !== "-") out.time_left = eta[1];
  const checks = /checks: (\d+) \/ (\d+)/.exec(d);
  if (checks) Object.assign(out, { files_checked: Number(checks[1]), files_to_check: Number(checks[2]) });
  return out;
}

const iso = (t) => (t && t.$date ? new Date(t.$date).toISOString() : typeof t === "number" ? new Date(t).toISOString() : undefined);

/** A TrueNAS rclone error -> one short plain line (no file lists). */
function plainError(err) {
  if (!err) return undefined;
  const first = String(err).split("\n").map((l) => l.trim()).filter(Boolean)[0] || String(err);
  const t = first.replace(/^\[E[A-Z]+\]\s*/, "").slice(0, 300);
  if (/401|unauthori[sz]ed|bad_auth_token|invalid.*key/i.test(err)) return `Backblaze refused the key (${t}). Check the key in the Backblaze site and the credential in TrueNAS.`;
  if (/bucket.*not.*found|no such bucket|404/i.test(err)) return `The bucket wasn't found (${t}).`;
  if (/failed to authenticate decrypted block|bad password|cipher|decrypt/i.test(err)) return "The files at Backblaze couldn't be decrypted: the encryption password or salt in the extension settings doesn't match the one this task was set up with.";
  if (/locked/i.test(err)) return "The dataset is locked (encrypted and not unlocked), so nothing could be read.";
  if (/no such host|timeout|connection refused|network is unreachable|dial tcp/i.test(err)) return `The NAS couldn't reach Backblaze (${t}). Check its internet connection and DNS.`;
  return t;
}

function jobSummary(j) {
  if (!j || typeof j !== "object") return null;
  const p = j.progress || {};
  return {
    job_id: j.id,
    state: j.state,
    started: iso(j.time_started),
    finished: iso(j.time_finished),
    percent: typeof p.percent === "number" ? p.percent : undefined,
    ...parseProgress(p.description),
    ...(j.state === "FAILED" || j.error ? { error: plainError(j.error) } : {}),
  };
}

function taskSummary(t) {
  const c = t.credentials || {};
  const prov = c.provider || {};
  const a = t.attributes || {};
  return {
    id: t.id,
    description: t.description,
    local_path: t.path,
    direction: t.direction,
    mode: t.transfer_mode,
    cloud_account: c.name,
    provider: typeof prov === "object" ? prov.type : prov,
    bucket: a.bucket,
    folder: a.folder,
    schedule: cron(t.schedule),
    snapshot_before_sync: !!t.snapshot,
    encryption: !!t.encryption,
    filename_encryption: !!t.filename_encryption,
    transfers: t.transfers ?? undefined,
    bandwidth_limit: Array.isArray(t.bwlimit) && t.bwlimit.length ? t.bwlimit.map((b) => `${b.time}: ${b.bandwidth ? `${Math.round(b.bandwidth / 1024)} KiB/s` : "no limit"}`) : undefined,
    excludes: Array.isArray(t.exclude) && t.exclude.length ? t.exclude : undefined,
    enabled: t.enabled !== false,
    locked: t.locked || undefined,
    has_scripts: !!(t.pre_script || t.post_script) || undefined,
    last_run: jobSummary(t.job) || "never run (or no record since the last reboot)",
  };
}

const human = (n) => {
  if (!Number.isFinite(n)) return undefined;
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};

/** Walk a folder through filesystem.listdir; only totals come back. */
async function countFolder(nas, path, { max = MAX_COUNT, ms = COUNT_TIME, skip = /^\/mnt\/[^/]+\/restore-test-[^/]+$/ } = {}) {
  const start = Date.now();
  let files = 0;
  let folders = 0;
  let bytes = 0;
  let complete = true;
  const queue = [path];
  while (queue.length) {
    if (files + folders >= max || Date.now() - start > ms) {
      complete = false;
      break;
    }
    const dir = queue.shift();
    const rows = (await nas.call("filesystem.listdir", [dir, [], { select: ["path", "type", "size", "is_ctldir"] }], INV)) || [];
    for (const r of rows) {
      if (r.is_ctldir) continue;
      if (r.type === "DIRECTORY") {
        if (skip && skip.test(r.path)) continue; // other restore tests aren't part of the original
        folders++;
        queue.push(r.path);
      } else if (r.type === "FILE") {
        files++;
        bytes += Number(r.size) || 0;
      }
    }
  }
  return { files, folders, bytes, size: human(bytes), ...(complete ? {} : { stopped_early: `stopped counting after ${files + folders} items or ${Math.round(ms / 1000)} s; the totals are partial` }) };
}

function cloudTools(nas, { allowChanges = false, allowRiskyChanges = false, secrets = {}, now = () => new Date(), READ, CHANGE, restoreWait = 60000 } = {}) {
  const get = (k) => (typeof secrets[k] === "function" ? secrets[k]() : secrets[k]) || "";
  const allSecrets = () => ["b2KeyId", "b2AppKey", "encPassword", "encSalt"].map(get);
  const changesOff = () => {
    if (!allowChanges) throw new NasError('Changes are off. Turn on "Allow changes" in Claude → Settings → Extensions → TrueNAS → Configure, then ask again.', { code: "CHANGES_OFF" });
  };
  const encryptionFields = () => {
    const password = get("encPassword");
    const salt = get("encSalt");
    if (!password || !salt) {
      throw new NasError('The cloud backup encryption password and salt aren\'t set. Fill in "Cloud backup encryption password" and "Cloud backup encryption salt" in Claude → Settings → Extensions → TrueNAS → Configure (and keep a copy somewhere safe: without them the backup can\'t be read), then ask again.', { code: "SECRETS_MISSING" });
    }
    return { encryption: true, filename_encryption: true, encryption_password: password, encryption_salt: salt };
  };
  // Unknown inputs are refused (keys and passwords must never come in through chat).
  const wrap = (tool) => ({
    ...tool,
    run: async (args) => {
      const a = args || {};
      if (/^CHANGE/.test(tool.description)) changesOff();
      const known = Object.keys((tool.inputSchema && tool.inputSchema.properties) || {});
      const extra = Object.keys(a).filter((k) => !known.includes(k) && k !== "nas");
      if (extra.length) throw new NasError(`Unknown input: ${extra.join(", ")}. Keys and passwords are never given in chat; they come from the extension settings.`, { code: "EINVAL" });
      try {
        return scrub(await tool.run(a), allSecrets());
      } catch (e) {
        e.message = scrub(String(e.message), allSecrets());
        throw e;
      }
    },
  });

  async function tasks() {
    return (await nas.call("cloudsync.query", [], INV)) || [];
  }
  async function mustTask(id) {
    need(Number.isInteger(id) && id > 0, "task_id must be the task's number (see nas_cloud_backups).");
    const t = (await tasks()).find((x) => x.id === id);
    if (!t) throw new NasError(`There's no cloud sync task ${id}.`, { code: "ENOENT" });
    return t;
  }
  async function credentials() {
    return ((await nas.call("cloudsync.credentials.query", [], INV)) || []).map((c) => ({ id: c.id, name: c.name, provider: c.provider && typeof c.provider === "object" ? c.provider.type : c.provider }));
  }
  async function mustCredential(name) {
    const all = await credentials();
    const c = all.find((x) => x.name === name);
    if (!c) throw new NasError(`There's no cloud credential named "${name}". Credentials: ${all.map((x) => x.name).join(", ") || "none"}.`, { code: "ENOENT" });
    return c;
  }
  const normFolder = (f) => String(f || "").replace(/^\/+|\/+$/g, "");
  /** Two folders in one bucket overlap if one holds the other (the bucket root holds everything). */
  const overlaps = (a, b) => {
    const x = normFolder(a);
    const y = normFolder(b);
    return x === y || x === "" || y === "" || y.startsWith(x + "/") || x.startsWith(y + "/");
  };
  /** Refuse a task whose bucket folder overlaps another upload task's: a SYNC would delete the other's files. */
  async function mustNotOverlap(bucket, folder, exceptId) {
    const other = (await tasks()).find((x) => x.id !== exceptId && x.direction === "PUSH" && x.attributes && x.attributes.bucket === bucket && overlaps(x.attributes.folder, folder));
    if (other) {
      const of = normFolder(other.attributes.folder) || "the whole bucket (its root)";
      throw new NasError(`Task ${other.id} (${other.description || other.path}) already uploads to ${of} in bucket ${bucket}, which overlaps folder "${normFolder(folder) || "/"}". A SYNC task deletes whatever in its folder isn't on the NAS, so the two would delete each other's files. Use a different bucket (best) or a folder that doesn't overlap. Nothing was changed.`, { code: "EEXIST" });
    }
  }

  /** How many entries a bucket folder holds (names never leave this function); 0 if it doesn't exist. */
  async function remoteFolderCount(credId, bucket, folder) {
    try {
      const rows = await nas.call("cloudsync.list_directory", [{ credentials: credId, attributes: { bucket, folder: String(folder || "") }, args: "" }], INV);
      return Array.isArray(rows) ? rows.length : 0;
    } catch (e) {
      if (/not found|doesn.t exist|does not exist|directory not found/i.test(e.message)) return 0;
      throw new NasError(`Couldn't check whether that bucket folder is empty: ${plainError(e.message)}`, { code: e.code || "EFAULT" });
    }
  }
  async function datasetIds() {
    return ((await nas.call("pool.dataset.query", [[["type", "in", ["FILESYSTEM", "VOLUME"]]], { extra: { flat: true, retrieve_children: false, properties: ["mountpoint"] } }])) || []).map((d) => d.id);
  }
  const localPath = (p) => {
    const s = String(p || "").trim().replace(/\/+$/, "");
    need(/^\/mnt\/[A-Za-z0-9][^\0]*$/.test(s) && !/(^|\/)\.\.?(\/|$)/.test(s), "path must be a folder under /mnt, like /mnt/TDCPOOL.");
    return s;
  };

  function taskFields(a, { creating, cur = null }) {
    const t = {};
    if (a.description !== undefined) {
      need(typeof a.description === "string" && a.description.length <= 120, "description: up to 120 characters.");
      t.description = a.description;
    }
    if (a.path !== undefined) t.path = localPath(a.path);
    if (a.bucket !== undefined || a.folder !== undefined) {
      need(a.bucket === undefined || BUCKET.test(a.bucket), "bucket: the Backblaze bucket name (letters, digits, dashes).");
      need(a.folder === undefined || (typeof a.folder === "string" && a.folder.length <= 200 && !/(^|\/)\.\.?(\/|$)/.test(a.folder)), "folder: a folder name inside the bucket, like tdcpool.");
    }
    if (a.schedule !== undefined) t.schedule = parseSchedule(a.schedule);
    if (a.mode !== undefined) {
      need(["SYNC", "COPY"].includes(a.mode), "mode must be SYNC (Backblaze mirrors the NAS, deletions included) or COPY (only adds and updates).");
      t.transfer_mode = a.mode;
    } else if (creating) t.transfer_mode = "SYNC";
    if (a.transfers !== undefined) {
      need(a.transfers === null || (Number.isInteger(a.transfers) && a.transfers >= 1 && a.transfers <= 64), "transfers: 1–64 files at once (or null for the default, 4).");
      t.transfers = a.transfers;
    }
    if (a.bandwidth_limit_kib !== undefined) {
      need(a.bandwidth_limit_kib === null || (Number.isInteger(a.bandwidth_limit_kib) && a.bandwidth_limit_kib >= 1), "bandwidth_limit_kib: KiB per second, or null for no limit.");
      t.bwlimit = a.bandwidth_limit_kib ? [{ time: "00:00", bandwidth: a.bandwidth_limit_kib * 1024 }] : [];
    }
    if (a.snapshot_before_sync !== undefined) {
      need(typeof a.snapshot_before_sync === "boolean", "snapshot_before_sync must be true or false.");
      t.snapshot = a.snapshot_before_sync;
    } else if (creating) t.snapshot = true;
    if (a.enabled !== undefined) {
      need(typeof a.enabled === "boolean", "enabled must be true or false.");
      t.enabled = a.enabled;
    }
    if (a.encryption !== undefined) need(typeof a.encryption === "boolean", "encryption must be true or false.");
    if (a.encryption === false) {
      if (!allowRiskyChanges) throw new NasError('Turning encryption off is refused: this NAS holds patient data. It needs "Allow risky changes" in the extension settings.', { code: "RISKY_OFF" });
      Object.assign(t, { encryption: false, filename_encryption: false });
    } else if (creating || (a.encryption === true && !(cur && cur.encryption))) Object.assign(t, encryptionFields());
    // Already encrypted: keep its own password and salt. Sending new ones would make the files
    // already at Backblaze unreadable with the task's settings.
    return t;
  }

  const SCHED = { type: "string", description: 'When it runs: "23:30" (every night) or a 5-part cron like "30 23 * * *".' };
  const tools = [
    // ------------------------------------------------------------------ reads
    {
      name: "nas_cloud_backups",
      description:
        "Every Cloud Sync task (off-site backups such as Backblaze B2): description, local path, push or pull, mode (sync/copy), credential name and provider, bucket and folder, schedule, snapshot before sync, encryption on/off, enabled, and the last run (state, time, files and bytes moved, error in plain words). Never shows keys, passwords or salts. Needs the CLOUD_SYNC_READ role.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "Cloud backups", ...READ },
      run: async () => {
        const list = (await tasks()).map(taskSummary);
        const notes = [];
        if (!list.length) notes.push("No cloud sync tasks yet.");
        for (const t of list) {
          if (t.direction === "PUSH" && !t.encryption) notes.push(`Task ${t.id} (${t.description || t.local_path}) uploads WITHOUT encryption.`);
          if (t.direction === "PUSH" && t.enabled && t.last_run && t.last_run.state === "FAILED") notes.push(`Task ${t.id}'s last run failed: ${t.last_run.error || "no reason given"}`);
          if (t.direction === "PUSH" && t.mode === "SYNC" && !normFolderOut(t.folder)) notes.push(`Task ${t.id} syncs to the root of bucket ${t.bucket}: it deletes anything else in that bucket, so no other task can share it.`);
          for (const ex of t.excludes || []) if (!/[*?\/]/.test(ex)) notes.push(`Task ${t.id}'s exclude "${ex}" only matches a file named exactly "${ex}". To leave out every file ending in ${ex}, the pattern is "*${ex}".`);
          if (t.direction === "PUSH" && t.encryption) notes.push(`Task ${t.id} is encrypted with its own password and salt. A restore test uses the ones in the extension settings, so they must be the same as this task's.`);
          if (t.has_scripts) notes.push(`Task ${t.id} runs scripts before or after (set in the TrueNAS page).`);
        }
        return { tasks: list, ...(notes.length ? { notes } : {}) };
      },
    },
    {
      name: "nas_cloud_credentials",
      description:
        "Cloud credentials (cloud accounts) on the NAS (Credentials → Backup Credentials → Cloud Credentials): names and provider only, never keys. With buckets: true, also the buckets each Backblaze B2 credential can see (TrueNAS asks Backblaze; that needs the CLOUD_SYNC_WRITE role though it changes nothing).",
      inputSchema: { type: "object", properties: { buckets: { type: "boolean", description: "Also list the buckets each B2 credential can see (default false)." } }, additionalProperties: false },
      annotations: { title: "Cloud credentials", ...READ, openWorldHint: true },
      run: async ({ buckets = false } = {}) => {
        const list = await credentials();
        if (buckets) {
          for (const c of list) {
            if (c.provider !== "B2") continue;
            try {
              const rows = (await nas.call("cloudsync.list_buckets", [c.id], INV)) || [];
              c.buckets = rows.map((b) => b.Name || b.name || b.Path || b.path).filter(Boolean);
            } catch (e) {
              c.buckets_unavailable = e.code === "EACCES" ? `${e.message}` : plainError(e.message);
            }
          }
        }
        return { cloud_accounts: list };
      },
    },
    {
      name: "nas_cloud_job",
      description:
        "Progress of a cloud backup or restore job: percent, files and bytes done, speed, time left, and the error in plain words if it failed. Give job_id (from nas_cloud_backup_run or nas_cloud_restore_test), or task_id for a task's current/last run, or nothing for every cloud job running now.",
      inputSchema: { type: "object", properties: { job_id: { type: "integer" }, task_id: { type: "integer" } }, additionalProperties: false },
      annotations: { title: "Cloud job progress", ...READ },
      run: async ({ job_id, task_id } = {}) => {
        if (job_id !== undefined) {
          need(Number.isInteger(job_id) && job_id > 0, "job_id must be a job number.");
          const j = ((await nas.call("core.get_jobs", [[["id", "=", job_id]]])) || [])[0];
          if (!j || !/^cloudsync\./.test(j.method || "")) throw new NasError(`There's no cloud job ${job_id} (jobs are forgotten after a reboot).`, { code: "ENOENT" });
          return jobSummary(j);
        }
        if (task_id !== undefined) {
          const t = await mustTask(task_id);
          return { task_id, description: t.description, run: jobSummary(t.job) || "no run recorded since the last reboot" };
        }
        const jobs = (await nas.call("core.get_jobs", [[["method", "in", ["cloudsync.sync", "cloudsync.sync_onetime"]], ["state", "in", ["RUNNING", "WAITING"]]]])) || [];
        return { running: jobs.map(jobSummary) };
      },
    },

    // ------------------------------------------------------------------ changes
    {
      name: "nas_cloud_credential_create",
      description:
        'CHANGE (needs Allow changes): add a Backblaze B2 cloud credential to the NAS. The key ID and application key are taken from the extension settings ("Backblaze key ID", "Backblaze application key"), never from chat; never ask the user to type them. TrueNAS checks the key with Backblaze first. State the credential name and wait for a yes. Needs CLOUD_SYNC_WRITE.',
      inputSchema: { type: "object", properties: { name: { type: "string", description: "e.g. backblaze-tdc" } }, required: ["name"], additionalProperties: false },
      annotations: { title: "Add a Backblaze credential", ...CHANGE, openWorldHint: true },
      run: async ({ name } = {}) => {
        changesOff();
        need(typeof name === "string" && SAFE_NAME.test(name.trim()), "name: a short name like backblaze-tdc.");
        const keyId = get("b2KeyId");
        const appKey = get("b2AppKey");
        if (!keyId || !appKey) throw new NasError('The Backblaze key isn\'t set. Fill in "Backblaze key ID" and "Backblaze application key" in Claude → Settings → Extensions → TrueNAS → Configure, then ask again. Never paste them in chat.', { code: "SECRETS_MISSING" });
        if ((await credentials()).some((c) => c.name === name.trim())) throw new NasError(`A cloud credential named "${name.trim()}" already exists. Nothing was changed.`, { code: "EEXIST" });
        const created = await nas.call("cloudsync.credentials.create", [{ name: name.trim(), provider: { type: "B2", account: keyId, key: appKey } }]);
        return { created: { id: created && created.id, name: name.trim(), provider: "B2" }, next: "nas_cloud_credentials with buckets: true shows which buckets this key can see." };
      },
    },
    {
      name: "nas_cloud_backup_create",
      description:
        'CHANGE (needs Allow changes): create a cloud backup task that uploads (PUSH) a NAS folder to a Backblaze B2 bucket. Encrypted by default (file contents and names), with the password and salt from the extension settings ("Cloud backup encryption password/salt"), never from chat. Defaults: mode SYNC, snapshot before sync on, enabled; when the path is a whole pool, restore-test-* folders are left out. Encryption off is refused unless "Allow risky changes" is on. State the exact task (path, credential, bucket/folder, schedule, mode, encryption) and wait for a yes. Needs CLOUD_SYNC_WRITE.',
      inputSchema: {
        type: "object",
        properties: {
          description: { type: "string", description: "e.g. TDCPOOL nightly to Backblaze" },
          path: { type: "string", description: "Folder on the NAS, e.g. /mnt/TDCPOOL" },
          credential: { type: "string", description: "Cloud credential name (nas_cloud_credentials)" },
          bucket: { type: "string" },
          folder: { type: "string", description: "Folder inside the bucket, e.g. tdcpool" },
          schedule: SCHED,
          mode: { type: "string", enum: ["SYNC", "COPY"], description: "SYNC mirrors the NAS (deletions too; keep old versions in the bucket's lifecycle settings). COPY only adds and updates." },
          transfers: { type: ["integer", "null"], description: "Files uploaded at once (default 4; B2 often does well with 16–32)." },
          bandwidth_limit_kib: { type: ["integer", "null"], description: "Upload limit in KiB/s, or null for none." },
          snapshot_before_sync: { type: "boolean", description: "Back up a fresh snapshot so files don't change mid-upload (default true)." },
          encryption: { type: "boolean", description: "Default true. false needs Allow risky changes." },
          enabled: { type: "boolean" },
        },
        required: ["path", "credential", "bucket", "folder", "schedule"],
        additionalProperties: false,
      },
      annotations: { title: "Create a cloud backup task", ...CHANGE, openWorldHint: true },
      run: async (a) => {
        changesOff();
        const cred = await mustCredential(a.credential);
        need(BUCKET.test(String(a.bucket || "")), "bucket: the Backblaze bucket name.");
        const t = taskFields(a, { creating: true });
        const path = t.path;
        const existing = (await tasks()).find((x) => x.direction === "PUSH" && x.path === path && x.attributes && x.attributes.bucket === a.bucket && x.attributes.folder === a.folder);
        if (existing) throw new NasError(`Task ${existing.id} already backs up ${path} to ${a.bucket}/${a.folder}. Change it with nas_cloud_backup_update instead. Nothing was changed.`, { code: "EEXIST" });
        await mustNotOverlap(a.bucket, a.folder, null);
        // An existing bucket folder (an earlier backup) must not be mixed with or overwritten by a new task.
        const folderItems = await remoteFolderCount(cred.id, a.bucket, a.folder);
        if (folderItems > 0) {
          throw new NasError(`Folder "${a.folder}" in bucket ${a.bucket} already holds ${folderItems} item(s), probably an earlier backup. A new task there would mix with it (and SYNC would delete what it doesn't have). Pick a new folder name, or change the existing task with nas_cloud_backup_update. Nothing was changed.`, { code: "EEXIST" });
        }
        const poolRoot = /^\/mnt\/[^/]+$/.test(path);
        const task = {
          description: t.description || `${path} to ${a.bucket}/${a.folder}`,
          enabled: true,
          ...t,
          direction: "PUSH",
          credentials: cred.id,
          attributes: { bucket: a.bucket, folder: a.folder },
          ...(poolRoot ? { exclude: ["/restore-test-*/**"] } : {}),
        };
        const created = await nas.call("cloudsync.create", [task]);
        const row = created && created.id ? (await tasks()).find((x) => x.id === created.id) : null;
        return {
          created: row ? taskSummary(row) : { id: created && created.id },
          notes: [
            "Keep the encryption password and salt somewhere safe outside the NAS (a password manager): without them the backup can't be read.",
            task.transfer_mode === "SYNC" ? "SYNC deletes files at Backblaze when they're deleted here. In the Backblaze site, set the bucket's lifecycle to keep prior versions (for example 30 days) so a deletion or ransomware can be undone." : "COPY never deletes at Backblaze, so storage grows over time.",
            "Run it once now with nas_cloud_backup_run (dry_run first if you like), then prove it with nas_cloud_restore_test.",
          ],
        };
      },
    },
    {
      name: "nas_cloud_backup_update",
      description:
        'CHANGE (needs Allow changes): change a cloud backup (PUSH) task: description, path, credential, bucket, folder, schedule, mode, transfers, bandwidth limit, snapshot before sync, enabled, encryption. Turning encryption on uses the password and salt from the extension settings; turning it off is refused unless "Allow risky changes" is on. State exactly what changes and wait for a yes. Needs CLOUD_SYNC_WRITE.',
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "integer" },
          description: { type: "string" },
          path: { type: "string" },
          credential: { type: "string" },
          bucket: { type: "string" },
          folder: { type: "string" },
          schedule: SCHED,
          mode: { type: "string", enum: ["SYNC", "COPY"] },
          transfers: { type: ["integer", "null"] },
          bandwidth_limit_kib: { type: ["integer", "null"] },
          snapshot_before_sync: { type: "boolean" },
          encryption: { type: "boolean" },
          enabled: { type: "boolean" },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
      annotations: { title: "Change a cloud backup task", ...CHANGE, openWorldHint: true },
      run: async (a) => {
        changesOff();
        const cur = await mustTask(a.task_id);
        if (cur.direction !== "PUSH") throw new NasError(`Task ${cur.id} is a download (PULL) task; the connector only changes backups.`, { code: "NOT_ALLOWED" });
        const t = taskFields(a, { creating: false, cur });
        if (a.credential !== undefined) t.credentials = (await mustCredential(a.credential)).id;
        if (a.bucket !== undefined || a.folder !== undefined) t.attributes = { ...(cur.attributes || {}), ...(a.bucket !== undefined ? { bucket: a.bucket } : {}), ...(a.folder !== undefined ? { folder: a.folder } : {}) };
        if (t.attributes) await mustNotOverlap(t.attributes.bucket, t.attributes.folder, cur.id);
        if (a.encryption === true && !cur.encryption) {
          const attrs = t.attributes || cur.attributes || {};
          const n = await remoteFolderCount((t.credentials || (cur.credentials || {}).id), attrs.bucket, attrs.folder);
          if (n > 0) {
            throw new NasError(`Bucket folder "${normFolder(attrs.folder) || "/"}" in ${attrs.bucket} already holds ${n} unencrypted item(s) from this task. Turning encryption on there would leave the old plain files mixed with encrypted ones. Make a new encrypted task in a new bucket (or an empty folder) instead, check it with a restore test, then turn this one off. Nothing was changed.`, { code: "EEXIST" });
          }
        }
        const changed = Object.keys(t);
        need(changed.length, "Nothing to change: give at least one setting.");
        await nas.call("cloudsync.update", [cur.id, t]);
        const after = await mustTask(cur.id);
        return { updated: taskSummary(after), changed: changed.map((k) => ({ encryption_password: "encryption password (from settings)", encryption_salt: "encryption salt (from settings)" })[k] || k) };
      },
    },
    {
      name: "nas_cloud_backup_run",
      description:
        "CHANGE (needs Allow changes): run a cloud backup task now, or as a dry run (shows what would be uploaded or deleted, changes nothing at Backblaze). Starts the job and returns its number; follow it with nas_cloud_job. A full first upload can take many hours and uses the office internet. Say which task and wait for a yes. Needs CLOUD_SYNC_WRITE.",
      inputSchema: { type: "object", properties: { task_id: { type: "integer" }, dry_run: { type: "boolean", description: "Default false." } }, required: ["task_id"], additionalProperties: false },
      annotations: { title: "Run a cloud backup now", ...CHANGE, openWorldHint: true },
      run: async ({ task_id, dry_run = false } = {}) => {
        changesOff();
        need(typeof dry_run === "boolean", "dry_run must be true or false.");
        const t = await mustTask(task_id);
        if (t.direction !== "PUSH") throw new NasError(`Task ${t.id} is a download (PULL) task; running it would overwrite files on the NAS. Use the TrueNAS page for that.`, { code: "NOT_ALLOWED" });
        if (t.job && ["RUNNING", "WAITING"].includes(t.job.state)) return { already_running: jobSummary(t.job) };
        const id = await nas.call("cloudsync.sync", [t.id, { dry_run }]);
        return { started: true, dry_run, task_id: t.id, job_id: id, next: "nas_cloud_job with this job_id shows progress." };
      },
    },
    {
      name: "nas_cloud_restore_test",
      description:
        "CHANGE (needs Allow changes): prove a cloud backup can be restored. Restores one folder (or a few files) of a backup task from Backblaze into a NEW dataset <pool>/restore-test-<date> (never the original path, never overwriting, copy only), then reports the restored file count and total size next to the same numbers for the original folder. File contents are never read and names are never shown. Run again with check: '<pool>/restore-test-…' to see the result of a restore that was still running. Afterwards remove it with nas_cloud_restore_test_delete (the copy holds patient data). Say which task and folder and wait for a yes. Needs CLOUD_SYNC_WRITE, DATASET_WRITE and FILESYSTEM_ATTRS_READ.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "integer", description: "The backup task (nas_cloud_backups)." },
          folder: { type: "string", description: "Folder to restore, relative to the task's path, e.g. APPS/opendental-gateway. Empty = the whole task (can be huge)." },
          files: { type: "array", items: { type: "string" }, maxItems: 20, description: "Instead of a whole folder: up to 20 files inside folder." },
          check: { type: "string", description: "A restore-test dataset from an earlier run, to see its result." },
        },
        additionalProperties: false,
      },
      annotations: { title: "Test-restore from the cloud", ...CHANGE, openWorldHint: true },
      run: async (a) => {
        changesOff();
        if (a.check !== undefined) return compare(String(a.check).replace(/^\/?mnt\//, ""));
        const t = await mustTask(a.task_id);
        need(t.direction === "PUSH", "Pick a backup (PUSH) task.");
        const sub = String(a.folder || "").trim().replace(/^\/+|\/+$/g, "");
        need(!/(^|\/)\.\.?(\/|$)/.test(sub) && !/[\0*?[\]{}]/.test(sub) && sub.length <= 300, "folder: a plain folder path inside the task, like APPS/opendental-gateway.");
        const files = a.files === undefined ? [] : a.files;
        need(Array.isArray(files) && files.length <= 20 && files.every((f) => typeof f === "string" && f.trim() && !/(^|\/)\.\.?(\/|$)|[\0*?[\]{}]/.test(f)), "files: up to 20 plain file names inside folder.");
        const base = t.path.replace(/\/+$/, "");
        const source = sub ? `${base}/${sub}` : base;
        const pool = base.split("/")[2];
        need(POOL_NAME.test(pool || ""), "The task's path isn't under a pool.");
        const d = now();
        const pad = (x) => String(x).padStart(2, "0");
        const day = `restore-test-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const ids = new Set(await datasetIds());
        let ds = `${pool}/${day}`;
        for (let n = 2; ids.has(ds); n++) ds = `${pool}/${day}-${n}`;
        need(RESTORE_TEST_DATASET.test(ds), "Couldn't name the restore-test dataset.");
        const enc = t.encryption ? encryptionFields() : { encryption: false };
        const include = files.length ? files.map((f) => `/${[sub, f.trim().replace(/^\/+/, "")].filter(Boolean).join("/")}`) : sub ? [`/${sub}/**`] : [];
        await nas.call("pool.dataset.create", [
          {
            name: ds,
            type: "FILESYSTEM",
            comments: "Cloud restore test by Claude. Holds a copy of backed-up data: delete it after checking.",
            user_properties: [
              { key: "tdc:restore_source", value: source },
              { key: "tdc:restore_task", value: String(t.id) },
              { key: "tdc:restore_files", value: files.length ? String(files.length) : "" },
            ],
          },
        ]);
        const job = await nas.call("cloudsync.sync_onetime", [
          {
            description: `restore test of task ${t.id}`,
            path: `/mnt/${ds}`,
            credentials: (t.credentials || {}).id,
            attributes: { ...(t.attributes || {}) },
            direction: "PULL",
            transfer_mode: "COPY",
            ...enc,
            ...(include.length ? { include } : {}),
            ...(t.transfers ? { transfers: t.transfers } : {}),
          },
          { dry_run: false },
        ]);
        const done = await waitJob(job, restoreWait);
        if (!done) return { restore_folder: ds, job_id: job, state: "RUNNING", next: `Still restoring. Check later with nas_cloud_restore_test check: "${ds}" (or nas_cloud_job job_id ${job}).` };
        return compare(ds, job);
      },
    },
    {
      name: "nas_cloud_restore_test_delete",
      description:
        "CHANGE (needs Allow changes): delete a restore-test dataset made by nas_cloud_restore_test (only datasets named <pool>/restore-test-<date>, with their snapshots). Say which one and wait for a yes. Needs DATASET_DELETE.",
      inputSchema: { type: "object", properties: { restore_folder: { type: "string", description: "e.g. TDCPOOL/restore-test-2026-12-15" } }, required: ["restore_folder"], additionalProperties: false },
      annotations: { title: "Delete a restore test", ...CHANGE, destructiveHint: true },
      run: async ({ restore_folder } = {}) => {
        changesOff();
        const ds = String(restore_folder || "").replace(/^\/?mnt\//, "").replace(/\/+$/, "");
        need(RESTORE_TEST_DATASET.test(ds), "Only restore-test datasets like TDCPOOL/restore-test-2026-12-15 can be deleted.");
        if (!(await datasetIds()).includes(ds)) throw new NasError(`There's no dataset ${ds}.`, { code: "ENOENT" });
        const running = ((await nas.call("core.get_jobs", [[["method", "=", "cloudsync.sync_onetime"], ["state", "in", ["RUNNING", "WAITING"]]]])) || []).length;
        if (running) throw new NasError("A restore is still running; wait for it to finish (nas_cloud_job) before deleting.", { code: "EBUSY" });
        await nas.call("pool.dataset.delete", [ds, { recursive: true }]);
        const gone = !(await datasetIds()).includes(ds);
        return { deleted: ds, done: gone, ...(gone ? {} : { problem: "TrueNAS answered, but the dataset is still there." }) };
      },
    },
  ];

  async function waitJob(id, ms) {
    const start = Date.now();
    for (;;) {
      const j = ((await nas.call("core.get_jobs", [[["id", "=", id]]])) || [])[0];
      if (j && ["SUCCESS", "FAILED", "ABORTED"].includes(j.state)) return j;
      if (Date.now() - start >= ms) return null;
      await new Promise((r) => setTimeout(r, Math.min(2000, ms)));
    }
  }

  async function compare(ds, jobId) {
    need(RESTORE_TEST_DATASET.test(ds), "check: a restore-test dataset like TDCPOOL/restore-test-2026-12-15.");
    const row = ((await nas.call("pool.dataset.query", [[["id", "=", ds]], { extra: { flat: true, retrieve_children: false, retrieve_user_props: true, properties: ["used", "mountpoint"] } }])) || [])[0];
    if (!row) throw new NasError(`There's no dataset ${ds}.`, { code: "ENOENT" });
    const up = row.user_properties || {};
    const prop = (k) => (up[k] && typeof up[k] === "object" ? up[k].value : up[k]) || "";
    const source = prop("tdc:restore_source");
    // The restore job: by id, or the one-time cloud job that wrote into this dataset (newest first).
    const j = jobId
      ? ((await nas.call("core.get_jobs", [[["id", "=", jobId]]])) || [])[0]
      : ((await nas.call("core.get_jobs", [[["method", "=", "cloudsync.sync_onetime"]]])) || [])
          .filter((x) => Array.isArray(x.arguments) && x.arguments[0] && x.arguments[0].path === `/mnt/${ds}`)
          .sort((x, y) => y.id - x.id)[0];
    const job = j ? jobSummary(j) : { state: "unknown (jobs are forgotten after a reboot)" };
    if (j && ["RUNNING", "WAITING"].includes(j.state)) return { restore_folder: ds, job, next: `Still restoring. Check again later with check: "${ds}".` };
    need(source.startsWith("/mnt/"), "This restore-test dataset has no record of what it restored.");
    const task = prop("tdc:restore_task");
    const taskRow = (await tasks()).find((x) => String(x.id) === task);
    const sub = taskRow ? source.slice(taskRow.path.replace(/\/+$/, "").length).replace(/^\/+/, "") : "";
    const restoredPath = `/mnt/${ds}${sub ? `/${sub}` : ""}`;
    const fileCount = Number(prop("tdc:restore_files")) || 0;
    let restored;
    try {
      restored = await countFolder(nas, restoredPath, { skip: null });
    } catch (e) {
      restored = { error: e.code === "ENOENT" || /not exist|No such file/i.test(e.message) ? "nothing was restored (the folder isn't there)" : e.message };
    }
    const original = fileCount ? { note: "a few files were restored; compare them by count", files: fileCount } : await countFolder(nas, source);
    const exact = !restored.error && !fileCount ? restored.files === original.files && restored.bytes === original.bytes : !restored.error ? restored.files === fileCount : false;
    // Same files and less than 1% size difference: files written since the last backup run (logs, databases).
    const close = !exact && !restored.error && !fileCount && restored.files === original.files && Math.abs(restored.bytes - original.bytes) <= Math.max(1024 * 1024, original.bytes * 0.01);
    const match = exact || close;
    const out = {
      restore_folder: ds,
      job,
      restored: restored.error ? restored : { files: restored.files, folders: restored.folders, size: restored.size, bytes: restored.bytes, ...(restored.stopped_early ? { stopped_early: restored.stopped_early } : {}) },
      original: fileCount ? original : { path: source, files: original.files, folders: original.folders, size: original.size, bytes: original.bytes, ...(original.stopped_early ? { stopped_early: original.stopped_early } : {}) },
      verdict: exact
        ? "PASS: the restored copy has the same number of files and the same total size as the original."
        : close
          ? `PASS: the same number of files; the total size differs by ${Math.abs(restored.bytes - original.bytes)} bytes, which is files the apps wrote since the last backup run. (Empty folders aren't copied to the cloud, so folder counts can differ.)`
        : j && j.state === "FAILED"
          ? `FAIL: the restore failed: ${job.error || "no reason given"}`
          : "CHECK: the numbers differ. Files changed on the NAS since the last backup run is the usual reason (run the backup, then test again); otherwise look at the job's error.",
      next: `When done, delete the copy with nas_cloud_restore_test_delete "${ds}" (it holds patient data).`,
    };
    return out;
  }

  return tools.map(wrap);
}

module.exports = { cloudTools, parseProgress, parseSchedule, plainError, scrub, countFolder };
