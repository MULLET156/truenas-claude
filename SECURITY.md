# Security

This connector can see the office NAS, and with **Allow changes** on it can restart and install apps. Please report anything that could expose a key or let it do more than its settings allow, by opening a GitHub issue **without** any keys, fingerprints of private systems or patient data in it. If the details are sensitive, open an issue that only asks for contact.

What it promises (tested in `test/`):

- It sends nothing, not even the API key, until the NAS's certificate matches the pinned SHA-256 fingerprint.
- It calls only the methods in `core/allowlist.js`, and change methods only when "Allow changes" is on.
- It never reads files on the NAS or app settings and environment (`app.config`).
- It hides key-, token- and password-looking values in every result and log line.
- It sends one request a day to GitHub to check for a newer version (it can be turned off), and nothing about the office.
