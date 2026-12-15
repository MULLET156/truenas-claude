"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/truenas");
const { buildTools } = require("../core/tools");
const { startFakeTrueNAS } = require("./fake-truenas");

async function setup(t, { allowChanges = false, fake = {}, client = {}, now: realNow = false } = {}) {
  const nas = await startFakeTrueNAS(fake);
  const c = createClient({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, allowChanges, ...client });
  const tools = Object.fromEntries(buildTools(c, { allowChanges, now: realNow ? () => new Date(nas.nowMs) : () => new Date(2026, 10, 29, 21, 5), appWait: { interval: 10, timeout: 2000 } }).map((x) => [x.name, x]));
  t.after(() => (c.close(), nas.close()));
  // Fast job polling in tests.
  const runJob = c.runJob;
  c.runJob = (m, p, o = {}) => runJob(m, p, { ...o, interval: 10 });
  return { nas, c, tools, run: (name, args) => tools[name].run(args) };
}

const CHANGE_TOOLS = ["nas_cloud_credential_create", "nas_cloud_backup_create", "nas_cloud_backup_update", "nas_cloud_backup_run", "nas_cloud_restore_test", "nas_cloud_restore_test_delete", "nas_app_restart", "nas_app_stop", "nas_app_start", "nas_app_update_image", "nas_app_install_yaml", "nas_dataset_create", "nas_snapshot_create", "nas_snapshot_task_create", "nas_snapshot_task_update", "nas_replication_task_create", "nas_replication_run"];

test("every tool has a nas_ name, a description and annotations; changes are marked", async (t) => {
  const { tools } = await setup(t);
  for (const tool of Object.values(tools)) {
    assert.match(tool.name, /^nas_[a-z_]+$/);
    assert.ok(tool.description.length > 40, tool.name);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
    assert.equal(typeof tool.annotations.destructiveHint, "boolean");
    const isChange = CHANGE_TOOLS.includes(tool.name);
    assert.equal(tool.annotations.readOnlyHint, !isChange, tool.name);
    if (isChange) assert.match(tool.description, /^CHANGE \(needs Allow changes\)/, tool.name);
  }
  // The only delete: restore-test copies the connector made itself.
  assert.deepEqual(Object.keys(tools).filter((n) => /delete|destroy|wipe|reboot|shutdown|rollback/.test(n)), ["nas_cloud_restore_test_delete"]);
});

test("nas_connection_check shows version, user, roles and fingerprint", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_connection_check");
  assert.equal(r.connected, true);
  assert.equal(r.truenas.version, "25.10.8");
  assert.equal(r.signed_in_as, "claude");
  assert.deepEqual(r.roles, ["READONLY_ADMIN", "APPS_WRITE"]);
  assert.equal(r.sign_in_method, "auth.login_ex");
  assert.equal(r.certificate.fingerprint, nas.fingerprint);
  assert.equal(r.settings.allow_changes, false);
  assert.equal(r.settings.api_key_set, true);
  assert.ok(!JSON.stringify(r).includes(nas.apiKey), "the key never appears");
});

