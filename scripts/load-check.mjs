// Loads the built main.js the way Obsidian does - its text run as a CommonJS function with `module`, `exports` and a
// `require` that gives the host's `obsidian` module - and drives it from the bundle itself (hromada and @hromada/sync
// as bundled, not as installed):
//   1. the self-check (a mesh and a sync pass in a temporary folder);
//   2. two vaults: one starts syncing and makes a code, the other connects with it, and a note travels both ways.
// Run after `npm run build`. Exit code 1 when anything fails.
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const file = resolve("main.js");
if (!existsSync(file)) {
  console.error("load-check: main.js is missing (npm run build first)");
  process.exit(1);
}

// a stand-in for the host's `obsidian` module: just enough for the plugin's classes to be defined and loaded
class Plugin {}
class Modal {}
class Notice {}
class Setting {}
class FileSystemAdapter {}
class App {}
class Menu {}
class MarkdownView {}
class PluginSettingTab {}
const fail = (msg) => {
  console.error(`load-check: ${msg}`);
  process.exit(1);
};
const nodeRequire = createRequire(file);
const hostRequire = (id) => (id === "obsidian" ? { Plugin, Modal, Notice, Setting, FileSystemAdapter, App, PluginSettingTab, Menu, MarkdownView, TFile: class {}, getLanguage: () => "en" } : nodeRequire(id));

// in Obsidian the global timers are the browser's; the bundle must bring Node's own (the libraries call .unref())
if (!readFileSync(file, "utf8").slice(0, 400).includes('require("node:timers")')) fail("main.js does not bring Node's timers (see esbuild.config.mjs)");

// Obsidian runs the plugin in a window: its `window` is the global object there
globalThis.window ??= globalThis;

const module = { exports: {} };
new Function("module", "exports", "require", "__filename", "__dirname", readFileSync(file, "utf8"))(module, module.exports, hostRequire, file, resolve("."));
const mod = module.exports;
if (typeof mod.default !== "function") fail("main.js has no default export (the plugin class)");

// Obsidian tells the plugin its configuration folder (Vault#configDir); here it is the usual one
mod.useConfigDir(".obsidian");
const r = await mod.selfCheck();
console.log(`self-check: ${r.ok ? "ok" : "FAILED"} (node ${r.node}, ${r.platform}) ${r.steps.join("; ")}${r.error ? ` ${r.error}` : ""}`);
if (!r.ok) fail("the self-check from the bundle failed");

