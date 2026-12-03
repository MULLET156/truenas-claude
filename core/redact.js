"use strict";
/**
 * Hide anything that looks like a key, token, password or secret before it reaches
 * Claude. Applied to every tool result and to every log line. Better to hide a
 * harmless value than to show a real key.
 */

const MASK = "[hidden]";

// Field names whose values are always hidden.
const SECRET_KEY = /(pass(word|wd|phrase)?|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|privatekey|credential|auth(orization)?|bearer|cookie|session[_-]?id|client[_-]?secret|access[_-]?key|signing|encryption[_-]?key|\bkey\b|_key$|^key$|\.env$|^environment$|^env$)/i;
// Field names that contain "key" but are harmless and useful.
const SAFE_KEY = /^(key_loaded|key_format|keyformat|keylocation|keystatus|encryption_root|encryption|primary_key|key_loaded|sort_key|monkey|hotkey)$/i;

// Values that look like secrets wherever they appear.
const VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE|OPENSSH PRIVATE KEY)-----[\s\S]*?(-----END [A-Z ]*-----|$)/g, // PEM blocks
  /\b\d{1,6}-[A-Za-z0-9]{48,}\b/g, // TrueNAS API key (id-secret)
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, // GitHub tokens
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}\b/g, // Stripe-style keys
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, // Authorization header values
];

// "name=value" / "name: value" / "name": "value" where the name sounds secret (used for log lines and free text).
const ASSIGNMENT = /((?:[A-Za-z0-9_.-]*?)(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|credential|auth|customer[_-]?key|developer[_-]?key|module[_-]?key|[_-]key)[A-Za-z0-9_.-]*"?\s*[:=]\s*"?)([^\s"',;&]+)/gi;
// Long random-looking strings (32+ letters/digits with both letters and digits). No "/", "-" or "."
// so paths, image names and hyphenated names are left alone.
const LONG_RANDOM = /(?<![A-Za-z0-9_+=])(?=[A-Za-z0-9_+=]*[0-9])(?=[A-Za-z0-9_+=]*[A-Za-z])[A-Za-z0-9_+=]{32,}/g;
// …except these, which are useful and not secret.
const SAFE_LONG = /^(sha256:)?[0-9a-f]{64}$|^[0-9a-f]{40}$|^[0-9a-f]{12}$/i; // image/container ids, git commits

// Second guard for the Dental Office Suite's logs (they log only the page path, never query
// strings or names), applied to all text:
// - a URL or path keeps everything up to "?" and loses the rest;
const QUERY_STRING = /((?:https?:\/\/|\/)[^\s?#"'<>]*)\?[^\s"'<>]*/gi;
// - numbers after patient=, pat=, PatNum, apt=, AptNum (and /patients/123-style paths);
const PATIENT_NUMBER = /\b(patient(?:_?id|num)?|pat(?:_?id)?|patnum|apt(?:_?id)?|aptnum)("?\s*[=:]\s*"?|\s+#?|#|_)(\d+)/gi;
const PATIENT_PATH = /\/(patients?|pats?|appointments?|appts?|apts?)\/(\d+)/gi;
// - email addresses and phone numbers.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w.:/-])(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?![\w.:/-]*\d)/g;
const CONTACT_LABEL = /\b(phone|tel|telephone|cell|mobile|fax|email|e-mail)("?\s*[:=]\s*"?)([^\s"',;&]+)/gi;

function redactText(s) {
  if (typeof s !== "string" || !s) return s;
  let out = s;
  out = out.replace(QUERY_STRING, `$1?${MASK}`);
  out = out.replace(PATIENT_NUMBER, `$1$2${MASK}`);
  out = out.replace(PATIENT_PATH, `/$1/${MASK}`);
  out = out.replace(EMAIL, MASK);
  out = out.replace(CONTACT_LABEL, (m, label, sep, v) => (v === MASK ? m : `${label}${sep}${MASK}`));
  out = out.replace(PHONE, MASK);
  for (const re of VALUE_PATTERNS) out = out.replace(re, MASK);
  out = out.replace(ASSIGNMENT, (m, name, value) => (value === MASK ? m : name + MASK));
  out = out.replace(LONG_RANDOM, (m) => (SAFE_LONG.test(m) || /^sha256:/.test(m) ? m : MASK));
  return out;
}

function isSecretKey(k) {
  return !SAFE_KEY.test(k) && SECRET_KEY.test(k);
}

/** Deep copy with secrets hidden. */
function redact(value, depth = 0) {
  if (depth > 40) return MASK;
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSecretKey(k) && v !== null && v !== "" && typeof v !== "boolean") out[k] = MASK;
      else out[k] = redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

module.exports = { redact, redactText, isSecretKey, MASK };