test("nas_connection_check finds the roles from group privileges when auth.me leaves them out", async (t) => {
  const { run } = await setup(t, { fake: { meWithoutPrivilege: true } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, true);
  assert.deepEqual(r.roles, ["READONLY_ADMIN"]);
  assert.equal(r.privilege, "Read-Only Administrator");
});

test("nas_connection_check without a fingerprint shows the NAS's and sends no key", async (t) => {
  const { nas, run } = await setup(t, { client: { fingerprint: "" } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, false);
  assert.equal(r.nas_certificate.fingerprint, nas.fingerprint);
  assert.match(r.next_step, /Certificate fingerprint/);
  assert.equal(nas.state.calls.length, 0);
  assert.equal(nas.state.upgrades, 0);
});

test("nas_connection_check with a wrong fingerprint says so", async (t) => {
  const { nas, run } = await setup(t, { client: { fingerprint: "22".repeat(32) } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, false);
  assert.equal(r.nas_presented_fingerprint, nas.fingerprint);
  assert.equal(nas.state.calls.length, 0);
});

test("nas_system_info, nas_alerts, nas_pools", async (t) => {
  const { run } = await setup(t);
  const s = await run("nas_system_info");
  assert.equal(s.memory, "32.0 GiB");
  assert.equal(s.update.current, "25.10.8");
  assert.equal(s.update.available, null);

  const a = await run("nas_alerts");
  assert.equal(a.count, 2);
  assert.equal(a.alerts[0].level, "CRITICAL");
  assert.equal((await run("nas_alerts", { include_dismissed: true })).count, 3);

  const p = await run("nas_pools");
  assert.equal(p.pools[0].name, "TDCPOOL");
  assert.equal(p.pools[0].used_percent, 25);
  assert.equal(p.pools[0].last_scan.kind, "SCRUB");
});

test("nas_datasets lists only that path (not similarly named siblings)", async (t) => {
  const { run } = await setup(t);
  const r = await run("nas_datasets", { under: "/mnt/TDCPOOL/APPS" });
  assert.deepEqual(r.datasets.map((d) => d.dataset), ["TDCPOOL/APPS", "TDCPOOL/APPS/dental-office-suite", "TDCPOOL/APPS/dental-office-suite/gateway", "TDCPOOL/APPS/locked-one", "TDCPOOL/APPS/opendental-gateway"]);
  assert.equal(r.datasets[4].used, "4.8 MiB");
  await assert.rejects(run("nas_datasets", { under: "NOPE" }), /no dataset NOPE/);
  await assert.rejects(run("nas_datasets", { under: "../etc" }), /dataset name/);
});

test("nas_snapshots: newest first and newest per dataset", async (t) => {
  const { run } = await setup(t);
  const r = await run("nas_snapshots", { dataset: "TDCPOOL/APPS" });
  assert.equal(r.total, 3);
  assert.deepEqual(r.recent.map((s) => s.snapshot), ["TDCPOOL/APPS@auto-3", "TDCPOOL/APPS/opendental-gateway@auto-2", "TDCPOOL/APPS@auto-1"]);
  assert.deepEqual(r.newest_per_dataset.map((s) => s.snapshot), ["TDCPOOL/APPS@auto-3", "TDCPOOL/APPS/opendental-gateway@auto-2"]);
  assert.match(r.recent[0].created, /^2025-11-30T/);
});

test("nas_apps never asks TrueNAS for app settings", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_apps");
  assert.equal(r.count, 3);
  const gw = r.apps.find((a) => a.name === "opendental-gateway");
  assert.equal(gw.state, "RUNNING");
  assert.equal(gw.image_updates_available, true);
  assert.deepEqual(gw.host_folders, ["/mnt/TDCPOOL/APPS/opendental-gateway -> /config"]);
  assert.deepEqual(r.apps.find((a) => a.name === "web").ports, ["0.0.0.0:8080->80/tcp"]);
  for (const call of nas.state.calls) assert.ok(!JSON.stringify(call.params).includes("retrieve_config"));
  assert.ok(!nas.methods().includes("app.config"));
  await assert.rejects(run("nas_apps", { name: "nope" }), /no app named "nope".*opendental-gateway, web, dental-office-suite/);
});

test("nas_app_logs returns the tail with keys and tokens hidden", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_app_logs", { app_name: "opendental-gateway", lines: 50 });
  assert.equal(r.lines, 4);
  assert.match(r.log[0], /starting gateway v0\.17\.0$/);
  assert.match(r.log[1], /listening on http:\/\/127\.0\.0\.1:8787$/);
  assert.match(r.log[2], /OD_CUSTOMER_KEY=\[hidden\]/);
  assert.match(r.log[3], /Authorization: \[hidden\]/);
  assert.ok(!JSON.stringify(r).includes("Zq8Zq8"));
  assert.ok(!JSON.stringify(r).includes("toktok"));
  const sub = nas.state.calls.find((c) => c.method === "core.subscribe");
  const arg = JSON.parse(sub.params[0].slice("app.container_log_follow:".length));
  assert.deepEqual(arg, { app_name: "opendental-gateway", container_id: "c".repeat(64), tail_lines: 50 });
  assert.ok(nas.methods().includes("core.unsubscribe"));
  await assert.rejects(run("nas_app_logs", { app_name: "web" }), /STOPPED/);
});

test("nas_query: allowed lookups work, secrets and forbidden methods don't", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_query", { method: "pool.query", select: ["name", "status"] });
  assert.equal(r.result[0].name, "TDCPOOL");
  for (const m of ["app.config", "user.query", "filesystem.listdir", "api_key.query", "keychaincredential.query", "app.delete", "system.reboot", "certificate.query"]) {
    await assert.rejects(run("nas_query", { method: m }), /can't call/, m);
  }
  const before = nas.state.calls.length;
  await assert.rejects(run("nas_query", { method: "disk.query", filters: "x" }), /filters must be a list/);
  assert.equal(nas.state.calls.length, before);
});

test("every change tool refuses while Allow changes is off, and nothing reaches the NAS", async (t) => {
  const { nas, run } = await setup(t);
  const args = { app_name: "opendental-gateway", yaml: "services:\n  a:\n    image: nginx\n", approved_by_user: true, parent: "TDCPOOL/APPS", name: "x", dataset: "TDCPOOL/APPS", id: 1, enabled: false, source_datasets: ["TDCPOOL/APPS"], target_dataset: "BACKUP/tdc", ssh_connection: "home-nas" };
  for (const name of CHANGE_TOOLS) await assert.rejects(run(name, args), /Changes are off/, name);
  assert.equal(nas.state.calls.length, 0);
});

test("restart: redeploys and reads back RUNNING", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  nas.state.apps[0].state = "CRASHED";
  const r = await run("nas_app_restart", { app_name: "opendental-gateway" });
  assert.equal(r.done, true);
  assert.equal(r.state_before, "CRASHED");
  assert.equal(r.state_now, "RUNNING");
  assert.ok(nas.methods().includes("app.redeploy"));
  await assert.rejects(run("nas_app_restart", { app_name: "nope" }), /no app named/);
});

