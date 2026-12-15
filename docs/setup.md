# Setting up the TrueNAS connector

This takes about 15 minutes, and everything happens on the office PC "doctor".

## 1. Make a Claude user in TrueNAS (read-only to start)

Give Claude its own TrueNAS user. Then you can see what it did, limit what it can do, and switch it off without touching your own login.

Open the TrueNAS page (`https://192.168.1.200`) and sign in as your admin user.

1. Go to **Credentials → Users → Add**.
   - **Username:** `claude`. **Full Name:** `Claude connector`.
   - Turn on **Disable Password**, so this account can only be used with its API key.
   - Leave SMB access, shell and sudo off.
   - Click **Save**. TrueNAS also creates a group named `claude`.
2. Go to **Credentials → Groups → Privileges → Add**.
   - **Name:** `Claude read-only`.
   - **Local Groups:** `claude`.
   - **Roles:** `READONLY_ADMIN` (shown as "Read-only Administrator" on some screens).
   - Leave **Web Shell Access** off and click **Save**.

**Why this role:** `READONLY_ADMIN` includes every TrueNAS "read" role. That includes `APPS_READ`, the role TrueNAS needs before it gives out an app's logs (checked in the TrueNAS 25.10 source), plus the alerts, pools, datasets, snapshots, snapshot tasks and replication roles the backup check reads. If you'd rather give less, the smallest role that makes app logs and `nas_suite_check` work is `APPS_READ` on its own. The other read tools then answer "the role doesn't allow it".

That's all Claude needs to read. Later, if you want it to make changes, edit the same privilege and add only the roles those changes need:

| You want Claude to… | Add the role |
|---|---|
| restart, stop, start, update or install apps | `APPS_WRITE` |
| make datasets | `DATASET_WRITE` |
| take snapshots | `SNAPSHOT_WRITE` |
| set up or change periodic snapshot schedules | `SNAPSHOT_TASK_WRITE` |
| set up and run replication (copies to another TrueNAS) | `REPLICATION_TASK_WRITE` (and `KEYCHAIN_CREDENTIAL_READ`, part of `READONLY_ADMIN`, to find your SSH connection by name) |
| set up, run and test-restore Backblaze (cloud) backups | `CLOUD_SYNC_READ`, `CLOUD_SYNC_WRITE`, `DATASET_WRITE`, `DATASET_DELETE` (only restore-test copies), `FILESYSTEM_ATTRS_READ` (part of `READONLY_ADMIN`). See the README's Backblaze section. |

Also turn on **Allow changes** in the extension settings (step 4).

*If any of these screens look different on your NAS, tell Claude what you see.*

## 2. Make its API key

1. Click the user menu in the top right, then **My API Keys → Add**.
2. **Name:** `Claude on doctor`. **Username:** `claude`, if TrueNAS asks.
3. Set **Expires** about a year ahead if it's offered, and put a reminder in your calendar.
4. Click **Save**. TrueNAS shows the key **once**. Click **Copy** and leave the window open until you've pasted it in step 4.

Never paste the key into a chat with Claude. It goes only into the extension's settings.

## 3. Install the extension in Claude Desktop (Windows)

