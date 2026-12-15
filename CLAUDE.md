# Working on this repository

**GitHub (`MULLET156/truenas-claude`, branch `main`) is the master copy.** Make every change there, never in a downloaded or Drive copy. Get the latest `main` before changing anything.

Ryan Millet (Toledo Dental Care) isn't a programmer. Write to him in plain language, Windows first. End each session by telling him what you finished, what's next, and what you need from him.

## Rules

- No dependencies: plain Node.js 20+, built-in modules only.
- No patient data anywhere (code, tests, issues, logs). Tests use made-up data.
- **Read-only by default.** Change tools have `readOnlyHint: false`, a description starting `CHANGE (needs Allow changes)`, and refuse unless `allowChanges` is on (the client checks too). Destructive actions (deleting datasets, snapshots, apps or pools, wiping disks, shutting down, applying OS updates, changing users or keys) need a separate **"Allow risky changes"** setting and Ryan's OK before they're added. The only delete so far is a restore-test dataset (Ryan asked for it, 0.7.0).
- **Allow list only** (`core/allowlist.js`). Never add a "call any method" tool. `nas_query` may call only `.query`, `.get_instance` or `.config` for its listed namespaces. Never add a namespace that holds secrets.
- **Never read file contents** on the NAS (no `filesystem.*` except `filesystem.getacl` on dataset mountpoints inside `nas_inventory`; no `app.config`, no `retrieve_config`). The gateway's dataset holds `.env` and `module-keys.txt`.
- **Inventory-only methods** (`INVENTORY` in `core/allowlist.js`: user, group, cloudsync, certificate, ups, cronjob, chart.release, …) hold secrets in their rows. The client refuses them unless called from `core/inventory.js`, which `pick`s a fixed list of safe fields. Never add them to `nas_query`.
- **Two APIs.** 25.04 – 27 use `/api/current` (JSON-RPC 2.0). SCALE 22.12 – 24.10 only have the legacy `/websocket`; the client switches to it when `/api/current` is refused, and then refuses every change. Rebuild/write tools target TrueNAS 27 (`api/v27_0_0`).
- **Cloud backup** (`core/cloud.js`): B2 keys and the encryption password/salt come only from settings (`NAS_B2_*`, `NAS_CLOUD_ENC_*`), are never returned or logged, and every answer and error is scrubbed of their exact values. PUSH tasks only, no scripts, never MOVE; encryption off needs **Allow risky changes** (`NAS_ALLOW_RISKY_CHANGES`, checked in the tool and the client). Restores only via `cloudsync.sync_onetime` PULL+COPY into a new `<pool>/restore-test-YYYY-MM-DD[-n]` dataset; `pool.dataset.delete` only for those. File names from `filesystem.listdir` never leave `cloud.js` (totals only).
- Every tool result goes through `core/redact.js`. Log lines go through `redactText`.
- The certificate is pinned (`core/wsclient.js`). Never turn verification off, and never send anything before the pin matches.
- Check new TrueNAS methods against the TrueNAS source for the running version (`truenas/middleware`, branch `release/25.10.x` → `api/v25_10_*`; `release/27.0.1` → `api/v27_0_0`; `release/24.10.2.5` for the legacy API), or against api.truenas.com.
- **Self-update:** `extension/server/index.js` (launcher), `self-update.js` and `tar.js` only change with a reinstall; keep `main.js`'s `run()`/`buildAll()` backward compatible. Updates come only from regular releases of this repository, checked against `SHA256SUMS` and test-started (`main.js --selftest`).
- Keep one version number in `package.json` and `extension/manifest.json`, and add a `CHANGELOG.md` entry for every release. List new tools in `extension/manifest.json` `tools` too; a test checks this. New core files go in `CORE` in `scripts/build.js`.

## Branches, pull requests and merging

**Merge as you go:** work on a short branch, open a pull request in plain language with a **How to test** section, and merge it yourself when CI is green (Windows and Linux) and your own checks pass. Never push straight to `main`.

- Against Ryan's NAS, test only reads until he OKs a change test.
- The first change test is restarting `dental-office-suite` (which restarts every part, including the gateway) at a quiet time. Avoid clinic hours (Mon–Wed 8–5, Thu 8–2). Afterwards, check that the app is RUNNING and its `/health` answers (the gateway's log shows `listening on http://127.0.0.1:8787`).

## Release

1. `npm test` and `npm run build`.
2. Bump the version. A released number is never reused.
3. Merge, then run the **Release** workflow (Actions tab). It builds `truenas.mcpb`, `truenas-connector-<version>.tar.gz` (what installed connectors download to update themselves) and `SHA256SUMS`, and creates the GitHub release. Installed connectors pick up a regular release within a day. Run it on a branch to get a test pre-release.
4. Install: Claude Desktop → **Settings → Extensions → Advanced settings → Install Extension…**

## Others

- The **Connector agent** owns MULLET156/opendental-claude (the Open Dental gateway and `docs/truenas.md`). Don't change that repo; open an issue there if this connector needs something from the gateway.
- TDC Office plan: MULLET156/TDC-Office-Plan. This connector isn't a TDC Office module. Add a STATUS.md row there only if Ryan asks.
