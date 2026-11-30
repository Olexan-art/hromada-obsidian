# Changelog

## Unreleased (0.1.0)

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

## 0.0.1 - 0.0.7 (test builds, 2026-11-30)

Test builds on the way to 0.1.0, tried on two computers syncing a real vault.