test("stop and start read back their state", async (t) => {
  const { run } = await setup(t, { allowChanges: true });
  assert.equal((await run("nas_app_stop", { app_name: "opendental-gateway" })).state_now, "STOPPED");
  assert.equal((await run("nas_app_start", { app_name: "opendental-gateway" })).state_now, "RUNNING");
  assert.match((await run("nas_app_start", { app_name: "opendental-gateway" })).note, /already running/);
});

test("update image: pulls and redeploys only when there's something newer", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const r = await run("nas_app_update_image", { app_name: "opendental-gateway" });
  assert.equal(r.done, true);
  assert.deepEqual(r.out_of_date_before, ["ghcr.io/mullet156/opendental-claude:latest"]);
  assert.equal(r.image_updates_still_available, false);
  const pull = nas.state.calls.find((c) => c.method === "app.pull_images");
  assert.deepEqual(pull.params, ["opendental-gateway", { redeploy: true }]);
  const again = await run("nas_app_update_image", { app_name: "opendental-gateway" });
  assert.equal(again.done, false);
  assert.match(again.note, /no newer image/);
});

test("update image: a failed pull is reported", async (t) => {
  const { run } = await setup(t, { allowChanges: true, fake: { failJob: "app.pull_images" } });
  await assert.rejects(run("nas_app_update_image", { app_name: "opendental-gateway" }), /pull failed/);
});

test("install from YAML: needs approval, refuses secrets and duplicates, reads back RUNNING", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const yaml = "services:\n  web:\n    image: nginx:1.27\n    network_mode: host\n";
  await assert.rejects(run("nas_app_install_yaml", { app_name: "tdc-test", yaml, approved_by_user: false }), /Show the user the complete YAML/);
  await assert.rejects(run("nas_app_install_yaml", { app_name: "Bad_Name", yaml, approved_by_user: true }), /lowercase/);
  await assert.rejects(run("nas_app_install_yaml", { app_name: "tdc-test", yaml: "image: nginx", approved_by_user: true }), /services:/);
  await assert.rejects(run("nas_app_install_yaml", { app_name: "tdc-test", yaml: yaml + "    environment:\n      API_TOKEN: abcdef123456\n", approved_by_user: true }), /key, token or password/);
  await assert.rejects(run("nas_app_install_yaml", { app_name: "web", yaml, approved_by_user: true }), /already exists/);
  assert.ok(!nas.methods().includes("app.create"));
  const r = await run("nas_app_install_yaml", { app_name: "tdc-test", yaml, approved_by_user: true });
  assert.equal(r.done, true);
  assert.equal(r.state_now, "RUNNING");
  assert.match(r.yaml_sha256, /^[0-9a-f]{64}$/);
  const create = nas.state.calls.find((c) => c.method === "app.create");
  assert.deepEqual(create.params, [{ custom_app: true, app_name: "tdc-test", custom_compose_config_string: yaml }]);
});

test("dataset create: Apps preset, parent must exist, no duplicates", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const r = await run("nas_dataset_create", { parent: "TDCPOOL/APPS", name: "tdc-dashboard" });
  assert.deepEqual(r, { dataset: "TDCPOOL/APPS/tdc-dashboard", done: true, preset: "Apps", path: "/mnt/TDCPOOL/APPS/tdc-dashboard" });
  const create = nas.state.calls.find((c) => c.method === "pool.dataset.create");
  assert.deepEqual(create.params, [{ name: "TDCPOOL/APPS/tdc-dashboard", type: "FILESYSTEM", share_type: "APPS" }]);
  await assert.rejects(run("nas_dataset_create", { parent: "TDCPOOL/APPS", name: "tdc-dashboard" }), /already exists/);
  await assert.rejects(run("nas_dataset_create", { parent: "TDCPOOL/NOPE", name: "x" }), /no dataset/);
  await assert.rejects(run("nas_dataset_create", { parent: "TDCPOOL/APPS", name: "a/b" }), /one level/);
});

