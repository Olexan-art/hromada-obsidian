# The local control channel (proto 1)

Hromada Sync runs in two places on one computer: the Obsidian plugin, and the background app (`.exe` with a tray
icon, or the same app headless as a CLI). Both drive the same folders through `@hromada/sync`, which lets **exactly one
process** own a folder: `SyncFolder.open()` takes a lock file in the folder's `stateDir` (with the owner's PID) as its
first step, and any other process gets `SyncError("locked")`.

This document is how the two talk, so that the one that does not own a folder can show its state and act on it as a
remote control, and how ownership moves between them without a moment without an owner and without two owners.

Status: draft for 0.1 of the plugin and the background app. `proto` is 1; anything not written here is not part of it.

## 1. Who owns a folder

- The **owner** of a folder is the process that holds its lock (`<stateDir>/lock`, written by `@hromada/sync`).
- The owner also writes **`<stateDir>/control.json`**, atomically and readable by the user only:

  ```json
  { "v": 1, "proto": 1, "owner": "plugin" | "app", "pid": 14892, "endpoint": "<see 2>", "token": "<64 hex>", "app": "0.1.0" }
  ```

  `token` is 32 random bytes, new for every process start. A process that cannot read the `stateDir` cannot control the
  folder; that is the whole authorisation model, and it is the same boundary that already protects the replica key.
- `control.json` is removed by the owner on a clean close. A stale one (its `pid` is gone) is ignored and overwritten.
- `stateDir` lies inside the vault (`.obsidian/plugins/hromada-sync/data/<id>/`) or wherever the user put it; it is
  never synced (`@hromada/sync` 0.5.1 refuses to scan or write it).

## 2. Endpoints

One server per process (not per folder). A process that owns several folders writes the same `endpoint` and `token`
into each folder's `control.json`; requests name the folder by its id.

| OS | Endpoint |
|---|---|
| Windows | named pipe `\\.\pipe\hromada-sync-<pid>-<8 random hex>` |
| Linux | `$XDG_RUNTIME_DIR/hromada-sync-<pid>.sock`, else `<os.tmpdir()>/hromada-sync-<uid>/<pid>.sock` in a folder created with mode 0700 |
| macOS | `<os.tmpdir()>/hromada-sync-<uid>/<pid>.sock` in a folder created with mode 0700 |

Never inside `stateDir`: a Unix socket path is limited to 104 bytes on macOS and 108 on Linux (a vault path is often
longer), and backup tools choke on socket files. The socket file itself is mode 0600. On Windows a pipe has no file
mode; the token is what keeps other local processes out.

## 3. Framing and the handshake

- Each message is one line of UTF-8 JSON (`\n`-terminated), at most 1 MiB. A longer line, invalid JSON or an unknown
  message closes the connection.
- The **first** message from the client must be:

  ```json
  { "t": "hello", "proto": 1, "token": "<from control.json>", "role": "plugin" | "app" | "cli", "app": "0.1.0" }
  ```

  The server compares the token with `crypto.timingSafeEqual` and closes the connection on a mismatch, before reading
  anything else. Within 2 s of connecting or the connection is closed.
- The answer: `{ "t": "welcome", "proto": 1, "owner": "app", "app": "0.1.2", "folders": ["<folderId>", ...] }`, or
  `{ "t": "too_old", "need": 2 }` / `{ "t": "too_new", "max": 1 }` when the versions do not agree. The plugin then says
  plainly which side to update ("Update the background Hromada Sync to 0.2 to control it from Obsidian") and does not
  touch the folder.
- Every request carries `"id"` (a number); its answer carries the same `id` and either `"ok": true, ...` or
  `"ok": false, "code": "<SyncError code>", "message": "..."`.

## 4. Messages

Remote control (client → owner), each with `"folder": "<id>"`:

