# Changelog

## 0.7.3 — 2026-12-22

Self-update fix (install this version's `truenas.mcpb` by hand once; after that, updates install themselves again).

- **Updates were being skipped** on the office PC (0.7.1 and 0.7.2 were both marked "didn't work here"). A new version only counted as working after staying up 20 seconds; a quick close or restart of Claude Desktop, twice, dropped it. Now it counts as working as soon as it answers Claude Desktop's tool list.
- **Why a version was skipped** is now kept and shown in `nas_connection_check` (it was lost after the first check), with how to clear it (install that version's `.mcpb` by hand).

## 0.7.2 — 2026-12-19

- **Fix: lists of datasets only saw the pools.** On TrueNAS 25.10, `pool.dataset.query` with `retrieve_children: false` and no filter returns only the pool roots. The restore-test delete couldn't find its dataset, a second restore test the same day would have picked a name already in use, `nas_inventory` listed no datasets and finding an app's dataset could miss it. These queries now pass a filter (all filesystems and volumes); the fake TrueNAS behaves the same way so tests catch it.
- **Restore test verdict:** the same file count and a size difference under 1% (files a running app wrote since the last backup) is now PASS, with the difference shown. Empty folders aren't stored in the cloud, so folder counts aren't compared.

## 0.7.1 — 2026-12-15

Protect existing Backblaze backups.

- **No overlapping tasks in a bucket:** a new or changed upload task is refused if another upload task already writes to the same folder, a parent of it or the bucket root. A SYNC task deletes whatever in its folder isn't on the NAS, so two such tasks would delete each other's files.
- **No mixing with an earlier backup:** a new task is refused if its bucket folder already holds files (it counts them with `cloudsync.list_directory`; names never leave the connector).
- **Encryption on an existing unencrypted task** is refused when its folder already holds plain files; make a new encrypted task in a new bucket instead.
- **An already-encrypted task keeps its own password and salt** on update (sending the settings' ones would have made the files already at Backblaze unreadable with the task's settings).
- `nas_cloud_backups` now notes a SYNC to a bucket's root, and an exclude like `.iso` that only matches a file named exactly that (`*.iso` leaves out every .iso file). A wrong encryption password is explained in plain words.

## 0.7.0 — 2026-12-15

Off-site backup to Backblaze B2 (TrueNAS Cloud Sync): see, set up, run and prove it with a test restore.

- **Read:** `nas_cloud_backups` (every Cloud Sync task with its last run: state, time, files and bytes, error in plain words), `nas_cloud_credentials` (cloud account names and provider; with `buckets: true`, the buckets each B2 account can see), `nas_cloud_job` (progress: percent, files, bytes, speed, time left). No keys, passwords or salts, ever.
- **Change** (Allow changes; Claude states the change and waits for a yes): `nas_cloud_credential_create` (Backblaze B2), `nas_cloud_backup_create` / `nas_cloud_backup_update` (upload-only tasks; encrypted contents and names by default; snapshot before sync on by default; a pool-root backup leaves out `restore-test-*`), `nas_cloud_backup_run` (now or dry run), `nas_cloud_restore_test` (one folder or up to 20 files into a NEW `<pool>/restore-test-<date>` dataset, copy only; then file count and total size of the copy next to the original's, and a PASS/CHECK/FAIL verdict) and `nas_cloud_restore_test_delete` (only `restore-test-*` datasets).
- **New settings** (install the new `.mcpb` once by hand to see them): Backblaze key ID, Backblaze application key, Cloud backup encryption password, Cloud backup encryption salt (all stored as secrets), and **Allow risky changes** (needed to turn encryption off). The secrets never come from chat: the tools refuse inputs that aren't in their list, and every answer and error is scrubbed of their values.
- **Client guards:** no scripts on cloud tasks, PUSH only, never MOVE, B2 credentials only, one-time runs only PULL+COPY into a restore-test dataset, dataset deletes only for restore-test datasets, encryption off refused without Allow risky changes.
- **Roles** to add to the Claude privilege: `CLOUD_SYNC_READ`, `CLOUD_SYNC_WRITE`, `DATASET_WRITE`, `DATASET_DELETE`, `FILESYSTEM_ATTRS_READ` (README).
- **Fix:** `nas_inventory` showed a cloud sync task's provider as the whole credential object on TrueNAS 25.x (where it holds the keys; they were still masked by redaction). Now only the provider type.
- Checked against TrueNAS 25.10 (`api/v25_10_5`, `plugins/cloud_sync.py`, `filesystem.py`).

## 0.6.0 — 2026-12-15

Read an older TrueNAS and take a full inventory, to rebuild it on a fresh install of TrueNAS 27.

- **New `nas_inventory`** (read-only): pools with their disk layout (mirror, RAIDZ, single disk…), disks, datasets and zvols with the settings worth copying (compression, record size, quotas, sync, encryption, ACL type…), each dataset folder's permissions, SMB/NFS shares and their settings, users and groups (UIDs, groups, SMB on/off, whether there's an SSH key; never passwords, hashes or keys), services that are on, UPS, apps with their `/mnt` folders, ports and images, every schedule (snapshots, replication, cloud sync, rsync, scrub, SMART, cron), network and certificate names. Ends with **findings**: no redundancy, pool over 80% full, compression off, dedup on, datasets without snapshots, nothing copied off the box, no scrub, SMB1 on, encrypted datasets (export the keys before reinstalling), apps that won't carry over (Kubernetes apps, data in `.ix-apps`/ix-volumes), SMB users whose passwords are set again. A part the NAS or the role doesn't allow is listed under `unavailable`; the rest still comes back.
- **Older TrueNAS (SCALE 22.12 – 24.10), read-only.** These have no `/api/current`, only the older `/websocket` API. When `/api/current` is refused, the connector switches to it by itself (same pinned certificate, signs in with the API key) and then **refuses every change**, whatever "Allow changes" says. `nas_connection_check` says which API it uses.
- **Inventory-only methods.** The user, group, cloud sync, rsync, cron, certificate, UPS, SMB/NFS settings and Kubernetes-app methods can only be called from `nas_inventory`, which keeps a fixed list of safe fields from each row. `nas_query` still can't reach them. For Kubernetes apps only `/mnt` paths, port numbers and the image are taken from their settings (environment variables are skipped).
- **Permissions:** `filesystem.getacl` is allowed for a dataset's own folder under `/mnt` only (owner, group, permission entries). It reads no file and lists no folder.
- **Checked against TrueNAS 27.0.1** (`api/v27_0_0`): sign-in (`auth.login_ex` with `API_KEY_PLAIN`) and every method the connector uses are still there. A `DENIED` sign-in answer (new in 27) is explained; `auth.login_with_api_key` still exists as the fallback.

## 0.5.0 — 2026-12-02

Replication: copy snapshots to a second TrueNAS (issue #13).

- **New `nas_replication_task_create`** (CHANGE, needs Allow changes, role **REPLICATION_TASK_WRITE**). It copies `source_datasets` (optionally with their children) to `target_dataset` on the other TrueNAS.
  - **Push only, over SSH,** using an **SSH connection made by hand in TrueNAS** and picked by name. The connection is looked up read-only: SSH connections only, and only their id and name. The connector never creates, changes, reads or shows keychain credentials or keys, and a guard in the client refuses any other keychain lookup.
  - **By default** it runs right after the snapshot task that covers the source (or the one given), keeps the same snapshots as the source (`SOURCE`; `CUSTOM` and `NONE` are possible), and can be limited to a time of day.
  - **The source's encryption is kept:** properties are sent and TrueNAS's own encryption option is off, so an encrypted dataset is sent as it is and stays locked with the source's key. No new keys.
  - It refuses a second task with the same source and target, reads the new task back, and never shows the SSH details.
- **New `nas_replication_run`** (CHANGE): run one task now, wait (default 30 minutes; a long first copy carries on in TrueNAS) and return the result, with the reason when it fails.
- **`nas_backup_check` shows each replication's last run, result and age.** It warns when a copy failed, is turned off, never ran, or last ran more than 26 hours ago.
- **A second NAS must be reached over a private network.** The README, the setup guide and the connection check now say to reach a TrueNAS at another place over **Tailscale or WireGuard**, never by opening its web/API port to the internet. Plain http / port 80 can't be used.
- Replication reads now ask for a few more safe fields (periodic snapshot tasks, run state, properties and encryption flags). They still never ask for `ssh_credentials`.

## 0.4.0 — 2026-12-02

Periodic snapshot tasks (issue #10), so Claude can set up the daily snapshot schedule.

- **New `nas_snapshot_task_create`** (CHANGE, needs Allow changes, role **SNAPSHOT_TASK_WRITE**): a periodic snapshot task for a dataset, children or not, **hourly / daily / weekly** at a time (turned into TrueNAS's schedule fields), kept for a number of hours/days/weeks/months/years. The naming pattern defaults to `auto-%Y-%m-%d_%H-%M`, and child datasets can be left out. It refuses if the dataset already has a task with the same schedule, checks that the dataset exists, and reads the new task back.
- **New `nas_snapshot_task_update`** (CHANGE): turn a task on or off, or change how long it keeps snapshots. A keep change always asks TrueNAS to keep the removal dates of snapshots already taken (`fixate_removal_date`), so a shorter keep never deletes existing snapshots early. There's no delete tool.
- **A missing role is named.** When TrueNAS refuses a change for lack of a role, the answer now says which one (e.g. "it needs the SNAPSHOT_TASK_WRITE role").
- Replication tasks (`nas_replication_task_create`, push only, using an SSH connection made by hand) come later, when the second NAS is reachable.

## 0.3.2 — 2026-12-02

- **Warns when the certificate isn't the NAS's** (Ryan, 2026-12-02: a router answered on the home NAS's internet address with an expired Untangle certificate, and the old advice said to compare and paste). Before showing a fingerprint, `nas_connection_check` checks whether the certificate is **expired** or **not valid yet**, and whether it **looks like TrueNAS's own** ("localhost", "TrueNAS", iXsystems, or a certificate naming the address used). If not, it lists the warnings and says **not to paste the fingerprint**. A pinned box whose certificate has expired still connects (the pin is what makes it safe), with a reminder to renew it.
- **Connection errors in plain words:** port 80 / plain http ("answered without encryption… leave the port off"), nothing listening, name not found, unreachable network (needs a VPN or Tailscale), no answer.

## 0.3.1 — 2026-12-02

- **Fix: `nas_datasets` said an encrypted dataset wasn't encrypted** (issue #7). TrueNAS fills in `encrypted`, `encryption_root`, `key_loaded`/`locked` and `mountpoint` only when the matching ZFS properties (`encryption`, `encryptionroot`, `keystatus`, `keyformat`, `mountpoint`) are asked for, and the connector didn't ask. It does now, and each dataset also shows **`encryption_root`** (which dataset holds the key) and **`locked`**. When TrueNAS doesn't say, these show as unknown (`null`), not `false`. The fake TrueNAS in the tests now leaves out fields that weren't asked for, like the real one, and a test checks an encrypted dataset under an unencrypted parent.

## 0.3.0 — 2026-12-02

- **Several TrueNAS boxes, each with a codename.** Claude Desktop's settings form can't add fields on demand, so there are ready-made slots. The original settings are this TrueNAS (codename `office` unless renamed), and **TrueNAS host 2, 3 and 4** each take a codename, address, user name, API key (Windows secure storage), certificate fingerprint and their own **allow changes**. Fill one in to add a box.
- **Every tool takes `nas` (the codename).** With one box it's optional. With several, a tool called without it answers with the list of codenames so Claude asks which. `nas_connection_check` without one checks every box. Every result says which box it came from.
- **Each box is kept apart:** its own pinned certificate, sign-in, key and "Allow changes". A box whose certificate doesn't match is sent nothing, and one box's key is never offered to another (tested with two fake boxes).
- **The name is plain "TrueNAS" again.** 0.2.2's "TrueNAS 0.2.2" made Claude Desktop rename the tools (`TrueNAS_0_2_2__nas_…`) with every version, which resets their permissions. The version now shows at the start of the extension's description and in `nas_connection_check`.

## 0.2.2 — 2026-12-02

- **The version is in the name.** Claude Desktop now lists the extension as "TrueNAS 0.2.2" (the build adds the number, so it always matches). That name shows the version installed from the `.mcpb` file. After the connector updates itself, `nas_connection_check` shows the version actually running (`connector.running`). The extension's id stays `truenas`, so settings and tool names are kept.
- **`nas_connection_check` shows the Claude user's role again.** For API-key sign-ins TrueNAS 25.10 leaves the roles out of `auth.me` (it showed `roles: null`), so the connector now works them out from the privileges of the user's groups (e.g. "Read-Only Administrator" → `READONLY_ADMIN`).

## 0.2.1 — 2026-12-02

- **Fix: signing in failed on the real TrueNAS** ("auth.login_ex: … Field required"). The connector wrapped the sign-in details one level too deep (`{login_data: {…}}` instead of `{…}`; JSON-RPC parameters are positional). The fake TrueNAS used in the tests now checks this the way TrueNAS 25.10 does. If `auth.login_ex` ever refuses the request again, the connector falls back to `auth.login_with_api_key` instead of stopping.

## 0.2.0 — 2026-12-02

For troubleshooting the Dental Office Suite (one TrueNAS app, `dental-office-suite`, with one container per part), and the connector now keeps itself up to date.

- **Updates itself.** It checks GitHub at start and once a day. When there's a newer regular release (never a test build), it downloads `truenas-connector-<version>.tar.gz`, checks it against the release's `SHA256SUMS`, test-starts it, and uses it the next time Claude Desktop starts. A version that fails to start twice is set aside and the one before is used. `nas_connection_check` shows the running version and the last check. The setting **Keep this connector up to date** (on by default) turns this off. Only GitHub is contacted, with nothing about the office. Install the `.mcpb` once; from 0.2.0 on there's no need to reinstall for updates.
- **New `nas_suite_check`:** in one call, every part of the suite (default `dental-office-suite`) with its state, image and tag, health as TrueNAS reports it, the last 20 lines that look like problems in the last 60 minutes (error, warn, failed, timeout, refused, crash, stack trace, HTTP 5xx), newest first, and a verdict: OK, restarting, crashed or errors in the last hour. `tdc-setup`, which runs once at start, counts as OK when it has finished. TrueNAS 25.10 doesn't report uptime or restart counts per container, so those are left empty.
- **New `nas_backup_check`:** for a dataset (default: the one holding `dental-office-suite`), its periodic snapshot tasks, the newest snapshot and its age, and any replication task. Warns when there's no snapshot task, it's turned off or failed, there are no snapshots, or the newest is more than 26 hours old. Replication tasks are read with a fixed list of safe fields, because TrueNAS includes the SSH credential in them.
- **`nas_app_logs` is suite-friendly:** for an app with several containers and no service given, it lists the services and asks which one instead of silently using the first. New `grep` (case-insensitive, matched only on the already-hidden text) and `since_minutes` (by the log's own timestamps). Lines are cut at 500 characters.
- **More hidden in logs and results:** anything after `?` in a URL; numbers after `patient=`, `pat=`, `PatNum`, `apt=` and `AptNum`, and in `/patients/<n>`-style paths; email addresses; phone numbers.
- **Restart is clearer:** TrueNAS 25.10 has no way to restart a single container (checked in the 25.10.8 source), so there's no `nas_app_restart_service`. `nas_app_restart`, `nas_app_stop` and `nas_app_update_image` now say they act on every part of the suite, so everyone loses it for a few seconds to a minute.
- **Setup guide:** the `claude` user needs `READONLY_ADMIN`, which includes `APPS_READ`, the role TrueNAS requires for app logs. Steps are in order, Windows first, with Dental Office Suite examples.
- **License changed to "All rights reserved" changed to "All rights reserved"** (Ryan, 2026-12-01). From the next release on, the code may be read but not copied, changed, sold or used without written permission. Earlier releases keep the MIT license they were published with.

## 0.1.0 — 2026-11-29

First version, for TrueNAS SCALE 25.10 (checked against the 25.10.8 source).

- **Connects over the JSON-RPC 2.0 WebSocket API** (`wss://<NAS>/api/current`), not the deprecated REST API. The WebSocket client is built on `node:tls` and pins the NAS's self-signed certificate by its SHA-256 fingerprint, checked before anything is sent. `nas_connection_check` shows the fingerprint (without sending the key) when none is set.
- **Signs in with `auth.login_ex`** (API key plus user name). It falls back to `auth.login_with_api_key`, which TrueNAS 27 removes.
- **Read tools:** `nas_connection_check`, `nas_system_info`, `nas_alerts`, `nas_pools`, `nas_datasets`, `nas_snapshots`, `nas_apps`, `nas_app_logs` (secrets hidden), and `nas_query` (read-only lookups for a fixed list of namespaces).
- **Change tools (need "Allow changes"):** `nas_app_restart`, `nas_app_stop`, `nas_app_start`, `nas_app_update_image`, `nas_app_install_yaml` (needs the user's approval of the YAML, and refuses YAML with secrets in it), `nas_dataset_create` (Apps preset), `nas_snapshot_create`. Each reads back the result and follows TrueNAS jobs until they finish.
- **Safety:** an allow list of methods, no file reading, no `app.config`, secrets hidden in every result and log line, no delete or shutdown tools.
- Tells you once when a newer version is out (setting **Tell me about new versions**).
