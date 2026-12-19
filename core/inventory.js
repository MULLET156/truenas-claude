"use strict";
/**
 * nas_inventory: everything needed to rebuild a TrueNAS on a fresh install, read-only.
 *
 * Works on SCALE 22.12 – 24.10 (legacy /websocket, apps on Kubernetes or Docker) and on
 * 25.04 – 27 (/api/current). Each section is read on its own: a section the NAS doesn't
 * have, or the Claude user's role doesn't allow, is reported as "unavailable" and the
 * rest still comes back.
 *
 * Safety: every row is reduced to a fixed list of safe fields (pick) before it leaves this
 * file; secrets never get that far. Results still go through core/redact.js afterwards.
 */

const SECTIONS = ["system", "storage", "datasets", "permissions", "shares", "accounts", "services", "apps", "data_protection", "network", "certificates"];
const MAX_ACL = 60;
const MAX_DATASETS = 400;
const INV = { inventory: true };

/** Read a.b.c from an object. */
function dig(o, path) {
  for (const k of path.split(".")) {
    if (o === null || o === undefined || typeof o !== "object") return undefined;
    o = o[k];
  }
  return o;
}

/** Keep only these fields ("a.b" reads nested, stored under "a.b"; "out:a.b" renames). */
function pick(row, fields) {
  const out = {};
  if (!row || typeof row !== "object") return out;
  for (const f of fields) {
    const [name, path] = f.includes(":") ? f.split(":") : [f, f];
    const v = dig(row, path);
    if (v !== undefined && v !== null && v !== "") out[name] = v;
  }
  return out;
}

/** A ZFS property as TrueNAS returns it ({ value, rawvalue, parsed }) -> its shown value. */
const pv = (p) => (p && typeof p === "object" ? (p.value !== undefined ? p.value : p.rawvalue) : p);

const toIso = (d) => (d && d.$date ? new Date(d.$date).toISOString() : d === null || d === undefined || d === "" ? undefined : String(d));

function cron(c) {
  if (!c || typeof c !== "object") return undefined;
  return ["minute", "hour", "dom", "month", "dow"].map((k) => String(c[k] ?? "*")).join(" ") + (c.begin && c.end && !(c.begin === "00:00" && c.end === "23:59") ? ` (between ${c.begin} and ${c.end})` : "");
}

function human(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return undefined;
  const u = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++;
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
}

/** Datasets the apps system manages itself: listed as a count, not one by one. */
const APP_INTERNAL = /(^|\/)(ix-applications|\.ix-apps|ix-apps)(\/|$)|(^|\/)\.system(\/|$)/;

/** A vdev tree -> { type, disks, status } (disks by name). */
function vdev(v) {
  const disksOf = (n) => (n.type === "DISK" ? [n.disk || n.device || n.name] : (n.children || []).flatMap(disksOf));
  return pick({ type: v.type, status: v.status, disks: disksOf(v).filter(Boolean) }, ["type", "status", "disks"]);
}

/**
 * Chart (SCALE 22.12 – 24.04) settings -> only what a rebuild needs and isn't secret:
 * /mnt host paths (with where they're used), port numbers, the container image.
 */
function chartEssentials(config) {
  const host_paths = [];
  const ports = [];
  const walk = (v, path, depth) => {
    if (depth > 12 || v === null || v === undefined) return;
    if (typeof v === "string") {
      if (/^\/mnt\/[^\0]+$/.test(v) && host_paths.length < 50) host_paths.push({ path: v, used_for: path.join(".") });
      return;
    }
    if (typeof v === "number") {
      const key = String(path[path.length - 1] || "");
      if (/port/i.test(key) && !/pass|secret|key|token/i.test(path.join(".")) && v > 0 && v < 65536 && ports.length < 50) ports.push({ port: v, used_for: path.join(".") });
      return;
    }
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...path, String(i)], depth + 1));
    else if (typeof v === "object") for (const [k, x] of Object.entries(v)) if (!/^(env|environment|environmentVariables|extraEnv|envList|secrets?)$/i.test(k)) walk(x, [...path, k], depth + 1);
  };
  walk(config || {}, [], 0);
  const repo = dig(config, "image.repository");
  const tag = dig(config, "image.tag");
  return {
    ...(typeof repo === "string" ? { image: typeof tag === "string" ? `${repo}:${tag}` : repo } : {}),
    host_paths,
    ports,
  };
}

