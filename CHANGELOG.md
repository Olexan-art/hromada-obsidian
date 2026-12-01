# Changelog

## 0.2.1 - 2026-12-01

- **Back within seconds after a wake or a change of network** (Wi-Fi to a hotspot, home to a café): the plugin notices
  (the browser's "online", a different set of this computer's addresses, a jump of the clock after sleep) and has
  hromada reconnect at once - dead connections dropped, the router asked again, the other computers told the new
  address and dialled. In the field tests a laptop moving to another network delivered a note written right after the
  move in about 4 s (it was a minute). hromada 5.7.1, @hromada/sync 0.6.3.
- **A new public address is told to the other computers at once** (the router answered late, the provider changed it).
- After the directory's review of 0.2.0: no `!important` and no partly supported `text-decoration-color` in the styles; the
  history's buttons hand Obsidian no promise.
- **Public address (optional)** in the settings: a dynamic DNS name with a forwarded port (`office.example.org:41820`),
  for a provider that changes your address every day.

## 0.2.0 - 2026-12-01

- **Live editing**: a note open on two, three or four computers at once is one shared text (Yjs over the encrypted
  mesh, y-codemirror.next in the editor): each sees the others' cursors with names and colours, a LIVE capsule with
  their faces at the top of the note, and a short notice when one joins. A session starts only when every computer
  holds the same text, and one computer (the lowest id) puts it in - never twice; sessions started at the same moment
  on two sides join the one of the lower id. While it is on, the file sync leaves that note alone (@hromada/sync
  `hold`), and when it ends both disks hold the same bytes - no conflict copy.
- **The history of a note**: every version, which computer wrote it and when (from the signed records), what changed
  against the note now, and Restore this version (written as a new version). From the command palette, a right click
  on a note, the status bar menu, or the LIVE capsule.
- **The status bar**: one small icon (moving, in step, no other computer, paused, a decision needed) with a sentence on
  hover; its menu lists every computer (online, or when last seen, with its version and a hint when it is older),
  notes edited live, and each action with what it does - Sync now, **Pause** (kept across restarts), Connect one more
  computer, Conflicts and the trash, History, Settings, Unlink.
- **Across the internet, directly**: the plugin asks your router to forward a port to this computer (UPnP or NAT-PMP,
  hromada 5.7), the computers tell each other where they can be reached, and an invitation code carries the public
  address. No server in between; **Allow connections from the internet** in the settings turns it off, and the
  settings say whether this computer is reachable, and why not.
- **A dead connection is noticed within 20 s** (a ping every 5 s): a computer that left the LAN is back through the
  relay within about 20 s instead of a minute.
- Field tests: live editing on two, three and four real Obsidian windows; two homes behind NAT routers (one with UPnP,
  one without) syncing with no relay; the status bar, the menu and the history.

## 0.1.2 - 2026-11-30

After the directory's review of 0.1.1:

- No API newer than the declared Obsidian 1.10 (`setDestructive` came in 1.13; destructive buttons keep `setWarning`).
- The configuration folder is always the one Obsidian tells (`Vault#configDir`); the plugin never assumes it.

## 0.1.1 - 2026-11-30

After the Obsidian community directory's review of 0.1.0:

- Styles from `styles.css` (now in the release), not set in code.
- `npm run build` is the release build (minified), so building from source gives the released `main.js` byte for byte.
- Obsidian's configuration folder from `Vault#configDir`, not assumed to be `.obsidian`.
- The saved state checked field by field when read; `window` instead of `globalThis`; `onunload` returns nothing.
- When the system trash keeps a file, it goes to the vault's own trash through the adapter.
- Destructive buttons use `setDestructive()` on Obsidian 1.13 and later.
- The language comes from Obsidian's own `getLanguage()`, not from `localStorage`.
- The README says what the plugin uses on the computer and why: the file system directly (inside the vault only), the
  list of the vault's files, the clipboard (write only, the Copy button), the local network.

## 0.1.0 - 2026-11-30

The first public version: one vault, synced whole between your own computers, while Obsidian is open.

- Start on one computer, connect the others with a one-use code (10 minutes); see who invites before accepting.
- On a local network the computers find each other; anywhere else through a relay you run yourself. End-to-end
  encrypted (Noise XX, AES-256-GCM), every change signed by the computer that made it. No server, no account, no
  telemetry.
- A note edited on two computers at once keeps both versions: side by side, keep mine, keep the other, or both.
- Notes replaced or deleted from another computer keep their previous version in the sync trash for 30 days; while
  someone types on another computer, only the version from before their burst of saves is kept.
- Safety stops that ask first: many notes gone at once, the vault's folder changed (an unplugged disk, a move), another
  process running the vault.
- The status bar and a menu: connected or not, when the last change went, the other computers and their versions.
- Settings: computers, recent events, your relay, the rules of what is not synced, a bug report without secrets, unlink.
- Ukrainian and English.
- Turning the plugin off and on, or an update, never trips over the previous instance's lock.
- Obsidian 1.10 or later on Windows, macOS and Linux (Node.js 22.15+ inside Obsidian).

Found by the field tests (two real Obsidian windows in containers, `field/`), fixed before 0.1.0:

- With a relay set, sync did not start inside Obsidian (a timer call the libraries make that a browser window lacks);
  the bundle now brings Node's own timers.
- "Keep mine" and "Keep the other" followed the note and the copy, not the computers: the copy holds whichever version
  lost, which can be your own. They now follow whose version is whose, said under each copy; when that cannot be told,
  the buttons say "Keep the note" and "Keep the copy".
- "Keep the other" could leave files behind when the system trash quietly keeps them (some disks, some Linux desktops);
  such files go to the vault's own `.trash/`, which new vaults do not sync.
- The "Sync paused" window had the risky choice focused (Enter confirmed a mass deletion); the safe one is now first and
  focused.
- A note restored from the sync trash is shown as restored there, not offered again.

## 0.0.1 - 0.0.7 (test builds, 2026-11-30)

Test builds on the way to 0.1.0, tried on two computers syncing a real vault.
