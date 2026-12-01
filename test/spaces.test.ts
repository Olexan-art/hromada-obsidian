// 0.3.0: shared spaces - an owner, an editor and a reader, each with a vault of its own, in one process.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useConfigDir } from "../src/core/vault.js";
import {
  DEFAULT_MAX_FILE, MAX_SPACES, checkSpacePath, createSpace, decodeSpaceCode, inviteToSpace, joinSpace, leaveSpace, openSpaces, readSpaces,
  removeMember, setRole, setUntil, spacesFile, type Space,
} from "../src/core/spaces.js";

useConfigDir(".obsidian");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hobs-spaces-"));
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const read = (f: string) => fsp.readFile(f, "utf8").catch(() => undefined);
const base = { internet: false, every: 500 };

/** A vault with the personal sync's state folder (as 0.2 leaves it). */
async function vault(): Promise<string> {
  const v = await tmp();
  await fsp.mkdir(join(v, ".obsidian", "plugins", "hromada-sync", "data", "state"), { recursive: true });
  return v;
}

async function team(t: { after: (f: () => unknown) => void }, approve = true) {
  const [vo, ve, vr] = [await vault(), await vault(), await vault()];
  const spaces: Space[] = [];
  t.after(async () => { for (const s of spaces) await s.close().catch(() => {}); });
  const asked: string[] = [];
  const owner = await createSpace(vo, ".obsidian", "Shared/Team", "Team", { ...base, name: "owner", approve: async (r) => { asked.push(`${r.name}:${r.role}`); return approve; } });
  spaces.push(owner);
  return { vo, ve, vr, owner, spaces, asked };
}

const sync = (...s: Space[]) => Promise.all(s.map((x) => x.link.syncNow().catch(() => undefined)));

test("an owner shares a folder with an editor and a reader; each is asked about; files go as their roles allow", async (t) => {
  const w = await team(t);
  let waited = 0;
  const editor = await joinSpace(w.ve, ".obsidian", inviteToSpace(w.owner, "editor"), "Team", { ...base, name: "editor", waiting: () => waited++ });
  w.spaces.push(editor);
  const reader = await joinSpace(w.vr, ".obsidian", inviteToSpace(w.owner, "reader"), "From team", { ...base, name: "reader" });
  w.spaces.push(reader);
  assert.deepEqual(w.asked.sort(), ["editor:editor", "reader:reader"], "the owner was asked about each, with the invitation's role");
  assert.equal(editor.record.role, "editor");
  assert.equal(reader.record.role, "reader");
  assert.equal(reader.link.folder.limits.maxFileBytes, DEFAULT_MAX_FILE, "the owner's limits came with the invitation");
  await fsp.writeFile(join(w.vo, "Shared", "Team", "plan.md"), "from the owner");
  await until("the owner's note at both", async () => {
    await sync(w.owner, editor, reader);
    return (await read(join(w.ve, "Team", "plan.md"))) === "from the owner" && (await read(join(w.vr, "From team", "plan.md"))) === "from the owner";
  });
  await fsp.writeFile(join(w.ve, "Team", "idea.md"), "from the editor");
  await until("the editor's note at the owner", async () => {
    await sync(editor, w.owner);
    return (await read(join(w.vo, "Shared", "Team", "idea.md"))) === "from the editor";
  });
  await fsp.writeFile(join(w.vr, "From team", "mine.md"), "from the reader");
  const r = await reader.link.syncNow();
  assert.ok(r.skipped.some((x) => x.path === "mine.md"), "a reader's own change stays on its disk");
  await new Promise((res) => setTimeout(res, 800));
  await sync(w.owner);
  assert.ok(!existsSync(join(w.vo, "Shared", "Team", "mine.md")));
  // the owner's record and the people list
  const people = w.owner.people();
  assert.deepEqual(people.map((p) => p.role).sort(), ["editor", "reader"]);
});

test("the owner says no: nothing of the space reaches the device, nothing is set up there", async (t) => {
  const w = await team(t, false);
  await assert.rejects(joinSpace(w.ve, ".obsidian", inviteToSpace(w.owner, "editor"), "Team", { ...base, name: "x" }), (e: { code?: string }) => e.code === "declined");
  assert.ok(!existsSync(join(w.ve, "Team")), "no folder made");
  assert.deepEqual((await readSpaces(w.ve)).spaces, []);
});

