"use strict";
/**
 * Helpers for container logs: timestamps, filtering, and spotting lines that look like problems.
 * TrueNAS (25.10) sends each log line as { data, timestamp }, where timestamp is the Docker
 * RFC 3339 time re-printed by Python, e.g. "2026-12-02 16:52:01.123456+00:00".
 */

const { redactText } = require("./redact");

const MAX_LINE = 500;

/** -> milliseconds since 1970, or null. Accepts "2026-12-02 16:52:01.123456789+00:00" and ISO forms. */
function parseTimestamp(ts) {
  if (!ts || typeof ts !== "string") return null;
  let s = ts.trim().replace(" ", "T");
  s = s.replace(/(\.\d{3})\d+/, "$1"); // JavaScript dates keep milliseconds only
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// error, warn, failed, timeout, refused, crash, a stack trace, HTTP 5xx.
const PROBLEM = [
  /\b(error|err!?|errors|fatal|panic|exception|traceback|uncaught|unhandled)\b/i,
  /\bwarn(ing)?\b/i,
  /\bfail(ed|ure|s)?\b/i,
  /\btime(d)?[ -]?out\b|\btimeout\b|ETIMEDOUT/i,
  /\brefused\b|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND/i,
  /\bcrash(ed|ing)?\b|\bkilled\b|\bOOM\b|out of memory|segfault/i,
  /^\s+at\s+\S+.*\(?.*:\d+(:\d+)?\)?\s*$|^\s+at\s+<anonymous>|^\s*File ".*", line \d+/, // stack trace lines
  /(?:^|\s|")(?:HTTP\/\d(?:\.\d)?"?\s+)?5\d\d(?=\s|$|")(?!\s*(?:ms|s|bytes|B)\b)/, // HTTP 5xx status
  /\bstatus(?:\s*code)?[=: ]\s*5\d\d\b/i,
];

function looksLikeProblem(line) {
  return PROBLEM.some((re) => re.test(line));
}

/** One clean output line: redacted, trimmed, cut at 500 characters. */
function cleanLine(data) {
  let s = redactText(String(data == null ? "" : data).replace(/\s+$/, ""));
  if (s.length > MAX_LINE) s = s.slice(0, MAX_LINE - 1) + "…";
  return s;
}

/**
 * Turn raw events into lines, filtered.
 * opts: { grep (case-insensitive text), sinceMs (keep lines at/after this time), problemsOnly }
 * -> [{ t (ms|null), timestamp (ISO|null), text }] oldest first.
 */
function filterEvents(events, { grep = "", sinceMs = null, problemsOnly = false } = {}) {
  const needle = String(grep || "").toLowerCase();
  const out = [];
  for (const e of events) {
    const t = parseTimestamp(e && e.timestamp);
    if (sinceMs !== null && (t === null || t < sinceMs)) continue;
    // Match only on the cleaned line, so a search can't reveal what was hidden.
    const text = cleanLine(e && e.data);
    if (needle && !text.toLowerCase().includes(needle)) continue;
    if (problemsOnly && !looksLikeProblem(text)) continue;
    out.push({ t, timestamp: t === null ? null : new Date(t).toISOString(), text });
  }
  return out;
}

const formatLine = (l) => (l.timestamp ? `${l.timestamp}  ${l.text}` : l.text);

module.exports = { parseTimestamp, looksLikeProblem, cleanLine, filterEvents, formatLine, MAX_LINE };
