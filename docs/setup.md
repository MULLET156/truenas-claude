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
   - **Roles:** `READONLY_ADMIN`.
   - Leave **Web Shell Access** off and click **Save**.

That's all Claude needs to read. Later, if you want it to make changes, edit the same privilege and add only the roles those changes need:

| You want Claude to… | Add the role |
|---|---|
| restart, stop, start, update or install apps | `APPS_WRITE` |
| make datasets | `DATASET_WRITE` |
| take snapshots | `SNAPSHOT_WRITE` |

Also turn on **Allow changes** in the extension settings (step 4).

*If any of these screens look different on your NAS, tell Claude what you see.*

## 2. Make its API key

1. Click the user menu in the top right, then **My API Keys → Add**.
2. **Name:** `Claude on doctor`. **Username:** `claude`, if TrueNAS asks.
3. Set **Expires** about a year ahead if it's offered, and put a reminder in your calendar.
4. Click **Save**. TrueNAS shows the key **once**. Click **Copy** and leave the window open until you've pasted it in step 4.

Never paste the key into a chat with Claude. It goes only into the extension's settings.

## 3. Install the extension

1. Download **`truenas.mcpb`** from the [latest release](https://github.com/MULLET156/truenas-claude/releases/latest).
2. In Claude Desktop, go to **Settings → Extensions → Advanced settings → Install Extension…** and pick the file. (Double-clicking the file doesn't work on this PC.)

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
- "When was the last snapshot of TDCPOOL/APPS/opendental-gateway?"
- "Is opendental-gateway running? Show its last 50 log lines."

## When something's wrong

| Claude says | Do this |
|---|---|
| Couldn't reach the NAS | Is "doctor" on the office network, and is the NAS on? Is the address right? |
| The certificate doesn't match | Did you change the NAS's certificate? If yes, pin the new one (step 5). If not, don't change anything; ask Claude for help. |
| didn't accept the API key | The key or user name is wrong, or the key expired or was revoked. Make a new key (step 2). |
| the role doesn't allow … | That needs a role the Claude user doesn't have (step 1). Add it only if you want Claude to do that. |
| Changes are off | Turn on **Allow changes** in the extension settings, if you want that. |

## Updating the connector

Claude tells you once when a newer version is out. Download the new `truenas.mcpb` and install it the same way (step 3). Your settings are normally kept.
