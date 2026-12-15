# TrueNAS connector for Claude

Lets Claude check and look after the office **TrueNAS SCALE** box at Toledo Dental Care. You can ask things like "is the NAS healthy?", "is anything wrong with the Dental Office Suite?", "show me the errors from tdc-dashboard in the last 30 minutes", "are the suite's backups OK?" or "restart dental-office-suite tonight".

It's a Claude Desktop extension (`truenas.mcpb`) that runs on the office PC "doctor". It has to run there because Claude's cloud can't reach the office network directly.

- **TrueNAS 25.10** ("Goldeye") or newer. It uses the **JSON-RPC WebSocket API** (`wss://<NAS>/api/current`). The older REST API that most ready-made connectors use is deprecated and is removed in TrueNAS 26.
- **No dependencies:** plain Node.js 20+ and built-in modules only.
- **Independent project.** Not affiliated with iXsystems.

## Install

Follow **[docs/setup.md](docs/setup.md)**. In short:

1. In TrueNAS, make a separate **claude** user with a **read-only** role and an API key.
2. Download `truenas.mcpb` from the [latest release](https://github.com/MULLET156/truenas-claude/releases/latest).
3. In Claude Desktop, go to **Settings → Extensions → Advanced settings → Install Extension…** and pick the file. (Double-clicking the file doesn't work on "doctor".) You only do this once: from 0.2.0 on, the connector downloads new versions by itself and uses them the next time Claude Desktop starts.
4. Fill in the address, the user name and the API key. Leave the fingerprint empty for now.
5. Ask Claude to "run nas_connection_check". It shows the NAS's certificate fingerprint without sending the key. Check it in Chrome, then paste it into the settings.

## Several TrueNAS boxes

Each box has a short **codename** you use in commands, like "check backups on **backup**". The first box is the original settings (codename `office` unless you change it). To add another, fill in **TrueNAS host 2** (or 3, or 4) in the extension's settings: codename, address, user name, API key and, after the first `nas_connection_check`, the certificate fingerprint. Each box has its own **allow changes**. With more than one box, Claude asks which one you mean when you don't say.

**A box at another place** (for example at home) must be reached over a **private network** such as **Tailscale** or **WireGuard**: put its Tailscale name or its address on that private network in the settings. **Never open TrueNAS's web/API port to the internet** (a port forward on the router, or a dynamic-DNS name like `…duckdns.org` pointing at it). That would expose the NAS's login and API to everyone, and plain `http` (port 80) can't be used at all: the connector only talks to TrueNAS over its encrypted API.

## What it can do

**Read** (always available):

| Tool | What it shows |
|---|---|
| `nas_connection_check` | TrueNAS version, uptime, which user and roles the key has, the certificate fingerprint |
| `nas_system_info` | Version, memory, CPU, load, uptime, whether a TrueNAS update is available |
| `nas_alerts` | Current alerts, most serious first |
| `nas_pools` | Pool health, size, used and free space, last scrub |
| `nas_datasets` | Space used by datasets under a path (never their contents) |
| `nas_snapshots` | Recent snapshots and the newest one for each dataset |
| `nas_apps` | Installed apps, their state, images, ports and folders, and whether an update is available |
| `nas_suite_check` | Every part of the Dental Office Suite (`dental-office-suite`): state, image and tag, problem lines from the last hour, and a verdict (OK, restarting, crashed, errors in the last hour) |
| `nas_app_logs` | The last lines of one part's log (e.g. `tdc-dashboard`), optionally only lines containing some text (`grep`) or from the last N minutes, with private details hidden |
| `nas_backup_check` | A dataset's snapshot tasks, newest snapshot and its age, and each replication's last run, result and age; warns if snapshots or copies stop or fail |
| `nas_inventory` | Everything needed to rebuild a TrueNAS: pools and disk layout, datasets and zvols with their settings, dataset folder permissions, SMB/NFS shares, users and groups (no passwords or keys), services, apps with their `/mnt` folders and ports, every backup schedule (snapshots, replication, cloud sync, rsync, scrub, SMART, cron), network and certificate names, plus findings about redundancy and performance. Also reads an **older TrueNAS (SCALE 22.12 – 24.10)**, read-only |
| `nas_query` | Read-only lookups (`.query`, `.get_instance`, `.config`) for a fixed list of namespaces |

**Change** (only when **Allow changes** is on; Claude says exactly what will change and waits for your yes):

| Tool | What it does |
|---|---|
| `nas_app_restart` | Restart (redeploy) a whole app, then check it's RUNNING again. TrueNAS can't restart one part on its own, so for `dental-office-suite` every part restarts and everyone loses it for a few seconds to a minute |
| `nas_app_stop` / `nas_app_start` | Stop or start an app |
| `nas_app_update_image` | Pull the newer image (e.g. `:latest`) and redeploy |
| `nas_app_install_yaml` | Install a custom app from YAML you've seen and approved |
| `nas_dataset_create` | Make a dataset with the Apps preset |
| `nas_snapshot_create` | Take a snapshot now |
| `nas_snapshot_task_create` | Set up a periodic snapshot schedule (e.g. TDCPOOL/APPS, daily at 1:00 am, keep 2 weeks) |
| `nas_replication_task_create` | Copy snapshots to another TrueNAS over an SSH connection you made in TrueNAS (push only; runs right after the snapshot task; keeps the source's encryption; never creates or shows SSH keys) |
| `nas_replication_run` | Run a replication now and wait for the result |
| `nas_snapshot_task_update` | Turn a schedule on or off, or change how long it keeps snapshots (existing snapshots keep their removal date) |

Every change reads the result back (for example, the app is RUNNING again). Long jobs are followed until they finish or fail.

## Safety rules

- **Read-only by default.** The change tools refuse to run unless **Allow changes** is on. This version has **no** tools that delete anything, wipe disks, shut down, install TrueNAS updates or change users or keys.
- **Allow list.** The connector can call only the TrueNAS methods listed in [`core/allowlist.js`](core/allowlist.js). There's no "call any method" tool.
- **No file contents.** Nothing reads, copies or lists files in datasets. App settings and environment variables (`app.config`) are never requested. The one exception to "no `filesystem.*`" is `filesystem.getacl` in `nas_inventory`: it reads who may use a dataset's own folder (owner, group, permission entries), never what's in it.
- **Inventory keeps safe fields only.** User, cloud sync, certificate, UPS, cron and old-style app rows also hold secrets (password hashes, SSH keys, cloud credentials, private keys, commands, app settings). Those methods can only be called inside `nas_inventory`, which keeps a fixed list of safe fields from each row (for old apps: just `/mnt` folders, port numbers and the image) before anything else sees them.
- **Older TrueNAS is read-only.** On SCALE 22.12 – 24.10 (the older `/websocket` API) every change is refused, whatever the settings say.
- **Secrets and private details hidden.** Anything that looks like a key, token, password or secret is shown as `[hidden]`, in results and in the log. So is anything after `?` in a web address, numbers after `patient=`, `PatNum`, `apt=` and the like, email addresses and phone numbers.
- **Pinned certificate.** TrueNAS uses its own self-signed certificate. The connector checks it against the SHA-256 fingerprint in the settings before it sends anything, and never switches certificate checks off.
- **The key stays in the settings.** Claude Desktop keeps it in Windows secure storage. Claude never asks for it in chat, prints it or logs it.
- **No patient data.** This connector looks after the NAS itself, not the data on it.

## For developers

```
npm test        # node:test against a fake TrueNAS (TLS WebSocket, made-up data)
npm run build   # dist/truenas.mcpb, dist/truenas-connector-<version>.tar.gz and dist/SHA256SUMS
```

The layout is `core/` (WebSocket client with pinning, JSON-RPC client, allow list, redaction, log filters, tools, MCP over stdio, update check), `extension/` (manifest; `server/index.js` is the launcher that picks the installed or a newer downloaded copy, `server/main.js` the connector, `server/self-update.js` the updater) and `test/` (a fake TrueNAS server and a throw-away certificate made in memory). See [CLAUDE.md](CLAUDE.md) for the working rules.

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).
