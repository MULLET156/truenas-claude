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

test("suite logs: query strings, patient numbers, emails and phone numbers are hidden", () => {
  const cases = [
    ["GET /patients/view?patient=1432&name=Jane%20Doe 200 12ms", "GET /patients/view?[hidden] 200 12ms"],
    ["https://192.168.1.200:3443/daysheet?date=2026-12-02 200", "https://192.168.1.200:3443/daysheet?[hidden] 200"],
    ["loaded PatNum 1432 and AptNum=998, pat=55 apt: 77", "loaded PatNum [hidden] and AptNum=[hidden], pat=[hidden] apt: [hidden]"],
    ['{"PatNum":1432,"AptNum": 12}', '{"PatNum":[hidden],"AptNum": [hidden]}'],
    ["patient=7 patient_id=8 PatNum#9", "patient=[hidden] patient_id=[hidden] PatNum#[hidden]"],
    ["GET /api/patients/1432/notes 200", "GET /api/patients/[hidden]/notes 200"],
    ["GET /v1/appointments/55 200", "GET /v1/appointments/[hidden] 200"],
    ["sent to jane.doe@example.com ok", "sent to [hidden] ok"],
    ["call (541) 555-0134 or 541-555-0134 or +1 541.555.0134", "call [hidden] or [hidden] or [hidden]"],
    ["phone=5415550134 cell: 5415550135", "phone=[hidden] cell: [hidden]"],
  ];
  for (const [input, want] of cases) assert.equal(redactText(input), want, input);
});

test("suite logs: ordinary troubleshooting details survive", () => {
  const keep = [
    "2026-12-02T16:52:01.123Z listening on http://127.0.0.1:8787",
    "192.168.1.200 10.0.0.12 v0.17.0 port 3443 took 1234 ms",
    "at 2026-12-02 16:52:01.123456+00:00",
    "error: connect ECONNREFUSED 127.0.0.1:8787",
    "GET /health 200 2ms",
    "POST /api/notes 502 31ms",
    "    at fetchGateway (/app/server/gateway.js:42:11)",
    "request timeout after 30000 ms",
  ];
  for (const s of keep) assert.equal(redactText(s), s, s);
});