test("snapshot create: default name, reads it back, no duplicates", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const r = await run("nas_snapshot_create", { dataset: "TDCPOOL/APPS/opendental-gateway" });
  assert.deepEqual(r, { snapshot: "TDCPOOL/APPS/opendental-gateway@claude-2026-11-29_21-05", recursive: false, done: true });
  const create = nas.state.calls.find((c) => c.method === "pool.snapshot.create");
  assert.deepEqual(create.params, [{ dataset: "TDCPOOL/APPS/opendental-gateway", name: "claude-2026-11-29_21-05", recursive: false }]);
  await assert.rejects(run("nas_snapshot_create", { dataset: "TDCPOOL/APPS/opendental-gateway" }), /already exists/);
  await assert.rejects(run("nas_snapshot_create", { dataset: "TDCPOOL/APPS", name: "bad name" }), /may use letters/);
});

test("no tool result ever carries a secret-looking field", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_connection_check");
  const s = JSON.stringify(r);
  assert.ok(!s.includes("should-never-show"));
  assert.ok(!s.includes(nas.apiKey));
});

// ------------------------------------------------------------------ 0.2.0: Dental Office Suite

test("nas_app_logs: several containers and no service -> lists them and asks", async (t) => {
  const { nas, run } = await setup(t);
  const r = await run("nas_app_logs", { app_name: "dental-office-suite" });
  assert.equal(r.needs_service, true);
  assert.match(r.question, /8 parts/);
  assert.deepEqual(r.services.map((s) => s.service), ["tdc-setup", "tdc-gateway", "tdc-dashboard", "tdc-daysheet", "tdc-voice", "tdc-numbers", "tdc-finder", "tdc-insurance"]);
  assert.equal(nas.state.subscriptions.length, 0, "no log was read before the user chose");
});

