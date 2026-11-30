# Changelog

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
