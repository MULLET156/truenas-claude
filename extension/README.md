# TrueNAS connector for Claude

Lets Claude check the office TrueNAS SCALE box (25.10 or newer): health, alerts, pools, space, snapshots, apps and app logs. With **Allow changes** on, Claude can also restart, stop, start and update apps, install an app from YAML you approve, and make datasets and snapshots. Claude asks before each change.

The connection is pinned to the NAS's own certificate. Leave **Certificate fingerprint** empty at first, ask Claude to run `nas_connection_check`, check the fingerprint it shows, and paste it in.

Setup guide: https://github.com/MULLET156/truenas-claude/blob/main/docs/setup.md
