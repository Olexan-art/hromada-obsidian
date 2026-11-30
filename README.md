# Hromada Sync for Obsidian

Peer-to-peer sync for Obsidian vaults on your own computers: no server, no cloud, no account. Built on
[hromada](https://github.com/Olexan-art/hromada) (an encrypted mesh) and
[@hromada/sync](https://github.com/Olexan-art/sync) (folder sync that never loses an accepted version).

**Status: not usable yet.** This repository is at its first step: the design and the build. Two pieces share one core:

- the **Obsidian plugin** (desktop only at first), and
- a **background app** with a tray icon (and the same app as a CLI), so a vault keeps syncing while Obsidian is closed.

Only one process ever runs a folder; the other becomes a remote control. How they talk and hand a folder over:
[docs/IPC.md](docs/IPC.md).

Apache-2.0.
