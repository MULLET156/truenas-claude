# Changelog

## Unreleased

- **License changed to "All rights reserved"** (Ryan, 2026-12-01). From the next release on, the code may be read but not copied, changed, sold or used without written permission. Earlier releases keep the MIT license they were published with.

## 0.1.0 — 2026-11-29

First version, for TrueNAS SCALE 25.10 (checked against the 25.10.8 source).

- **Connects over the JSON-RPC 2.0 WebSocket API** (`wss://<NAS>/api/current`), not the deprecated REST API. The WebSocket client is built on `node:tls` and pins the NAS's self-signed certificate by its SHA-256 fingerprint, checked before anything is sent. `nas_connection_check` shows the fingerprint (without sending the key) when none is set.
- **Signs in with `auth.login_ex`** (API key plus user name). It falls back to `auth.login_with_api_key`, which TrueNAS 27 removes.
- **Read tools:** `nas_connection_check`, `nas_system_info`, `nas_alerts`, `nas_pools`, `nas_datasets`, `nas_snapshots`, `nas_apps`, `nas_app_logs` (secrets hidden), and `nas_query` (read-only lookups for a fixed list of namespaces).
- **Change tools (need "Allow changes"):** `nas_app_restart`, `nas_app_stop`, `nas_app_start`, `nas_app_update_image`, `nas_app_install_yaml` (needs the user's approval of the YAML, and refuses YAML with secrets in it), `nas_dataset_create` (Apps preset), `nas_snapshot_create`. Each reads back the result and follows TrueNAS jobs until they finish.
- **Safety:** an allow list of methods, no file reading, no `app.config`, secrets hidden in every result and log line, no delete or shutdown tools.
- Tells you once when a newer version is out (setting **Tell me about new versions**).
