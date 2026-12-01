// 0.3.0: live editing in a folder shared with other people - what the receiving side takes from whom.
// Real meshes and synced folders in one process; the editors are stand-ins (a note's text per computer).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import { RIGHTS, accept, onOffer, syncFolder, type Offer, type SyncLink } from "@hromada/sync";
import { LiveHub, plainPath, textHash, type LiveSession } from "../src/core/live.js";

const tmp = () => fsp.mkdtemp(join(tmpdir(), "hobs-live-"));
const until = async (what: string, ok: () => boolean, ms = 20_000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const fast = { node: { timings: { pingMs: 500, silentMs: 5000 } } };
const NOTE = "Notes/plan.md";

interface Side { name: string; mesh: Mesh; link: SyncLink; hub: LiveHub; texts: Map<string, string>; sessions: Map<string, LiveSession> }

/** An owner and members (editor: reads and writes, reader: reads), a folder shared by the owner, a hub on each. */
async function world(roles: Record<string, "editor" | "reader">) {
  const root = await tmp();
  const names = ["owner", ...Object.keys(roles)];
  const meshes: Mesh[] = [await createMesh({ dir: join(root, "m-owner"), name: "owner", ...fast })];
  for (const n of names.slice(1)) meshes.push(await joinMesh(meshes[0]!.createInvite(), { dir: join(root, "m-" + n), name: n, ...fast }));
  for (const n of names.slice(1)) await until(`${n} meets the owner`, () => !!meshes[0]!.member(n));
  const offers = new Map<string, Offer>();
  meshes.slice(1).forEach((m, i) => onOffer(m, (o) => offers.set(names[i + 1]!, o)));
  const with_ = Object.fromEntries(Object.entries(roles).map(([n, r]) => [n, r === "editor" ? "both" : "receive"])) as Record<string, "both" | "receive">;
  const links: SyncLink[] = [await syncFolder(meshes[0]!, { path: await tmp(), with: with_, pollMs: 100 })];
  await until("the offers", () => offers.size === names.length - 1);
  for (const n of names.slice(1)) links.push(await accept(meshes[names.indexOf(n)]!, offers.get(n)!, { path: await tmp(), pollMs: 100 }));
  // everyone knows everyone's replica and rights
  await until("rights known everywhere", () => {
    for (const l of links) void l.syncNow();
    return links.every((l, i) => names.every((n, j) => i === j || l.canRead(meshes[j]!.dev)));
  });
  const sides: Side[] = names.map((name, i) => {
    const texts = new Map<string, string>(), sessions = new Map<string, LiveSession>();
    const hub = new LiveHub(meshes[i]!, links[i]!, {
      user: { name, color: "#000000" },
      text: (p) => texts.get(p),
      started: (s) => sessions.set(s.path, s),
      ended: (p) => sessions.delete(p),
    });
    return { name, mesh: meshes[i]!, link: links[i]!, hub, texts, sessions };
  });
  const done = async () => {
    for (const s of sides) s.hub.close();
    for (const l of links) await l.close().catch(() => {});
    for (const m of meshes) await m.stop();
  };
  return { sides, done, by: (n: string) => sides.find((s) => s.name === n)! };
}

const open = (s: Side, path: string, text: string) => { s.texts.set(path, text); s.hub.setOpen([...s.texts.keys()]); };

test("a reader joins a session read-only; an edit it forges is refused and it leaves the session", async (t) => {
  const w = await world({ reader: "reader" });
  t.after(w.done);
  const o = w.by("owner"), r = w.by("reader");
  open(o, NOTE, "hello");
  open(r, NOTE, "hello");
  await until("both in the session", () => o.sessions.has(NOTE) && r.sessions.has(NOTE));
  assert.equal(o.sessions.get(NOTE)!.readOnly, false);
  assert.equal(r.sessions.get(NOTE)!.readOnly, true, "the reader's editor is read-only");
  // typed on the reader all the same: nothing goes out
  r.sessions.get(NOTE)!.text.insert(0, "X");
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(o.sessions.get(NOTE)!.text.toString(), "hello");
  // forged by hand: an edit sent straight over the mesh
  const s = o.sessions.get(NOTE)!;
  const Y = await import("yjs");
  const fake = new Y.Doc();
  Y.applyUpdate(fake, Y.encodeStateAsUpdate(s.doc));
  fake.getText("note").insert(0, "FORGED ");
  const up = Buffer.from(Y.encodeStateAsUpdate(fake, Y.encodeStateVector(s.doc))).toString("base64");
  await r.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "up", p: NOTE, o: s.origin, d: up });
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(o.sessions.get(NOTE)?.text.toString() ?? "hello", "hello", "the forged edit is not taken");
  assert.ok(!o.sessions.get(NOTE)?.peers.has(r.mesh.dev), "and the reader is out of the session");
});

