# Hromada Sync for Obsidian

Peer-to-peer sync for Obsidian vaults on your own computers: no server, no cloud, no account. Built on
[hromada](https://github.com/Olexan-art/hromada) (an encrypted mesh) and
[@hromada/sync](https://github.com/Olexan-art/sync) (folder sync that never loses an accepted version). This is a
community plugin; it is not made or endorsed by the Obsidian team.

**Status: early test builds (0.0.x), desktop only.** One computer starts syncing a vault and shows a one-use code; another
computer connects with it; notes then follow between them on the local network while Obsidian is open. Obsidian's own
settings (`.obsidian/`) stay on each computer for now.

Two pieces will share one core:

- the **Obsidian plugin** (this repository's first deliverable), and
- a **background app** with a tray icon (and the same app as a CLI), so a vault keeps syncing while Obsidian is closed.

Only one process ever runs a folder; the other becomes a remote control. How they talk and hand a folder over:
[docs/IPC.md](docs/IPC.md).

## Install (test builds, Windows)

Obsidian installed and opened at least once, then in PowerShell (Win+R, `powershell`, Enter):

```powershell
irm https://github.com/Olexan-art/hromada-obsidian/releases/latest/download/install.ps1 -OutFile $env:TEMP\hromada-install.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\hromada-install.ps1
```

It asks which vault (or makes a new test vault), puts the plugin in, and - if you agree - installs
[BRAT](https://github.com/TfTHacker/obsidian42-brat) set to follow this repository: from then on each new release
arrives by itself when Obsidian starts. Without BRAT, run the same line again to update. Each release lists the files'
SHA-256 sums and carries a GitHub build attestation.

## Network use

- **On your local network**: the plugin listens on a TCP port and finds your other computers with UDP broadcasts on the
  LAN, to connect to the devices of your own mesh. Everything between them is end-to-end encrypted (Noise XX,
  AES-256-GCM) and every change is signed by the computer that made it.
- **Over the internet, only if you set it up**: a relay you run yourself (`npx hromada relay --token ...`). It passes
  encrypted bytes and cannot read or change notes.
- **Nothing else**: no telemetry, no analytics, no servers of ours, no account. The plugin downloads no code; it is
  updated only by Obsidian (Settings → Community plugins) or BRAT.

## Files it writes in a vault

- `.obsidian/plugins/hromada-sync/data/state/`: the sync state (record log, index, this computer's keys). It is never
  synced and never written from another computer.
- `.hromada-ignore`: what is not synced (created on first start; edit it like a `.gitignore`).
- `.hromada-trash/`: deleted and replaced notes, kept for 30 days.
- Conflict copies next to a note (`name.sync-conflict-<time>-<id>.md`) when two computers edited it at once.

## Build

```sh
npm ci
node esbuild.config.mjs --minify   # main.js
npm run load-check                 # loads main.js the way Obsidian does and syncs two vaults
```

Apache-2.0.