test("roles change at once, a member's time ends, a member taken out gets nothing more", async (t) => {
  const w = await team(t);
  const editor = await joinSpace(w.ve, ".obsidian", inviteToSpace(w.owner, "editor"), "Team", { ...base, name: "editor" });
  w.spaces.push(editor);
  const end = Date.now() + 60_000;
  const reader = await joinSpace(w.vr, ".obsidian", inviteToSpace(w.owner, "reader", end), "Team", { ...base, name: "reader" });
  w.spaces.push(reader);
  await until("the reader's time recorded", () => w.owner.record.members?.[reader.mesh.dev]?.until === Math.floor(end));
  await until("both known", async () => { await sync(w.owner, editor, reader); return w.owner.link.canWrite(editor.mesh.dev) && w.owner.link.canRead(reader.mesh.dev); });
  // the editor becomes a reader: its next note is not taken
  await setRole(w.vo, w.owner, editor.mesh.dev, "reader");
  assert.equal(w.owner.link.canWrite(editor.mesh.dev), false);
  await until("the editor knows it cannot write", async () => { await sync(w.owner, editor); return !editor.link.folder.replica.canWrite(); });
  await fsp.writeFile(join(w.ve, "Team", "late.md"), "after");
  await sync(editor);
  await new Promise((r) => setTimeout(r, 800));
  await sync(w.owner);
  assert.ok(!existsSync(join(w.vo, "Shared", "Team", "late.md")));
  // the reader's time is cut short: the owner stops serving it
  await setUntil(w.vo, w.owner, reader.mesh.dev, Date.now() + 1000);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(w.owner.link.canRead(reader.mesh.dev), false);
  // the editor (now a reader) is taken out
  await removeMember(w.vo, w.owner, editor.mesh.dev);
  await fsp.writeFile(join(w.vo, "Shared", "Team", "after.md"), "not for them");
  await sync(w.owner);
  await new Promise((r) => setTimeout(r, 1500));
  await sync(editor, reader);
  assert.ok(!existsSync(join(w.ve, "Team", "after.md")));
  assert.ok(!existsSync(join(w.vr, "Team", "after.md")));
  assert.equal(w.owner.record.members?.[editor.mesh.dev], undefined);
});