test("nas_app_logs: service, grep and since_minutes, private details hidden", async (t) => {
  const { nas, run } = await setup(t, { now: true });
  const all = await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard" });
  assert.equal(all.lines, 7);
  const s = JSON.stringify(all);
  for (const leak of ["1432", "date=2026", "jane.doe", "555-0134"]) assert.ok(!s.includes(leak), leak);
  assert.match(all.log[1], /GET \/daysheet\?\[hidden\] 200/);
  assert.match(all.log[2], /\/v1\/patients\/\[hidden\] failed: ECONNREFUSED/);

  const g = await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard", grep: "ERROR" });
  assert.equal(g.lines, 1);
  assert.match(g.log[0], /ECONNREFUSED/);
  const tail = nas.state.subscriptions.at(-1);
  assert.ok(tail.tail_lines >= 2000, "a filtered read looks further back");

  const recent = await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard", since_minutes: 15 });
  assert.equal(recent.lines, 3);
  assert.match(recent.log[2], /PatNum=\[hidden\]/);

  // grep sees only the cleaned text, so it can't find what was hidden.
  assert.equal((await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard", grep: "1432" })).lines, 0);
  assert.equal((await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard", grep: "jane" })).lines, 0);

  const long = await run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-insurance", lines: 1 });
  const text = long.log[0].slice(long.log[0].indexOf("  ") + 2);
  assert.equal(text.length, 500);
  assert.ok(text.endsWith("…"));
  await assert.rejects(run("nas_app_logs", { app_name: "dental-office-suite", service: "nope" }), /no service "nope"/);
  await assert.rejects(run("nas_app_logs", { app_name: "dental-office-suite", service: "tdc-dashboard", since_minutes: 0 }), /since_minutes/);
});

test("nas_suite_check: every part with state, tag, verdict and recent problems newest first", async (t) => {
  const { run } = await setup(t, { now: true });
  const r = await run("nas_suite_check");
  assert.equal(r.app, "dental-office-suite");
  const by = Object.fromEntries(r.parts.map((p) => [p.service, p]));
  assert.equal(r.parts.length, 8);
  assert.equal(by["tdc-setup"].verdict, "OK (ran once at start and finished)");
  assert.equal(by["tdc-gateway"].verdict, "OK", "a 5-hour-old error doesn't count");
  assert.equal(by["tdc-numbers"].verdict, "OK");
  assert.equal(by["tdc-daysheet"].verdict, "crashed");
  assert.match(by["tdc-voice"].verdict, /^OK \(starting up\)/);
  assert.equal(by["tdc-voice"].health, "not healthy yet (starting, or failing its health check)");
  assert.equal(by["tdc-dashboard"].verdict, "errors in the last hour");
  assert.equal(by["tdc-finder"].verdict, "errors in the last hour", "a timeout counts");
  assert.equal(by["tdc-daysheet"].tag, "1.4.2");
  assert.equal(by["tdc-dashboard"].tag, "latest");
  assert.equal(by["tdc-dashboard"].image, "ghcr.io/mullet156/tdc-dental-dashboard");
  assert.match(by["tdc-insurance"].tag, /^sha256:/);
  const dash = by["tdc-dashboard"].problem_lines;
  assert.equal(dash.length, 4);
  assert.match(dash[0], /at fetchGateway/, "newest first (stack trace)");
  assert.match(dash[1], /502/);
  assert.match(dash[2], /WARN slow/);
  assert.match(dash[3], /ECONNREFUSED/);
  assert.ok(!JSON.stringify(r).match(/1432|jane\.doe|555-0134/));
  assert.equal(by["tdc-dashboard"].up_for, null);
  assert.match(r.summary, /need a look/);
  assert.match(r.summary, /tdc-daysheet \(crashed\)/);

  const narrow = await run("nas_suite_check", { minutes: 12, problem_lines: 1 });
  const d2 = narrow.parts.find((p) => p.service === "tdc-dashboard");
  assert.equal(d2.problems_in_window, 2);
  assert.equal(d2.problem_lines.length, 1);
  assert.equal(d2.verdict, "errors in the last 12 minutes");
  await assert.rejects(run("nas_suite_check", { app_name: "nope" }), /no app named/);
});

test("nas_suite_check works for a stopped suite without reading logs", async (t) => {
  const { nas, run } = await setup(t, { now: true });
  nas.state.apps.find((a) => a.name === "dental-office-suite").state = "STOPPED";
  const r = await run("nas_suite_check");
  assert.equal(r.app_state, "STOPPED");
  assert.ok(r.parts.every((p) => /STOPPED/.test(p.log_note)));
  assert.equal(nas.state.subscriptions.length, 0);
});

test("nas_backup_check: finds the suite's dataset, tasks, newest snapshot, replication (no SSH key)", async (t) => {
  const { nas, run } = await setup(t, { now: true });
  const r = await run("nas_backup_check");
  assert.equal(r.dataset, "TDCPOOL/dental-office-suite");
  assert.match(r.found_by, /dataset named dental-office-suite/);
  assert.equal(r.verdict, "OK");
  assert.deepEqual(r.warnings, []);
  assert.equal(r.snapshot_tasks.length, 1);
  assert.equal(r.snapshot_tasks[0].keep_for, "30 day");
  assert.equal(r.newest_snapshot.snapshot, "TDCPOOL/dental-office-suite@auto-new");
  assert.equal(r.newest_snapshot.age_hours, 3);
  assert.equal(r.replication.length, 1);
  assert.equal(r.replication[0].to, "backup/suite");
  const s = JSON.stringify(r);
  assert.ok(!s.includes("ssh-ed25519") && !s.includes("ssh_credentials") && !s.includes("10.0.0.9"));
  const call = nas.state.calls.find((c) => c.method === "replication.query");
  assert.ok(!call.params[1].select.includes("ssh_credentials"));
});

test("nas_backup_check warns: no task, old snapshot, no replication", async (t) => {
  const { run } = await setup(t, { now: true, fake: { snapshotTasks: [], suiteSnapshotHours: 30, replications: [] } });
  const r = await run("nas_backup_check");
  assert.equal(r.verdict, "needs a look");
  assert.match(r.warnings.join(" "), /No periodic snapshot task/);
  assert.match(r.warnings.join(" "), /30 hours old \(more than 26\)/);
  assert.match(r.note, /No replication task/);
  const other = await run("nas_backup_check", { dataset: "TDCPOOL/APPS" });
  assert.equal(other.snapshot_tasks.length, 0);
  await assert.rejects(run("nas_backup_check", { dataset: "TDCPOOL/NOPE" }), /no dataset/);
});

test("nas_backup_check: a disabled task and no snapshots are warned about", async (t) => {
  const { nas, run } = await setup(t, { now: true });
  nas.state.snapshotTasks[0].enabled = false;
  nas.state.snapshots = nas.state.snapshots.filter((x) => x.dataset !== "TDCPOOL/dental-office-suite");
  const r = await run("nas_backup_check");
  assert.match(r.warnings.join(" "), /turned off/);
  assert.match(r.warnings.join(" "), /no snapshots at all/);
});

test("restart says it restarts every part of the suite", async (t) => {
  const { tools } = await setup(t);
  assert.match(tools.nas_app_restart.description, /can't restart just one container/);
  assert.match(tools.nas_app_restart.description, /every part/);
  assert.ok(!tools.nas_app_restart_service, "TrueNAS 25.10 has no per-container restart");
});

test("nas_datasets: an encrypted child under an unencrypted parent shows as encrypted (issue #7)", async (t) => {
  const { run } = await setup(t);
  const r = await run("nas_datasets", { under: "TDCPOOL/APPS" });
  const by = Object.fromEntries(r.datasets.map((d) => [d.dataset, d]));
  assert.equal(by["TDCPOOL/APPS"].encrypted, false);
  assert.equal(by["TDCPOOL/APPS"].encryption_root, null);
  assert.equal(by["TDCPOOL/APPS/dental-office-suite"].encrypted, true);
  assert.equal(by["TDCPOOL/APPS/dental-office-suite"].encryption_root, "TDCPOOL/APPS/dental-office-suite");
  assert.equal(by["TDCPOOL/APPS/dental-office-suite"].locked, false);
  assert.equal(by["TDCPOOL/APPS/dental-office-suite/gateway"].encrypted, true, "a child inherits its parent's encryption");
  assert.equal(by["TDCPOOL/APPS/dental-office-suite/gateway"].encryption_root, "TDCPOOL/APPS/dental-office-suite", "and shows which dataset holds the key");
  assert.equal(by["TDCPOOL/APPS/locked-one"].locked, true);
  assert.equal(by["TDCPOOL/APPS/dental-office-suite"].mountpoint, "/mnt/TDCPOOL/APPS/dental-office-suite");
});

test("nas_connection_check warns and says not to paste when a router answers instead of the NAS", async (t) => {
  const { nas, run } = await setup(t, { client: { fingerprint: "" }, fake: { cert: { cn: "arista.example.com", issuer: "www.untangle.com", notBefore: Date.UTC(2022, 11, 23), notAfter: Date.UTC(2025, 2, 23) } } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, false);
  assert.equal(r.nas_certificate.subject, "arista.example.com");
  assert.equal(r.warnings.length, 2);
  assert.match(r.next_step, /^Do NOT paste this fingerprint/);
  assert.equal(nas.state.calls.length, 0);
});

test("nas_connection_check: a pinned NAS whose certificate expired still connects, with a warning", async (t) => {
  const { run } = await setup(t, { fake: { cert: { cn: "localhost", notBefore: Date.UTC(2020, 0, 1), notAfter: Date.UTC(2021, 0, 1) } } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, true);
  assert.match(r.certificate_warning, /expired on 2021-01-01/);
});

test("nas_connection_check: a different device behind a pinned address is shown with warnings", async (t) => {
  const { run } = await setup(t, { client: { fingerprint: "44".repeat(32) }, fake: { cert: { cn: "arista.example.com", issuer: "www.untangle.com" } } });
  const r = await run("nas_connection_check");
  assert.equal(r.nas_presented_certificate.issuer, "www.untangle.com");
  assert.match(r.warnings.join(" "), /doesn't look like a TrueNAS certificate/);
  assert.match(r.next_step, /Don't replace the fingerprint/);
});

// ------------------------------------------------------------------ 0.4.0: periodic snapshot tasks

test("snapshot task: TDCPOOL/APPS, recursive, daily 01:00, keep 2 weeks", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  nas.state.snapshotTasks = nas.state.snapshotTasks.filter((x) => x.dataset !== "TDCPOOL/APPS");
  const r = await run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", recursive: true, frequency: "daily", time: "01:00", keep_value: 2, keep_unit: "WEEK" });
  assert.equal(r.done, true);
  assert.deepEqual(r.task, { id: 2, dataset: "TDCPOOL/APPS", recursive: true, enabled: true, schedule: "every day at 01:00", keep_for: "2 weeks", naming_schema: "auto-%Y-%m-%d_%H-%M", last_state: "PENDING" });
  const call = nas.state.calls.find((c) => c.method === "pool.snapshottask.create");
  assert.deepEqual(call.params[0].schedule, { minute: "00", hour: "01", dom: "*", month: "*", dow: "*", begin: "00:00", end: "23:59" });
  assert.equal(call.params[0].lifetime_unit, "WEEK");
  // Same dataset, same schedule: refused, nothing created.
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", time: "1:00" }), /already has a snapshot task with this schedule \(task 2: every day at 01:00\)/);
  assert.equal(nas.state.calls.filter((c) => c.method === "pool.snapshottask.create").length, 1);
});

test("snapshot task: hourly and weekly schedules, and input checks", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const h = await run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS/opendental-gateway", frequency: "hourly", time: "00:15", keep_value: 2, keep_unit: "DAY" });
  assert.equal(h.task.schedule, "every hour at :15");
  const w = await run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS/opendental-gateway", frequency: "weekly", weekday: "sunday", time: "03:30", keep_value: 6, keep_unit: "MONTH" });
  assert.equal(w.task.schedule, "every sunday at 03:30".replace("sunday", "Sunday"));
  assert.equal(w.other_tasks_on_this_dataset.length, 1);
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/NOPE" }), /no dataset/);
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", time: "25:00" }), /HH:MM/);
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", keep_unit: "DECADE" }), /keep_unit/);
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", naming_schema: "mine-%Y" }), /%Y, %m, %d, %H and %M/);
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS", exclude: ["TDCPOOL/APPS/x"] }), /only makes sense with recursive/);
  assert.equal(nas.state.calls.filter((c) => c.method === "pool.snapshottask.create").length, 2);
});

test("snapshot task: a missing role names SNAPSHOT_TASK_WRITE", async (t) => {
  const { run } = await setup(t, { allowChanges: true, fake: { deny: ["pool.snapshottask.create", "pool.snapshottask.update"] } });
  await assert.rejects(run("nas_snapshot_task_create", { dataset: "TDCPOOL/APPS/opendental-gateway" }), /needs the SNAPSHOT_TASK_WRITE role/);
  await assert.rejects(run("nas_snapshot_task_update", { id: 1, enabled: false }), /needs the SNAPSHOT_TASK_WRITE role/);
});

test("snapshot task update: on/off and keep; existing snapshots keep their removal date", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true });
  const off = await run("nas_snapshot_task_update", { id: 1, enabled: false });
  assert.equal(off.before.enabled, true);
  assert.equal(off.after.enabled, false);
  assert.equal(nas.state.lastFixate, undefined, "turning off doesn't touch retention");
  const keep = await run("nas_snapshot_task_update", { id: 1, keep_value: 7, keep_unit: "day" });
  assert.equal(keep.before.keep_for, "30 days");
  assert.equal(keep.after.keep_for, "7 days");
  assert.equal(nas.state.lastFixate, true, "a keep change always fixes existing removal dates");
  assert.match(keep.note, /keep their old removal date/);
  await assert.rejects(run("nas_snapshot_task_update", { id: 99, enabled: true }), /no snapshot task 99/);
  await assert.rejects(run("nas_snapshot_task_update", { id: 1 }), /Say what to change/);
});

// ------------------------------------------------------------------ 0.5.0: replication

const SECRET_BITS = ["100.64.0.9", "replicator", "ssh-ed25519", "PRIVATE KEY", "remote_host_key", "attributes", "ssh_credentials"];
function noSecrets(obj, where) {
  const s = JSON.stringify(obj);
  for (const bit of SECRET_BITS) assert.ok(!s.includes(bit), `${where}: ${bit} must never appear`);
}

test("replication create: push over the named SSH connection, after the covering snapshot task, source encryption kept", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true, fake: { replications: [] } });
  const r = await run("nas_replication_task_create", { name: "office to home: APPS", source_datasets: ["TDCPOOL/APPS"], recursive: true, target_dataset: "BACKUP/tdc", ssh_connection: "home-nas" });
  assert.equal(r.done, true);
  assert.equal(r.task.name, "office to home: APPS");
  assert.equal(r.task.ssh_connection, "home-nas");
  assert.deepEqual(r.task.from, ["TDCPOOL/APPS"]);
  assert.equal(r.task.to, "BACKUP/tdc");
  assert.equal(r.task.runs, "right after snapshot task 2");
  assert.equal(r.task.keeps, "the same snapshots as the source");
  assert.equal(r.task.new_encryption_on_target, false);
  assert.equal(r.task.send_properties, true);
  assert.match(r.note, /stays encrypted with the source's key/);
  noSecrets(r, "create result");
  const create = nas.state.calls.find((c) => c.method === "replication.create").params[0];
  assert.equal(create.direction, "PUSH");
  assert.equal(create.transport, "SSH");
  assert.equal(create.ssh_credentials, 3);
  assert.deepEqual(create.periodic_snapshot_tasks, [2]);
  assert.equal(create.auto, true);
  assert.equal(create.retention_policy, "SOURCE");
  assert.equal(create.properties, true);
  assert.equal(create.encryption, false);
  assert.equal(create.allow_from_scratch, false);
  assert.ok(!("encryption_key" in create) && !("encryption_key_location" in create), "no new keys");
  // The SSH lookup asked only for id and name of SSH connections.
  const look = nas.state.calls.find((c) => c.method === "keychaincredential.query");
  assert.deepEqual(look.params, [[["type", "=", "SSH_CREDENTIALS"]], { select: ["id", "name"] }]);
  // Every replication read asked only for safe fields.
  for (const c of nas.state.calls.filter((x) => x.method === "replication.query")) assert.ok(!c.params[1].select.includes("ssh_credentials"));
  // Same source and target again: refused.
  await assert.rejects(run("nas_replication_task_create", { name: "again", source_datasets: ["TDCPOOL/APPS"], target_dataset: "BACKUP/tdc", ssh_connection: "home-nas" }), /already copies TDCPOOL\/APPS to BACKUP\/tdc/);
  assert.equal(nas.state.calls.filter((c) => c.method === "replication.create").length, 1);
});

test("replication create: unknown SSH connection lists names only; no snapshot task; custom retention; only_at", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true, fake: { replications: [] } });
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/APPS"], target_dataset: "B/t", ssh_connection: "nope" }), (e) => /no SSH connection named "nope".*SSH connections: home-nas\./.test(e.message) && !/key pair|100\.64/.test(e.message));
  nas.state.snapshotTasks = [];
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/APPS"], target_dataset: "B/t", ssh_connection: "home-nas" }), /No snapshot task covers TDCPOOL\/APPS/);
  nas.state.snapshotTasks = [{ id: 7, dataset: "TDCPOOL", recursive: true, enabled: true, lifetime_value: 2, lifetime_unit: "WEEK", schedule: { minute: "0", hour: "1", dom: "*", month: "*", dow: "*" }, naming_schema: "auto-%Y-%m-%d_%H-%M", state: { state: "FINISHED" } }];
  const r = await run("nas_replication_task_create", { name: "monthly keep", source_datasets: ["TDCPOOL/APPS/dental-office-suite"], target_dataset: "B/suite", ssh_connection: "HOME-NAS", retention: "CUSTOM", keep_value: 1, keep_unit: "month", only_at: { frequency: "daily", time: "02:00" } });
  assert.equal(r.task.runs, "right after snapshot task 7, only every day at 02:00");
  assert.equal(r.task.keeps, "1 month(s)");
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/APPS"], target_dataset: "B/u", ssh_connection: "home-nas", retention: "CUSTOM" }), /needs keep_value and keep_unit/);
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/NOPE"], target_dataset: "B/u", ssh_connection: "home-nas" }), /no dataset TDCPOOL\/NOPE/);
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/APPS"], target_dataset: "B/u", ssh_connection: "home-nas", periodic_snapshot_task: 99 }), /no snapshot task 99/);
});

