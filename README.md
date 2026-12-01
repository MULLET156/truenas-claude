# TrueNAS connector for Claude

Lets Claude check and look after the office **TrueNAS SCALE** box at Toledo Dental Care. You can ask things like "is the NAS healthy?", "how full is TDCPOOL?", "is opendental-gateway running?", "show me the gateway's last 100 log lines" or "restart opendental-gateway tonight".

It's a Claude Desktop extension (`truenas.mcpb`) that runs on the office PC "doctor". It has to run there because Claude's cloud can't reach the office network directly.

- **TrueNAS 25.10** ("Goldeye") or newer. It uses the **JSON-RPC WebSocket API** (`wss://<NAS>/api/current`). The older REST API that most ready-made connectors use is deprecated and is removed in TrueNAS 26.
- **No dependencies:** plain Node.js 20+ and built-in modules only.
- **Independent project.** Not affiliated with iXsystems.

## Install

Follow **[docs/setup.md](docs/setup.md)**. In short:

1. In TrueNAS, make a separate **claude** user with a **read-only** role and an API key.
2. Download `truenas.mcpb` from the [latest release](https://github.com/MULLET156/truenas-claude/releases/latest).
3. In Claude Desktop, go to **Settings → Extensions → Advanced settings → Install Extension…** and pick the file. (Double-clicking the file doesn't work on "doctor".)
4. Fill in the address, the user name and the API key. Leave the fingerprint empty for now.
5. Ask Claude to "run nas_connection_check". It shows the NAS's certificate fingerprint without sending the key. Check it in Chrome, then paste it into the settings.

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
| `nas_app_logs` | The last lines of an app's log, with keys and passwords hidden |
| `nas_query` | Read-only lookups (`.query`, `.get_instance`, `.config`) for a fixed list of namespaces |

**Change** (only when **Allow changes** is on; Claude says exactly what will change and waits for your yes):

| Tool | What it does |
|---|---|
| `nas_app_restart` | Restart (redeploy) an app, then check it's RUNNING again |
| `nas_app_stop` / `nas_app_start` | Stop or start an app |
| `nas_app_update_image` | Pull the newer image (e.g. `:latest`) and redeploy |
| `nas_app_install_yaml` | Install a custom app from YAML you've seen and approved |
| `nas_dataset_create` | Make a dataset with the Apps preset |
| `nas_snapshot_create` | Take a snapshot now |

Every change reads the result back (for example, the app is RUNNING again). Long jobs are followed until they finish or fail.

## Safety rules

- **Read-only by default.** The change tools refuse to run unless **Allow changes** is on. This version has **no** tools that delete anything, wipe disks, shut down, install TrueNAS updates or change users or keys.
- **Allow list.** The connector can call only the TrueNAS methods listed in [`core/allowlist.js`](core/allowlist.js). There's no "call any method" tool.
- **No file contents.** Nothing reads, copies or lists files in datasets. App settings and environment variables (`app.config`) are never requested.
- **Secrets hidden.** Anything that looks like a key, token, password or secret is shown as `[hidden]`, in results and in the log.
- **Pinned certificate.** TrueNAS uses its own self-signed certificate. The connector checks it against the SHA-256 fingerprint in the settings before it sends anything, and never switches certificate checks off.
- **The key stays in the settings.** Claude Desktop keeps it in Windows secure storage. Claude never asks for it in chat, prints it or logs it.
- **No patient data.** This connector looks after the NAS itself, not the data on it.

## For developers

```
npm test        # node:test against a fake TrueNAS (TLS WebSocket, made-up data)
npm run build   # dist/truenas.mcpb and dist/SHA256SUMS
```

The layout is `core/` (WebSocket client with pinning, JSON-RPC client, allow list, redaction, tools, MCP over stdio, update check), `extension/` (manifest and entry point) and `test/` (a fake TrueNAS server and a throw-away certificate made in memory). See [CLAUDE.md](CLAUDE.md) for the working rules.

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).
