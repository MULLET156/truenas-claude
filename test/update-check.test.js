"use strict";
// The connector says when a newer regular release is out (Claude Desktop won't update it).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createUpdateChecker, withUpdateNotice, compareVersions } = require("../core/update-check");

function fakeGitHub(release, calls = []) {
  return async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (release instanceof Error) throw release;
    return { ok: true, json: async () => release };
  };
}

test("versions compare numerically", () => {
  assert.equal(compareVersions("0.16.0", "0.15.10"), 1);
  assert.equal(compareVersions("0.15.1", "0.15.1"), 0);
  assert.equal(compareVersions("junk", "0.1.0"), -1);
});

test("a newer regular release: noted once per session, with the download link; nothing about the office is sent", async () => {
  const calls = [];
  const c = createUpdateChecker({ version: "0.15.1", fetchImpl: fakeGitHub({ tag_name: "v0.16.0", html_url: "https://github.com/MULLET156/truenas-claude/releases/tag/v0.16.0" }, calls) });
  const s = await c.check();
  assert.deepEqual(s, { installed: "0.15.1", latest: "0.16.0", update_available: true, download: "https://github.com/MULLET156/truenas-claude/releases/tag/v0.16.0" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/repos/MULLET156/truenas-claude/releases/latest");
  assert.deepEqual(Object.keys(calls[0].headers).sort(), ["Accept", "User-Agent"]);
  const n = c.notice();
  assert.match(n.message, /0\.16\.0.*0\.15\.1.*truenas\.mcpb.*Install Extension/);
  assert.equal(c.notice(), null, "only once");
  // Within a day it doesn't ask again.
  await c.check();
  assert.equal(calls.length, 1);
});

test("no note when current, for test builds, when GitHub fails, or when turned off", async () => {
  for (const [rel, label] of [[{ tag_name: "v0.15.1" }, "same"], [{ tag_name: "v0.14.0" }, "older"], [{ tag_name: "v0.17.0-test.3", prerelease: true }, "test build"], [new Error("offline"), "offline"]]) {
    const c = createUpdateChecker({ version: "0.15.1", fetchImpl: fakeGitHub(rel) });
    assert.equal((await c.check()).update_available, false, label);
    assert.equal(c.notice(), null, label);
  }
  const calls = [];
  const off = createUpdateChecker({ version: "0.15.1", enabled: false, fetchImpl: fakeGitHub({ tag_name: "v9.0.0" }, calls) });
  assert.equal((await off.check()).checking, "off");
  assert.equal(off.start(), null);
  assert.equal(calls.length, 0);
});

test("tools: the first answer carries the note; nas_connection_check always shows the versions", async () => {
  const c = createUpdateChecker({ version: "0.15.1", fetchImpl: fakeGitHub({ tag_name: "v0.16.0", html_url: "https://example.com/r" }) });
  await c.check();
  const tools = withUpdateNotice(
    [
      { name: "nas_pools", run: async () => ({ results: [1] }) },
      { name: "nas_connection_check", run: async () => ({ results: { ok: true } }) },
    ],
    c
  );
  const [list, conn] = tools;
  const first = await list.run({});
  assert.equal(first.connector_update.latest, "0.16.0");
  assert.deepEqual(first.results, [1]);
  assert.equal((await list.run({})).connector_update, undefined, "once");
  const cc = await conn.run({});
  assert.deepEqual(cc.connector, { installed: "0.15.1", latest: "0.16.0", update_available: true, download: "https://example.com/r" });
});
