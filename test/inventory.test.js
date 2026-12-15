"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient, fromLegacyError, explain } = require("../core/truenas");
const { buildTools } = require("../core/tools");
const { chartEssentials, pick } = require("../core/inventory");
const { startFakeTrueNAS } = require("./fake-truenas");

async function setup(t, { fake = {}, allowChanges = false } = {}) {
  const nas = await startFakeTrueNAS(fake);
  const c = createClient({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, allowChanges });
  const tools = Object.fromEntries(buildTools(c, { allowChanges }).map((x) => [x.name, x]));
  t.after(() => (c.close(), nas.close()));
  return { nas, c, run: (name, args) => tools[name].run(args) };
}

// Secrets planted in the fake's rows; none may appear in any answer.
const PLANTED = [/\$6\$/, /AABBCCDDEEFF/, /AAAAFAKEFAKE/, /FakeUpsPassword/, /FakeCloudPass/, /fakeaccount/, /K00xxxx/, /PRIVATE KEY/, /hunter2/, /FAKEFAKEFAKEFAKE/, /claim-/, /example\.invalid/, /curl /];
const assertClean = (obj) => {
  const text = JSON.stringify(obj);
  for (const re of PLANTED) assert.doesNotMatch(text, re);
};

test("older TrueNAS (no /api/current): switches to /websocket, signs in, reads", async (t) => {
  const { c, nas, run } = await setup(t, { fake: { legacy: true } });
  const r = await run("nas_connection_check");
  assert.equal(r.connected, true);
  assert.match(r.api, /websocket/);
  assert.match(r.read_only, /only reads/);
  assert.equal(r.sign_in_method, "auth.login_with_api_key");
  assert.equal(c.isLegacy(), true);
  assert.ok(!nas.methods().includes("auth.login_ex"), "no login_ex on the legacy API");
});

test("older TrueNAS: every change is refused before it's sent, even with Allow changes on", async (t) => {
  const { c, nas, run } = await setup(t, { fake: { legacy: true }, allowChanges: true });
  await c.ensure();
  const before = nas.state.calls.length;
  await assert.rejects(c.call("app.stop", ["plex"]), (e) => e.code === "LEGACY_READ_ONLY");
  await assert.rejects(c.call("pool.dataset.create", [{ name: "tank/x" }]), (e) => e.code === "LEGACY_READ_ONLY");
  await assert.rejects(run("nas_snapshot_create", { dataset: "tank/media" }), /only reads|older version/);
  assert.equal(nas.state.calls.filter((x, i) => i >= before && !/query|config|version|info/.test(x.method)).length, 0);
});

test("older TrueNAS: a missing method is explained like on the new API", async (t) => {
  const { c } = await setup(t, { fake: { legacy: true } });
  await assert.rejects(c.call("app.query"), (e) => e.code === "METHOD_NOT_FOUND");
});

test("legacy errors map to the same plain sentences", () => {
  assert.equal(explain("x.y", fromLegacyError({ errname: "ENOMETHOD", reason: "Method x.y not found" })).code, "METHOD_NOT_FOUND");
  assert.equal(explain("x.y", fromLegacyError({ errname: "EACCES", reason: "Not authorized" })).code, "EACCES");
  assert.equal(explain("x.y", fromLegacyError({ errname: "EINVAL", type: "VALIDATION", reason: "bad", extra: [["x.name", "bad", 22]] })).code, "EINVAL");
});

test("inventory-only methods can't be called outside nas_inventory, and getacl only under /mnt", async (t) => {
  const { c, nas } = await setup(t);
  for (const m of ["user.query", "cloudsync.query", "certificate.query", "ups.config", "cronjob.query", "filesystem.getacl", "chart.release.query"]) {
    await assert.rejects(c.call(m), /only used inside nas_inventory/, m);
  }
  for (const p of ["/etc", "/mnt/../etc", "/mnt/tank/../../etc", "relative", ""]) {
    await assert.rejects(c.call("filesystem.getacl", [p], { inventory: true }), /under \/mnt/, p);
  }
  assert.equal(nas.state.calls.length, 0);
});

