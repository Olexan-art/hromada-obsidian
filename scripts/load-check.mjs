// Loads the built main.js the way Obsidian does - its text run as a CommonJS function with `module`, `exports` and a
// `require` that gives the host's `obsidian` module - and runs the self-check from the bundle itself: hromada and
// @hromada/sync as bundled, not as installed. Run after `npm run build`. Exit code 1 when anything fails.
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const file = resolve("main.js");
if (!existsSync(file)) {
  console.error("load-check: main.js is missing (npm run build first)");
  process.exit(1);
}

// a stand-in for the host's `obsidian` module: just enough for the plugin class to be defined and loaded
class Plugin {
  addStatusBarItem() {
    return { setText() {} };
  }
  addCommand() {}
}
class Notice {}
const nodeRequire = createRequire(file);
const hostRequire = (id) => (id === "obsidian" ? { Plugin, Notice } : nodeRequire(id));

const module = { exports: {} };
new Function("module", "exports", "require", "__filename", "__dirname", readFileSync(file, "utf8"))(module, module.exports, hostRequire, file, resolve("."));
const mod = module.exports;
const Cls = mod.default;
if (typeof Cls !== "function") {
  console.error("load-check: main.js has no default export (the plugin class)");
  process.exit(1);
}
await new Cls().onload();
const r = await mod.selfCheck();
console.log(JSON.stringify(r, null, 2));
if (!r.ok) {
  console.error("load-check: the self-check from the bundle failed");
  process.exit(1);
}
console.log("load-check: the bundle loads like Obsidian loads it and runs a mesh and a sync pass");
