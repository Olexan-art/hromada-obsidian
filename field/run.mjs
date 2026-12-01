// Field tests with no one at the keyboard: two real Obsidian windows (Desktop and Laptop), each in its own container,
// driven over the DevTools protocol, plus a relay. Builds nothing: run `npm run build` first, then
//   node field/run.mjs            (all scenarios; screenshots in field/out/)
//   node field/run.mjs --keep     (leave the containers running afterwards, to look at them)
//   node field/run.mjs --only=pair,relay
// Needs Docker and the image from field/Dockerfile: docker build -t hromada-field:obsidian-1.15.1 field
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "./cdp.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const work = join(here, "run");
const out = join(here, "out");
const IMAGE = process.env.FIELD_IMAGE ?? "hromada-field:obsidian-1.15.1";
const TOKEN = "field-test-token-0001";
const keep = process.argv.includes("--keep");
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
const NL = "\\n"; // a newline inside code that runs in the window

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (...args) => {
  try {
    return docker(...args);
  } catch {
    return "";
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const log = (s) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

// ---------- the stage: networks, a relay, two Obsidian windows ----------
function cleanup() {
  for (const c of ["hf-desktop", "hf-laptop", "hf-relay"]) quiet("rm", "-f", c);
  for (const n of ["hf-lan", "hf-net-a", "hf-net-b", "hf-ctl-d", "hf-ctl-l"]) quiet("network", "rm", n);
}

function seed(name, notes) {
  const dir = join(work, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".obsidian", "plugins", "hromada-sync"), { recursive: true });
  if (notes) cpSync(join(here, "seed"), dir, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) cpSync(join(repo, f), join(dir, ".obsidian", "plugins", "hromada-sync", f));
  writeFileSync(join(dir, ".obsidian", "community-plugins.json"), '["hromada-sync"]');
  return dir;
}

function stage() {
  cleanup();
  mkdirSync(out, { recursive: true });
  docker("network", "create", "hf-lan");
  docker("network", "create", "hf-net-a");
  docker("network", "create", "hf-net-b");
  // each window also sits alone on its own control network, which carries only the DevTools port to this machine:
  // pulling a computer off the LAN must not cut the test off from it
  docker("network", "create", "hf-ctl-d");
  docker("network", "create", "hf-ctl-l");
  docker("run", "-d", "--name", "hf-desktop", "--hostname", "desktop", "--network", "hf-ctl-d", "-p", "127.0.0.1:9301:9223", "-v", `${seed("desktop", true)}:/seed:ro`, IMAGE);
  docker("run", "-d", "--name", "hf-laptop", "--hostname", "laptop", "--network", "hf-ctl-l", "-p", "127.0.0.1:9302:9223", "-v", `${seed("laptop", false)}:/seed:ro`, IMAGE);
  docker("run", "-d", "--name", "hf-relay", "--network", "hf-net-a", "-e", "ROLE=relay", "-e", `RELAY_TOKEN=${TOKEN}`, IMAGE);
  docker("network", "connect", "hf-net-b", "hf-relay");
  docker("network", "connect", "hf-lan", "hf-desktop");
  docker("network", "connect", "hf-lan", "hf-laptop");
}

// ---------- helpers run inside the Obsidian window ----------
const H = `
  // Obsidian 1.15 keeps a hidden settings window; with no window manager it can hold the focus, and modals open in the
  // focused window: the main one is where a person works
  window.activeWindow = window; window.activeDocument = document;
  const p = () => app.plugins.plugins["hromada-sync"];
  const wait = async (what, ok, ms = 60000) => { const t0 = Date.now(); for (;;) { const v = await ok(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out: " + what); await new Promise(r => setTimeout(r, 200)); } };
  const top = () => [...document.querySelectorAll(".modal")].pop();
  const btn = (text) => [...(top()?.querySelectorAll("button") ?? [])].find(b => b.textContent.trim() === text);
  const click = async (text, ms = 20000) => (await wait("button " + text, () => btn(text), ms)).click();
  const read = (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? app.vault.read(f) : undefined; };
  const titles = () => [...document.querySelectorAll(".modal-title")].map(e => e.textContent);
  const closeModals = () => { for (let i = 0; i < 6 && document.querySelector(".modal"); i++) { const x = [...document.querySelectorAll(".modal-close-button")].pop(); if (x) x.click(); else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })); } };
`;
const inWin = (c, body, arg) => c.run(`async (arg) => { ${H} ${body} }`, arg);

async function check(name, fn) {
  if (only && !only.some((o) => name.toLowerCase().includes(o.toLowerCase()))) return;
  const t0 = Date.now();
  log(`▶ ${name}`);
  try {
    // each scenario starts from the plain window: nothing left open by the one before
    // (not before the start: Obsidian's own "trust the author" question is answered there)
    if (results.length) for (const c of [D, L]) await inWin(c, "closeModals(); await new Promise(r => setTimeout(r, 300));");
    const detail = await fn();
    results.push({ name, ok: true, detail, s: (Date.now() - t0) / 1000 });
    log(`✔ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message, s: (Date.now() - t0) / 1000 });
    log(`✘ ${name} — ${e.message}`);
  }
}

async function shot(c, file) {
  writeFileSync(join(out, file), await c.shot());
}

// ---------- the run ----------
stage();
log("containers up; waiting for both windows");
const D = await connect(9301, { timeoutMs: 90_000 });
const L = await connect(9302, { timeoutMs: 90_000 });
const both = [
  [D, "Desktop"],
  [L, "Laptop"],
];

try {
  await check("start: trust the plugin, name the computers", async () => {
    let v;
    for (const [c, name] of both) {
      v = await inWin(
        c,
        `await click("Trust author and enable plugins", 60000);
         await wait("the plugin loads", () => p()?.status, 30000);
         await wait("the welcome window", () => titles().includes("Hromada Sync"), 20000);
         const input = [...document.querySelectorAll(".modal input[type=text]")][0];
         input.value = arg; input.dispatchEvent(new Event("input", { bubbles: true }));
         await wait("the name is saved", () => p().saved.deviceName === arg, 5000);
         return { node: process.versions.node, electron: process.versions.electron };`,
        name,
      );
      if (c === D) await shot(D, "01-welcome.png");
    }
    return `Obsidian on Electron ${v.electron}, Node ${v.node}`;
  });

  await check("pair: Desktop starts, Laptop connects with the code", async () => {
    const code = await inWin(D, `if (!btn("Start syncing")) p().welcome(); await click("Start syncing", 5000); return await wait("the code", () => document.querySelector(".modal textarea[readonly]")?.value, 60000);`);
    if (!code?.startsWith("hromada-sync:")) throw new Error(`no code: ${code}`);
    await shot(D, "02-invite.png");
    await inWin(
      L,
      `if (!btn("Connect with the code")) p().welcome(); await wait("the welcome", () => btn("Connect with the code"), 5000);
       const t = top().querySelector("textarea"); t.value = arg; t.dispatchEvent(new Event("input", { bubbles: true }));
       await click("Connect with the code", 5000);
       await wait("the preview", () => btn("Accept and sync"), 60000);`,
      code,
    );
    await shot(L, "03-accept.png");
    await inWin(L, `await click("Accept and sync");`);
    const n = await inWin(L, `return await wait("the notes arrive", async () => (await read("Trips/Alps 2026.md"))?.includes("Innsbruck") && app.vault.getMarkdownFiles().length, 60000);`);
    await inWin(D, `await wait("connected", () => document.querySelector(".modal")?.textContent.includes("✓"), 30000);`);
    await shot(D, "04-connected.png");
    await inWin(D, `await click("Done", 5000);`);
    return `${n} notes on the Laptop`;
  });

  await check("edits travel both ways within seconds", async () => {
    const t0 = Date.now();
    await inWin(D, `await app.vault.modify(app.vault.getAbstractFileByPath("Reading/Books.md"), (await read("Reading/Books.md")) + "${NL}- The Left Hand of Darkness${NL}");`);
    await inWin(L, `await wait("the Desktop's edit", async () => (await read("Reading/Books.md"))?.includes("Left Hand"), 30000);`);
    const there = (Date.now() - t0) / 1000;
    const t1 = Date.now();
    await inWin(L, `await app.vault.create("Trips/Packing list.md", "# Packing list${NL}${NL}- boots${NL}- map${NL}");`);
    await inWin(D, `await wait("the Laptop's new note", async () => (await read("Trips/Packing list.md"))?.includes("boots"), 30000);`);
    const back = (Date.now() - t1) / 1000;
    await shot(L, "05-status-bar.png");
    return `Desktop→Laptop ${there.toFixed(1)} s, Laptop→Desktop ${back.toFixed(1)} s`;
  });

  await check("1. a burst of saves leaves one trash copy", async () => {
    const path = "Projects/Release notes.md";
    const before = await inWin(D, `return p().trashed().filter(t => t.path === arg).length;`, path);
    // the Laptop "types" for ~18 s: a save every 1.5 s, as Obsidian saves while one types
    await inWin(
      L,
      `const f = app.vault.getAbstractFileByPath(arg);
       for (let i = 1; i <= 12; i++) { await app.vault.modify(f, (await app.vault.read(f)) + "${NL}line " + i); await new Promise(r => setTimeout(r, 1500)); }`,
      path,
    );
    await inWin(D, `await wait("the burst arrives", async () => (await read(arg))?.includes("line 12"), 40000);`, path);
    const after = await inWin(D, `return p().trashed().filter(t => t.path === arg).length;`, path);
    const passes = await inWin(D, `return p().sync.activity.log.filter(e => e.kind === "received" && e.paths?.includes(arg)).length;`, path);
    if (after - before !== 1) throw new Error(`${after - before} trash copies from ${passes} received passes (want 1)`);
    return `${passes} received passes, 1 trash copy`;
  });

  await check("2. a conflict while apart: both kept, side by side, keep the other", async () => {
    const path = "Trips/Alps 2026.md";
    docker("network", "disconnect", "hf-lan", "hf-laptop");
    await sleep(3000);
    await inWin(D, `await app.vault.modify(app.vault.getAbstractFileByPath(arg), (await read(arg)) + "${NL}Desktop: book the hut in Zermatt${NL}");`, path);
    await inWin(L, `await app.vault.modify(app.vault.getAbstractFileByPath(arg), (await read(arg)) + "${NL}Laptop: take the train via Brig${NL}");`, path);
    await sleep(6000); // both saved their edits while apart
    docker("network", "connect", "hf-lan", "hf-laptop");
    const n = await inWin(D, `return await wait("a conflict copy", () => p().conflicts(), 120000);`);
    await inWin(L, `await wait("the copy on the Laptop too", () => p().conflicts(), 60000);`);
    await inWin(D, `await wait("the notices gone", () => !document.querySelector(".notice"), 15000);`);
    await shot(D, "06-conflict-status.png");
    await inWin(D, `app.commands.executeCommandById("hromada-sync:conflicts"); await wait("the conflicts window", () => btn("Side by side"), 10000);`);
    await shot(D, "07-conflicts.png");
    await inWin(D, `btn("Side by side").click(); await new Promise(r => setTimeout(r, 1500)); await wait("the notices gone", () => !document.querySelector(".notice"), 15000);`);
    await shot(D, "08-side-by-side.png");
    // keep the other computer's version
    await inWin(D, `if (!btn("Keep the other")) app.commands.executeCommandById("hromada-sync:conflicts"); await click("Keep the other", 10000);`);
    const kept = await inWin(D, `return await wait("the other version kept", async () => !p().conflicts() && (await read(arg)), 20000);`, path);
    await inWin(D, `closeModals();`);
    const which = kept.includes("Laptop:") && !kept.includes("Desktop:") ? "the Laptop's" : kept.includes("Desktop:") && !kept.includes("Laptop:") ? "the Desktop's" : "a mix";
    await inWin(L, `await wait("the Laptop settles", async () => !p().conflicts() && (await read(arg[0])) === arg[1], 60000);`, [path, kept]);
    if (which !== "the Laptop's") throw new Error(`"Keep the other" on the Desktop kept ${which} text`);
    return `${n} conflict copy; "Keep the other" on the Desktop kept ${which} text; both computers agree, no copies left`;
  });

  await check("3. restore twice from the sync trash", async () => {
    await inWin(L, `for (const f of ["Reading/Books.md", "Trips/Packing list.md"]) await app.vault.delete(app.vault.getAbstractFileByPath(f));`);
    await inWin(D, `await wait("the deletions arrive", () => !app.vault.getAbstractFileByPath("Reading/Books.md") && !app.vault.getAbstractFileByPath("Trips/Packing list.md"), 40000);`);
    const offered = `return [...top().querySelectorAll("button")].filter(b => b.textContent === "Restore").length;`;
    await inWin(D, `app.commands.executeCommandById("hromada-sync:conflicts"); await wait("the trash list", () => [...top().querySelectorAll("button")].filter(b => b.textContent === "Restore").length >= 2, 10000);`);
    const before = await inWin(D, offered);
    await shot(D, "09-trash.png");
    for (const f of ["Reading/Books", "Trips/Packing list"])
      await inWin(
        D,
        `const row = [...top().querySelectorAll(".setting-item")].find(s => s.textContent.includes(arg) && [...s.querySelectorAll("button")].some(b => b.textContent === "Restore"));
         if (!row) throw new Error("no trash row for " + arg);
         [...row.querySelectorAll("button")].find(b => b.textContent === "Restore").click();
         await new Promise(r => setTimeout(r, 1500));`,
        f,
      );
    await inWin(D, `await wait("restored", () => app.vault.getAbstractFileByPath("Reading/Books.md") && app.vault.getAbstractFileByPath("Trips/Packing list.md"), 20000);`);
    await shot(D, "09b-restored.png");
    const after = await inWin(D, offered);
    await inWin(D, `closeModals();`);
    await inWin(L, `await wait("the restored notes reach the Laptop", () => app.vault.getAbstractFileByPath("Reading/Books.md") && app.vault.getAbstractFileByPath("Trips/Packing list.md"), 40000);`);
    if (before - after !== 2) throw new Error(`Restore buttons went ${before} → ${after} (want -2)`);
    return `Restore buttons ${before} → ${after} (the two shown as restored); both notes back on both computers`;
  });

  await check("4. mass deletion pauses, the safe button first", async () => {
    await inWin(D, `await app.vault.createFolder("Bulk").catch(() => {}); for (let i = 0; i < 150; i++) await app.vault.create("Bulk/n" + i + ".md", "note " + i);`);
    await inWin(L, `await wait("150 notes arrive", () => app.vault.getFiles().filter(f => f.path.startsWith("Bulk/")).length === 150, 120000);`);
    await inWin(D, `await app.vault.delete(app.vault.getAbstractFileByPath("Bulk"), true);`);
    await inWin(D, `await wait("the stop window", () => titles().includes("Sync paused"), 60000);`);
    await shot(D, "10-mass-stop.png");
    const order = await inWin(D, `const bs = [...top().querySelectorAll("button")].filter(b => !b.classList.contains("modal-close-button")); return bs.map(b => ({ t: b.textContent, x: Math.round(b.getBoundingClientRect().x), cta: b.classList.contains("mod-cta") }));`);
    const safe = order.find((b) => b.t === "Keep paused");
    if (!safe?.cta) throw new Error(`the safe button is not the main one: ${JSON.stringify(order)}`);
    await inWin(D, `await click("Keep paused");`);
    await sleep(8000);
    const still = await inWin(L, `return app.vault.getFiles().filter(f => f.path.startsWith("Bulk/")).length;`);
    if (still !== 150) throw new Error(`while paused the Laptop lost notes: ${still} of 150 left`);
    // the user decides: it was on purpose
    await inWin(D, `p().resume(); await click("I really did this — go on", 10000);`);
    await inWin(L, `await wait("the deletion goes through after confirming", () => !app.vault.getFiles().some(f => f.path.startsWith("Bulk/")), 90000);`);
    return `paused with 150 of 150 still on the Laptop; buttons left→right ${order
      .sort((a, b) => a.x - b.x)
      .map((b) => `${b.t}${b.cta ? " (main)" : ""}`)
      .join(" | ")}; confirmed → deleted there`;
  });

  await check("5. a relay joins two separate networks", async () => {
    const relay = { host: "hf-relay", port: 41819, token: TOKEN };
    docker("network", "connect", "hf-net-a", "hf-desktop");
    docker("network", "connect", "hf-net-b", "hf-laptop");
    for (const [c] of both) await inWin(c, `await p().applyRelay(arg); await wait("reopened", () => p().sync, 30000);`, relay);
    // both on the LAN with the relay set: the LAN connection is the one in use when the LAN goes
    await inWin(D, `await wait("the Laptop online", () => p().sync.link.peers().length > 0, 30000);`);
    await sleep(10_000);
    docker("network", "disconnect", "hf-lan", "hf-laptop");
    docker("network", "disconnect", "hf-lan", "hf-desktop");
    const t0 = Date.now();
    await inWin(L, `await app.vault.create("Via relay.md", "written on the Laptop, sent through the relay${NL}");`);
    await inWin(D, `await wait("the note through the relay", async () => (await read("Via relay.md"))?.includes("relay"), 120000);`);
    const s = (Date.now() - t0) / 1000;
    await inWin(D, `await app.vault.modify(app.vault.getAbstractFileByPath("Via relay.md"), "and an answer from the Desktop${NL}");`);
    await inWin(L, `await wait("the answer through the relay", async () => (await read("Via relay.md"))?.includes("answer"), 120000);`);
    // back on one LAN for what follows
    docker("network", "connect", "hf-lan", "hf-desktop");
    docker("network", "connect", "hf-lan", "hf-laptop");
    // a dead LAN connection is noticed within 20 s (field ping 5 s, silence 20 s), then the relay takes over
    if (s > 40) throw new Error(`the relay took over only after ${s.toFixed(1)} s (want under 40 s)`);
    return `the LAN cut while in use; through the relay Laptop→Desktop in ${s.toFixed(1)} s, and back`;
  });

  await check("6. turned off and on at once: no lock, no welcome, still syncing", async () => {
    for (const [c] of both)
      await inWin(
        c,
        `await app.plugins.disablePlugin("hromada-sync"); await app.plugins.enablePlugin("hromada-sync");
         await wait("open again", () => p()?.sync, 30000);
         if (p().stopped) throw new Error("stopped: " + p().stopped.code);
         if (titles().includes("Hromada Sync")) throw new Error("the welcome window came back");`,
      );
    await inWin(D, `await app.vault.create("After reload.md", "still syncing${NL}");`);
    await inWin(L, `await wait("a note after the reload", async () => (await read("After reload.md"))?.includes("still"), 60000);`);
    return "both reopened the same replica and synced a new note";
  });

  await check("7. the status bar and its menu: busy, in step, the other computer paused", async () => {
    const cls = `return [...p().status.classList].find(c => c.startsWith("hromada-status-")) ?? "";`;
    await inWin(D, `await wait("in step", () => p().status.classList.contains("hromada-status-ok"), 30000);`);
    // files moving: the icon turns busy for a moment on the computer that receives
    const busy = inWin(D, `return await wait("busy", () => p().status.classList.contains("hromada-status-busy"), 20000);`);
    await inWin(L, `await app.vault.create("Status check.md", "the status bar turns busy${NL}");`);
    await busy;
    await inWin(D, `await wait("in step again", () => p().status.classList.contains("hromada-status-ok"), 20000);`);
    const tip = await inWin(D, `return p().status.getAttribute("aria-label");`);
    if (!tip.includes("Laptop")) throw new Error(`the tooltip does not name the Laptop: ${tip}`);
    // the menu: every computer with its version, and what each action does
    await inWin(D, `p().status.click(); await wait("the menu", () => document.querySelector(".menu"), 5000);`);
    await sleep(400);
    await shot(D, "12-menu.png");
    const items = await inWin(D, `return [...document.querySelectorAll(".menu .menu-item-title")].map(e => e.textContent);`);
    await inWin(D, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })); document.querySelector(".menu")?.remove();`);
    if (!items.some((t) => t.startsWith("Laptop — online · Hromada"))) throw new Error(`the menu does not list the Laptop online: ${JSON.stringify(items)}`);
    if (!items.some((t) => t.startsWith("Pause"))) throw new Error("no Pause in the menu");
    // the Laptop pauses: the Desktop shows it offline, and nothing from the Laptop arrives until it resumes
    await inWin(L, `await p().pause();`);
    await inWin(D, `await wait("alone", () => p().status.classList.contains("hromada-status-alone"), 40000);`);
    const lpaused = await inWin(L, cls);
    await inWin(L, `await app.vault.create("While paused.md", "written while paused${NL}");`);
    await sleep(6000);
    const leaked = await inWin(D, `return !!app.vault.getAbstractFileByPath("While paused.md");`);
    if (leaked) throw new Error("a note went out while the Laptop was paused");
    await inWin(D, `p().status.click(); await wait("the menu", () => document.querySelector(".menu"), 5000);`);
    await sleep(400);
    await shot(D, "13-menu-offline.png");
    const off = await inWin(D, `return [...document.querySelectorAll(".menu .menu-item-title")].map(e => e.textContent);`);
    await inWin(D, `document.querySelector(".menu")?.remove();`);
    if (!off.some((t) => t.startsWith("Laptop — offline"))) throw new Error(`the menu does not show the Laptop offline: ${JSON.stringify(off)}`);
    await inWin(L, `await p().unpause();`);
    await inWin(D, `await wait("the note made while paused arrives", async () => (await read("While paused.md"))?.includes("paused"), 60000);`);
    await inWin(D, `await wait("in step after the pause", () => p().status.classList.contains("hromada-status-ok") || p().status.classList.contains("hromada-status-busy"), 30000);`);
    return `busy → in step; menu lists the Laptop with its version; the Laptop paused: ${lpaused} there, offline here, nothing sent until it resumed`;
  });

  await check("8. live editing: one note open on both, typing shows on the other with its cursor and name", async () => {
    const path = "Projects/Release notes.md";
    const open = `const f = app.vault.getAbstractFileByPath(arg); const leaf = app.workspace.getLeaf(true); await leaf.openFile(f, { state: { mode: "source" } }); app.workspace.setActiveLeaf(leaf, { focus: true });`;
    for (const [c] of both) await inWin(c, open, path);
    const t0 = Date.now();
    for (const [c] of both) await inWin(c, `await wait("a live session", () => p().live?.hub.session(arg), 30000);`, path);
    const startS = (Date.now() - t0) / 1000;
    await inWin(L, `document.querySelectorAll(".notice").forEach((n) => n.remove());`);
    await sleep(700);
    await shot(L, "14a-joined.png");
    const editor = `const v = app.workspace.getLeavesOfType("markdown").map((l) => l.view).find((x) => x.file?.path === arg && x.editor); if (!v) throw new Error("the note is not open in an editor");`;
    // the Desktop types at the top; the Laptop sees the text at once
    const t1 = Date.now();
    await inWin(D, `${editor} v.editor.replaceRange("Typed live on the Desktop. ", { line: 2, ch: 0 }); v.editor.setCursor({ line: 2, ch: 27 });`, path);
    await inWin(L, `${editor} await wait("the text on the Laptop", () => v.editor.getValue().includes("Typed live on the Desktop. "), 10000);`, path);
    const lag = (Date.now() - t1) / 1000;
    // and the other way, at the same time as the Desktop types more
    await inWin(L, `${editor} v.editor.replaceRange("${NL}Added on the Laptop.", { line: v.editor.lastLine(), ch: v.editor.getLine(v.editor.lastLine()).length });`, path);
    await inWin(D, `${editor} v.editor.replaceRange("More from the Desktop. ", { line: 2, ch: 27 });`, path);
    await inWin(D, `${editor} await wait("both edits on the Desktop", () => v.editor.getValue().includes("Added on the Laptop.") && v.editor.getValue().includes("More from the Desktop."), 10000);`, path);
    const same = await Promise.all(both.map(([c]) => inWin(c, `${editor} return v.editor.getValue();`, path)));
    await inWin(L, `await wait("the same text on both", () => true, 100);`);
    if (same[0] !== same[1]) {
      await sleep(2000);
      const again = await Promise.all(both.map(([c]) => inWin(c, `${editor} return v.editor.getValue();`, path)));
      if (again[0] !== again[1]) throw new Error("the two editors differ after typing on both");
    }
    // the Desktop's cursor with its name, in the Laptop's editor
    await inWin(D, `${editor} v.editor.focus(); v.editor.setCursor({ line: 2, ch: 50 });`, path);
    const caret = await inWin(L, `return (await wait("the Desktop's cursor", () => [...document.querySelectorAll(".cm-ySelectionInfo")].map(e => e.textContent).find(t => t.includes("Desktop")), 15000));`);
    await inWin(L, `${editor} v.editor.focus(); v.editor.setCursor({ line: v.editor.lastLine(), ch: 5 }); closeModals(); document.querySelectorAll(".notice").forEach((n) => n.remove());`, path);
    await inWin(D, `document.querySelectorAll(".notice").forEach((n) => n.remove());`);
    await sleep(800);
    await shot(L, "14-live-laptop.png");
    await shot(D, "15-live-desktop.png");
    // the file sync leaves the note alone meanwhile: no conflict copy appears, though both saved it
    await sleep(5000);
    // both close the note: the session ends, the file sync records the one text, and no conflict copy is made
    for (const [c] of both) await inWin(c, `for (const leaf of app.workspace.getLeavesOfType("markdown")) if (leaf.view.file?.path === arg) leaf.detach();`, path);
    for (const [c] of both) await inWin(c, `await wait("the session ended", () => !p().live?.hub.session(arg), 30000);`, path);
    await sleep(8000);
    const disk = await Promise.all(both.map(([c]) => inWin(c, `return await read(arg);`, path)));
    if (disk[0] !== disk[1]) throw new Error("after the session the two files differ");
    if (!disk[0].includes("Typed live on the Desktop.") || !disk[0].includes("Added on the Laptop.")) throw new Error("an edit made live is missing from the file");
    const copies = await Promise.all(both.map(([c]) => inWin(c, `return p().conflicts();`)));
    if (copies.some((n) => n > 0)) throw new Error(`conflict copies after a live session: ${copies}`);
    return `session in ${startS.toFixed(1)} s; the Desktop's typing on the Laptop in ${lag.toFixed(2)} s; edits both ways at once agree; the cursor "${caret}" shown; after closing both files equal, no conflict copy`;
  });

  await check("9. the history of a note: who and when, the difference, restore an older version", async () => {
    const path = "Projects/Release notes.md";
    await inWin(D, `closeModals(); p().history(arg); await wait("the history", () => document.querySelector(".hromada-history .hromada-history-row"), 10000);`, path);
    const rows = await inWin(D, `return [...document.querySelectorAll(".hromada-history-row")].map(r => r.querySelector(".hromada-history-who").textContent);`);
    if (rows.length < 3) throw new Error(`only ${rows.length} versions listed: ${JSON.stringify(rows)}`);
    if (!rows.some((r) => r.includes("Desktop (this computer)")) || !rows.some((r) => r === "Laptop")) throw new Error(`the history does not name both computers: ${JSON.stringify(rows)}`);
    // an older version: what changed since, then restore it
    // an older version whose text this computer still holds (the in-between ones of a burst are not kept)
    const k = await inWin(D, `const rs = [...document.querySelectorAll(".hromada-history-row")]; for (let i = 1; i < rs.length; i++) { if (rs[i].querySelector(".hromada-history-now")) continue; document.querySelectorAll(".hromada-history-row")[i].click(); const got = await wait("the version", () => document.querySelector(".hromada-diff-line.is-add, .hromada-diff-line.is-del, .hromada-history-gone"), 10000); if (!got.classList.contains("hromada-history-gone")) return i; } throw new Error("no older version with its text kept");`);
    await sleep(400);
    await shot(D, "16-history.png");
    const diff = await inWin(D, `return { add: document.querySelectorAll(".hromada-diff-line.is-add").length, del: document.querySelectorAll(".hromada-diff-line.is-del").length };`);
    const before = await inWin(D, `return await read(arg);`, path);
    await inWin(D, `await click("Restore this version", 5000);`);
    const after = await inWin(D, `return await wait("restored", async () => { const t = await read(arg); return t !== arg2 && t; }, 10000);`.replace("arg2", JSON.stringify(before)), path);
    await inWin(L, `await wait("the restored text on the Laptop", async () => (await read(arg[0])) === arg[1], 30000);`, [path, after]);
    const more = await inWin(D, `closeModals(); p().history(arg); await wait("the history again", () => document.querySelector(".hromada-history-row"), 10000); const n = document.querySelectorAll(".hromada-history-row").length; closeModals(); return n;`, path);
    if (more !== rows.length + 1) throw new Error(`restoring did not add one version (${rows.length} → ${more})`);
    return `${rows.length} versions by ${[...new Set(rows)].join(", ")}; version ${k + 1}: +${diff.add} −${diff.del} lines against now; restored as a new version (${more}), on the Laptop too`;
  });

  await check("10. a shared folder: invite as a reader, let in, notes arrive, the reader cannot write, marks, who has access, made an editor", async () => {
    const reveal = `const f = app.vault.getAbstractFileByPath(arg); const ex = app.workspace.getLeavesOfType("file-explorer")[0]; if (f && ex) { ex.view.revealInFolder(f); } await new Promise(r => setTimeout(r, 600)); p().spaces.refresh();`;
    // the Desktop makes "Shared/Team" and a code for a reader
    const code = await inWin(
      D,
      `closeModals(); p().spaces.create("Shared/Team");
       await wait("the new folder window", () => titles().includes("New shared folder"), 10000);
       const inputs = [...top().querySelectorAll("input[type=text]")];
       inputs[1].value = "Team"; inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
       await click("Create", 5000);
       await wait("the invite window", () => titles().some(t => t.startsWith("Invite to")), 30000);
       const sel = top().querySelector("select"); sel.value = "reader"; sel.dispatchEvent(new Event("change", { bubbles: true }));
       await click("Get a code", 5000);
       return await wait("the code", () => top().querySelector("textarea[readonly]")?.value, 10000);`,
    );
    if (!code?.startsWith("hromada-space:")) throw new Error(`no code: ${code}`);
    await sleep(300);
    await shot(D, "20-space-invite.png");
    await inWin(D, `closeModals();`);
    // the Laptop joins with it; the Desktop is asked
    await inWin(
      L,
      `closeModals(); p().spaces.join();
       await wait("the join window", () => titles().includes("Join a shared folder"), 10000);
       const t = top().querySelector("textarea"); t.value = arg; t.dispatchEvent(new Event("input", { bubbles: true }));
       await wait("the folder filled in", () => top().querySelector("input[type=text]")?.value, 5000);
       await click("Join", 5000);`,
      code,
    );
    await inWin(D, `await wait("asked to let it in", () => titles().includes("Let them into the shared folder?"), 60000);`);
    await sleep(300);
    await shot(D, "21-space-approve.png");
    const t0 = Date.now();
    await inWin(D, `await click("Let in", 5000);`);
    await inWin(L, `await wait("joined", () => p().spaces.spaces.length === 1, 60000);`);
    const joinS = (Date.now() - t0) / 1000;
    const role = await inWin(L, `return p().spaces.spaces[0].record.role;`);
    if (role !== "reader") throw new Error(`joined as ${role}`);
    // a note made in the shared folder arrives; the personal sync does not carry it
    await inWin(D, `await app.vault.create("Shared/Team/Agenda.md", "For Friday${NL}${NL}- the launch date${NL}- who brings the slides${NL}");`);
    await inWin(L, `await wait("the agenda on the Laptop", async () => (await read("Shared/Team/Agenda.md"))?.includes("launch date"), 60000);`);
    const personal = await inWin(D, `return p().sync.link.folder.replica.view().has("Shared/Team/Agenda.md");`);
    if (personal) throw new Error("the personal sync recorded a note of the shared folder");
    // the reader's own note stays on its disk
    await inWin(L, `await app.vault.create("Shared/Team/From the laptop.md", "a reader's note");`);
    await sleep(6000);
    if (await inWin(D, `return !!app.vault.getAbstractFileByPath("Shared/Team/From the laptop.md");`)) throw new Error("a reader's note reached the owner");
    // the marks in the file tree
    for (const [c] of both) await inWin(c, reveal, "Shared/Team/Agenda.md");
    const marks = await Promise.all(both.map(([c]) => inWin(c, `return await wait("the mark", () => document.querySelector('.nav-folder-title.hromada-space[data-path="Shared/Team"]')?.getAttribute("data-hromada-badge"), 10000);`)));
    if (marks[0] !== "owner" || marks[1] !== "read only") throw new Error(`marks: ${JSON.stringify(marks)}`);
    for (const [c] of both) await inWin(c, `closeModals(); document.querySelectorAll(".notice").forEach((n) => n.remove());`);
    await sleep(400);
    await shot(D, "22-space-tree-owner.png");
    await shot(L, "23-space-tree-reader.png");
    // who has access, on the Desktop: the Laptop as a reader; made an editor there
    await inWin(D, `const f = app.vault.getAbstractFileByPath("Shared/Team/Agenda.md"); await app.workspace.getLeaf(false).openFile(f); app.commands.executeCommandById("hromada-sync:space-access"); await wait("who has access", () => titles().some(t => t.startsWith("Who has access")), 10000);`);
    await sleep(300);
    await shot(D, "24-space-access.png");
    // the status menu with the shared folder in it
    await inWin(D, `closeModals(); document.querySelectorAll(".notice").forEach((n) => n.remove()); const el = p().status; const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 })); await wait("the menu", () => document.querySelector(".menu"), 5000);`);
    await sleep(400);
    await shot(D, "25-space-menu.png");
    await inWin(D, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); document.querySelector(".menu")?.remove(); const f = app.vault.getAbstractFileByPath("Shared/Team/Agenda.md"); await app.workspace.getLeaf(false).openFile(f); app.commands.executeCommandById("hromada-sync:space-access"); await wait("who has access", () => titles().some(t => t.startsWith("Who has access")), 10000);`);
    await inWin(D, `const sel = top().querySelector("select"); sel.value = "editor"; sel.dispatchEvent(new Event("change", { bubbles: true })); await new Promise(r => setTimeout(r, 1500)); closeModals();`);
    await inWin(L, `await wait("an editor now", () => p().spaces.spaces[0].record.role === "editor" && p().spaces.spaces[0].link.folder.mode === "both", 60000);`);
    // its note, kept on its disk while it read only, now goes
    await inWin(L, `await app.vault.modify(app.vault.getAbstractFileByPath("Shared/Team/From the laptop.md"), "a note from the Laptop, now an editor");`);
    await inWin(D, `await wait("the Laptop's note at the Desktop", async () => (await read("Shared/Team/From the laptop.md"))?.includes("now an editor"), 60000);`);
    const markL = await inWin(L, reveal + ` return await wait("the mark", () => document.querySelector('.nav-folder-title.hromada-space[data-path="Shared/Team"]')?.getAttribute("data-hromada-badge"), 10000);`, "Shared/Team/Agenda.md");
    if (markL !== "can edit") throw new Error(`the Laptop's mark after: ${markL}`);
    // turned off and on at once on the Laptop: the shared folder opens again (the previous instance closed first)
    await inWin(
      L,
      `await app.plugins.disablePlugin("hromada-sync"); await app.plugins.enablePlugin("hromada-sync");
       await wait("the shared folder open again", () => p()?.spaces?.spaces.length === 1, 60000);`,
    );
    await inWin(D, `await app.vault.create("Shared/Team/After reload.md", "still shared${NL}");`);
    await inWin(L, `await wait("a shared note after the reload", async () => (await read("Shared/Team/After reload.md"))?.includes("still shared"), 60000);`);
    const errs = await inWin(L, `return [...document.querySelectorAll(".notice")].map((n) => n.textContent).filter((t) => t.includes("another process"));`);
    if (errs.length) throw new Error(`a lock after the reload: ${errs.join(" | ")}`);
    return `reopened after off/on; let in after ${joinS.toFixed(1)} s; the note arrived, not in the personal log; the reader's note stayed on its disk; marks ${marks.join(" / ")}; made an editor: its note went, mark "${markL}"`;
  });

  await check("settings tab: peers and recent events", async () => {
    // Obsidian 1.15 opens the settings in a window of their own: read and photograph that window
    await inWin(D, `app.setting.open(); app.setting.openTabById("hromada-sync");`);
    const S = await connect(9301, { page: (p) => p.title.startsWith("Settings") });
    const seen = await S.run(`async () => { const t0 = Date.now(); while (Date.now() - t0 < 30000) { if (document.body.innerText.includes("Laptop")) return true; await new Promise(r => setTimeout(r, 300)); } return document.body.innerText.slice(0, 800); }`);
    if (seen !== true) throw new Error(`the settings do not list the Laptop: ${seen}`);
    await sleep(500);
    await shot(S, "11-settings.png");
    S.close();
    await inWin(D, `app.setting.close();`);
    return "the Desktop's settings list the Laptop";
  });
} finally {
  const passed = results.filter((r) => r.ok).length;
  console.log("");
  console.log(`${passed}/${results.length} passed`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.s.toFixed(0)} s)${r.detail ? ` :: ${r.detail}` : ""}`);
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
  D.close();
  L.close();
  if (!keep) cleanup();
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}
