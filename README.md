# Hromada Sync for Obsidian

**Your vault, the same on all your computers - with no server, no cloud and no account.** Two computers find each other
on your network, the notes travel end-to-end encrypted, and a note edited on both at once keeps both versions.

Built on [hromada](https://github.com/Olexan-art/hromada) (an encrypted mesh of your devices) and
[@hromada/sync](https://github.com/Olexan-art/sync) (folder sync that never loses an accepted version). A community
plugin; not made or endorsed by the Obsidian team.

**Status: beta, desktop (Windows, macOS, Linux).** It keeps a whole vault the same on your computers while Obsidian is
open - and since 0.2 several computers can edit one note at once, each seeing the others' cursors. Computers on one
network (at home, in an office) find each other by themselves. Computers in different places (home and work) connect
directly over the internet too: the plugin asks your router to forward a port, with no server in between ([Network
use](#network-use)).
Phones and a background app that syncs with Obsidian closed come after.

## How it looks

<p>
<img src="docs/screenshots/01-welcome.png" width="49%" alt="The welcome window: this computer's name, start syncing or paste a code">
<img src="docs/screenshots/03-accept.png" width="49%" alt="The second computer sees who invites, then accepts">
<img src="docs/screenshots/07-conflicts.png" width="49%" alt="Conflicts and the trash: whose version is whose, Keep mine, Keep the other, Both">
<img src="docs/screenshots/08-side-by-side.png" width="49%" alt="Both versions of a note side by side">
<img src="docs/screenshots/10-mass-stop.png" width="49%" alt="Sync paused: the safe button first">
<img src="docs/screenshots/11-settings.png" width="49%" alt="Settings: who is online, recent events">
</p>

The pictures are a real run of the field tests (two Obsidian windows in containers, [field/](field/)). More: https://hromada.pages.dev/obsidian/

## Install

Windows: with Obsidian installed and opened once, press **Win+R**, paste this line, press **Enter**:

```
powershell -ExecutionPolicy Bypass -NoExit -Command "irm https://github.com/Olexan-art/hromada-obsidian/releases/latest/download/install.ps1 -OutFile $env:TEMP\h.ps1; & $env:TEMP\h.ps1"
```

It asks which vault (or makes a new test vault), puts the plugin in, and - if you agree - installs
[BRAT](https://github.com/TfTHacker/obsidian42-brat) set to follow this repository, so every new version arrives by
itself when Obsidian starts. macOS and Linux: install BRAT from Obsidian's community plugins and add
`Olexan-art/hromada-obsidian` in it.

## Use it

1. **First computer**: Obsidian asks "Trust the author and enable plugins?" - yes. The Hromada Sync window opens:
   **Start syncing**. You get a code, valid for 10 minutes and good once.
2. **Second computer**: the same window, **Another computer syncs already** - paste the code. You see who invites and
   which vault, and choose **Accept**. Nothing is written before that.
3. That is all. Edits travel within a few seconds. The status bar says **Hromada ● 1 · updated 12 s ago**; a click
   opens a menu with **Sync now**, **Connect one more computer**, **Conflicts and the trash** and **Settings**.

When something needs you, it asks - with the safe choice first:

- **Many notes vanished at once** (a mistake, a disk that failed, ransomware): sync pauses before it spreads, until you
  confirm or keep it paused.
- **The vault's folder changed** (a disk unplugged, the folder moved or restored): sync waits instead of taking the
  empty folder as "everything deleted".
- **A note was edited on two computers at once**: both versions are kept; **Conflicts and the trash** shows them side by
  side, with **Keep mine**, **Keep the other** or **Both**.
- **A note was replaced or deleted from another computer**: its previous version is in the sync trash for 30 days, one
  click to restore. While someone types on another computer, only the version from before their burst of saves is kept.

Settings → Hromada Sync shows which computers are online, with their versions, the recent events, your relay, the rules
of what is not synced (`.hromada-ignore`), a bug report without secrets, and **Unlink** (the notes stay).

## Network use

- **On your local network**: the plugin listens on a TCP port and finds your other computers with UDP broadcasts on the
  LAN, to connect to the devices of your own mesh. Everything between them is end-to-end encrypted (Noise XX,
  AES-256-GCM) and every change is signed by the computer that made it.
- **Over the internet, directly - no server in between**: the plugin asks your own router to forward one TCP port to
  this computer (UPnP, or NAT-PMP) and learns the router's public address; your computers tell each other where they
  can be reached and connect directly from any network, and an invitation code carries that address. Only your
  computer and your router take part: nothing is sent to anyone else. The port is closed again when Obsidian closes;
  **Settings → Hromada Sync → Allow connections from the internet** turns it off. One of your computers being reachable
  is enough (the one at home, say): the others connect to it. Where no router of yours forwards (UPnP off, or your
  provider shares one public address among many customers), the settings say so and why.
- **A relay, only if you set one**: for networks where nothing else gets through - a relay you run yourself
  (`npx hromada relay --token ...`). It passes encrypted bytes and cannot read or change notes.
- **Live editing** (0.2): the text of a note open on two computers at once, and the cursors, go between them over the
  same encrypted connection.
- **Nothing else**: no telemetry, no analytics, no servers of ours, no account. The plugin downloads no code; it is
  updated only by Obsidian (Settings → Community plugins) or BRAT.

## Files it writes in a vault

- `.obsidian/plugins/hromada-sync/data/state/`: the sync state (record log, index, this computer's keys). It is never
  synced and never written from another computer.
- `.hromada-ignore`: what is not synced (created on first start; edit it in the settings or like a `.gitignore`).
- `.hromada-trash/`: previous versions of notes replaced or deleted from another computer, for 30 days.
- Conflict copies next to a note (`name.sync-conflict-<time>-<id>.md`) when two computers edited it at once.

## What it uses on your computer, and why

- **The file system directly (Node.js `fs`), inside this vault only.** The sync engine keeps its own state (the
  record log, the index, a journal so a write cut off by a crash is finished or undone, never half-done) and writes a
  received note atomically (a temporary file, then a rename), which Obsidian's vault API does not offer. It touches
  the vault's folder and nothing outside it; notes you edit go through Obsidian's API as usual.
- **The list of all files in the vault**, to sync them and to find conflict copies.
- **The clipboard, write only**: the **Copy** button next to an invitation code. Nothing is read from it.
- **A TCP port and UDP broadcasts on your local network**, and a relay only if you set one (see Network use).

## Build

```sh
npm ci
node esbuild.config.mjs --minify   # main.js
npm run load-check                 # loads main.js the way Obsidian does and syncs two vaults
```

How the plugin and the coming background app will share a vault: [docs/IPC.md](docs/IPC.md). Apache-2.0. [Українською](README.uk.md)
