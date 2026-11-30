// Builds the plugin into one self-contained main.js, the way Obsidian loads it: CommonJS, Node built-ins and the
// `obsidian`/`electron` modules from the host, everything else (hromada, @hromada/sync, @hromada/recpack and their
// own code) inside. No code is fetched at run time.
import { builtinModules } from "node:module";
import { build } from "esbuild";

export const TIMERS = 'const { setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate } = require("node:timers");';

const result = await build({
  entryPoints: ["src/plugin/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  minify: process.argv.includes("--minify"),
  sourcemap: process.argv.includes("--minify") ? false : "inline",
  legalComments: "eof",
  // Obsidian runs plugins in a browser window: there the global timers are the browser's (a number, no .unref()),
  // while the libraries are written for Node and call .unref() on them. Node's own timers, for the bundle only.
  banner: { js: `"use strict";${TIMERS}` },
  logLevel: "warning",
  metafile: true,
});

const out = Object.values(result.metafile.outputs)[0];
const bytes = out?.bytes ?? 0;
const from = (prefix) => Object.entries(result.metafile.inputs).filter(([p]) => p.includes(prefix)).reduce((n, [, i]) => n + i.bytes, 0);
console.log(`main.js ${(bytes / 1024).toFixed(0)} KiB (inputs: hromada ${(from("node_modules/hromada/") / 1024).toFixed(0)} KiB, @hromada/sync ${(from("node_modules/@hromada/sync/") / 1024).toFixed(0)} KiB, @hromada/recpack ${(from("node_modules/@hromada/recpack/") / 1024).toFixed(0)} KiB)`);
if (result.warnings.length) console.log(`${result.warnings.length} warning(s) above`);
