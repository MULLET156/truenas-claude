"use strict";
/**
 * The ONLY TrueNAS methods this connector may call. The client checks every call
 * against this list (core/truenas.js), so a bug in a tool can't reach anything else.
 *
 * There is deliberately no "call any method" tool, and nothing here reads, copies or
 * lists files inside datasets. The one filesystem.* method is filesystem.getacl, which
 * reads the permissions (owner, group, ACL entries) of a dataset's own folder, never its
 * files; it's used only by nas_inventory, only for dataset mountpoints under /mnt.
 */

/** Signing in. */
const LOGIN = new Set(["auth.login_ex", "auth.login_with_api_key"]);

/** Reading. Each was checked against the TrueNAS 25.10 API (api/v25_10_5). */
const READ = new Set([
  "auth.me",
  "system.info",
  "system.version",
  "update.status",
  "alert.list",
  "pool.query",
  "pool.dataset.query",
  "pool.snapshot.query",
  "app.query",
  "app.outdated_docker_images",
  "core.get_jobs",
  "core.subscribe", // only for app.container_log_follow (checked in truenas.js)
  "core.unsubscribe",
  "pool.snapshottask.query",
  "replication.query", // only with a "select" of safe fields: its rows embed the SSH credential (checked in truenas.js)
  "keychaincredential.query", // only SSH connections, only id + name (checked in truenas.js)
]);

/** The only replication fields the connector may ask for (no ssh_credentials). */
const REPLICATION_SAFE_FIELDS = ["id", "name", "direction", "transport", "source_datasets", "target_dataset", "recursive", "enabled", "auto", "state", "job", "schedule", "restrict_schedule", "retention_policy", "lifetime_value", "lifetime_unit", "periodic_snapshot_tasks", "properties", "encryption", "readonly"];

/**
 * SSH connections (keychain credentials) may be looked up ONLY like this: type SSH_CREDENTIALS,
 * and only their id and name. Their other fields hold host keys and point at private keys.
 */
const KEYCHAIN_SAFE_FIELDS = ["id", "name"];

/**
 * Inventory-only reads: used ONLY inside nas_inventory (the client refuses them otherwise),
 * which keeps a fixed list of safe fields from each row and drops everything else, because
 * these rows also hold secrets: password hashes and SSH keys (user), cloud credentials
 * (cloudsync), private keys (certificate), the UPS password (ups.config), app settings
 * (chart.release config: only /mnt paths, ports and the image are kept), commands (cronjob).
 * Checked against TrueNAS 22.12, 24.10, 25.10 and 27.0.1.
 */
const INVENTORY = new Set([
  "user.query",
  "group.query",
  "filesystem.getacl", // a dataset folder's permissions only, never file contents (checked in truenas.js)
  "smb.config",
  "nfs.config",
  "cloudsync.query",
  "rsynctask.query",
  "cronjob.query",
  "certificate.query",
  "ups.config",
  "chart.release.query", // SCALE 22.12 – 24.04 apps (Kubernetes)
  "kubernetes.config", // SCALE 22.12 – 24.04 apps pool
]);

/** Changes: refused unless "Allow changes" is on. */
const CHANGE = new Set([
  "app.redeploy", // restart
  "app.start",
  "app.stop",
  "app.pull_images", // pull newer images and redeploy
  "app.create", // custom app from YAML
  "pool.dataset.create",
  "pool.snapshot.create",
  "pool.snapshottask.create", // periodic snapshot schedule
  "pool.snapshottask.update", // enable/disable, keep; existing snapshots keep their removal date
  "replication.create", // push over an SSH connection Ryan made; never keys
  "replication.run", // run one task now
]);

/** The TrueNAS role each change needs, to name it when TrueNAS refuses. */
const ROLE_FOR = {
  "app.redeploy": "APPS_WRITE",
  "app.start": "APPS_WRITE",
  "app.stop": "APPS_WRITE",
  "app.pull_images": "APPS_WRITE",
  "app.create": "APPS_WRITE",
  "pool.dataset.create": "DATASET_WRITE",
  "pool.snapshot.create": "SNAPSHOT_WRITE",
  "pool.snapshottask.create": "SNAPSHOT_TASK_WRITE",
  "pool.snapshottask.update": "SNAPSHOT_TASK_WRITE",
  "replication.create": "REPLICATION_TASK_WRITE",
  "replication.run": "REPLICATION_TASK_WRITE",
  "replication.query": "REPLICATION_TASK_READ",
  "keychaincredential.query": "KEYCHAIN_CREDENTIAL_READ",
};

/**
 * The generic read tool (nas_query) may call <namespace>.query / .get_instance / .config
 * for these namespaces only. Left out on purpose because they hold secrets or scripts:
 * app.config (an app's settings and environment), app.registry, cloud credentials,
 * cloudsync, replication (SSH credentials), keychaincredential, certificate, api_key, mail, kmip, ups, user, cronjob,
 * initshutdownscript, directoryservices, reporting.exporters, truecommand, tn_connect.
 */
const QUERY_NAMESPACES = new Set([
  "pool",
  "pool.dataset",
  "pool.snapshot",
  "pool.snapshottask",
  "pool.scrub",
  "disk",
  "app",
  "app.image",
  "docker",
  "service",
  "interface",
  "network.configuration",
  "system.general",
  "system.advanced",
  "system.ntpserver",
  "smart.test",
  "sharing.smb",
  "sharing.nfs",
  "privilege",
  "tunable",
  "update",
]);
const QUERY_SUFFIXES = ["query", "get_instance", "config"];
const NEVER = new Set(["app.config", "app.get_instance_extra"]);

/** "pool.dataset.query" -> { namespace: "pool.dataset", verb: "query" } */
function splitMethod(m) {
  const i = String(m).lastIndexOf(".");
  return i < 0 ? { namespace: "", verb: String(m) } : { namespace: m.slice(0, i), verb: m.slice(i + 1) };
}

function isGenericReadable(method) {
  if (NEVER.has(method)) return false;
  const { namespace, verb } = splitMethod(method);
  return QUERY_NAMESPACES.has(namespace) && QUERY_SUFFIXES.includes(verb);
}

/** -> "login" | "read" | "inventory" | "change" | null (not allowed at all) */
function classify(method) {
  if (NEVER.has(method)) return null;
  if (LOGIN.has(method)) return "login";
  if (READ.has(method)) return "read";
  if (INVENTORY.has(method)) return "inventory";
  if (CHANGE.has(method)) return "change";
  if (isGenericReadable(method)) return "read";
  return null;
}

module.exports = { INVENTORY, KEYCHAIN_SAFE_FIELDS, ROLE_FOR, REPLICATION_SAFE_FIELDS, classify, isGenericReadable, splitMethod, READ, CHANGE, LOGIN, QUERY_NAMESPACES, QUERY_SUFFIXES, NEVER };
