"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { redact, redactText } = require("../core/redact");

test("secret-sounding fields are hidden, useful ones kept", () => {
  const r = redact({
    name: "opendental-gateway",
    password: "hunter2",
    api_key: "abc",
    apiKey: "abc",
    OD_DEVELOPER_KEY: "dev",
    private_key: "x",
    token: "t",
    client_secret: "s",
    key_loaded: false,
    encryption: true,
    key_format: "HEX",
    nested: [{ secret: "s", ok: 1 }],
    environment: { A: "b" },
    empty_password: "",
    has_password: true,
  });
  assert.deepEqual(r, {
    name: "opendental-gateway",
    password: "[hidden]",
    api_key: "[hidden]",
    apiKey: "[hidden]",
    OD_DEVELOPER_KEY: "[hidden]",
    private_key: "[hidden]",
    token: "[hidden]",
    client_secret: "[hidden]",
    key_loaded: false,
    encryption: true,
    key_format: "HEX",
    nested: [{ secret: "[hidden]", ok: 1 }],
    environment: "[hidden]",
    empty_password: "",
    has_password: true,
  });
});

test("secret-looking text is hidden wherever it appears", () => {
  const cases = [
    ["OD_CUSTOMER_KEY=abcDEF123ghi", "OD_CUSTOMER_KEY=[hidden]"],
    ['{"password": "hunter2"}', '{"password": "[hidden]"}'],
    ["Authorization: Bearer abc.def.ghi123", "Authorization: [hidden]"],
    ["token=xyz123 rest", "token=[hidden] rest"],
    ["key 12-" + "a1B2".repeat(16) + " used", "key [hidden] used"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "jwt [hidden]"],
    ["-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----", "[hidden]"],
    ["random " + "Ab3".repeat(12) + " end", "random [hidden] end"],
    ["gh ghp_" + "a".repeat(36), "gh [hidden]"],
  ];
  for (const [input, want] of cases) assert.equal(redactText(input), want, input);
});

test("ordinary log lines, paths, image names and ids are left alone", () => {
  const keep = [
    "starting gateway v0.17.0",
    "listening on http://127.0.0.1:8787",
    "/mnt/TDCPOOL/APPS/opendental-gateway",
    "ghcr.io/mullet156/opendental-claude:latest",
    "sha256:" + "0123456789abcdef".repeat(4),
    "container " + "c".repeat(64),
    "TDCPOOL/APPS/opendental-gateway@auto-2026-11-29_00-00",
    "GET /v1/reports/ar_aging_totals 200 12ms",
    "lab sync: 3 cases updated",
  ];
  for (const s of keep) assert.equal(redactText(s), s, s);
});
