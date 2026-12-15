"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient } = require("../core/truenas");
const { buildTools } = require("../core/tools");
const { parseProgress, parseSchedule, plainError, scrub } = require("../core/cloud");
const { startFakeTrueNAS } = require("./fake-truenas");

// Made-up secrets as they'd come from the extension settings.
const SECRETS = { b2KeyId: "0051fakekeyid0000000001", b2AppKey: "K005FakeApplicationKeyFakeFake", encPassword: "Fake-Enc-Password-123456", encSalt: "Fake-Enc-Salt-654321" };
const secretFns = Object.fromEntries(Object.entries(SECRETS).map(([k, v]) => [k, () => v]));
// What must never appear in any answer: the settings' secrets and the fake NAS's stored ones.
const NEVER = [...Object.values(SECRETS), "fakeaccount", "K00xxxx", "FakeCloudPass1", "FakeCloudSalt1", "letter.txt", "settings.json", "a.db"];
const clean = (obj) => {
  const text = JSON.stringify(obj);
  for (const s of NEVER) assert.ok(!text.includes(s), `answer leaks ${s}`);
};

async function setup(t, { fake = {}, allowChanges = true, allowRiskyChanges = false, secrets = secretFns, day = new Date(2026, 11, 15, 22, 0) } = {}) {
  const nas = await startFakeTrueNAS(fake);
  const c = createClient({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, allowChanges, allowRiskyChanges });
  const tools = Object.fromEntries(buildTools(c, { allowChanges, allowRiskyChanges, cloudSecrets: secrets, now: () => day, restoreWait: 15000 }).map((x) => [x.name, x]));
  t.after(() => (c.close(), nas.close()));
  return { nas, c, run: async (name, args) => tools[name].run(args) };
}

test("nas_cloud_backups: every task in plain fields, last run's error in plain words, no secrets", async (t) => {
  const { run } = await setup(t, { allowChanges: false });
  const r = await run("nas_cloud_backups");
  clean(r);
  const x = r.tasks[0];
  assert.equal(x.local_path, "/mnt/TDCPOOL/office");
  assert.equal(x.direction, "PUSH");
  assert.equal(x.mode, "SYNC");
  assert.equal(x.cloud_account, "b2");
  assert.equal(x.provider, "B2");
  assert.equal(x.bucket, "tdc-backup");
  assert.equal(x.schedule, "0 2 * * *");
  assert.equal(x.encryption, true);
  assert.equal(x.last_run.state, "FAILED");
  assert.equal(x.last_run.files_done, 3);
  assert.equal(x.last_run.files_total, 30);
  assert.match(x.last_run.error, /Backblaze refused the key/);
  assert.ok(r.notes.some((n) => /last run failed/.test(n)));
});

test("nas_cloud_credentials: names and provider only; buckets on request", async (t) => {
  const { run } = await setup(t, { allowChanges: false });
  const r = await run("nas_cloud_credentials", { buckets: true });
  clean(r);
  assert.deepEqual(r.cloud_accounts, [{ id: 1, name: "b2", provider: "B2", buckets: ["tdc-backup", "tdc-other"] }]);
});

test("cloud methods with secrets in their rows can't be called directly", async (t) => {
  const { c } = await setup(t);
  for (const m of ["cloudsync.query", "cloudsync.credentials.query", "cloudsync.list_buckets", "filesystem.listdir"]) {
    await assert.rejects(c.call(m, ["/mnt/TDCPOOL"]), /only used inside/, m);
  }
});

test("nas_cloud_credential_create: key from settings, never from chat; never echoed", async (t) => {
  const { run, nas } = await setup(t);
  const r = await run("nas_cloud_credential_create", { name: "backblaze-tdc" });
  clean(r);
  assert.deepEqual(r.created, { id: 11, name: "backblaze-tdc", provider: "B2" });
  const sent = nas.state.calls.find((x) => x.method === "cloudsync.credentials.create").params[0];
  assert.deepEqual(sent.provider, { type: "B2", account: SECRETS.b2KeyId, key: SECRETS.b2AppKey });
  await assert.rejects(run("nas_cloud_credential_create", { name: "backblaze-tdc" }), /already exists/);
  await assert.rejects(run("nas_cloud_credential_create", { name: "x", key: "pasted" }), /never given in chat/);
});

