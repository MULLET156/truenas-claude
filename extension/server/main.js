"use strict";
/**
 * The TrueNAS connector itself. index.js (the launcher) runs this file: either the copy
 * inside the extension, or a newer one the connector downloaded and checked itself
 * (self-update.js). This file and core/ are what an update replaces; index.js never
 * changes without a reinstall, so keep run()'s options backward compatible.
 *
 *   node main.js --selftest   builds the tools without connecting and exits 0
 *
 * Settings come from the extension's form as environment variables. The API key comes
 * from Windows secure storage through Claude Desktop and is never written anywhere.
 */

// Next to this file in the extension and in a download; two levels up in the repo.
function load(mod) {
  try {
    return require(`./core/${mod}`);
  } catch (e) {
    if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes(`core/${mod}`)) throw e;
    return require(`../../core/${mod}`);
  }
}
const { createClient } = load("truenas");
const { buildTools } = load("tools");
const { createMcpHandler, serveStdio } = load("mcp-stdio");
const { createUpdateChecker, withUpdateNotice } = load("update-check");
const { redactText } = load("redact");

const log = (...a) => console.error("[truenas]", ...a.map((x) => redactText(String(x))));

// Unfilled optional settings can arrive as a literal "${user_config.x}".
function setting(name, fallback = "") {
  const v = (process.env[name] || "").trim();
  return !v || v.startsWith("${") ? fallback : v;
}
const on = (name, def) => setting(name, def ? "true" : "false").toLowerCase() === "true";

const INSTRUCTIONS =
  "The office TrueNAS box (Toledo Dental Care). The Dental Office Suite runs as one app, dental-office-suite, with one container per part (tdc-dashboard, tdc-gateway, tdc-daysheet, tdc-finder, tdc-voice, tdc-numbers, tdc-insurance, tdc-setup…). For 'is something wrong?', start with nas_suite_check. Read-only unless 'Allow changes' is on. Before any CHANGE tool, say exactly what will change (app, dataset or snapshot name) and wait for the user's yes. TrueNAS can't restart one container: restarting, stopping or updating the suite restarts every part, so everyone loses it for a short time; avoid clinic hours (Mon–Wed 8–5, Thu 8–2) unless the user says it's fine. Before nas_app_install_yaml, show the complete YAML. Never ask for, repeat or invent API keys, passwords or tokens; never put them in YAML. This connector can't read files on the NAS and never shows patient data.";

/** Build everything without connecting (also used by the self-updater's test start). */
function buildAll() {
  const allowChanges = on("NAS_ALLOW_CHANGES", false);
  const nas = createClient({
    host: setting("NAS_ADDRESS", "192.168.1.200"),
    apiKey: setting("NAS_API_KEY"),
    username: setting("NAS_USERNAME"),
    fingerprint: setting("NAS_CERT_FINGERPRINT"),
    allowChanges,
    log,
  });
  return { nas, allowChanges, tools: buildTools(nas, { allowChanges }) };
}

/** Show the self-updater's state in nas_connection_check, and check GitHub again now and then. */
function withSelfUpdateStatus(tools, selfUpdate) {
  return tools.map((t) =>
    t.name !== "nas_connection_check"
      ? t
      : {
          ...t,
          run: async (args) => {
            const result = await t.run(args);
            selfUpdate.checkSoon(60 * 60 * 1000);
            return { ...result, connector: selfUpdate.status() };
          },
        }
  );
}

/**
 * Start the connector over stdio.
 * version: the version being run; selfUpdate: the launcher's updater, or null when updating itself is off.
 */
function run({ version, selfUpdate = null } = {}) {
  const built = buildAll();
  const { nas, allowChanges } = built;
  let tools = built.tools;
  if (selfUpdate) {
    tools = withSelfUpdateStatus(tools, selfUpdate);
  } else {
    const updates = createUpdateChecker({ version, repo: "MULLET156/truenas-claude", enabled: on("NAS_CHECK_UPDATES", true), log });
    tools = withUpdateNotice(tools, updates);
    updates.start();
  }
  const handler = createMcpHandler({ name: "truenas", version, tools, log, instructions: INSTRUCTIONS });
  serveStdio(handler, { log });
  log(
    `started v${version}${selfUpdate ? " (updates itself)" : ""}; NAS ${nas.host}:${nas.port}; changes ${allowChanges ? "allowed" : "off"}; fingerprint ${nas.hasPin ? "set" : "NOT set"}; key ${nas.hasKey ? "set" : "NOT set"}`
  );
}

module.exports = { run, buildAll, INSTRUCTIONS };

if (require.main === module) {
  if (process.argv.includes("--selftest")) {
    const { tools } = buildAll();
    process.stdout.write(`ok ${tools.length}\n`);
    process.exit(0);
  }
  run({ version: require("../manifest.json").version });
}