/** One ACL entry (simplified NFSv4 or POSIX) -> short form. */
function aclEntry(e) {
  const perms = e.perms && typeof e.perms === "object" ? e.perms.BASIC || Object.keys(e.perms).filter((k) => e.perms[k] === true) : e.perms;
  const flags = e.flags && typeof e.flags === "object" ? e.flags.BASIC || Object.keys(e.flags).filter((k) => e.flags[k] === true) : e.flags;
  return pick({ tag: e.tag, who: e.who, id: e.id, type: e.type, perms, flags, default: e.default || undefined }, ["tag", "who", "id", "type", "perms", "flags", "default"]);
}

async function runInventory(nas, { sections } = {}) {
  const want = new Set(sections && sections.length ? sections : SECTIONS);
  const out = { truenas: null, api: null, sections: [...want] };
  const unavailable = {};
  const findings = [];
  const read = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      unavailable[label] = e.message || String(e);
      return undefined;
    }
  };
  const call = (m, p = []) => nas.call(m, p, INV);

  await nas.ensure();
  const legacy = typeof nas.isLegacy === "function" && nas.isLegacy();
  const version = await read("version", () => nas.call("system.version"));
  out.truenas = version || null;
  out.api = legacy ? "older /websocket API (read-only)" : "/api/current";
  if (legacy) findings.push(`This is ${version || "an older TrueNAS"}: the connector only reads it. Use this inventory to rebuild on the new install.`);

  // ------------------------------------------------------------------ system
  if (want.has("system")) {
    out.system = await read("system", async () => {
      const info = await nas.call("system.info");
      const general = await nas.call("system.general.config").catch(() => null);
      return {
        ...pick(info, ["hostname", "version", "model", "cores", "physical_cores", "ecc_memory", "timezone", "uptime"]),
        memory: human(info && info.physmem),
        ...(general ? { general: pick(general, ["timezone", "language", "kbdmap", "ui_port", "ui_httpsport", "ui_httpsredirect", "usage_collection"]) } : {}),
      };
    });
  }

  // ------------------------------------------------------------------ storage
  let pools = [];
  if (want.has("storage") || want.has("data_protection")) {
    pools = (await read("pools", () => nas.call("pool.query"))) || [];
  }
  if (want.has("storage")) {
    out.pools = pools.map((p) => {
      const topo = p.topology || {};
      const size = Number(p.size);
      const used = Number(p.allocated);
      const pct = size > 0 && Number.isFinite(used) ? Math.round((used / size) * 100) : null;
      const layout = Object.fromEntries(["data", "log", "cache", "spare", "special", "dedup"].filter((k) => (topo[k] || []).length).map((k) => [k, topo[k].map(vdev)]));
      const dataTypes = (topo.data || []).map((v) => v.type);
      if (dataTypes.some((t) => t === "DISK" || t === "STRIPE")) findings.push(`Pool ${p.name} has a vdev with no redundancy (a single disk or stripe): one disk failure loses the pool. Plan a mirror or RAIDZ for the rebuild.`);
      if (pct !== null && pct >= 80) findings.push(`Pool ${p.name} is ${pct}% full. ZFS slows down past about 80%; free space or add disks.`);
      if (p.healthy === false || (p.status && p.status !== "ONLINE")) findings.push(`Pool ${p.name} is ${p.status || "not healthy"}. Fix this before reinstalling.`);
      return {
        ...pick(p, ["name", "status", "healthy", "autotrim:autotrim.value", "last_scan:scan.function", "last_scan_state:scan.state", "last_scan_errors:scan.errors"]),
        size: human(p.size),
        used: human(p.allocated),
        free: human(p.free),
        used_percent: pct,
        last_scrub_end: toIso(dig(p, "scan.end_time")),
        layout,
      };
    });
    out.disks = await read("disks", async () => {
      const rows = (await nas.call("disk.query", [[], { extra: { pools: true } }]).catch(() => nas.call("disk.query"))) || [];
      return rows.map((d) => ({ ...pick(d, ["name", "serial", "model", "type", "rotationrate", "pool", "hddstandby", "togglesmart"]), size: human(d.size) }));
    });
    const appsPool = await read("apps_pool", async () => {
      try {
        const d = await nas.call("docker.config");
        return { system: "Docker", ...pick(d, ["pool", "nvidia"]) };
      } catch (e) {
        if (e.code !== "METHOD_NOT_FOUND" && e.code !== "NOT_ALLOWED") throw e;
      }
      const k = await call("kubernetes.config");
      return { system: "Kubernetes (k3s)", ...pick(k, ["pool"]) };
    });
    if (appsPool) out.apps_pool = appsPool;
  }

  // ------------------------------------------------------------------ datasets
  let datasets = [];
  if (want.has("datasets") || want.has("permissions") || want.has("data_protection")) {
    const props = ["type", "used", "available", "quota", "refquota", "reservation", "refreservation", "compression", "recordsize", "volsize", "volblocksize", "atime", "sync", "dedup", "copies", "readonly", "exec", "snapdir", "acltype", "aclmode", "xattr", "casesensitivity", "special_small_block_size", "encryption", "encryptionroot", "keystatus", "keyformat", "mountpoint", "share_type"];
    const rows =
      (await read("datasets", () =>
        nas.call("pool.dataset.query", [[["type", "in", ["FILESYSTEM", "VOLUME"]]], { extra: { flat: true, retrieve_children: false, properties: props.filter((x) => x !== "type" && x !== "share_type") } }]).catch((e) => {
          if (e.code !== "EINVAL") throw e;
          return nas.call("pool.dataset.query", [[], { extra: { flat: true } }]); // older TrueNAS without extra.properties (children come with it)
        })
      )) || [];
    const internal = rows.filter((d) => APP_INTERNAL.test(d.id));
    datasets = rows
      .filter((d) => !APP_INTERNAL.test(d.id))
      .map((d) => {
        const o = { id: d.id, type: d.type };
        for (const k of props) {
          if (k === "type") continue;
          const v = pv(d[k]);
          if (v !== undefined && v !== null && v !== "" && v !== "none" && v !== "0" && v !== "0B" && !(k === "encryption" && v === "off")) o[k] = v;
        }
        if (d.encrypted) o.encrypted = true;
        if (d.encryption_root) o.encryptionroot = d.encryption_root;
        if (d.key_format && pv(d.key_format)) o.keyformat = pv(d.key_format);
        if (typeof d.locked === "boolean" && d.locked) o.locked = true;
        if (d.comments && pv(d.comments)) o.comments = pv(d.comments);
        return o;
      });
    if (want.has("datasets")) {
      out.datasets = datasets.slice(0, MAX_DATASETS);
      if (datasets.length > MAX_DATASETS) out.datasets_cut = `${datasets.length - MAX_DATASETS} more not shown`;
      if (internal.length) out.app_system_datasets = `${internal.length} datasets the apps system manages itself (ix-applications / .ix-apps / .system), not listed`;
      const zvols = datasets.filter((d) => d.type === "VOLUME");
      if (zvols.length) out.zvols = zvols.map((z) => pick(z, ["id", "volsize", "volblocksize", "compression", "sync"]));
      const enc = [...new Set(datasets.filter((d) => d.encryptionroot || d.encrypted).map((d) => d.encryptionroot || d.id))];
      if (enc.length) findings.push(`Encrypted datasets (${enc.join(", ")}): download the pool's encryption keys (Storage → pool → Export keys) or have the passphrases BEFORE reinstalling, or the data can't be unlocked on the new install.`);
      const noComp = datasets.filter((d) => /^off$/i.test(String(d.compression || "")));
      if (noComp.length) findings.push(`Compression is off on ${noComp.map((d) => d.id).slice(0, 10).join(", ")}${noComp.length > 10 ? " …" : ""}. LZ4 (or ZSTD) is almost always faster and saves space.`);
      const dedup = datasets.filter((d) => d.dedup && !/^off$/i.test(String(d.dedup)));
      if (dedup.length) findings.push(`Deduplication is on for ${dedup.map((d) => d.id).join(", ")}. It needs a lot of RAM and slows writes; usually best off unless there's a clear reason.`);
      if (internal.some((d) => /(^|\/)ix-applications(\/|$)/.test(d.id))) findings.push("There's an ix-applications dataset (Kubernetes apps from SCALE 24.04 or older). TrueNAS 24.10+ uses Docker: those apps are reinstalled on the new system, and any data kept only in ix-volumes needs copying into a normal dataset first.");
    }
  }

  // ------------------------------------------------------------------ permissions
  if (want.has("permissions")) {
    const fsets = datasets.filter((d) => d.type !== "VOLUME" && d.mountpoint && String(d.mountpoint).startsWith("/mnt/") && d.id.includes("/"));
    const list = fsets.slice(0, MAX_ACL);
    const acls = [];
    for (const d of list) {
      try {
        const a = await call("filesystem.getacl", [d.mountpoint, true, true]);
        const entries = Array.isArray(a && a.acl) ? a.acl : [];
        acls.push({
          dataset: d.id,
          ...pick(a, ["acltype", "trivial", "user", "group", "uid", "gid"]),
          ...(entries.length && !a.trivial ? { entries: entries.slice(0, 30).map(aclEntry) } : {}),
        });
      } catch (e) {
        acls.push({ dataset: d.id, unavailable: e.message });
        if (e.code === "EACCES" || e.code === "METHOD_NOT_FOUND") break;
      }
    }
    out.permissions = acls;
    if (fsets.length > MAX_ACL) out.permissions_cut = `${fsets.length - MAX_ACL} more datasets not read`;
  }

  // ------------------------------------------------------------------ shares
  if (want.has("shares")) {
    out.smb = await read("smb", async () => {
      const shares = (await nas.call("sharing.smb.query")) || [];
      const cfg = await call("smb.config").catch(() => null);
      if (cfg && cfg.enable_smb1) findings.push("SMB1 is on. It's old and insecure; leave it off on the new install unless a device really needs it.");
      return {
        ...(cfg ? { settings: pick(cfg, ["netbiosname", "workgroup", "description", "enable_smb1", "guest", "aapl_extensions", "multichannel", "encryption"]) } : {}),
        shares: shares.map((s) => pick(s, ["name", "path", "enabled", "purpose", "comment", "ro", "browsable", "guestok", "timemachine", "abe", "recyclebin", "shadowcopy", "audit:audit.enable"])),
      };
    });
    out.nfs = await read("nfs", async () => {
      const shares = (await nas.call("sharing.nfs.query")) || [];
      const cfg = await call("nfs.config").catch(() => null);
      return {
        ...(cfg ? { settings: pick(cfg, ["servers", "protocols", "allow_nonroot", "v4_krb"]) } : {}),
        shares: shares.map((s) => pick(s, ["path", "paths", "comment", "enabled", "ro", "networks", "hosts", "maproot_user", "maproot_group", "mapall_user", "mapall_group", "security"])),
      };
    });
  }

  // ------------------------------------------------------------------ accounts
  if (want.has("accounts")) {
    out.groups = await read("groups", async () => {
      const rows = (await call("group.query", [[["builtin", "=", false]]])) || [];
      return rows.map((g) => ({ ...pick(g, ["gid", "name", "group", "smb", "sudo_commands", "sudo_commands_nopasswd"]), members: Array.isArray(g.users) ? g.users.length : undefined }));
    });
    out.users = await read("users", async () => {
      const rows = (await call("user.query", [[["builtin", "=", false]]])) || [];
      return rows.map((u) => ({
        ...pick(u, ["uid", "username", "full_name", "group_name:group.bsdgrp_group", "home", "shell", "locked", "smb", "password_disabled", "sudo_commands", "sudo_commands_nopasswd"]),
        other_groups: Array.isArray(u.groups) ? u.groups.length : undefined,
        has_ssh_key: !!u.sshpubkey,
      }));
    });
    const smbUsers = (out.users || []).filter((u) => u.smb);
    if (smbUsers.length) findings.push(`${smbUsers.length} user(s) use SMB (${smbUsers.map((u) => u.username).join(", ")}). On a fresh install their passwords are set again (by you, in the TrueNAS page). Keep the same UIDs so file ownership still matches.`);
  }

  // ------------------------------------------------------------------ services
  if (want.has("services")) {
    out.services = await read("services", async () => {
      const rows = (await nas.call("service.query")) || [];
      return rows.filter((s) => s.enable || s.state === "RUNNING").map((s) => pick(s, ["service", "enable", "state"]));
    });
    out.ups = await read("ups", async () => pick(await call("ups.config"), ["mode", "identifier", "driver", "port", "remotehost", "remoteport", "shutdown", "shutdowntimer", "powerdown"]));
  }

  // ------------------------------------------------------------------ apps
  if (want.has("apps")) {
    out.apps = await read("apps", async () => {
      try {
        const rows = (await nas.call("app.query")) || [];
        return {
          system: "Docker (24.10 or newer)",
          apps: rows.map((a) => {
            const w = a.active_workloads || {};
            const vols = (w.volumes || []).map((v) => pick(v, ["source", "destination", "mode", "type"]));
            const ix = vols.filter((v) => /\/\.ix-apps\//.test(String(v.source || "")));
            if (ix.length) findings.push(`App ${a.name} keeps data in .ix-apps (${ix.map((v) => v.destination).join(", ")}). For an easy rebuild, move it to a normal dataset (host path) first.`);
            return {
              ...pick(a, ["name", "state", "version", "human_version", "custom_app", "upgrade_available", "image_updates_available", "action_required", "train:metadata.train", "catalog_app:metadata.name"]),
              images: w.images,
              ports: (w.used_ports || []).map((p) => ({ container: p.container_port, protocol: p.protocol, host: (p.host_ports || []).map((h) => h.host_port) })),
              volumes: vols,
            };
          }),
        };
      } catch (e) {
        if (e.code !== "METHOD_NOT_FOUND") throw e;
      }
      const rows = (await call("chart.release.query")) || [];
      if (rows.length) findings.push(`${rows.length} app(s) run on Kubernetes (SCALE 24.04 or older). They don't carry over to TrueNAS 24.10+; each is installed again (catalog app or YAML) pointing at the same /mnt host paths.`);
      return {
        system: "Kubernetes (24.04 or older)",
        apps: rows.map((r) => ({
          ...pick(r, ["name", "status", "catalog", "catalog_train", "human_version", "chart_name:chart_metadata.name", "chart_version:chart_metadata.version", "update_available", "container_images_update_available"]),
          ...chartEssentials(r.config),
        })),
      };
    });
  }

  // ------------------------------------------------------------------ data protection
  if (want.has("data_protection")) {
    const p = {};
    p.snapshot_tasks = await read("snapshot_tasks", async () =>
      ((await nas.call("pool.snapshottask.query")) || []).map((t) => ({ ...pick(t, ["id", "dataset", "recursive", "lifetime_value", "lifetime_unit", "enabled", "naming_schema", "exclude", "allow_empty"]), schedule: cron(t.schedule) }))
    );
    p.replication = await read("replication", async () =>
      ((await nas.call("replication.query", [[], { select: ["id", "name", "direction", "transport", "source_datasets", "target_dataset", "recursive", "enabled", "auto", "schedule", "retention_policy", "lifetime_value", "lifetime_unit", "state"] }])) || []).map((r) => ({
        ...pick(r, ["id", "name", "direction", "transport", "source_datasets", "target_dataset", "recursive", "enabled", "auto", "retention_policy", "lifetime_value", "lifetime_unit", "last_state:state.state"]),
        schedule: cron(r.schedule),
      }))
    );
    p.cloud_sync = await read("cloud_sync", async () =>
      ((await call("cloudsync.query")) || []).map((c) => ({
        ...pick(c, ["id", "description", "direction", "transfer_mode", "path", "enabled", "bucket:attributes.bucket", "folder:attributes.folder", "cloud_account:credentials.name", "last_state:job.state"]),
        // 25.x: credentials.provider is an object { type, account, key, … } with the keys: only its type.
        provider: [dig(c, "credentials.provider.type"), dig(c, "credentials.provider"), dig(c, "credentials.attributes.type")].find((x) => typeof x === "string"),
        encrypted: !!c.encryption,
        schedule: cron(c.schedule),
      }))
    );
    p.rsync = await read("rsync", async () =>
      ((await call("rsynctask.query")) || []).map((r) => ({ ...pick(r, ["id", "desc", "path", "user", "mode", "direction", "remotehost", "remoteport", "remotemodule", "remotepath", "enabled", "recursive", "archive", "delete"]), schedule: cron(r.schedule) }))
    );
    p.scrub_tasks = await read("scrub_tasks", async () => ((await nas.call("pool.scrub.query")) || []).map((s) => ({ ...pick(s, ["pool_name", "threshold", "enabled", "description"]), schedule: cron(s.schedule) })));
    p.smart_tests = await read("smart_tests", async () => ((await nas.call("smart.test.query")) || []).map((s) => ({ ...pick(s, ["type", "desc", "all_disks", "disks"]), schedule: cron(s.schedule) })));
    p.cron_jobs = await read("cron_jobs", async () => ((await call("cronjob.query")) || []).map((c) => ({ ...pick(c, ["id", "description", "user", "enabled"]), schedule: cron(c.schedule), has_command: !!c.command })));
    out.data_protection = p;

    // Findings: datasets without snapshots, no off-box copy, no scrub.
    const tasks = (p.snapshot_tasks || []).filter((t) => t.enabled !== false);
    const covered = (id) => tasks.some((t) => t.dataset === id || (t.recursive && id.startsWith(t.dataset + "/")));
    const top = datasets.filter((d) => d.type !== "VOLUME" && d.id.split("/").length === 2);
    const bare = top.filter((d) => !covered(d.id));
    if (Array.isArray(p.snapshot_tasks) && bare.length) findings.push(`No snapshot schedule covers ${bare.map((d) => d.id).join(", ")}. Snapshots are the cheap protection against deleted or encrypted (ransomware) files.`);
    const offBox = (p.replication || []).filter((r) => r.enabled !== false).length + (p.cloud_sync || []).filter((c) => c.enabled !== false).length + (p.rsync || []).filter((r) => r.enabled !== false && r.direction !== "PULL").length;
    if (Array.isArray(p.replication) && !offBox) findings.push("Nothing copies this NAS's data to another box or the cloud. A second copy off this NAS (replication to the other TrueNAS, or a cloud backup) is the main redundancy gap.");
    if (Array.isArray(p.scrub_tasks)) {
      for (const pl of pools) if (!p.scrub_tasks.some((s) => s.pool_name === pl.name && s.enabled !== false)) findings.push(`No scrub schedule for pool ${pl.name}. A monthly scrub finds silent disk errors while they can still be repaired.`);
    }
  }

  // ------------------------------------------------------------------ network
  if (want.has("network")) {
    out.network = await read("network", async () => {
      const cfg = await nas.call("network.configuration.config");
      const ifs = (await nas.call("interface.query")) || [];
      return {
        ...pick(cfg, ["hostname", "domain", "nameserver1", "nameserver2", "nameserver3", "ipv4gateway", "ipv6gateway", "hosts"]),
        interfaces: ifs.map((i) => ({
          ...pick(i, ["name", "type", "description", "ipv4_dhcp", "ipv6_auto", "mtu", "bridge_members", "lag_protocol", "lag_ports", "vlan_parent_interface", "vlan_tag"]),
          addresses: (i.aliases || []).map((a) => `${a.address}/${a.netmask}`),
        })),
      };
    });
  }

  // ------------------------------------------------------------------ certificates
  if (want.has("certificates")) {
    out.certificates = await read("certificates", async () =>
      ((await call("certificate.query")) || []).map((c) => ({ ...pick(c, ["name", "common", "san", "issuer", "from", "until", "expired", "cert_type", "CA_type_existing"]) }))
    );
  }

  if (Object.keys(unavailable).length) out.unavailable = unavailable;
  out.findings = findings;
  out.next_step = "Use this to write the rebuild plan. On the new TrueNAS: import the pool, then recreate users/groups (same UIDs), shares, services, snapshot/scrub/replication schedules and apps from this list.";
  return out;
}