test("an editor whose role is lowered mid-session: its next edit is refused at once", async (t) => {
  const w = await world({ editor: "editor" });
  t.after(w.done);
  const o = w.by("owner"), e = w.by("editor");
  open(o, NOTE, "base");
  open(e, NOTE, "base");
  await until("in the session", () => o.sessions.has(NOTE) && e.sessions.has(NOTE));
  e.sessions.get(NOTE)!.text.insert(4, " one");
  await until("the edit arrives", () => o.sessions.get(NOTE)?.text.toString() === "base one");
  // the owner makes the editor a reader
  const principal = o.link.replicaOf(e.mesh.dev)!;
  await o.link.folder.grant(principal, RIGHTS.read);
  assert.equal(o.link.canWrite(e.mesh.dev), false);
  e.sessions.get(NOTE)?.text.insert(0, "two ");
  await new Promise((res) => setTimeout(res, 800));
  assert.ok(!(o.sessions.get(NOTE)?.text.toString() ?? "").includes("two"), "refused");
});

test("one silent reader does not hold two writers' session back; paths outside the folder are not taken", async (t) => {
  const w = await world({ editor: "editor", reader: "reader" });
  t.after(w.done);
  const o = w.by("owner"), e = w.by("editor"), r = w.by("reader");
  r.hub.close(); // the reader never tells what it has open
  open(o, NOTE, "same");
  open(e, NOTE, "same");
  await until("the two writers' session starts", () => o.sessions.has(NOTE) && e.sessions.has(NOTE));
  for (const bad of ["../outside.md", "/abs.md", "a/../../b.md", ".hromada/x", "C:/x.md", "a//b.md"]) assert.equal(plainPath(bad), false, bad);
  assert.equal(plainPath("Notes/plan.md"), true);
  // a message about a path outside: no answer, nothing started
  await e.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "open", notes: [{ p: NOTE, h: textHash("same") }, { p: "../../etc/passwd", h: "x" }] });
  await new Promise((res) => setTimeout(res, 300));
  assert.deepEqual([...o.sessions.keys()], [NOTE]);
});

test("sizes are checked before decoding, and a flood of edits drops the computer from the session", async (t) => {
  const w = await world({ editor: "editor" });
  t.after(w.done);
  const o = w.by("owner"), e = w.by("editor");
  open(o, NOTE, "x");
  open(e, NOTE, "x");
  await until("in the session", () => o.sessions.has(NOTE) && e.sessions.has(NOTE));
  const s = o.sessions.get(NOTE)!;
  // a cursor of 5 KB: dropped (not decoded)
  await e.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "aw", p: NOTE, o: s.origin, d: "A".repeat(8000) });
  assert.ok(s.peers.has(e.mesh.dev), "a too large cursor is only dropped");
  // 100 edits in a moment: over 60 a second
  const Y = await import("yjs");
  const fake = new Y.Doc();
  Y.applyUpdate(fake, Y.encodeStateAsUpdate(s.doc));
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < 100; i++) {
    const before = Y.encodeStateVector(fake);
    fake.getText("note").insert(0, "f");
    calls.push(e.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "up", p: NOTE, o: s.origin, d: Buffer.from(Y.encodeStateAsUpdate(fake, before)).toString("base64") }).catch(() => undefined));
  }
  await Promise.all(calls);
  await until("dropped from the session", () => !o.sessions.get(NOTE)?.peers.has(e.mesh.dev));
});

test("audit: a computer dropped from a session stays out; a state flood is cut; a writer made a reader goes read-only", async (t) => {
  const w = await world({ editor: "editor", reader: "reader" });
  t.after(w.done);
  const o = w.by("owner"), e = w.by("editor"), r = w.by("reader");
  open(o, NOTE, "z");
  open(r, NOTE, "z");
  open(e, NOTE, "z");
  await until("all three in", () => o.sessions.get(NOTE)?.peers.size === 2 && r.sessions.has(NOTE) && e.sessions.has(NOTE));
  const s = o.sessions.get(NOTE)!;
  // the reader forges an edit: out; then its cursor does not bring it back
  await r.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "up", p: NOTE, o: s.origin, d: "AAAA" });
  await until("the reader is out", () => !o.sessions.get(NOTE)?.peers.has(r.mesh.dev));
  await r.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "aw", p: NOTE, o: s.origin, d: "AAAA" });
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!o.sessions.get(NOTE)?.peers.has(r.mesh.dev), "a cursor does not bring it back");
  assert.ok(o.sessions.get(NOTE)!.kicked.has(r.mesh.dev));
  // a state for another note this computer does not have open: not decoded, answered with an end
  const big = "A".repeat(1000);
  const answers = await Promise.all(Array.from({ length: 20 }, () => e.mesh.call(o.mesh.dev, "pvm-hsync-live", { k: "state", p: "Other.md", o: "zzz", d: big }).catch(() => undefined)));
  assert.equal(answers.length, 20);
  assert.ok(!o.sessions.has("Other.md"));
  // the editor is made a reader: its own session starts again read-only
  const principal = o.link.replicaOf(e.mesh.dev)!;
  await o.link.folder.grant(principal, 1);
  await until("the editor learns it", async () => { await o.link.syncNow(); await e.link.syncNow(); return !e.link.folder.replica.canWrite(); });
  e.hub.setOpen([...e.texts.keys()]); // what happens on its next look (or within 10 s)
  await until("its session is read-only now", () => e.sessions.get(NOTE)?.readOnly === true, 15_000);
});
