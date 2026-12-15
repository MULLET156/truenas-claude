"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/truenas");
const { classify, isGenericReadable } = require("../core/allowlist");
const { startFakeTrueNAS } = require("./fake-truenas");

function client(nas, extra = {}) {
  return createClient({ host: `${nas.host}:${nas.port}`, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, ...extra });
}

test("signs in with auth.login_ex when the user name is set", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  const info = await c.call("system.info");
  assert.equal(info.version, "25.10.8");
  assert.equal(c.session().auth_method, "auth.login_ex");
  assert.deepEqual(nas.methods().slice(0, 2), ["auth.login_ex", "system.info"]);
  const login = nas.state.calls[0].params[0];
  assert.equal(nas.state.calls[0].params.length, 1);
  assert.equal(login.login_data, undefined, "params[0] is login_data itself, not wrapped");
  assert.equal(login.mechanism, "API_KEY_PLAIN");
  assert.equal(login.username, "claude");
});

test("falls back to auth.login_with_api_key when login_ex doesn't exist", async (t) => {
  const nas = await startFakeTrueNAS({ loginEx: false });
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  await c.call("system.info");
  assert.equal(c.session().auth_method, "auth.login_with_api_key");
});

test("if login_ex refuses the request, the older sign-in is used", async (t) => {
  const nas = await startFakeTrueNAS({ loginExInvalid: true });
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  const info = await c.call("system.info");
  assert.equal(info.version, "25.10.8");
  assert.equal(c.session().auth_method, "auth.login_with_api_key");
  assert.deepEqual(nas.methods().slice(0, 2), ["auth.login_ex", "auth.login_with_api_key"]);
});

test("uses the older sign-in when no user name is set", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas, { username: "" });
  t.after(() => (c.close(), nas.close()));
  await c.call("system.info");
  assert.deepEqual(nas.methods()[0], "auth.login_with_api_key");
});

test("a wrong key gives a plain message and isn't retried with other methods", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas, { apiKey: "1-wrong" });
  t.after(() => (c.close(), nas.close()));
  await assert.rejects(c.call("system.info"), /didn't accept the API key/);
  assert.deepEqual(nas.methods(), ["auth.login_ex"]);
});

test("missing settings are reported without connecting", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  await assert.rejects(client(nas, { fingerprint: "" }).call("system.info"), /fingerprint is missing/);
  await assert.rejects(client(nas, { apiKey: "" }).call("system.info"), /API key is empty/);
  await assert.rejects(client(nas, { host: "" }).call("system.info"), /address is empty/);
  assert.equal(nas.state.connections, 0);
});

test("a certificate that doesn't match the pin: key never sent", async (t) => {
  const nas = await startFakeTrueNAS();
  t.after(() => nas.close());
  const c = client(nas, { fingerprint: "11".repeat(32) });
  await assert.rejects(c.call("system.info"), (e) => e.code === "PIN_MISMATCH" && e.seen_fingerprint === nas.fingerprint);
  assert.equal(nas.state.calls.length, 0);
});

test("only allow-listed methods can be called", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  for (const m of ["filesystem.listdir", "filesystem.get", "filesystem.file_get_contents", "app.config", "app.delete", "pool.dataset.delete", "pool.snapshot.delete", "system.reboot", "system.shutdown", "update.run", "user.query", "api_key.query", "certificate.query", "cloudsync.credentials.query", "core.call", "auth.login_ex"]) {
    await assert.rejects(c.call(m), /isn.t allowed|only used inside nas_inventory|may only delete restore-test/, m);
  }
  assert.equal(nas.state.calls.length, 0, "refused methods never reach the NAS");
});

test("changes are refused while Allow changes is off", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  for (const m of ["app.redeploy", "app.stop", "app.start", "app.pull_images", "app.create", "pool.dataset.create", "pool.snapshot.create"]) {
    await assert.rejects(c.call(m, ["x"]), /Changes are off/, m);
  }
  assert.equal(nas.state.calls.length, 0);
});

test("replication.query only with a select of safe fields", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  await assert.rejects(c.call("replication.query"), /safe fields/);
  await assert.rejects(c.call("replication.query", [[], { select: ["name", "ssh_credentials"] }]), /safe fields/);
  const rows = await c.call("replication.query", [[], { select: ["name", "target_dataset"] }]);
  assert.deepEqual(rows, [{ name: "suite to backup box", target_dataset: "backup/suite" }]);
});

test("keychaincredential.query only for SSH connections, only id and name", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  for (const params of [[], [[]], [[], { select: ["id", "name"] }], [[["type", "=", "SSH_KEY_PAIR"]], { select: ["id", "name"] }], [[["type", "=", "SSH_CREDENTIALS"]], { select: ["id", "name", "attributes"] }], [[["type", "=", "SSH_CREDENTIALS"]]], [[["type", "=", "SSH_CREDENTIALS"], ["attributes.host", "=", "x"]], { select: ["id"] }]]) {
    await assert.rejects(c.call("keychaincredential.query", params), /only allowed for SSH connections/, JSON.stringify(params));
  }
  assert.equal(nas.state.calls.length, 0);
  const rows = await c.call("keychaincredential.query", [[["type", "=", "SSH_CREDENTIALS"]], { select: ["id", "name"] }]);
  assert.deepEqual(rows, [{ id: 3, name: "home-nas" }]);
});

test("subscriptions are limited to app logs", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  await assert.rejects(c.call("core.subscribe", ["core.get_jobs"]), /only subscribe to app logs/);
  await assert.rejects(c.call("core.subscribe", ["filesystem.file_tail_follow:/mnt/TDCPOOL/APPS/opendental-gateway/.env"]), /only subscribe to app logs/);
});

test("jobs are followed until they finish, and failures are reported", async (t) => {
  const nas = await startFakeTrueNAS({ failJob: "app.pull_images" });
  const c = client(nas, { allowChanges: true });
  t.after(() => (c.close(), nas.close()));
  const job = await c.runJob("app.redeploy", ["opendental-gateway"], { interval: 10 });
  assert.equal(job.state, "SUCCESS");
  await assert.rejects(c.runJob("app.pull_images", ["opendental-gateway", { redeploy: true }], { interval: 10 }), /failed: \[EFAULT\] pull failed/);
});

test("a role that doesn't allow a method is explained", async (t) => {
  const nas = await startFakeTrueNAS({ deny: ["alert.list"] });
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  await assert.rejects(c.call("alert.list"), /role in TrueNAS doesn't allow alert\.list/);
});

test("reconnects after the NAS drops the connection", async (t) => {
  const nas = await startFakeTrueNAS();
  const c = client(nas);
  t.after(() => (c.close(), nas.close()));
  await c.call("system.info");
  c.close(); // as if the connection had dropped
  const info = await c.call("system.info");
  assert.equal(info.hostname, "truenas");
  assert.equal(nas.methods().filter((m) => m === "auth.login_ex").length, 2);
});

test("allow list: generic reads only for listed namespaces", () => {
  assert.equal(isGenericReadable("disk.query"), true);
  assert.equal(isGenericReadable("pool.snapshottask.query"), true);
  assert.equal(isGenericReadable("docker.config"), true);
  assert.equal(isGenericReadable("app.config"), false);
  assert.equal(isGenericReadable("user.query"), false);
  assert.equal(isGenericReadable("disk.wipe"), false);
  assert.equal(isGenericReadable("mail.config"), false);
  assert.equal(isGenericReadable("replication.query"), false);
  assert.equal(classify("pool.dataset.create"), "change");
  assert.equal(classify("pool.dataset.delete"), "change"); // restore-test-* only (truenas.js)
});