test("the personal sync is left as 0.2.1 wrote it: only its local ignore list learns the spaces' folders", async (t) => {
  const w = await team(t);
  const ig = join(w.vo, ".obsidian", "plugins", "hromada-sync", "data", "state", "ignore.local");
  assert.match((await read(ig)) ?? "", /\/Shared\/Team\//);
  const state = await fsp.readdir(join(w.vo, ".obsidian", "plugins", "hromada-sync", "data", "state"));
  assert.deepEqual(state, ["ignore.local"], "nothing else in data/state");
  assert.ok(existsSync(spacesFile(w.vo)));
  // a list of the user's own ignores is kept around the managed block
  await fsp.writeFile(ig, "my-own/\n" + (await read(ig)));
  const again = await createSpace(w.vo, ".obsidian", "Shared/Second", "Second", { ...base });
  w.spaces.push(again);
  const text = (await read(ig))!;
  assert.match(text, /^my-own\//);
  assert.match(text, /\/Shared\/Second\//);
  await leaveSpace(w.vo, again);
  assert.doesNotMatch((await read(ig))!, /Second/);
  assert.match((await read(ig))!, /\/Shared\/Team\//);
});

test("where a space may go, how many, codes, and a list written by a newer version", async (t) => {
  assert.throws(() => checkSpacePath("", [], ".obsidian"), /inside the vault/);
  assert.throws(() => checkSpacePath(".obsidian/x", [], ".obsidian"), /own folders/);
  assert.throws(() => checkSpacePath("../x", [], ".obsidian"));
  assert.throws(() => checkSpacePath("Shared/Team/Sub", ["Shared/Team"], ".obsidian"), /inside or around/);
  assert.throws(() => checkSpacePath("Shared", ["Shared/Team"], ".obsidian"), /inside or around/);
  assert.equal(checkSpacePath("Shared/Other/", ["Shared/Team"], ".obsidian"), "Shared/Other");
  assert.throws(() => decodeSpaceCode("hromada-sync:abc"), /not an invitation to a shared folder/);
  const v = await vault();
  await fsp.mkdir(join(v, "Full"));
  await fsp.writeFile(join(v, "Full", "x.md"), "x");
  await assert.rejects(createSpace(v, ".obsidian", "Full", "Full", base), (e: { code?: string }) => e.code === "not_empty");
  const made: Space[] = [];
  t.after(async () => { for (const s of made) await s.close().catch(() => {}); });
  for (let i = 0; i < MAX_SPACES; i++) made.push(await createSpace(v, ".obsidian", `S${i}`, `S${i}`, base));
  await assert.rejects(createSpace(v, ".obsidian", "S9", "S9", base), (e: { code?: string }) => e.code === "too_many");
  for (const s of made.splice(0)) await s.close();
  const reopened = await openSpaces(v, base);
  made.push(...reopened);
  assert.equal(reopened.length, MAX_SPACES, "they open again");
  await fsp.writeFile(spacesFile(v), JSON.stringify({ schemaVersion: 2, spaces: [] }));
  await assert.rejects(readSpaces(v), (e: { code?: string }) => e.code === "newer_schema");
});

test("audit: a role changed or a member taken out while it is away, after the owner restarted, still reaches the ACL", async (t) => {
  const w = await team(t);
  const editor = await joinSpace(w.ve, ".obsidian", inviteToSpace(w.owner, "editor"), "Team", { ...base, name: "editor" });
  await until("its replica recorded", () => !!w.owner.record.members?.[editor.mesh.dev]?.replica);
  const dev = editor.mesh.dev, replica = w.owner.record.members![dev]!.replica!;
  await editor.close(); // away
  await w.owner.close(); // the owner restarts: nothing in memory knows the replica now
  w.spaces.length = 0;
  const [owner] = await openSpaces(w.vo, { ...base, approve: async () => true });
  w.spaces.push(owner!);
  assert.equal(owner!.link.replicaOf(dev), undefined, "not said hello since the restart");
  await setRole(w.vo, owner!, dev, "reader");
  assert.equal(owner!.link.folder.replica.mayWrite(replica), false, "the ACL says reader at once");
  assert.equal((await readSpaces(w.vo)).spaces[0]!.members![dev]!.role, "reader");
  // back: it follows its rights (mode receive), and its new note is not taken
  const [back] = await openSpaces(w.ve, base);
  w.spaces.push(back!);
  await until("it knows it is a reader", async () => { await sync(owner!, back!); return back!.record.role === "reader" && back!.link.folder.mode === "receive"; });
  await fsp.writeFile(join(w.ve, "Team", "x.md"), "x");
  await sync(back!);
  await new Promise((r) => setTimeout(r, 800));
  await sync(owner!);
  assert.ok(!existsSync(join(w.vo, "Shared", "Team", "x.md")));
  await back!.close();
  w.spaces.pop();
  await removeMember(w.vo, owner!, dev);
  assert.equal(owner!.link.folder.replica.mayRead(replica), false, "taken out of the ACL while away");
});

test("audit: a reader made an editor writes (mode follows), and keeps its mode after a restart", async (t) => {
  const w = await team(t);
  const reader = await joinSpace(w.vr, ".obsidian", inviteToSpace(w.owner, "reader"), "Team", { ...base, name: "reader" });
  w.spaces.push(reader);
  await until("known", async () => { await sync(w.owner, reader); return w.owner.link.canRead(reader.mesh.dev) && reader.link.folder.mode === "receive"; });
  await reader.close();
  w.spaces.pop();
  const [again] = await openSpaces(w.vr, base);
  w.spaces.push(again!);
  assert.equal(again!.link.folder.mode, "receive", "a reader opens in receive mode after a restart");
  await setRole(w.vo, w.owner, again!.mesh.dev, "editor");
  await until("it follows: an editor now", async () => { await sync(w.owner, again!); return again!.record.role === "editor" && again!.link.folder.mode === "both"; });
  await fsp.writeFile(join(w.vr, "Team", "promoted.md"), "now I write");
  await until("its note at the owner", async () => { await sync(again!, w.owner); return (await read(join(w.vo, "Shared", "Team", "promoted.md"))) === "now I write"; });
});

test("audit: two spaces made at once both stay in the list; case does not make a second folder in the same place", async (t) => {
  const v = await vault();
  const made = await Promise.all([createSpace(v, ".obsidian", "A", "A", base), createSpace(v, ".obsidian", "B", "B", base)]);
  t.after(async () => { for (const s of made) await s.close().catch(() => {}); });
  assert.deepEqual((await readSpaces(v)).spaces.map((s) => s.path).sort(), ["A", "B"]);
  assert.throws(() => checkSpacePath("a/x", ["A"], ".obsidian"), /inside or around/);
  assert.throws(() => checkSpacePath(".OBSIDIAN/x", [], ".obsidian"), /own folders/);
  // the personal ignore list is there even if the personal sync is set up later
  const bare = await tmp();
  const s = await createSpace(bare, ".obsidian", "C", "C", base);
  made.push(s);
  assert.match((await read(join(bare, ".obsidian", "plugins", "hromada-sync", "data", "state", "ignore.local"))) ?? "", /\/C\//);
});