1. Download **`truenas.mcpb`** from the [latest release](https://github.com/MULLET156/truenas-claude/releases/latest). It lands in your **Downloads** folder.
2. In Claude Desktop, go to **Settings → Extensions → Advanced settings → Install Extension…** and pick the file. (Double-clicking the file doesn't work on this PC.)

You only install it once. Leave **Keep this connector up to date** on: the connector then downloads new versions from GitHub by itself, checks them, and switches to them the next time Claude Desktop starts.

## 4. Fill in the settings

- **NAS address:** `192.168.1.200`
- **TrueNAS user name:** `claude`
- **API key:** paste the key from step 2.
- **Certificate fingerprint:** leave it **empty** for now.
- **Allow changes:** off for now.

Save the settings and make sure the extension is turned on.

## 5. Pin the NAS's certificate

TrueNAS uses its own certificate, so Windows can't vouch for it. Instead, the connector remembers the certificate's fingerprint and refuses to talk to anything else. Someone on the network pretending to be the NAS would get nothing.

1. In Claude, ask: **"Run nas_connection_check."** Because the fingerprint is empty, it only looks at the certificate and **doesn't send the key**. It shows a fingerprint like `AB:CD:12:…`.
2. Check that the fingerprint really belongs to the NAS. In Chrome on "doctor", open `https://192.168.1.200`, then click the icon to the left of the address → **Certificate details** (or "Certificate is not valid") → the **SHA-256 fingerprint** under "Certificate". It must match the one Claude showed.
3. Copy it into the extension's **Certificate fingerprint** setting and save.
4. Ask **"Run nas_connection_check"** again. It should say `connected: true`, signed in as `claude`, with role `READONLY_ADMIN`.

If you ever replace or renew the NAS's certificate, the connector stops and says the fingerprint doesn't match. Do steps 1–3 again.

## 6. Try it

- "Is the NAS healthy? Any alerts?"
- "How much space is left on TDCPOOL, and what's using it under APPS?"
- "Is anything wrong with the Dental Office Suite?" (Claude runs `nas_suite_check` on `dental-office-suite`.)
- "Show me the errors from tdc-dashboard in the last 30 minutes."
- "Are the suite's backups OK? When was the last snapshot?"

## Adding another TrueNAS box

**If the box is at another place** (for example at home), first connect the two places privately: install **Tailscale** on that TrueNAS (it's in Apps) and on this PC, or use a WireGuard VPN on the router. Use the box's Tailscale name or private address below. **Don't open TrueNAS's web/API port to the internet** (no port forward, no dynamic-DNS name pointing at it), and don't use `http` / port 80: the connector won't connect that way.

1. On the other box, do steps 1 and 2 there: make a `claude` user with `READONLY_ADMIN`, and its API key.
2. In Claude Desktop → Settings → Extensions → TrueNAS → **Configure**, fill in **TrueNAS host 2**:
   - **codename:** a short name for it, e.g. `backup`. Lowercase letters, digits and dashes.
   - **address:** its address on the network.
   - **user name:** `claude`.
   - **API key:** paste the key from that box.
   - **certificate fingerprint:** leave empty for now.
   - **allow changes:** off to start.
3. Ask **"nas_connection_check on backup"** (with your codename). It shows that box's fingerprint without sending the key. Check it in Chrome against `https://<that box's address>`, then paste it into **TrueNAS host 2: certificate fingerprint**.
4. Ask **"nas_connection_check"** with no codename: it checks every box and lists them.

From then on, say which box in your commands ("is anything wrong on office?", "show the pools on backup"). If you don't, Claude asks.

## Reading an older TrueNAS before a rebuild (SCALE 22.12 – 24.10)

Older TrueNAS SCALE versions don't have the newer API. The connector notices this by itself and uses the older one, **read-only**: it can look at everything (`nas_inventory`) but every change is refused. That's what you need before reinstalling: a full list of how the box is set up.

1. Add the old box as another TrueNAS host (above), with its address on your home network, or its Tailscale/WireGuard address if you're not at home.
2. Make an API key on the old box: the **gear icon / user menu (top right) → API Keys → Add**. On these older versions an API key has **full admin rights** (there are no roles yet). The connector still only reads, but keep the key in the extension settings only, and **delete the key on the old box after the rebuild**.
3. Pin its certificate as in step 5, then ask Claude: *"nas_connection_check HOME"*, then *"take an inventory of HOME for the rebuild"*.
4. **Before you reinstall:** if any dataset is encrypted, download the pool's encryption keys (**Storage → the pool → Export Keys**) or have its passphrase. Without them the data can't be unlocked on the new install. The inventory warns about this.

## When something's wrong

| Claude says | Do this |
|---|---|
| Couldn't reach the NAS | Is "doctor" on the office network, and is the NAS on? Is the address right? |
| The certificate doesn't match | Did you change the NAS's certificate? If yes, pin the new one (step 5). If not, don't change anything; ask Claude for help. |
| didn't accept the API key | The key or user name is wrong, or the key expired or was revoked. Make a new key (step 2). |
| the role doesn't allow … | That needs a role the Claude user doesn't have (step 1). Add it only if you want Claude to do that. |
| Changes are off | Turn on **Allow changes** in the extension settings, if you want that. |

## Updating the connector

From 0.2.0 on, there's nothing to do. With **Keep this connector up to date** on, the connector checks GitHub when it starts and once a day. It downloads a newer version, checks it against the release's checksums, test-starts it, and uses it the next time Claude Desktop starts (quit and reopen Claude Desktop to switch sooner). If a new version doesn't start, it's set aside and the one before keeps working. Ask "run nas_connection_check" to see which version is running.

With the setting off, Claude tells you once when a newer version is out. Then you download `truenas.mcpb` and install it the same way (step 3). Your settings are normally kept.
