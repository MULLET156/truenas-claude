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
const { readHosts, buildMultiHostTools } = load("hosts");

const log = (...a) => console.error("[truenas]", ...a.map((x) => redactText(String(x))));

// Unfilled optional settings can arrive as a literal "${user_config.x}".
function setting(name, fallback = "") {
  const v = (process.env[name] || "").trim();
  return !v || v.startsWith("${") ? fallback : v;
}
const on = (name, def) => setting(name, def ? "true" : "false").toLowerCase() === "true";

const INSTRUCTIONS =
  "The office TrueNAS box (Toledo Dental Care). There can be several TrueNAS boxes, each with a codename (the nas input on every tool); with more than one, always name the box, and for anything that touches two boxes (like a backup from one to the other) say which box each step runs on. The Dental Office Suite runs as one app, dental-office-suite, with one container per part (tdc-dashboard, tdc-gateway, tdc-daysheet, tdc-finder, tdc-voice, tdc-numbers, tdc-insurance, tdc-setup…). For 'is something wrong?', start with nas_suite_check. Read-only unless 'Allow changes' is on. Before any CHANGE tool, say exactly what will change (app, dataset or snapshot name) and wait for the user's yes. TrueNAS can't restart one container: restarting, stopping or updating the suite restarts every part, so everyone loses it for a short time; avoid clinic hours (Mon–Wed 8–5, Thu 8–2) unless the user says it's fine. Before nas_app_install_yaml, show the complete YAML. Never ask for, repeat or invent API keys, passwords or tokens; never put them in YAML. Off-site backup: nas_cloud_backups shows the Backblaze (Cloud Sync) tasks; Backblaze keys and the backup encryption password/salt live only in the extension settings: never ask for them in chat. After setting up a backup, prove it with nas_cloud_restore_test and then delete the restore-test copy (it holds patient data). For planning a rebuild or fresh install, use nas_inventory (it also reads older TrueNAS SCALE 22.12 – 24.10, which the connector only reads, never changes). This connector can't read files on the NAS and never shows patient data.";

/** Build everything without connecting (also used by the self-updater's test start). */
function buildAll() {
  const { hosts, problems } = readHosts((name, fallback) => setting(name, fallback));
  for (const p of problems) log(p);
  // "Allow risky changes" and the cloud backup secrets are shared by every host. The secrets are
  // read when a tool needs them and never logged or returned (core/cloud.js scrubs them from answers).
  const allowRiskyChanges = on("NAS_ALLOW_RISKY_CHANGES", false);
  const cloudSecrets = {
    b2KeyId: () => setting("NAS_B2_KEY_ID"),
    b2AppKey: () => setting("NAS_B2_APP_KEY"),
    encPassword: () => setting("NAS_CLOUD_ENC_PASSWORD"),
    encSalt: () => setting("NAS_CLOUD_ENC_SALT"),
  };
  const makeClient = (h) =>
    createClient({ host: h.address, apiKey: h.apiKey, username: h.username, fingerprint: h.fingerprint, allowChanges: h.allowChanges, allowRiskyChanges, log: (...a) => log(`[${h.codename}]`, ...a) });
  const tools = buildMultiHostTools(hosts, { makeClient, buildTools, problems, toolOptions: { allowRiskyChanges, cloudSecrets } });
  return { hosts, problems, tools };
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
  const { hosts } = built;
  let tools = built.tools;
  if (selfUpdate) {
    tools = withSelfUpdateStatus(tools, selfUpdate);
  } else {
    const updates = createUpdateChecker({ version, repo: "MULLET156/truenas-claude", enabled: on("NAS_CHECK_UPDATES", true), log });
    tools = withUpdateNotice(tools, updates);
    updates.start();
  }
  const mcp = createMcpHandler({ name: "truenas", version, tools, log, instructions: INSTRUCTIONS });
  // A new version counts as working once it has answered Claude Desktop's tool list: no need to
  // wait for a timer, which a quick restart of Claude Desktop can cut short (then the update is skipped).
  let confirmed = false;
  const handler = async (msg) => {
    const answer = await mcp(msg);
    if (!confirmed && selfUpdate && typeof selfUpdate.confirm === "function" && msg && msg.method === "tools/list" && answer && !answer.error) {
      confirmed = true;
      try {
        selfUpdate.confirm();
      } catch (e) {
        log(`couldn't record that this version works: ${e.message}`);
      }
    }
    return answer;
  };
  serveStdio(handler, { log });
  log(`started v${version}${selfUpdate ? " (updates itself)" : ""}; ${hosts.length} TrueNAS host(s)`);
  for (const h of hosts) {
    log(`  ${h.codename}: ${h.address}; changes ${h.allowChanges ? "allowed" : "off"}; fingerprint ${h.fingerprint ? "set" : "NOT set"}; key ${h.apiKey ? "set" : "NOT set"}`);
  }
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
