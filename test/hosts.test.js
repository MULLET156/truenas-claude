"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/truenas");
const { buildTools } = require("../core/tools");
const { readHosts, buildMultiHostTools } = require("../core/hosts");
const { startFakeTrueNAS } = require("./fake-truenas");

/** Settings as Claude Desktop passes them (env), read the way main.js reads them. */
function getter(env) {
  return (name, fallback = "") => {
    const v = String(env[name] || "").trim();
    return !v || v.startsWith("${") ? fallback : v;
  };
}

async function twoBoxes(t, extraEnv = {}, { secondFake = {} } = {}) {
  const office = await startFakeTrueNAS();
  const backup = await startFakeTrueNAS({ noSuite: true, ...secondFake });
  const env = {
    NAS_ADDRESS: `${office.host}:${office.port}`,
    NAS_USERNAME: office.user,
    NAS_API_KEY: office.apiKey,
    NAS_CERT_FINGERPRINT: office.fingerprint,
    NAS2_CODENAME: "backup",
    NAS2_ADDRESS: `${backup.host}:${backup.port}`,
    NAS2_USERNAME: backup.user,
    NAS2_API_KEY: "9-" + "B".repeat(64), // a different (made-up) key; the fake only accepts its own
    NAS2_CERT_FINGERPRINT: backup.fingerprint,
    NAS2_ALLOW_CHANGES: "true",
    ...extraEnv,
  };
  const { hosts, problems } = readHosts(getter(env));
  const clients = [];
  const makeClient = (h) => {
    const c = createClient({ host: h.address, apiKey: h.apiKey, username: h.username, fingerprint: h.fingerprint, allowChanges: h.allowChanges });
    clients.push(c);
    return c;
  };
  const tools = Object.fromEntries(buildMultiHostTools(hosts, { makeClient, buildTools, problems }).map((x) => [x.name, x]));
  t.after(async () => {
    for (const c of clients) c.close();
    await office.close();
    await backup.close();
  });
  return { office, backup, env, hosts, problems, tools, run: (n, a) => tools[n].run(a) };
}

test("hosts are read from the setting slots; the first is 'office' unless renamed", () => {
  const { hosts, problems } = readHosts(getter({ NAS_ADDRESS: "10.0.0.1", NAS2_ADDRESS: "10.0.0.2", NAS2_CODENAME: "Backup", NAS3_CODENAME: "unused" }));
  assert.deepEqual(hosts.map((h) => [h.slot, h.codename, h.address]), [[1, "office", "10.0.0.1"], [2, "backup", "10.0.0.2"]]);
  assert.deepEqual(problems, []);
  assert.equal(readHosts(getter({})).hosts[0].address, "192.168.1.200", "host 1 keeps its old default address");
  assert.equal(readHosts(getter({ NAS_CODENAME: "${user_config.codename}" })).hosts[0].codename, "office", "an unfilled setting counts as empty");
});

