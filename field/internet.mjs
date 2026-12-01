// Two homes and the internet between them, with no server anywhere: the Desktop at home A behind a router with UPnP,
// the Laptop at home B behind a router without it. Their only way to each other is the "internet" network between the
// routers. The Desktop's router forwards a port to it on its asking; the Laptop joins with a code from elsewhere,
// notes go both ways directly, and after a restart the Laptop finds the Desktop again by itself.
//   node field/internet.mjs              (the run above)
//   node field/internet.mjs --no-upnp    (neither router forwards: the plugin says so, and why)
// Needs Docker, the images from field/Dockerfile and field/router/Dockerfile, and main.js built.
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
const ROUTER = "hromada-field-router";
const upnp = !process.argv.includes("--no-upnp");
const keep = process.argv.includes("--keep");
const NL = "\\n";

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
const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  log(`▶ ${name}`);
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    log(`✔ ${name}${detail ? ` — ${detail}` : ""} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    log(`✘ ${name} — ${e.message}`);
  }
}

const NETS = { inet: ["hf-inet", "11.22.33.0/24"], a: ["hf-home-a", "192.168.10.0/24"], b: ["hf-home-b", "192.168.20.0/24"], c: ["hf-cafe-c", "192.168.30.0/24"], ca: ["hf-ctl-ia", ""], cb: ["hf-ctl-ib", ""] };
/**
 * Docker Desktop filters bridged traffic through the host's iptables (bridge-nf-call-iptables), and its connection
 * tracking drops a packet a router container has rewritten (DNAT) on its way into the home network - no real network
 * has that layer. Off for the run (Docker turns it on again whenever it makes a network), back on afterwards.
 */
const bridgeFilter = (on) => quiet("run", "--rm", "--net=host", "--privileged", "debian:bookworm-slim", "sh", "-c", `echo ${on ? 1 : 0} > /proc/sys/net/bridge/bridge-nf-call-iptables`);

function cleanup() {
  for (const c of ["hf-router-a", "hf-router-b", "hf-router-c", "hf-i-desktop", "hf-i-laptop"]) quiet("rm", "-f", c);
  for (const [n] of Object.values(NETS)) quiet("network", "rm", n);
}
function seed(name, notes) {
  const dir = join(work, `inet-${name}`);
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
  docker("network", "create", "--subnet", NETS.inet[1], NETS.inet[0]);
  // home networks: ordinary ones (an --internal network drops whatever is routed out of it); the way out is the router
  docker("network", "create", "--subnet", NETS.a[1], NETS.a[0]);
  docker("network", "create", "--subnet", NETS.b[1], NETS.b[0]);
  // a café the Laptop moves to later: another router, no UPnP
  docker("network", "create", "--subnet", NETS.c[1], NETS.c[0]);
  docker("network", "create", NETS.ca[0]);
  docker("network", "create", NETS.cb[0]);
  // the routers: a home side and an internet side; A forwards on request (UPnP / NAT-PMP), B never (unless both off)
  for (const [name, home, net, ip, inetIp, on] of [
    ["hf-router-a", NETS.a[0], "192.168.10", "192.168.10.2", "11.22.33.10", upnp ? "1" : "0"],
    ["hf-router-b", NETS.b[0], "192.168.20", "192.168.20.2", "11.22.33.20", "0"],
    ["hf-router-c", NETS.c[0], "192.168.30", "192.168.30.2", "11.22.33.30", "0"],
  ]) {
    docker("create", "--name", name, "--cap-add", "NET_ADMIN", "--sysctl", "net.ipv4.ip_forward=1", "--network", home, "--ip", ip, "-e", `HOME_NET=${net}`, "-e", "INET_NET=11.22.33", "-e", `UPNP=${on}`, ROUTER);
    docker("network", "connect", "--ip", inetIp, NETS.inet[0], name);
    docker("start", name);
  }
  // the computers: on their home network only (plus a control network that carries nothing but the DevTools port)
  for (const [name, ctl, port, home, ip, gw, notes] of [
    ["hf-i-desktop", NETS.ca[0], 9501, NETS.a[0], "192.168.10.5", "192.168.10.2", true],
    ["hf-i-laptop", NETS.cb[0], 9502, NETS.b[0], "192.168.20.5", "192.168.20.2", false],
  ]) {
    docker("create", "--name", name, "--hostname", name.slice(5), "--cap-add", "NET_ADMIN", "--network", ctl, "-p", `127.0.0.1:${port}:9223`, "-v", `${seed(name, notes)}:/seed:ro`, IMAGE);
    docker("network", "connect", "--ip", ip, home, name);
    docker("start", name);
    // the way out is the home router, as at home
    docker("exec", "-u", "root", name, "ip", "route", "replace", "default", "via", gw);
  }
}

const H = `
  window.activeWindow = window; window.activeDocument = document;
  const p = () => app.plugins.plugins["hromada-sync"];
  const wait = async (what, ok, ms = 60000) => { const t0 = Date.now(); for (;;) { const v = await ok(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out: " + what); await new Promise(r => setTimeout(r, 300)); } };
  const top = () => [...document.querySelectorAll(".modal")].pop();
  const btn = (text) => [...(top()?.querySelectorAll("button") ?? [])].find(b => b.textContent.trim() === text);
  const click = async (text, ms = 20000) => (await wait("button " + text, () => btn(text), ms)).click();
  const read = (path) => { const f = app.vault.getAbstractFileByPath(path); return f ? app.vault.read(f) : undefined; };
`;
const inWin = (c, body, arg) => c.run(`async (arg) => { ${H} ${body} }`, arg);

stage();
bridgeFilter(false);
log(`two homes up (router A ${upnp ? "with" : "without"} UPnP, router B without)`);
const D = await connect(9501, { timeoutMs: 120_000 });
const L = await connect(9502, { timeoutMs: 120_000 });
try {
  for (const [c, name] of [
    [D, "Desktop"],
    [L, "Laptop"],
  ])
    await inWin(
      c,
      `await click("Trust author and enable plugins", 60000);
       await wait("the plugin", () => p()?.status, 30000);
       await wait("the welcome", () => btn("Start syncing"), 20000);
       const input = top().querySelector("input[type=text]"); input.value = arg; input.dispatchEvent(new Event("input", { bubbles: true }));
       await wait("the name", () => p().saved.deviceName === arg, 5000);`,
      name,
    );

  // no common network: the Laptop cannot reach the Desktop's home address
  const apart = quiet("exec", "hf-i-laptop", "sh", "-c", "node -e \"require('net').connect(41000,'192.168.10.5').on('error',e=>{console.log(e.code);process.exit()}).on('connect',()=>{console.log('open');process.exit()});setTimeout(()=>{console.log('timeout');process.exit()},3000)\"");

  let code;
  await check("the Desktop at home A starts, and tells whether it is reachable from the internet", async () => {
    code = await inWin(D, `await click("Start syncing", 5000); return await wait("the code", () => document.querySelector(".modal textarea[readonly]")?.value, 60000);`);
    const reach = await inWin(D, `return await wait("the router's answer", () => { const r = p().sync?.mesh.reachable(); return r && r.why !== "not tried yet" ? r : undefined; }, 30000);`);
    await inWin(D, `[...document.querySelectorAll(".modal-close-button")].forEach((b) => b.click()); app.setting.open(); app.setting.openTabById("hromada-sync");`);
    await sleep(1500);
    const S = await connect(9501, { page: (pg) => pg.title.startsWith("Settings") });
    await S.run(`async () => { const el = [...document.querySelectorAll(".hromada-reach")].pop(); el?.scrollIntoView({ block: "center" }); }`);
    await sleep(500);
    writeFileSync(join(out, upnp ? "20-reachable.png" : "21-not-reachable.png"), await S.shot());
    const said = await S.run(`async () => [...document.querySelectorAll(".hromada-reach")].pop()?.textContent ?? ""`);
    S.close();
    await inWin(D, `app.setting.close();`);
    if (upnp && reach.external !== `11.22.33.10:${reach.external?.split(":")[1]}`) throw new Error(`expected the router's public address, got ${JSON.stringify(reach)}`);
    if (!upnp && (reach.external || !reach.why)) throw new Error(`with no UPnP it should say why: ${JSON.stringify(reach)}`);
    return `${reach.via}, ${reach.external ?? `not reachable: ${reach.why}`}; the settings say: ${said.slice(0, 90)}`;
  });

  if (upnp) {
    await check("the Laptop at home B joins with the code, through the internet only", async () => {
      await inWin(
        L,
        `const t = top().querySelector("textarea"); t.value = arg; t.dispatchEvent(new Event("input", { bubbles: true }));
         await click("Connect with the code", 5000);
         await click("Accept and sync", 120000);
         await wait("the notes", async () => (await read("Trips/Alps 2026.md"))?.includes("Innsbruck"), 120000);`,
        code,
      );
      return `no common network (the Desktop's home address from the Laptop: ${apart}); notes arrived`;
    });

    await check("edits go both ways directly, no relay set", async () => {
      const relay = await inWin(L, `return p().saved.relay ?? null;`);
      if (relay) throw new Error("a relay is set");
      const t0 = Date.now();
      await inWin(L, `await app.vault.create("From the train.md", "written at home B${NL}");`);
      await inWin(D, `await wait("the Laptop's note", async () => (await read("From the train.md"))?.includes("home B"), 60000);`);
      const there = (Date.now() - t0) / 1000;
      const t1 = Date.now();
      await inWin(D, `await app.vault.modify(app.vault.getAbstractFileByPath("From the train.md"), "and an answer from home A${NL}");`);
      await inWin(L, `await wait("the Desktop's answer", async () => (await read("From the train.md"))?.includes("home A"), 60000);`);
      return `Laptop→Desktop ${there.toFixed(1)} s, Desktop→Laptop ${((Date.now() - t1) / 1000).toFixed(1)} s`;
    });

    await check("the Laptop moves to a café (another network, another router): back in seconds", async () => {
      // the Laptop leaves home B and joins the café's network, as a laptop does when its lid opens elsewhere
      docker("network", "disconnect", NETS.b[0], "hf-i-laptop");
      docker("network", "connect", "--ip", "192.168.30.5", NETS.c[0], "hf-i-laptop");
      docker("exec", "-u", "root", "hf-i-laptop", "ip", "route", "replace", "default", "via", "192.168.30.2");
      // Docker may turn its bridge filter on again when it connects a container: off again (see bridgeFilter)
      bridgeFilter(false);
      const t0 = Date.now();
      await inWin(L, `await app.vault.create("From the cafe.md", "written in the café${NL}");`);
      await inWin(D, `await wait("the note from the café", async () => (await read("From the cafe.md"))?.includes("café"), 90000);`);
      const s = (Date.now() - t0) / 1000;
      if (s > 15) throw new Error(`back only after ${s.toFixed(1)} s (want under 15 s)`);
      return `a note written right after the move reached the Desktop in ${s.toFixed(1)} s`;
    });

    await check("after a restart the Laptop finds the Desktop again by itself", async () => {
      await inWin(L, `await app.plugins.disablePlugin("hromada-sync"); await app.plugins.enablePlugin("hromada-sync"); await wait("open again", () => p()?.sync, 30000);`);
      const t0 = Date.now();
      await inWin(L, `await wait("the Desktop online again", () => p().sync.link.peers().length > 0, 90000);`);
      await inWin(L, `await app.vault.create("After restart.md", "still in touch${NL}");`);
      await inWin(D, `await wait("the note after the restart", async () => (await read("After restart.md"))?.includes("still"), 60000);`);
      return `reconnected in ${((Date.now() - t0) / 1000).toFixed(1)} s and synced`;
    });
  }
} finally {
  console.log("");
  const passed = results.filter((r) => r.ok).length;
  console.log(`${passed}/${results.length} passed`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? ` :: ${r.detail}` : ""}`);
  D.close();
  L.close();
  if (!keep) cleanup();
  bridgeFilter(true);
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}