test("replication: a missing role names REPLICATION_TASK_WRITE", async (t) => {
  const { run } = await setup(t, { allowChanges: true, fake: { deny: ["replication.create", "replication.run"] } });
  await assert.rejects(run("nas_replication_task_create", { name: "x", source_datasets: ["TDCPOOL/APPS"], target_dataset: "B/t", ssh_connection: "home-nas" }), /needs the REPLICATION_TASK_WRITE role/);
  await assert.rejects(run("nas_replication_run", { id: 1 }), /needs the REPLICATION_TASK_WRITE role/);
});

test("replication run: waits for the job and returns the result; a failure is reported", async (t) => {
  const { nas, run } = await setup(t, { allowChanges: true, now: true });
  const r = await run("nas_replication_run", { name: "suite to backup box" });
  assert.equal(r.done, true);
  assert.equal(r.result, "SUCCESS");
  assert.equal(r.now.last_state, "FINISHED");
  assert.equal(r.now.last_run_age_hours, 0);
  assert.equal(r.now.last_snapshot_sent, "TDCPOOL/APPS@auto-new");
  noSecrets(r, "run result");
  await assert.rejects(run("nas_replication_run", { id: 42 }), /no replication task 42/);
  await assert.rejects(run("nas_replication_run", {}), /id or its name/);
  nas.state.replications[0].enabled = false;
  await assert.rejects(run("nas_replication_run", { id: 1 }), /turned off/);
});