| `t` | What the owner does |
|---|---|
| `status` | answers the folder's state: `idle` / `syncing` / `first_scan` (done, total) / `paused` / `stopped` (`mass_change`, `root_changed`) / `offline`, peers, conflict count, last pass time |
| `subscribe` | sends `{ "t": "event", ... }` on every change of the above until the connection closes |
| `sync` | `syncNow({ paths })` when `paths` is given (the plugin forwards Obsidian's vault events), else a full pass |
| `pause` / `resume` | as in the UI |
| `invite` | creates the invitation and answers its code and expiry; the invitation lives in the owner's memory |
| `confirm_mass` | one pass with `confirmMass` |
| `confirm_root` | reopens with `confirmRoot` |
| `conflicts`, `trash`, `restore` | lists and restores, as the conflict manager shows them |

Ownership (both ways, section 5): `handoff_request`, `handoff_busy`, `handoff_ready`, `yield`.

## 5. Moving ownership

### Plugin owns, the app starts (the app takes over)

1. The app tries `SyncFolder.open()`, gets `locked`, reads `control.json` (`owner: "plugin"`, live `pid`) and connects.
2. It sends `handoff_request`.
3. The plugin answers **`handoff_busy`** while the user is in the middle of something that lives in its memory or
   needs their decision: an open invitation (the pending offer lives in the owner's `SyncLink` and would be lost), or a
   `mass_change` / `root_changed` / `locked` dialog. The app asks again after 10 s; the user is never interrupted.
4. Otherwise the plugin finishes the pass in progress, closes the folder (`link.close()` releases the lock and
   removes `control.json`), answers `handoff_ready`, and starts a **3 s watchdog**.
5. The app opens the folder. `SyncFolder.open()` takes the lock as its first step, before reading the record log, so
   the lock changes hands in milliseconds even when opening a 100 000-file folder takes several seconds more.
6. **The watchdog reads the PID in the lock file**, not a message. After 3 s:
   - the lock is free (the app died between steps 4 and 5): the plugin opens the folder again itself;
   - the lock holds the app's live PID: the folder has its owner, even if the app is still reading a large record log
     and has not written `control.json` yet. The plugin does **not** take the folder back; it checks every ~300 ms for
     `control.json` with that PID and connects as a remote control when it appears, and takes the folder only if that
     PID dies first.
   To make the wait visible, the app starts its control server **before** `SyncFolder.open()` and answers `status` with
   `opening` meanwhile. A folder is never left without an owner, and never has two.

### The app owns, Obsidian opens

The plugin gets `locked`, finds a live `control.json` with `owner: "app"`, connects, and becomes the remote control. It
does not take the folder. It forwards Obsidian's `create` / `modify` / `delete` / `rename` events as `sync` with
`paths` (the app's own watcher would see them too; this only makes the pass sooner).

### The app quits or updates

Before closing, the app sends **`yield`** to every connected plugin, closes the folder (releasing the lock), and exits.
A plugin that receives `yield` opens the folder itself. An updated app that starts a moment later takes the folder back
by the first path above. While Obsidian is closed nobody owns the folder during the restart: a short pause.

### The app crashes

The connection drops. The plugin reads `control.json`, sees that `pid` is gone, and opens the folder:
`@hromada/sync` takes over a lock whose process is gone. No user action.

### A foreign owner

The lock is held by a live process with no live `control.json` endpoint (a bare CLI script, another tool built on
`@hromada/sync`): the plugin does not take the folder and shows the `locked` dialog with the PID ("observing: another
program runs this folder"), offering only "check again".

## 6. The command line on Windows

The background app is an Electron GUI binary, which does not write to the console it was started from on Windows. The
CLI (`hromada-sync start|status`) is therefore a thin script installed next to it (`hromada-sync.cmd`) that runs the
same code with `ELECTRON_RUN_AS_NODE=1`, so `stdout` and exit codes work. 0.1 has `start` and `status` only.

## 7. What this does not do

- It does not cross machines: devices talk over the hromada mesh, never over this channel.
- It does not authenticate users: anyone who can read the `stateDir` can control the folder, as they could already
  read the replica key there.
- It is not a stable public API until 1.0; `proto` changes when a message changes meaning.