const until = async (what, ok, ms = 30_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) fail(`timed out: ${what}`);
    await new Promise((res) => setTimeout(res, 100));
  }
};
const text = (p) => readFile(p, "utf8").catch(() => undefined);
const root = await mkdtemp(join(tmpdir(), "hromada-two-vaults-"));
const [va, vb] = [join(root, "desktop"), join(root, "laptop")];
await mkdir(va, { recursive: true });
await mkdir(vb, { recursive: true });
await mkdir(join(va, ".obsidian"), { recursive: true });
await writeFile(join(va, ".obsidian", "app.json"), "{}"); // Obsidian's own settings: stay on each computer
await writeFile(join(va, "Welcome.md"), "# from the desktop\n");
let a;
let b;
try {
  const created = await mod.createVaultSync(va, "Test vault", { name: "desktop", every: 2000, app: "check-a" });
  a = created.sync;
  if (!created.code.startsWith("hromada-sync:")) fail("the code has the wrong form");
  b = await mod.joinVaultSync(vb, created.code, { name: "laptop", every: 2000, timeoutMs: 30_000, app: "check-b" });
  await until("Welcome.md reaches the laptop", async () => (await text(join(vb, "Welcome.md"))) === "# from the desktop\n");
  await writeFile(join(vb, "From laptop.md"), "written on the laptop\n");
  await b.link.syncNow({ paths: ["From laptop.md"] });
  await until("the laptop's note reaches the desktop", async () => (await text(join(va, "From laptop.md"))) === "written on the laptop\n");
  if (existsSync(join(vb, ".obsidian", "app.json"))) fail(".obsidian/ was synced (it must stay on each computer)");
  if (!existsSync(join(vb, ".obsidian", "plugins", "hromada-sync", "data", "state", "folder.json"))) fail("the laptop keeps no folder state where the plugin expects it");
  if (existsSync(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "key")) && existsSync(join(vb, ".obsidian", "plugins", "hromada-sync", "data", "state", "key")) && (await text(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "key"))) === (await text(join(vb, ".obsidian", "plugins", "hromada-sync", "data", "state", "key")))) fail("the two computers share a replica key");
  await until("the activity logs show it", () => a.activity.log.some((e) => e.kind === "received" && e.paths?.includes("From laptop.md")) && b.activity.log.some((e) => e.kind === "received" && e.paths?.includes("Welcome.md")) && b.activity.log.some((e) => e.kind === "sent" && e.paths?.includes("From laptop.md")) && b.activity.log.some((e) => e.kind === "peer_on"), 15_000);
  if (!a.activity.lastChange || !b.activity.lastChange) fail("no time of the last change");
  await until("each computer sees the other's status", () => a.activity.peers.some((p) => p.app === "check-b" && p.name === "laptop") && b.activity.peers.some((p) => p.app === "check-a"), 30_000);
  const pj = JSON.parse(await readFile(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "peers.json"), "utf8"));
  if (!pj.peers.some((p) => p.name === "laptop" && p.app === "check-b" && p.files > 0)) fail("peers.json does not hold the laptop's status");
  console.log("status: the desktop sees " + a.activity.peers.map((p) => p.name + " " + p.app + ", " + p.files + " files").join("; "));
  console.log("activity: " + b.activity.log.map((e) => e.kind + (e.paths ? ":" + e.paths.join("|") : e.peer ? ":" + e.peer : "")).join(", "));
  console.log("two vaults: the code connected them, notes went both ways, .obsidian/ stayed on each computer");

  // live editing: both open the same note with the same text - one session, edits and cursors both ways, and it ends
  // when one closes the note; with different texts no session starts (the file sync brings them together first)
  {
    const texts = { a: new Map([["Live.md", "# Live\n"]]), b: new Map([["Live.md", "# Live\n"]]) };
    const got = { a: [], b: [] };
    const hub = (s, side, name) =>
      new mod.LiveHub(s.mesh, s.link, { user: { name, color: "#3b82f6" }, text: (p) => texts[side].get(p), started: (x) => got[side].push(["start", x]), ended: (p) => got[side].push(["end", p]) });
    const ha = hub(a, "a", "desktop");
    const hb = hub(b, "b", "laptop");
    try {
      ha.setOpen(["Live.md"]);
      hb.setOpen(["Live.md"]);
      await until("a live session on both", () => ha.session("Live.md") && hb.session("Live.md"), 20_000);
      if (!ha.held("Live.md") || !hb.held("Live.md")) fail("a note in a live session is not held from the file sync");
      const [sa, sb] = [ha.session("Live.md"), hb.session("Live.md")];
      if (sa.text.toString() !== "# Live\n" || sb.text.toString() !== "# Live\n") fail(`the text was put in twice: ${JSON.stringify(sb.text.toString())}`);
      sa.text.insert(sa.text.length, "typed on the desktop\n");
      sb.text.insert(0, "> ");
      await until("edits both ways", () => sa.text.toString() === sb.text.toString() && sb.text.toString().includes("typed on the desktop") && sa.text.toString().startsWith("> "), 10_000);
      sa.awareness.setLocalStateField("cursor", { at: 3 });
      await until("the cursor of the desktop on the laptop", () => [...sb.awareness.getStates().values()].some((v) => v.user?.name === "desktop" && v.cursor?.at === 3), 10_000);
      ha.setOpen([]);
      await until("closing the note ends the session on the other side", () => !hb.session("Live.md") && got.b.some((e) => e[0] === "end"), 10_000);
      if (ha.held("Live.md") || hb.held("Live.md")) fail("a note stays held after its session");
      // different texts: no session
      texts.a.set("Other.md", "one");
      texts.b.set("Other.md", "two");
      ha.setOpen(["Other.md"]);
      hb.setOpen(["Other.md"]);
      await new Promise((r) => setTimeout(r, 3000));
      if (ha.session("Other.md") || hb.session("Other.md")) fail("a session started over two different texts");
      console.log(`live: one session over the same text (${JSON.stringify(sb.text.toString())}), edits and a cursor both ways, held while on, ended by closing; none over different texts`);
    } finally {
      ha.close();
      hb.close();
    }
  }

  // a third computer sees the invitation and declines it: nothing of the folder or the mesh is left there
  const vc = join(root, "declined");
  await mkdir(vc, { recursive: true });
  await writeFile(join(vc, "mine.md"), "mine");
  let seen;
  const declined = await mod.joinVaultSync(vc, mod.newCode(a), { name: "guest", timeoutMs: 30_000, confirm: async (offer) => {
        seen = offer;
        return false;
      } }).then(() => "accepted", (e) => e.code);
  if (declined !== "declined") fail(`declining gave ${declined}`);
  if (seen?.from !== "desktop" || seen?.label !== "Test vault") fail(`the preview said ${JSON.stringify(seen)}`);
  if (existsSync(join(vc, ".obsidian", "plugins", "hromada-sync", "data", "state", "mesh")) || existsSync(join(vc, ".hromada-ignore"))) fail("a declined invitation left state behind");
  console.log(`declined: the preview named ${seen.from} and ${seen.label}; nothing was written`);

  // a member of the mesh with no replica of the folder (it joined, never accepted): the status is refused to it
  const vg = join(root, "outsider");
  await mkdir(vg, { recursive: true });
  const outsider = await mod.joinMesh(mod.decodeCode(mod.newCode(a)).invite, { dir: join(vg, "mesh"), name: "outsider" });
  try {
    await until("the outsider meets the desktop", () => outsider.members().some((m) => m.name === "desktop"), 20_000);
    const desk = outsider.members().find((m) => m.name === "desktop");
    const got = await outsider.call(desk.dev, "pvm-hsync-status", {}, { timeoutMs: 5000 }).then(() => "answered", () => "refused");
    if (got !== "refused") fail("the status was told to a member with no replica of the folder");
    console.log("status: refused to a mesh member with no replica of the folder");
  } finally {
    await outsider.stop();
  }

  // closed and opened again at once (the plugin reloaded by an update, or off and on): no "locked", the same replica
  const principal = a.link.folder.replica.principal;
  await a.close();
  a = await mod.openVaultSync(va, { folderId: a.folderId, role: "owner", label: "Test vault" }, { name: "desktop", every: 2000, app: "check-a" });
  if (a.link.folder.replica.principal !== principal) fail("reopening made another replica");
  // a lock this process left behind is cleared, another process's never
  await a.close();
  await writeFile(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "lock"), String(process.pid));
  const cleared = await mod.clearOwnLocks(va);
  if (cleared.length !== 1) fail(`own stale lock not cleared (${cleared.length})`);
  await writeFile(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "lock"), "1");
  if ((await mod.clearOwnLocks(va)).length !== 0) fail("cleared a lock of another process");
  await rm(join(va, ".obsidian", "plugins", "hromada-sync", "data", "state", "lock"), { force: true });
  a = await mod.openVaultSync(va, { folderId: a.folderId, role: "owner", label: "Test vault" }, { name: "desktop", every: 2000, app: "check-a" });
  console.log("reopen: closed and opened again at once, the same replica; only this process's own stale lock is cleared");

  // unlinking the laptop: its notes stay, its sync state goes
  await mod.unlinkVaultSync(vb, b);
  b = undefined;
  if (!existsSync(join(vb, "Welcome.md"))) fail("unlinking removed a note");
  if (existsSync(join(vb, ".obsidian", "plugins", "hromada-sync", "data", "state"))) fail("unlinking left the sync state");
  console.log("unlinked: the notes stayed, the state went");
} finally {
  await b?.close().catch(() => {});
  await a?.close().catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
console.log("load-check: the bundle loads like Obsidian loads it and syncs two vaults");
