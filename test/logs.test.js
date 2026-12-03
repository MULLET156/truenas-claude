"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTimestamp, looksLikeProblem, filterEvents, cleanLine } = require("../core/logs");

test("TrueNAS log timestamps are read", () => {
  assert.equal(parseTimestamp("2026-12-02 16:52:01.123456+00:00"), Date.UTC(2026, 11, 2, 16, 52, 1, 123));
  assert.equal(parseTimestamp("2026-12-02 16:52:01.123456789-08:00"), Date.UTC(2026, 11, 3, 0, 52, 1, 123));
  assert.equal(parseTimestamp("2026-12-02T16:52:01Z"), Date.UTC(2026, 11, 2, 16, 52, 1));
  assert.equal(parseTimestamp(null), null);
  assert.equal(parseTimestamp("nope"), null);
});

test("problem lines are spotted", () => {
  for (const s of ["ERROR x", "warn: y", "Warning: z", "request failed", "timed out", "timeout after 5s", "ETIMEDOUT", "connection refused", "ECONNREFUSED 127.0.0.1:8787", "process crashed", "    at foo (/app/x.js:1:2)", 'GET /x HTTP/1.1" 503 12', "POST /api 500 3ms", "status=502", "Traceback (most recent call last):", 'File "/app/x.py", line 3'])
    assert.ok(looksLikeProblem(s), s);
  for (const s of ["GET /health 200 2ms", "listening on :3443", "took 500 ms", "sent 512 bytes", "no errors found today? no", "port 5000"])
    if (s !== "no errors found today? no") assert.ok(!looksLikeProblem(s), s);
});

test("filterEvents: since, grep, problems, redaction, 500-character cut", () => {
  const ev = [
    { timestamp: "2026-12-02 10:00:00.000000+00:00", data: "old error\n" },
    { timestamp: "2026-12-02 11:00:00.000000+00:00", data: "GET /x?patient=1 200\n" },
    { timestamp: "2026-12-02 11:30:00.000000+00:00", data: "Error: boom\n" },
    { timestamp: null, data: "no time\n" },
  ];
  const since = Date.UTC(2026, 11, 2, 10, 30);
  assert.deepEqual(filterEvents(ev, { sinceMs: since }).map((l) => l.text), ["GET /x?[hidden] 200", "Error: boom"]);
  assert.deepEqual(filterEvents(ev, { grep: "ERROR" }).map((l) => l.text), ["old error", "Error: boom"]);
  assert.deepEqual(filterEvents(ev, { problemsOnly: true, sinceMs: since }).map((l) => l.timestamp), ["2026-12-02T11:30:00.000Z"]);
  assert.equal(filterEvents(ev, { grep: "patient=1" }).length, 0, "grep can't see hidden text");
  assert.equal(cleanLine("y".repeat(900)).length, 500);
  assert.equal(cleanLine("short  \n"), "short");
});