test("replication run: a failed copy says why", async (t) => {
  const { run } = await setup(t, { allowChanges: true, now: true, fake: { replicationRunResult: "FAILED" } });
  const r = await run("nas_replication_run", { id: 1 });
  assert.equal(r.done, false);
  assert.equal(r.result, "FAILED");
  assert.match(r.error, /connection refused by home-nas/);
  assert.equal(r.now.last_state, "ERROR");
});

test("nas_backup_check: replication last run, result and age; warnings for old, failed, off or never run", async (t) => {
  const { nas, run } = await setup(t, { now: true });
  const ok = await run("nas_backup_check");
  assert.equal(ok.verdict, "OK");
  assert.equal(ok.replication[0].last_state, "FINISHED");
  assert.equal(ok.replication[0].last_run_age_hours, 2);
  noSecrets(ok, "backup check");
  const rep = nas.state.replications[0];
  rep.state = { state: "FINISHED", datetime: { $date: nas.nowMs - 30 * 3600000 } };
  assert.match((await run("nas_backup_check")).warnings.join(" "), /last copied 30 hours ago \(more than 26\)/);
  rep.state = { state: "ERROR", datetime: { $date: nas.nowMs - 3600000 }, error: "permission denied on target" };
  assert.match((await run("nas_backup_check")).warnings.join(" "), /last failed: permission denied on target/);
  rep.state = {};
  assert.match((await run("nas_backup_check")).warnings.join(" "), /hasn't run yet/);
  rep.enabled = false;
  assert.match((await run("nas_backup_check")).warnings.join(" "), /is turned off/);
});