test("bad host settings are reported and that host is left out", () => {
  const { hosts, problems } = readHosts(getter({ NAS_ADDRESS: "a", NAS2_ADDRESS: "b", NAS3_ADDRESS: "c", NAS3_CODENAME: "office", NAS4_ADDRESS: "d", NAS4_CODENAME: "Bad Name!" }));
  assert.deepEqual(hosts.map((h) => h.codename), ["office"]);
  assert.equal(problems.length, 3);
  assert.match(problems.join(" "), /host 2 has an address but no codename/);
  assert.match(problems.join(" "), /host 3 uses the codename "office"/);
  assert.match(problems.join(" "), /host 4's codename "bad name!"/);
});

test("every tool gets a nas input listing the codenames", async (t) => {
  const { tools } = await twoBoxes(t);
  for (const tool of Object.values(tools)) {
    assert.deepEqual(tool.inputSchema.properties.nas.enum, ["office", "backup"], tool.name);
    assert.match(tool.description, /say which one with nas \(office, backup\)/, tool.name);
  }
});

test("with two boxes and no codename, Claude is asked which; nothing is sent to either", async (t) => {
  const { office, backup, run } = await twoBoxes(t);
  const r = await run("nas_pools", {});
  assert.equal(r.needs_nas, true);
  assert.match(r.question, /office or backup/);
  assert.deepEqual(r.hosts.map((h) => h.nas), ["office", "backup"]);
  assert.equal(office.state.calls.length + backup.state.calls.length, 0);
});

test("each codename reaches its own box with its own key", async (t) => {
  const { office, backup, env, run } = await twoBoxes(t);
  const r1 = await run("nas_apps", { nas: "office" });
  assert.equal(r1.nas, "office");
  assert.equal(r1.count, 3);
  assert.equal(backup.state.calls.length, 0, "office's call never reached the backup box");
  // The backup slot holds a different made-up key, which the backup fake refuses: so the
  // refusal proves backup got backup's key, and office's key was never offered there.
  await assert.rejects(run("nas_apps", { nas: "BACKUP" }), /didn't accept the API key/);
  const sent = JSON.stringify(backup.state.calls.map((c) => c.params));
  assert.ok(sent.includes(env.NAS2_API_KEY), "backup got its own key");
  assert.ok(!sent.includes(office.apiKey), "office's key never reached the backup box");
});

test("the right key works on the second box; nas_connection_check without a codename checks both", async (t) => {
  const office = await startFakeTrueNAS();
  const backup = await startFakeTrueNAS({ noSuite: true });
  t.after(async () => (await office.close(), await backup.close()));
  // Both fakes accept the same made-up key; here each slot gets its own box's fingerprint.
  const env = { NAS_ADDRESS: `${office.host}:${office.port}`, NAS_USERNAME: "claude", NAS_API_KEY: office.apiKey, NAS_CERT_FINGERPRINT: office.fingerprint, NAS2_CODENAME: "backup", NAS2_ADDRESS: `${backup.host}:${backup.port}`, NAS2_USERNAME: "claude", NAS2_API_KEY: backup.apiKey, NAS2_CERT_FINGERPRINT: backup.fingerprint, NAS2_ALLOW_CHANGES: "true" };
  const { hosts } = readHosts(getter(env));
  const clients = [];
  const tools = Object.fromEntries(buildMultiHostTools(hosts, { makeClient: (h) => (clients.push(createClient({ host: h.address, apiKey: h.apiKey, username: h.username, fingerprint: h.fingerprint, allowChanges: h.allowChanges })), clients.at(-1)), buildTools }).map((x) => [x.name, x]));
  t.after(() => clients.forEach((c) => c.close()));
  const all = await tools.nas_connection_check.run({});
  assert.deepEqual(all.hosts.map((h) => [h.nas, h.connected, h.settings.allow_changes]), [["office", true, false], ["backup", true, true]]);
  assert.equal((await tools.nas_apps.run({ nas: "backup" })).count, 2, "the backup box has no suite");
  // Allow changes is per box: office refuses, backup may.
  await assert.rejects(tools.nas_app_restart.run({ nas: "office", app_name: "web" }), /Changes are off/);
  const restarted = await tools.nas_app_restart.run({ nas: "backup", app_name: "opendental-gateway" });
  assert.equal(restarted.nas, "backup");
  assert.ok(!office.state.calls.some((c) => c.method === "app.redeploy"), "the change happened only on backup");
});

test("a wrong fingerprint on one box never sends its key, and doesn't affect the other", async (t) => {
  const { office, backup, run } = await twoBoxes(t, { NAS2_CERT_FINGERPRINT: "33".repeat(32) });
  const all = await run("nas_connection_check", {});
  const b = all.hosts.find((h) => h.nas === "backup");
  assert.equal(b.connected, false);
  assert.equal(b.nas_presented_fingerprint, backup.fingerprint);
  assert.equal(backup.state.calls.length, 0, "nothing was sent to the box whose certificate didn't match");
  assert.equal(all.hosts.find((h) => h.nas === "office").connected, true);
  assert.ok(office.state.calls.length > 0);
});

test("an unknown codename is a plain error; one box needs no codename", async (t) => {
  const { run } = await twoBoxes(t);
  await assert.rejects(run("nas_pools", { nas: "garage" }), /no TrueNAS called "garage". Codenames: office, backup/);
  const office = await startFakeTrueNAS();
  t.after(() => office.close());
  const { hosts } = readHosts(getter({ NAS_ADDRESS: `${office.host}:${office.port}`, NAS_USERNAME: "claude", NAS_API_KEY: office.apiKey, NAS_CERT_FINGERPRINT: office.fingerprint }));
  const c = createClient({ host: hosts[0].address, apiKey: hosts[0].apiKey, username: "claude", fingerprint: hosts[0].fingerprint });
  t.after(() => c.close());
  const tools = Object.fromEntries(buildMultiHostTools(hosts, { makeClient: () => c, buildTools }).map((x) => [x.name, x]));
  const r = await tools.nas_pools.run({});
  assert.equal(r.nas, "office");
  assert.equal(r.pools[0].name, "TDCPOOL");
  assert.equal((await tools.nas_pools.run({ nas: "office" })).nas, "office");
});

test("setting problems show in the connection check", async (t) => {
  const { run } = await twoBoxes(t, { NAS3_ADDRESS: "10.0.0.3" });
  const all = await run("nas_connection_check", {});
  assert.match(all.setting_problems.join(" "), /host 3 has an address but no codename/);
});