test("nas_query still can't reach inventory-only methods", async (t) => {
  const { run } = await setup(t);
  for (const m of ["user.query", "cloudsync.query", "certificate.query", "ups.config", "smb.config"]) {
    await assert.rejects(run("nas_query", { method: m }), /can't call/, m);
  }
});

test("nas_inventory on a current TrueNAS: everything, no secrets", async (t) => {
  const { run } = await setup(t);
  const r = await run("nas_inventory");
  assertClean(r);
  assert.equal(r.api, "/api/current");
  assert.deepEqual(r.pools[0].layout.data[0], { type: "MIRROR", status: "ONLINE", disks: ["sda", "sdb"] });
  assert.equal(r.apps_pool.system, "Docker");
  assert.ok(r.datasets.some((d) => d.id === "TDCPOOL/APPS" && d.compression === "LZ4"));
  const apps = r.permissions.find((p) => p.dataset === "TDCPOOL/APPS");
  assert.equal(apps.acltype, "NFS4");
  assert.deepEqual(apps.entries[1], { tag: "GROUP", who: "staff", id: 3100, type: "ALLOW", perms: "MODIFY", flags: "INHERIT" });
  const fd = r.users.find((u) => u.username === "frontdesk");
  assert.equal(fd.uid, 3001);
  assert.equal(fd.has_ssh_key, true);
  assert.equal(fd.group_name, "staff");
  assert.ok(!("email" in fd) && !("smbhash" in fd) && !("unixhash" in fd) && !("sshpubkey" in fd));
  assert.equal(r.smb.shares[0].name, "office");
  assert.ok(!("auxsmbconf" in r.smb.shares[0]));
  assert.ok(r.services.some((s) => s.service === "cifs"));
  assert.ok(!r.services.some((s) => s.service === "ssh"), "only services that are on");
  assert.equal(r.ups.driver, "usbhid-ups");
  const app = r.apps.apps.find((a) => a.name === "opendental-gateway");
  assert.deepEqual(app.volumes[0], { source: "/mnt/TDCPOOL/APPS/opendental-gateway", destination: "/config", mode: "rw", type: "bind" });
  const cs = r.data_protection.cloud_sync[0];
  assert.equal(cs.bucket, "tdc-backup");
  assert.equal(cs.cloud_account, "b2");
  assert.equal(cs.encrypted, true);
  assert.equal(r.data_protection.cron_jobs[0].has_command, true);
  assert.equal(r.certificates[0].name, "truenas_default");
  assert.deepEqual(r.network.interfaces[0].addresses, ["192.168.1.200/24"]);
  assert.ok(r.findings.some((f) => /encryption keys/.test(f)), "warns to export keys before reinstalling");
  assert.ok(r.findings.some((f) => /No scrub schedule for pool TDCPOOL/.test(f)));
  assert.ok(r.findings.some((f) => /frontdesk/.test(f) && /UIDs/.test(f)));
});

test("nas_inventory on SCALE 22.12: Kubernetes apps (paths and ports only), findings", async (t) => {
  const { run } = await setup(t, { fake: { legacy: true } });
  const r = await run("nas_inventory");
  assertClean(r);
  assert.match(r.truenas, /22\.12/);
  assert.match(r.api, /read-only/);
  assert.equal(r.apps_pool.system, "Kubernetes (k3s)");
  assert.equal(r.apps.system, "Kubernetes (24.04 or older)");
  const plex = r.apps.apps[0];
  assert.equal(plex.image, "plexinc/pms-docker:1.32");
  assert.deepEqual(plex.host_paths, [{ path: "/mnt/tank/media", used_for: "persistence.media.hostPath" }]);
  assert.deepEqual(plex.ports, [{ port: 32400, used_for: "plexNetwork.webPort" }]);
  assert.ok(!r.datasets.some((d) => /ix-applications/.test(d.id)), "app system datasets are counted, not listed");
  assert.match(r.app_system_datasets, /^2 datasets/);
  const f = r.findings.join("\n");
  assert.match(f, /no redundancy/);
  assert.match(f, /88% full/);
  assert.match(f, /Compression is off on tank\/media/);
  assert.match(f, /Kubernetes/);
  assert.match(f, /No snapshot schedule covers tank\/media, tank\/backups/);
  assert.match(f, /off this NAS/);
  assert.match(f, /SMB1 is on/);
});

test("nas_inventory: a section the role doesn't allow is reported, the rest still comes back", async (t) => {
  const { run } = await setup(t, { fake: { deny: ["user.query", "filesystem.getacl"] } });
  const r = await run("nas_inventory", { sections: ["accounts", "permissions", "services"] });
  assert.match(r.unavailable.users, /role/);
  assert.ok(r.groups.length);
  assert.ok(r.permissions.every((p) => p.unavailable));
  assert.ok(r.services.length);
  assert.equal(r.pools, undefined);
  await assert.rejects(run("nas_inventory", { sections: ["everything"] }), /sections can only be/);
});

test("chartEssentials keeps /mnt paths, ports and the image; skips env and secrets", () => {
  const e = chartEssentials({
    image: { repository: "nginx", tag: "1.27" },
    env: { DB_PATH: "/mnt/tank/should-not-show" },
    environmentVariables: [{ name: "X", value: "/mnt/nope" }],
    storage: { data: { hostPath: "/mnt/tank/web" } },
    service: { main: { ports: { http: { port: 8080 } } } },
    secretPort: { passwordPort: 1234 },
  });
  assert.equal(e.image, "nginx:1.27");
  assert.deepEqual(e.host_paths, [{ path: "/mnt/tank/web", used_for: "storage.data.hostPath" }]);
  assert.deepEqual(e.ports, [{ port: 8080, used_for: "service.main.ports.http.port" }]);
});

test("pick keeps only named fields, with renames", () => {
  assert.deepEqual(pick({ a: 1, b: { c: 2 }, secret: "x" }, ["a", "d:b.c"]), { a: 1, d: 2 });
});
