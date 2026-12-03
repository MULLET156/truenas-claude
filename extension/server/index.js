#!/usr/bin/env node
"use strict";
/**
 * TrueNAS connector for Claude (desktop extension entry point).
 * Claude desktop starts this with its built-in Node runtime and passes the settings
 * from the extension's form as environment variables.
 *
 * This launcher picks which copy of the connector to run: the one inside the extension,
 * or a newer one the connector downloaded and checked itself (self-update.js). Setting
 * "Keep this connector up to date" (NAS_AUTO_UPDATE) turns that off.
 */

const path = require("node:path");
const { version: installedVersion } = require("../manifest.json");

const log = (...a) => console.error("[truenas]", ...a);
const v = (process.env.NAS_AUTO_UPDATE || "").trim().toLowerCase();
const autoUpdate = !(v === "false" || v === "off" || v === "0");

if (!autoUpdate) {
  require("./main.js").run({ version: installedVersion });
} else {
  let updater = null;
  let pick = { dir: __dirname, version: installedVersion };
  try {
    const { createSelfUpdater } = require("./self-update.js");
    updater = createSelfUpdater({
      installedVersion,
      bakedDir: __dirname,
      api: process.env.NAS_UPDATE_API || undefined,
      log,
    });
    pick = updater.choose();
  } catch (e) {
    log(`self-update unavailable: ${e.message}`);
    updater = null;
  }

  let main;
  try {
    main = require(path.join(pick.dir, "main.js"));
  } catch (e) {
    if (!updater || pick.dir === __dirname) throw e;
    pick = updater.failed(pick.version, e.message);
    main = require(path.join(pick.dir, "main.js"));
  }
  try {
    main.run({ version: pick.version, selfUpdate: updater });
  } catch (e) {
    if (!updater || pick.dir === __dirname) throw e;
    pick = updater.failed(pick.version, e.message);
    require(path.join(pick.dir, "main.js")).run({ version: pick.version, selfUpdate: updater });
  }
  if (updater) updater.start();
}