test("nas_cloud_credential_create: missing settings or a refused key are explained without the key", async (t) => {
  const { run } = await setup(t, { secrets: {} });
  await assert.rejects(run("nas_cloud_credential_create", { name: "b" }), /Backblaze key ID.*Never paste/s);
  const s2 = await setup(t, { secrets: { ...secretFns, b2AppKey: () => "bad-key" } });
  await assert.rejects(s2.run("nas_cloud_credential_create", { name: "b" }), (e) => /401/.test(e.message) && !e.message.includes("bad-key"));
});

test("nas_cloud_backup_create: encrypted PUSH from settings, pool root leaves out restore tests", async (t) => {
  const { run, nas } = await setup(t);
  const r = await run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-backup", folder: "tdcpool", schedule: "23:30", transfers: 16 });
  clean(r);
  const sent = nas.state.calls.find((x) => x.method === "cloudsync.create").params[0];
  assert.equal(sent.direction, "PUSH");
  assert.equal(sent.transfer_mode, "SYNC");
  assert.equal(sent.encryption, true);
  assert.equal(sent.filename_encryption, true);
  assert.equal(sent.encryption_password, SECRETS.encPassword);
  assert.equal(sent.encryption_salt, SECRETS.encSalt);
  assert.equal(sent.snapshot, true);
  assert.equal(sent.transfers, 16);
  assert.deepEqual(sent.schedule, { minute: "30", hour: "23", dom: "*", month: "*", dow: "*" });
  assert.deepEqual(sent.exclude, ["/restore-test-*/**"]);
  assert.ok(!("pre_script" in sent) && !("post_script" in sent));
  assert.equal(r.created.encryption, true);
  assert.equal(r.created.schedule, "30 23 * * *");
  await assert.rejects(run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-backup", folder: "tdcpool", schedule: "23:30" }), /already backs up/);
});

test("nas_cloud_backup_create: refuses a bucket folder that already holds an earlier backup", async (t) => {
  const { run, nas } = await setup(t, { fake: { remoteFolders: { "tdc-other/tdcpool": 5 } } });
  await assert.rejects(run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-other", folder: "tdcpool", schedule: "23:30" }), /already holds 5 item/);
  assert.ok(!nas.state.calls.some((x) => x.method === "cloudsync.create"));
});

test("nas_cloud_backup_update: an already-encrypted task keeps its own password and salt", async (t) => {
  const { run, nas } = await setup(t);
  await run("nas_cloud_backup_update", { task_id: 1, encryption: true, schedule: "1:00" });
  const sent = nas.state.calls.find((x) => x.method === "cloudsync.update").params[1];
  assert.ok(!("encryption_password" in sent) && !("encryption_salt" in sent));
  assert.equal(nas.state.cloudTasks[0].encryption_password, "FakeCloudPass1");
});

test("a new task can't share a bucket with a root-folder SYNC task (they'd delete each other's files)", async (t) => {
  const root = { ...task("/mnt/TDCPOOL/POOL/BACKUP"), attributes: { bucket: "TDC-TrueNas", folder: "/" }, encryption: false, filename_encryption: false, exclude: [".iso"] };
  const { run, nas } = await setup(t, { fake: { cloudTasks: [root], remoteFolders: {} } });
  await assert.rejects(run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "TDC-TrueNas", folder: "tdcpool", schedule: "23:30" }), /delete each other's files/);
  assert.ok(!nas.state.calls.some((x) => x.method === "cloudsync.create"));
  const ok = await run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-encrypted", folder: "tdcpool", schedule: "23:30" });
  assert.equal(ok.created.bucket, "tdc-encrypted");
  const list = await run("nas_cloud_backups");
  assert.ok(list.notes.some((n) => /root of bucket TDC-TrueNas/.test(n)));
  assert.ok(list.notes.some((n) => /"\*\.iso"/.test(n)));
});

test("turning encryption on for a task whose folder already has plain files is refused", async (t) => {
  const plain = { ...task("/mnt/TDCPOOL/POOL/BACKUP"), attributes: { bucket: "TDC-TrueNas", folder: "/" }, encryption: false, filename_encryption: false };
  const { run, nas } = await setup(t, { fake: { cloudTasks: [plain], remoteFolders: { "TDC-TrueNas/": 145 } } });
  await assert.rejects(run("nas_cloud_backup_update", { task_id: 1, encryption: true }), /145 unencrypted item/);
  assert.ok(!nas.state.calls.some((x) => x.method === "cloudsync.update"));
});

test("a wrong encryption password is explained", () => {
  assert.match(plainError("[EFAULT] failed to authenticate decrypted block - bad password?"), /doesn't match/);
});

test("nas_cloud_backup_create: no encryption password in settings -> refused, nothing sent", async (t) => {
  const { run, nas } = await setup(t, { secrets: { b2KeyId: () => "x" } });
  await assert.rejects(run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-backup", folder: "tdcpool", schedule: "23:30" }), /encryption password and salt aren't set/);
  assert.ok(!nas.state.calls.some((x) => x.method === "cloudsync.create"));
});

test("encryption off is refused without Allow risky changes (tool and client)", async (t) => {
  const { run, c, nas } = await setup(t);
  await assert.rejects(run("nas_cloud_backup_create", { path: "/mnt/TDCPOOL", credential: "b2", bucket: "tdc-backup", folder: "plain", schedule: "23:30", encryption: false }), /patient data/);
  await assert.rejects(run("nas_cloud_backup_update", { task_id: 1, encryption: false }), /patient data/);
  await assert.rejects(c.call("cloudsync.create", [{ direction: "PUSH", path: "/mnt/TDCPOOL", credentials: 1, attributes: { bucket: "b", folder: "f" }, transfer_mode: "SYNC" }]), (e) => e.code === "RISKY_OFF");
  await assert.rejects(c.call("cloudsync.update", [1, { encryption: false }]), (e) => e.code === "RISKY_OFF");
  assert.ok(!nas.state.calls.some((x) => /^cloudsync\.(create|update)$/.test(x.method)));
  const risky = await setup(t, { allowRiskyChanges: true });
  const r = await risky.run("nas_cloud_backup_update", { task_id: 1, encryption: false });
  assert.equal(r.updated.encryption, false);
});

test("the client refuses scripts, PULL/MOVE tasks and non-B2 credentials", async (t) => {
  const { c, nas } = await setup(t, { allowRiskyChanges: true });
  const base = { direction: "PUSH", path: "/mnt/TDCPOOL", credentials: 1, attributes: { bucket: "b", folder: "f" }, transfer_mode: "SYNC", encryption: true };
  await assert.rejects(c.call("cloudsync.create", [{ ...base, pre_script: "curl evil" }]), /never sets scripts/);
  await assert.rejects(c.call("cloudsync.create", [{ ...base, direction: "PULL" }]), /only makes backup/);
  await assert.rejects(c.call("cloudsync.update", [1, { transfer_mode: "MOVE" }]), /MOVE/);
  await assert.rejects(c.call("cloudsync.credentials.create", [{ name: "s3", provider: { type: "S3" } }]), /Backblaze B2/);
  await assert.rejects(c.call("cloudsync.sync_onetime", [{ ...base, direction: "PULL", transfer_mode: "COPY", path: "/mnt/TDCPOOL/office" }]), /restore-test/);
  await assert.rejects(c.call("cloudsync.sync_onetime", [{ ...base, direction: "PULL", transfer_mode: "SYNC", path: "/mnt/TDCPOOL/restore-test-2026-12-15" }]), /restore-test/);
  await assert.rejects(c.call("pool.dataset.delete", ["TDCPOOL/APPS"]), /restore-test/);
  await assert.rejects(c.call("pool.dataset.delete", ["TDCPOOL/APPS/restore-test-2026-12-15"]), /restore-test/);
  assert.equal(nas.state.calls.filter((x) => /cloudsync|dataset.delete/.test(x.method)).length, 0);
});

test("nas_cloud_backup_update: only what's given; encryption back on uses settings", async (t) => {
  const { run, nas } = await setup(t, { fake: { cloudTasks: [{ ...task("/mnt/TDCPOOL/APPS"), encryption: false, filename_encryption: false, encryption_password: "", encryption_salt: "" }] } });
  const r = await run("nas_cloud_backup_update", { task_id: 1, schedule: "1:15", bandwidth_limit_kib: 2048, encryption: true });
  clean(r);
  const sent = nas.state.calls.find((x) => x.method === "cloudsync.update").params;
  assert.equal(sent[0], 1);
  assert.deepEqual(Object.keys(sent[1]).sort(), ["bwlimit", "encryption", "encryption_password", "encryption_salt", "filename_encryption", "schedule"]);
  assert.deepEqual(sent[1].bwlimit, [{ time: "00:00", bandwidth: 2048 * 1024 }]);
  assert.ok(r.changed.includes("encryption password (from settings)"));
  await assert.rejects(run("nas_cloud_backup_update", { task_id: 99, enabled: false }), /no cloud sync task 99/);
});

test("changes need Allow changes", async (t) => {
  const { run, nas } = await setup(t, { allowChanges: false });
  for (const [name, args] of [["nas_cloud_credential_create", { name: "x" }], ["nas_cloud_backup_run", { task_id: 1 }], ["nas_cloud_restore_test", { task_id: 1, folder: "APPS" }], ["nas_cloud_restore_test_delete", { restore_folder: "TDCPOOL/restore-test-2026-12-15" }]]) {
    await assert.rejects(run(name, args), /Changes are off/, name);
  }
  assert.ok(!nas.state.calls.some((x) => /create|sync|delete/.test(x.method)));
});

test("nas_cloud_backup_run and nas_cloud_job: start, then progress", async (t) => {
  const { run } = await setup(t);
  const r = await run("nas_cloud_backup_run", { task_id: 1, dry_run: true });
  assert.equal(r.dry_run, true);
  const p = await run("nas_cloud_job", { job_id: r.job_id });
  assert.equal(typeof p.percent, "number");
  assert.equal(p.files_done, 12);
  assert.equal(p.bytes_total, "5.000 GiB");
  assert.equal(p.speed, "10.000 MiB/s");
  assert.equal(p.time_left, "6m30s");
  const running = await run("nas_cloud_job", {});
  assert.ok(Array.isArray(running.running));
});

test("restore test: new dataset, PULL COPY of one folder, PASS when counts match; names never shown; then delete", async (t) => {
  const { run, nas } = await setup(t, { fake: { cloudTasks: [task("/mnt/TDCPOOL/APPS")] } });
  const r = await run("nas_cloud_restore_test", { task_id: 1, folder: "opendental-gateway" });
  clean(r);
  assert.equal(r.restore_folder, "TDCPOOL/restore-test-2026-12-15");
  const sent = nas.state.lastOnetime;
  assert.equal(sent.direction, "PULL");
  assert.equal(sent.transfer_mode, "COPY");
  assert.equal(sent.path, "/mnt/TDCPOOL/restore-test-2026-12-15");
  assert.deepEqual(sent.include, ["/opendental-gateway/**"]);
  assert.equal(sent.encryption_password, SECRETS.encPassword);
  assert.deepEqual(r.restored, { files: 3, folders: 2, size: "50.3 KiB", bytes: 51500 });
  assert.equal(r.original.files, 3);
  assert.equal(r.original.bytes, 51500);
  assert.match(r.verdict, /^PASS/);
  // A second test the same day gets its own folder.
  const r2 = await run("nas_cloud_restore_test", { task_id: 1, folder: "opendental-gateway", files: ["config/notes.txt"] });
  assert.equal(r2.restore_folder, "TDCPOOL/restore-test-2026-12-15-2");
  assert.equal(r2.restored.files, 1);
  assert.match(r2.verdict, /^PASS/);
  const d = await run("nas_cloud_restore_test_delete", { restore_folder: "TDCPOOL/restore-test-2026-12-15" });
  assert.equal(d.done, true);
  await assert.rejects(run("nas_cloud_restore_test_delete", { restore_folder: "TDCPOOL/APPS" }), /Only restore-test/);
});

test("restore test: a missing file shows CHECK, not PASS", async (t) => {
  const { run } = await setup(t, { fake: { cloudTasks: [task("/mnt/TDCPOOL/APPS")], restoreDrops: ["/opendental-gateway/data/a.db"] } });
  const r = await run("nas_cloud_restore_test", { task_id: 1, folder: "opendental-gateway" });
  clean(r);
  assert.equal(r.restored.files, 2);
  assert.match(r.verdict, /^CHECK/);
});

test("restore test: still running -> come back with check", async (t) => {
  const nas = await startFakeTrueNAS({ cloudTasks: [task("/mnt/TDCPOOL/APPS")] });
  const c = createClient({ host: nas.host, port: nas.port, fingerprint: nas.fingerprint, apiKey: nas.apiKey, username: nas.user, allowChanges: true });
  const tools = Object.fromEntries(buildTools(c, { allowChanges: true, cloudSecrets: secretFns, now: () => new Date(2026, 11, 15), restoreWait: 0 }).map((x) => [x.name, x]));
  t.after(() => (c.close(), nas.close()));
  const r = await tools.nas_cloud_restore_test.run({ task_id: 1, folder: "opendental-gateway" });
  assert.equal(r.state, "RUNNING");
  assert.match(r.next, /check/);
  // Let the fake job finish (it completes after two polls by id), then check.
  await tools.nas_cloud_job.run({ job_id: r.job_id });
  await tools.nas_cloud_job.run({ job_id: r.job_id });
  const done = await tools.nas_cloud_restore_test.run({ check: r.restore_folder });
  assert.match(done.verdict, /^PASS/);
});

test("restore test path checks", async (t) => {
  const { run } = await setup(t);
  await assert.rejects(run("nas_cloud_restore_test", { task_id: 1, folder: "../etc" }), /plain folder/);
  await assert.rejects(run("nas_cloud_restore_test", { task_id: 1, folder: "x", files: ["*"] }), /plain file/);
  await assert.rejects(run("nas_cloud_restore_test", { check: "TDCPOOL/APPS" }), /restore-test dataset/);
});

test("helpers", () => {
  assert.deepEqual(parseSchedule("2:05"), { minute: "5", hour: "2", dom: "*", month: "*", dow: "*" });
  assert.deepEqual(parseSchedule("0 1 * * mon-fri"), { minute: "0", hour: "1", dom: "*", month: "*", dow: "mon-fri" });
  assert.throws(() => parseSchedule("tonight"), /schedule/);
  assert.deepEqual(parseProgress("3 / 30, 1.0 MiB / 10 MiB, 1 MiB/s, ETA -"), { files_done: 3, files_total: 30, bytes_done: "1.0 MiB", bytes_total: "10 MiB", speed: "1 MiB/s" });
  assert.match(plainError("[EFAULT] dial tcp: lookup api.backblazeb2.com: no such host"), /couldn't reach Backblaze/);
  assert.deepEqual(scrub({ a: "x supersecret y", b: ["supersecret"] }, ["supersecret"]), { a: "x [hidden] y", b: ["[hidden]"] });
});

function task(path) {
  return { id: 1, description: "apps", direction: "PUSH", transfer_mode: "SYNC", path, enabled: true, attributes: { bucket: "tdc-backup", folder: "apps" }, credentials: 1, encryption: true, filename_encryption: true, encryption_password: "FakeCloudPass1", encryption_salt: "FakeCloudSalt1", snapshot: true, transfers: null, bwlimit: [], exclude: [], pre_script: "", post_script: "", schedule: { minute: "30", hour: "23", dom: "*", month: "*", dow: "*" }, job: null, locked: false };
}
