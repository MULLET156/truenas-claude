"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/truenas");
const { buildTools } = require("../core/tools");
const { startFakeTrueNAS } = require("./fake-truenas");

async function setup(t, { allowChanges = false, fake = {}, client = {} } = {}) {
  const nas = await startFakeTrueNAS(fake);
  const c = createClient({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, allowChanges, ...client });
  const tools = Object.fromEntries(buildTools(c, { allowChanges, now: () => new Date(2026, 10, 29, 21, 5), appWait: { interval: 10, timeout: 2000 } }).map((x) => [x.name, x]));
  t.after(() => (c.close(), nas.close()));
  // Fast job polling in tests.
  const runJob = c.runJob;
  c.runJob = (m, p, o = {}) => runJob(m, p, { ...o, interval: 10 });
  return { nas, c, tools, run: (name, args) => tools[name].run(args) };
}

const CHANGE_TOOLS = ["nas_app_restart", "nas_app_stop", "nas_app_start", "nas_app_update_image", "nas_app_install_yaml", "nas_dataset_create", "nas_snapshot_create"];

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
  assert.ok(!Object.keys(tools).some((n) => /delete|destroy|wipe|reboot|shutdown|rollback/.test(n)), "no destructive tools in the first version");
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
  assert.deepEqual(r.datasets.map((d) => d.dataset), ["TDCPOOL/APPS", "TDCPOOL/APPS/opendental-gateway"]);
  assert.equal(r.datasets[1].used, "4.8 MiB");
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
  assert.equal(r.count, 2);
  const gw = r.apps.find((a) => a.name === "opendental-gateway");
  assert.equal(gw.state, "RUNNING");
  assert.equal(gw.image_updates_available, true);
  assert.deepEqual(gw.host_folders, ["/mnt/TDCPOOL/APPS/opendental-gateway -> /config"]);
  assert.deepEqual(r.apps.find((a) => a.name === "web").ports, ["0.0.0.0:8080->80/tcp"]);
  for (const call of nas.state.calls) assert.ok(!JSON.stringify(call.params).includes("retrieve_config"));
  assert.ok(!nas.methods().includes("app.config"));
  await assert.rejects(run("nas_apps", { name: "nope" }), /no app named "nope".*opendental-gateway, web/);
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
  const args = { app_name: "opendental-gateway", yaml: "services:\n  a:\n    image: nginx\n", approved_by_user: true, parent: "TDCPOOL/APPS", name: "x", dataset: "TDCPOOL/APPS" };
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
