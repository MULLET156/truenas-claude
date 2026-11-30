#!/usr/bin/env node
"use strict";
/**
 * TrueNAS connector for Claude (desktop extension entry point).
 * Claude Desktop starts this with its built-in Node and passes the settings from the
 * extension's form as environment variables. The API key comes from Windows secure
 * storage through Claude Desktop and is never written anywhere by this program.
 */

// In the packed extension, core/ sits next to this file; in the repo it's two levels up.
function load(mod) {
  try {
    return require(`./core/${mod}`);
  } catch (e) {
    if (e.code !== "MODULE_NOT_FOUND") throw e;
    return require(`../../core/${mod}`);
  }
}
const { createClient } = load("truenas");
const { buildTools } = load("tools");
const { createMcpHandler, serveStdio } = load("mcp-stdio");
const { createUpdateChecker, withUpdateNotice } = load("update-check");
const { redactText } = load("redact");
const { version } = require("../manifest.json");

const log = (...a) => console.error("[truenas]", ...a.map((x) => redactText(String(x))));

// Unfilled optional settings can arrive as a literal "${user_config.x}".
function setting(name, fallback = "") {
  const v = (process.env[name] || "").trim();
  return !v || v.startsWith("${") ? fallback : v;
}
const on = (name, def) => setting(name, def ? "true" : "false").toLowerCase() === "true";

const allowChanges = on("NAS_ALLOW_CHANGES", false);
const nas = createClient({
  host: setting("NAS_ADDRESS", "192.168.1.200"),
  apiKey: setting("NAS_API_KEY"),
  username: setting("NAS_USERNAME"),
  fingerprint: setting("NAS_CERT_FINGERPRINT"),
  allowChanges,
  log,
});

const updates = createUpdateChecker({ version, repo: "MULLET156/truenas-claude", enabled: on("NAS_CHECK_UPDATES", true), log });
const tools = withUpdateNotice(buildTools(nas, { allowChanges }), updates);
updates.start();

const handler = createMcpHandler({
  name: "truenas",
  version,
  tools,
  log,
  instructions:
    "The office TrueNAS box (Toledo Dental Care). Read-only unless 'Allow changes' is on. Before any CHANGE tool, say exactly what will change (app, dataset or snapshot name) and wait for the user's yes. Restarting, stopping or updating an app takes it down briefly: the opendental-gateway app serves the office apps, so avoid clinic hours (Mon–Wed 8–5, Thu 8–2) unless the user says it's fine. Before nas_app_install_yaml, show the complete YAML. Never ask for, repeat or invent API keys, passwords or tokens; never put them in YAML. This connector can't read files on the NAS and never shows patient data.",
});

serveStdio(handler, { log });
log(`started v${version}; NAS ${nas.host}:${nas.port}; changes ${allowChanges ? "allowed" : "off"}; fingerprint ${nas.hasPin ? "set" : "NOT set"}; key ${nas.hasKey ? "set" : "NOT set"}`);