const inventoryTool = (nas, READ) => ({
  name: "nas_inventory",
  description:
    "Read-only inventory of a whole TrueNAS, for planning a rebuild or fresh install: pools and disk layout, datasets and zvols with their settings, dataset folder permissions (ACLs), SMB/NFS shares, users and groups (no passwords or keys), services, apps (with their /mnt folders and ports), snapshot, replication, cloud sync, rsync, scrub, SMART and cron schedules, network and certificates (names only), plus findings about redundancy and performance. Works on old TrueNAS SCALE 22.12 – 24.10 too (read-only). Optional sections: " +
    SECTIONS.join(", ") +
    ".",
  inputSchema: {
    type: "object",
    properties: { sections: { type: "array", items: { type: "string", enum: SECTIONS }, description: "Only these parts (default: all)." } },
    additionalProperties: false,
  },
  annotations: { title: "TrueNAS inventory for a rebuild", ...READ },
  run: async ({ sections } = {}) => {
    if (sections !== undefined && (!Array.isArray(sections) || sections.some((s) => !SECTIONS.includes(s)))) {
      throw Object.assign(new Error(`sections can only be: ${SECTIONS.join(", ")}.`), { code: "EINVAL" });
    }
    return runInventory(nas, { sections });
  },
});

module.exports = { runInventory, inventoryTool, chartEssentials, pick, SECTIONS };
