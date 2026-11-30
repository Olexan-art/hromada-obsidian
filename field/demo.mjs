// A demo for the site: three or four real Obsidian windows, each in its own container, pair over the LAN, open one
// note and type into it at the same time - every window shows the others' cursors and names, and the text ends the
// same everywhere. Frames from all windows go into one GIF (a 2x2 grid) and a still.
//   node field/demo.mjs --n=4          (3 or 4 computers; field/out/live-<n>.gif and live-<n>.png)
// Needs Docker, the image from field/Dockerfile, ffmpeg, and main.js built (npm run build).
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
const N = Number(process.argv.find((a) => a.startsWith("--n="))?.slice(4) ?? 4);
const NAMES = ["Desktop", "Laptop", "Studio", "Travel"].slice(0, N);
const LINES = {
  Desktop: "Desktop: the release goes out on Friday, after the last review.",
  Laptop: "Laptop: I am writing the notes for the settings page right now.",
  Studio: "Studio: the new icons are done, exported at two sizes.",
  Travel: "Travel: tested on the train, sync came back by itself.",
};
const NOTE = "Projects/Release notes.md";

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (...args) => {
  try {
    return docker(...args);
  } catch {
    return "";
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
const box = (i) => `hf-demo-${NAMES[i].toLowerCase()}`;

function cleanup() {
  for (const n of ["Desktop", "Laptop", "Studio", "Travel"]) quiet("rm", "-f", `hf-demo-${n.toLowerCase()}`);
  quiet("network", "rm", "hf-demo");
}

function seed(name, notes) {
  const dir = join(work, `demo-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".obsidian", "plugins", "hromada-sync"), { recursive: true });
  if (notes) cpSync(join(here, "seed"), dir, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) cpSync(join(repo, f), join(dir, ".obsidian", "plugins", "hromada-sync", f));
  writeFileSync(join(dir, ".obsidian", "community-plugins.json"), '["hromada-sync"]');
  // a larger text, so the grid of four windows stays readable
  writeFileSync(join(dir, ".obsidian", "appearance.json"), JSON.stringify({ baseFontSize: 19 }));
  return dir;
}

const H = `
  window.activeWindow = window; window.activeDocument = document;
  const p = () => app.plugins.plugins["hromada-sync"];
  const wait = async (what, ok, ms = 60000) => { const t0 = Date.now(); for (;;) { const v = await ok(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out: " + what); await new Promise(r => setTimeout(r, 200)); } };
  const top = () => [...document.querySelectorAll(".modal")].pop();
  const btn = (text) => [...(top()?.querySelectorAll("button") ?? [])].find(b => b.textContent.trim() === text);
  const click = async (text, ms = 20000) => (await wait("button " + text, () => btn(text), ms)).click();
  const read = (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? app.vault.read(f) : undefined; };
  const closeModals = async () => { for (let i = 0; i < 20 && document.querySelector(".modal"); i++) { [...document.querySelectorAll(".modal-close-button")].pop()?.click(); await new Promise((r) => setTimeout(r, 150)); } };
  const view = (path) => app.workspace.getLeavesOfType("markdown").map((l) => l.view).find((x) => x.file?.path === path && x.editor);
`;
const inWin = (c, body, arg) => c.run(`async (arg) => { ${H} ${body} }`, arg);

cleanup();
mkdirSync(out, { recursive: true });
docker("network", "create", "hf-demo");
for (let i = 0; i < N; i++) docker("run", "-d", "--name", box(i), "--hostname", NAMES[i].toLowerCase(), "--network", "hf-demo", "-p", `127.0.0.1:${9401 + i}:9223`, "-v", `${seed(NAMES[i], i === 0)}:/seed:ro`, IMAGE);
log(`${N} windows starting`);
const W = [];
try {
  for (let i = 0; i < N; i++) W.push(await connect(9401 + i, { timeoutMs: 120_000 }));
  for (let i = 0; i < N; i++)
    await inWin(
      W[i],
      `await click("Trust author and enable plugins", 60000);
       await wait("the plugin", () => p()?.status, 30000);
       await wait("the welcome", () => btn("Start syncing"), 20000);
       const input = top().querySelector("input[type=text]"); input.value = arg; input.dispatchEvent(new Event("input", { bubbles: true }));
       await wait("the name", () => p().saved.deviceName === arg, 5000);
       app.workspace.leftSplit?.collapse();`,
      NAMES[i],
    );
  // the Desktop starts; each of the others connects with a code of its own
  let code = await inWin(W[0], `await click("Start syncing", 5000); return await wait("the code", () => document.querySelector(".modal textarea[readonly]")?.value, 60000);`);
  for (let i = 1; i < N; i++) {
    if (i > 1) code = await inWin(W[0], `await closeModals(); await new Promise((r) => setTimeout(r, 500)); p().invite(); return await wait("a new code", () => [...document.querySelectorAll(".modal textarea[readonly]")].map((t) => t.value).find((v) => v && v !== arg), 30000);`, code);
    await inWin(
      W[i],
      `const t = top().querySelector("textarea"); t.value = arg; t.dispatchEvent(new Event("input", { bubbles: true }));
       await click("Connect with the code", 5000);
       await click("Accept and sync", 150000);
       await wait("the notes", async () => (await read(${JSON.stringify(NOTE)}))?.includes("Faster start"), 90000);`,
      code,
    );
    await inWin(W[0], `await wait("the Desktop sees it", () => p().sync.link.peers().length >= arg, 90000);`, i);
    log(`${NAMES[i]} connected`);
  }
  await inWin(W[0], `await closeModals();`);
  // everyone online with everyone
  for (let i = 0; i < N; i++) await inWin(W[i], `await wait("all online", () => p().sync.link.peers().length >= arg, 90000);`, N - 1);
  // all open the note, in the editor
  for (let i = 0; i < N; i++)
    await inWin(W[i], `await closeModals(); document.querySelectorAll(".notice").forEach((n) => n.remove()); const leaf = app.workspace.getLeaf(true); await leaf.openFile(app.vault.getAbstractFileByPath(arg), { state: { mode: "source" } }); app.workspace.setActiveLeaf(leaf, { focus: true });`, NOTE);
  for (let i = 0; i < N; i++) await inWin(W[i], `await wait("everyone in the session", () => p().live?.hub.session(arg[0])?.peers.size >= arg[1], 60000);`, [NOTE, N - 1]);
  log(`a live session of ${N}`);
  await sleep(1500);
  // nothing over the notes in the pictures: dialogs closed (Escape, as a person would), notices gone
  for (const w of W)
    await inWin(w, `for (let i = 0; i < 10 && document.querySelector(".modal-container"); i++) { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })); await new Promise((r) => setTimeout(r, 200)); } document.querySelectorAll(".modal-container").forEach((m) => m.remove()); document.querySelectorAll(".notice").forEach((n) => n.remove()); app.workspace.getLeavesOfType("markdown")[0] && app.workspace.setActiveLeaf(app.workspace.getLeavesOfType("markdown")[0], { focus: true });`);

  // each one types its own line, all at the same time, keystroke by keystroke
  const frames = join(work, `frames-${N}`);
  rmSync(frames, { recursive: true, force: true });
  for (let i = 0; i < N; i++) mkdirSync(join(frames, String(i)), { recursive: true });
  const typing = NAMES.map((name, i) =>
    inWin(
      W[i],
      `const v = view(arg.note);
       // a line of one's own, at the end, then type into it
       const last = v.editor.lastLine();
       v.editor.replaceRange("\\n" + arg.prefix, { line: last, ch: v.editor.getLine(last).length });
       await new Promise((r) => setTimeout(r, 900 + arg.i * 350));
       for (const ch of arg.rest) {
         let ln = -1;
         for (let k = 0; k <= v.editor.lastLine(); k++) if (v.editor.getLine(k).startsWith(arg.prefix)) { ln = k; break; }
         if (ln < 0) break;
         const at = { line: ln, ch: v.editor.getLine(ln).length };
         v.editor.replaceRange(ch, at);
         v.editor.setCursor({ line: ln, ch: at.ch + 1 });
         await new Promise((r) => setTimeout(r, 55 + Math.random() * 110));
       }`,
      { note: NOTE, prefix: `${name}: `, rest: LINES[name].slice(name.length + 2), i },
    ),
  );
  let f = 0;
  let done = false;
  const all = Promise.all(typing).then(() => (done = true));
  const t0 = Date.now();
  while (!done || Date.now() - t0 < 3000) {
    const shots = await Promise.all(W.map((w) => w.shot()));
    shots.forEach((b, i) => writeFileSync(join(frames, String(i), `f${String(f).padStart(4, "0")}.png`), b));
    f++;
    if (done) await sleep(150);
    if (Date.now() - t0 > 60_000) break;
  }
  await all;
  await sleep(2500);
  for (let k = 0; k < 6; k++) {
    const shots = await Promise.all(W.map((w) => w.shot()));
    shots.forEach((b, i) => writeFileSync(join(frames, String(i), `f${String(f).padStart(4, "0")}.png`), b));
    f++;
  }
  const texts = await Promise.all(W.map((w) => inWin(w, `return view(arg).editor.getValue();`, NOTE)));
  const same = texts.every((t) => t === texts[0]);
  const allLines = NAMES.every((n) => texts[0].includes(LINES[n]));
  log(`${f} frames; the same text in all ${N}: ${same}; every line whole: ${allLines}`);
  // one GIF: the windows in a 2x2 grid (a fourth tile left dark with three), and the last frame as a still
  const fps = Math.max(3, Math.round(f / ((Date.now() - t0) / 1000)));
  const inputs = [];
  for (let i = 0; i < N; i++) inputs.push("-framerate", String(fps), "-i", join(frames, String(i), "f%04d.png"));
  const tile = (i) => `[${i}:v]crop=1024:640:0:0,scale=640:-1[t${i}]`;
  const parts = NAMES.map((_, i) => tile(i));
  let layout;
  if (N === 4) layout = `${parts.join(";")};[t0][t1][t2][t3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0:fill=0x111111`;
  else layout = `${parts.join(";")};color=c=0x111111:s=640x400:d=600[blank];[t0][t1][t2][blank]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0:shortest=1`;
  const gif = join(out, `live-${N}.gif`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...inputs, "-filter_complex", `${layout},split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`, gif]);
  // the still: the last frame of every window
  const last = [];
  for (let i = 0; i < N; i++) last.push("-i", join(frames, String(i), `f${String(f - 1).padStart(4, "0")}.png`));
  const still = N === 4 ? layout : layout.replace(":d=600", ":d=1");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...last, "-filter_complex", still, "-frames:v", "1", join(out, `live-${N}.png`)]);
  log(`${gif} (${fps} fps)`);
  if (!same || !allLines) process.exitCode = 1;
} finally {
  for (const w of W) w.close();
  if (!process.argv.includes("--keep")) cleanup();
}
