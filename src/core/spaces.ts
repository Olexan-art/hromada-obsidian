// 0.3.0: folders shared with other people ("spaces"), next to the vault the user syncs between their own computers.
// Each space is one folder of the vault with a mesh of its own (hideIdentity: a guest never sees the user's own
// computers), a synced folder of its own, and roles: the owner, editors (read and write) and readers.
// - Nothing of the personal sync changes: its state stays in data/state as 0.2 wrote it (going back to 0.2.1 keeps
//   working); the personal sync only learns to leave the spaces' folders alone, through its local ignore list
//   (data/state/ignore.local - read by 0.2.1 as well, never synced).
// - A space's own state lives in data/spaces/<id>/ (its mesh and its sync state), the list of spaces in
//   data/spaces.json: both outside data/state, both local to this computer.
// - A guest gets nothing of the space before the owner says yes (hromada's onEnroll); its role is the owner's record,
//   never what the guest says of itself; access can end at a time (until), be extended, changed, or taken back.
// No Obsidian API here (the core runs in Node in the tests).
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import * as timers from "node:timers";
import { createMesh, joinMesh, type EnrollRequest, type Mesh } from "hromada/mesh";
import { RIGHTS, SyncError, SyncFolder, accept, normalizePath, onOffer, syncFolder, type SyncLink } from "@hromada/sync";
import { TIMINGS, stateRel } from "./vault.js";

export type SpaceRole = "owner" | "editor" | "reader";

/** A member as the owner records it (by device id). */
export interface SpaceMember {
  name: string;
  role: "editor" | "reader";
  /** Access ends then (ms since 1970). */
  until?: number;
  /** When the owner let it in. */
  since: number;
  /** Its replica of the folder (hex), once it said hello: the folder's rights are given to it - kept, so a change made
   * while the member is away (after a restart here) still reaches the folder's ACL. */
  replica?: string;
  /** The role and time last given to that replica ("editor:<until>"): a change not given yet is given when it can be. */
  applied?: string;
}

/** One space as this computer keeps it. */
export interface SpaceRecord {
  /** The synced folder's id (hex). */
  id: string;
  /** The folder in the vault (relative, no trailing slash). */
  path: string;
  label: string;
  /** This computer's role in it. */
  role: SpaceRole;
  /** Owner only: the members it let in. */
  members?: Record<string, SpaceMember>;
}

export interface SpacesFile {
  schemaVersion: 1;
  spaces: SpaceRecord[];
}

/** At most this many shared spaces on one computer (each is one mesh, one port, one router mapping until 0.4). */
export const MAX_SPACES = 5;
/** A file larger than this is not synced in a new space (the owner's signed limit; the personal sync has none). */
export const DEFAULT_MAX_FILE = 50 * 1024 * 1024;
const SCHEMA = 1;
const CODE = "hromada-space:";

const dataDir = (vault: string) => join(vault, ...stateRel().split("/"), "..");
export const spacesFile = (vault: string) => join(dataDir(vault), "spaces.json");
const spaceDir = (vault: string, id: string) => join(dataDir(vault), "spaces", id);
const personalIgnore = (vault: string) => join(vault, ...stateRel().split("/"), "ignore.local");

// ---------- the list of spaces ----------

/** The spaces of this vault on this computer. A file of a newer schema is refused (not overwritten): a newer version
 * of the plugin wrote it. */
export async function readSpaces(vault: string): Promise<SpacesFile> {
  let raw: string;
  try {
    raw = await readFile(spacesFile(vault), "utf8");
  } catch {
    return { schemaVersion: SCHEMA, spaces: [] };
  }
  const x = JSON.parse(raw) as Partial<SpacesFile>;
  if (typeof x.schemaVersion !== "number" || x.schemaVersion > SCHEMA) throw new SyncError("newer_schema", "the shared spaces were set up by a newer version of Hromada Sync: update the plugin");
  return { schemaVersion: SCHEMA, spaces: Array.isArray(x.spaces) ? x.spaces.filter(isRecord) : [] };
}

function isRecord(r: unknown): r is SpaceRecord {
  const o = r as SpaceRecord;
  return typeof o === "object" && o !== null && /^[0-9a-f]{32}$/.test(o.id) && typeof o.path === "string" && typeof o.label === "string" && ["owner", "editor", "reader"].includes(o.role);
}

async function writeSpaces(vault: string, f: SpacesFile): Promise<void> {
  await mkdir(dataDir(vault), { recursive: true });
  // whole or not at all: a crash mid-write never leaves half a list
  const file = spacesFile(vault), tmp = file + ".tmp";
  await writeFile(tmp, JSON.stringify(f, null, 2));
  await rename(tmp, file);
}

/** Changes to the list, one at a time per vault (two guests let in at once, a timer's write): read, change, write. */
const queues = new Map<string, Promise<unknown>>();
function mutate<T>(vault: string, fn: (f: SpacesFile) => T | Promise<T>): Promise<T> {
  const run = (queues.get(vault) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const f = await readSpaces(vault);
    const r = await fn(f);
    await writeSpaces(vault, f);
    return r;
  });
  queues.set(vault, run.catch(() => undefined));
  return run;
}

/** The personal sync leaves the spaces' folders alone: a managed block of the local ignore list (kept as it is
 * otherwise; 0.2.1 reads it too). */
const BEGIN = "# hromada-sync shared spaces (managed: do not edit)";
const END = "# end of shared spaces";
export async function writePersonalIgnore(vault: string, paths: string[]): Promise<void> {
  const file = personalIgnore(vault);
  const before = await readFile(file, "utf8").catch(() => "");
  const lines = before.split("\n");
  const a = lines.indexOf(BEGIN), b = lines.indexOf(END);
  const rest = a >= 0 && b > a ? [...lines.slice(0, a), ...lines.slice(b + 1)] : lines;
  const kept = rest.join("\n").replace(/\n+$/, "");
  const block = paths.length ? [BEGIN, ...paths.map((p) => `/${p}/`), END].join("\n") : "";
  const next = [kept, block].filter(Boolean).join("\n") + "\n";
  if (next === before) return;
  // written even before the personal sync is set up here: it finds the list when it starts
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, next);
}
/** The personal sync's ignore list made to match the spaces (call when it starts, too). */
export async function syncPersonalIgnore(vault: string): Promise<void> {
  await writePersonalIgnore(vault, (await readSpaces(vault)).spaces.map((x) => x.path));
}

/** Where a new space may go: a plain folder of the vault, not the vault itself, not in Obsidian's own folder, not in
 * or around another space, and new (moving a folder that exists into a space comes in 0.3.1). */
export function checkSpacePath(path: string, taken: readonly string[], configDir: string): string {
  const p = normalizePath(path.replace(/\/+$/, ""));
  if (!p) throw new SyncError("bad_path", "a folder inside the vault (not the vault itself)");
  // compared without case: Windows and macOS take ".OBSIDIAN" and "shared/team" for the same folders
  const low = p.toLowerCase(), seg = low.split("/");
  if (seg[0] === configDir.toLowerCase() || seg.some((x) => x.startsWith(".hromada") || x === ".trash")) throw new SyncError("bad_path", "not in Obsidian's or Hromada's own folders");
  for (const t of taken) {
    const tl = t.toLowerCase();
    if (low === tl || low.startsWith(tl + "/") || tl.startsWith(low + "/")) throw new SyncError("bad_path", `inside or around the shared folder ${t}`);
  }
  return p;
}

// ---------- codes ----------

/** An invitation code to a space: the mesh invite, the folder, its name, the role offered. */
export function encodeSpaceCode(x: { invite: string; folder: string; label: string; role: "editor" | "reader" }): string {
  return CODE + Buffer.from(JSON.stringify({ v: 1, i: x.invite, f: x.folder, l: x.label.slice(0, 120), r: x.role })).toString("base64url");
}
export function decodeSpaceCode(code: string): { invite: string; folder: string; label: string; role: "editor" | "reader" } {
  const s = code.trim();
  if (!s.startsWith(CODE)) throw new SyncError("bad_code", "not an invitation to a shared folder");
  try {
    const x = JSON.parse(Buffer.from(s.slice(CODE.length), "base64url").toString("utf8")) as Record<string, unknown>;
    if (x.v !== 1 || typeof x.i !== "string" || typeof x.f !== "string" || !/^[0-9a-f]{32}$/.test(x.f)) throw new Error("shape");
    return { invite: x.i, folder: x.f, label: typeof x.l === "string" ? x.l.slice(0, 120) : "Shared", role: x.r === "editor" ? "editor" : "reader" };
  } catch {
    throw new SyncError("bad_code", "the code is damaged or incomplete");
  }
}

// ---------- a running space ----------

export interface SpaceOptions {
  /** This computer's name in the space (default: the host name). */
  name?: string;
  /** Reachable from the internet directly (the router's UPnP or NAT-PMP), as the personal sync. */
  internet?: boolean;
  every?: number;
  trashBurstMs?: number;
  /** Notes the file sync leaves alone (a live session keeps them in step): the space's id, a path inside its folder. */
  hold?: (space: string, path: string) => boolean;
  /** Owner: a device with a valid invitation asks to join - true lets it in. Asked while it waits (90 s at most). */
  approve?: (req: EnrollRequest & { space: string; label: string }) => Promise<boolean>;
  onChange?: () => void;
  /** Something went wrong in a space (its id, when known). */
  onError?: (e: unknown, space?: string) => void;
}

export interface Space {
  readonly record: SpaceRecord;
  readonly mesh: Mesh;
  readonly link: SyncLink;
  /** The members online now, with their role as the owner records it (owner) or as the folder's rights say. */
  people(): { dev: string; name: string; role: SpaceRole; online: boolean; until?: number }[];
  close(): Promise<void>;
}

const meshOptions = (vault: string, id: string, o: SpaceOptions) => ({
  dir: join(spaceDir(vault, id), "mesh"),
  hideIdentity: true,
  node: { timings: TIMINGS },
  ...(o.internet !== false ? { nat: { label: "Hromada Sync (shared)" } } : {}),
  ...(o.name ? { name: o.name } : {}),
});
const linkOptions = (vault: string, id: string, o: SpaceOptions) => ({
  stateDir: join(spaceDir(vault, id), "state"),
  every: o.every ?? 60_000,
  trashBurstMs: o.trashBurstMs ?? 60_000,
  ...(o.hold ? { hold: (p: string) => o.hold!(id, p) } : {}),
  ...(o.onError ? { onError: (e: unknown) => o.onError!(e, id) } : {}),
});
const modeOf = (role: "editor" | "reader") => (role === "editor" ? "both" : "receive") as "both" | "receive";
const rightsOf = (role: "editor" | "reader") => (role === "editor" ? RIGHTS.read | RIGHTS.write : RIGHTS.read);
const grantKey = (m: SpaceMember) => `${m.role}:${m.until ?? ""}`;

/** A space at work: the owner offers the folder to the members it let in, with their role and time. */
class RunningSpace implements Space {
  private stops: (() => void)[] = [];
  constructor(
    private vault: string,
    readonly record: SpaceRecord,
    readonly mesh: Mesh,
    readonly link: SyncLink,
    private o: SpaceOptions,
  ) {
    if (record.role === "owner") this.offerToMembers();
    else this.followRights();
  }

  /**
   * Owner: each member it let in is offered the folder in its role (once its device is online); once its replica is
   * known, that replica is kept in the record, and a role or time changed since the rights were last given (while it
   * was away, before its first hello) is given to the folder's ACL.
   */
  private offerToMembers(): void {
    const offered = new Set<string>(), giving = new Set<string>();
    const look = () => {
      for (const m of this.mesh.members()) {
        let rec = this.record.members?.[m.dev];
        if (!rec) continue;
        // the invitation's end, as the mesh recorded it when the device was let in
        if (rec.until === undefined) {
          let until: number | undefined;
          try {
            until = this.mesh.untilOf(m.dev);
          } catch {
            until = undefined;
          }
          if (until) rec = { ...rec, until };
        }
        const replica = this.link.replicaOf(m.dev);
        if (replica && rec.replica !== replica) rec = { ...rec, replica };
        if (rec !== this.record.members?.[m.dev]) void remember(this.vault, this.record, m.dev, rec).catch((e) => this.o.onError?.(e));
        const want = grantKey(rec);
        if (!this.link.allowed(m.dev)) {
          if (offered.has(m.dev)) continue;
          offered.add(m.dev);
          const r = rec;
          // the offer carries the rights to its replica's hello; recorded as given only once a grant is written (an offer
          // lives in memory only: after a restart here, the first hello is given them by the loop below)
          this.link
            .share(m.dev, { mode: modeOf(r.role), label: this.record.label, ...(r.until ? { until: r.until } : {}) })
            .catch((e) => {
              offered.delete(m.dev);
              this.o.onError?.(e);
            });
          continue;
        }
        if (replica && rec.applied !== want && !giving.has(m.dev)) {
          giving.add(m.dev);
          const r = rec;
          this.link.folder
            .grant(replica, rightsOf(r.role), r.until)
            .then(() => remember(this.vault, this.record, m.dev, { ...(this.record.members?.[m.dev] ?? r), applied: want }))
            .catch((e) => this.o.onError?.(e))
            .finally(() => giving.delete(m.dev));
        }
      }
    };
    this.stops.push(this.mesh.onMembers(look));
    const t = timers.setInterval(look, 3000);
    t.unref?.();
    this.stops.push(() => timers.clearInterval(t));
    look();
  }

  /**
   * A member: its mode and its role follow the rights the folder gives its replica now - a reader made an editor writes
   * (mode both), an editor made a reader keeps its local changes to itself (mode receive), after a restart too.
   */
  private followRights(): void {
    const look = () => {
      let w = false;
      try {
        const r = this.link.folder.replica;
        // not before the folder's rights reached this replica (just joined): it would look like a reader for a moment
        if (!r.mayRead(r.principal)) return;
        w = r.canWrite();
      } catch {
        return;
      }
      const mode = w ? "both" : "receive", role: SpaceRole = w ? "editor" : "reader";
      if (this.link.folder.mode !== mode) this.link.folder.setMode(mode);
      if (this.record.role !== role) {
        this.record.role = role;
        void mutate(this.vault, (f) => {
          f.spaces = f.spaces.map((x) => (x.id === this.record.id ? { ...x, role } : x));
        }).catch((e) => this.o.onError?.(e));
        this.o.onChange?.();
      }
    };
    look();
    const t = timers.setInterval(look, 2000);
    t.unref?.();
    this.stops.push(() => timers.clearInterval(t));
  }

  people() {
    const online = new Set(this.mesh.members().map((m) => m.dev));
    const out: { dev: string; name: string; role: SpaceRole; online: boolean; until?: number }[] = [];
    if (this.record.role === "owner") {
      for (const [dev, m] of Object.entries(this.record.members ?? {})) out.push({ dev, name: m.name, role: m.role, online: online.has(dev), ...(m.until ? { until: m.until } : {}) });
      return out;
    }
    for (const m of this.mesh.members()) {
      const role: SpaceRole = this.link.replicaOf(m.dev) === this.link.folder.replica.folder.owner ? "owner" : this.link.canWrite(m.dev) ? "editor" : "reader";
      out.push({ dev: m.dev, name: m.name, role, online: true });
    }
    return out;
  }

  async close(): Promise<void> {
    for (const s of this.stops.splice(0)) s();
    await this.link.close();
    await this.mesh.stop();
  }
}

// ---------- the owner's side ----------

/** Owner: records a member it let in, and saves the list. */
async function remember(vault: string, record: SpaceRecord, dev: string, m: SpaceMember): Promise<void> {
  record.members = { ...record.members, [dev]: m };
  await mutate(vault, (f) => {
    f.spaces = f.spaces.map((x) => (x.id === record.id ? { ...x, members: { ...x.members, [dev]: m } } : x));
  });
}

/** The owner's answer to a device asking to join: asked of the person (approve); a yes records it with the invitation's
 * role. Without `approve`, nobody is let in (a space never opens to whoever holds a code). */
function enrollHook(vault: string, ref: { record?: SpaceRecord }, o: SpaceOptions) {
  return async (req: EnrollRequest): Promise<boolean> => {
    const record = ref.record;
    if (!record || !o.approve) return false;
    const role = req.role === "editor" ? "editor" : "reader";
    const yes = await o.approve({ ...req, role, space: record.id, label: record.label }).catch(() => false);
    if (!yes) return false;
    // its time (an invitation's until) is the mesh's record once it is in: taken when the folder is offered
    await remember(vault, record, req.dev, { name: req.name, role, since: Date.now() });
    o.onChange?.();
    return true;
  };
}

/** Makes a new shared space: a new folder at `path` in the vault (created here), its own mesh and synced folder,
 * owned by this computer. */
export async function createSpace(vault: string, configDir: string, path: string, label: string, o: SpaceOptions = {}): Promise<Space> {
  const list = await readSpaces(vault);
  if (list.spaces.length >= MAX_SPACES) throw new SyncError("too_many", `at most ${MAX_SPACES} shared folders for now`);
  const rel = checkSpacePath(path, list.spaces.map((s) => s.path), configDir);
  const abs = join(vault, ...rel.split("/"));
  if (existsSync(abs) && (await readdir(abs)).length) throw new SyncError("not_empty", `${rel} holds files already: a shared folder starts empty (moving a folder in comes later)`);
  // the personal sync learns to leave the folder alone before it exists: never recorded in the personal log
  await writePersonalIgnore(vault, [...list.spaces.map((x) => x.path), rel]);
  await mkdir(abs, { recursive: true });
  // the folder's id is chosen here, so its mesh and its state live under it from the start
  const id = randomBytes(16).toString("hex");
  const ref: { record?: SpaceRecord } = {};
  const mesh = await createMesh({ ...meshOptions(vault, id, o), name: o.name ?? hostname(), onEnroll: enrollHook(vault, ref, o) });
  try {
    const f = await SyncFolder.create(abs, { meshId: new TextEncoder().encode(mesh.id), folderId: Buffer.from(id, "hex"), stateDir: join(spaceDir(vault, id), "state") });
    // the owner's limits, signed, before anyone is invited
    await f.setLimits({ maxFileBytes: DEFAULT_MAX_FILE });
    await f.close();
  } catch (e) {
    await mesh.stop();
    throw e;
  }
  const record: SpaceRecord = { id, path: rel, label: label.slice(0, 120) || rel, role: "owner", members: {} };
  ref.record = record;
  let link: SyncLink;
  try {
    link = await syncFolder(mesh, { path: abs, id, ...linkOptions(vault, id, o) });
  } catch (e) {
    await mesh.stop();
    await rm(spaceDir(vault, id), { recursive: true, force: true }).catch(() => undefined);
    await syncPersonalIgnore(vault).catch(() => undefined);
    throw e;
  }
  // only a space that works goes into the list (checked again there: another one may have been made meanwhile)
  try {
    await mutate(vault, (f) => {
      if (f.spaces.length >= MAX_SPACES) throw new SyncError("too_many", `at most ${MAX_SPACES} shared folders for now`);
      checkSpacePath(rel, f.spaces.map((x) => x.path), configDir);
      f.spaces.push(record);
    });
  } catch (e) {
    await link.close();
    await mesh.stop();
    await rm(spaceDir(vault, id), { recursive: true, force: true }).catch(() => undefined);
    await syncPersonalIgnore(vault).catch(() => undefined);
    throw e;
  }
  await syncPersonalIgnore(vault);
  return new RunningSpace(vault, record, mesh, link, o);
}

/** Owner: an invitation code for one device, in a role, until a time (optional). One use, 10 minutes. */
export function inviteToSpace(space: Space, role: "editor" | "reader", until?: number): string {
  if (space.record.role !== "owner") throw new SyncError("not_owner", "only the owner of the shared folder invites");
  const invite = space.mesh.createInvite({ ttl: "10m", role, ...(until ? { until } : {}) });
  return encodeSpaceCode({ invite, folder: space.record.id, label: space.record.label, role });
}

/** Owner: gives a member's role and time to the folder's ACL now if its replica is known (online, or kept from an
 * earlier hello); else the offer waiting for its hello carries them. Either way the record says what was asked. */
async function giveRights(vault: string, space: Space, dev: string, m: SpaceMember): Promise<void> {
  const replica = space.link.replicaOf(dev) ?? m.replica;
  if (replica) {
    await space.link.folder.grant(replica, rightsOf(m.role), m.until);
    await remember(vault, space.record, dev, { ...m, replica, applied: grantKey(m) });
    return;
  }
  // never said hello: the waiting offer is changed (share keeps it even when the device is away)
  await space.link.share(dev, { mode: modeOf(m.role), label: space.record.label, ...(m.until ? { until: m.until } : {}) }).catch(() => undefined);
  // not given yet: an offer lives in memory only (a restart here forgets it), so the first hello gives the rights
  await remember(vault, space.record, dev, { ...m, applied: undefined });
}

/** Owner: a member's role changes (an editor made a reader cannot write from this moment - on every replica once the
 * ACL record reaches it; the owner's own replica and LIVE at once). */
export async function setRole(vault: string, space: Space, dev: string, role: "editor" | "reader"): Promise<void> {
  const m = space.record.members?.[dev];
  if (space.record.role !== "owner" || !m) throw new SyncError("not_member", "not a member of this shared folder");
  await giveRights(vault, space, dev, { ...m, role });
}

/** Owner: a member's access ends at another time (later or sooner): the folder's rights and the mesh credential. */
export async function setUntil(vault: string, space: Space, dev: string, until: number): Promise<void> {
  const m = space.record.members?.[dev];
  if (space.record.role !== "owner" || !m) throw new SyncError("not_member", "not a member of this shared folder");
  await space.mesh.renew(dev, until);
  await giveRights(vault, space, dev, { ...m, until });
}

/** Owner: takes a member's access back - from the folder (its replica, if it ever said hello: also when it is away) and
 * from the mesh, at once. */
export async function removeMember(vault: string, space: Space, dev: string): Promise<void> {
  if (space.record.role !== "owner") throw new SyncError("not_owner", "only the owner takes access back");
  const replica = space.link.replicaOf(dev) ?? space.record.members?.[dev]?.replica;
  if (replica) await space.link.folder.grant(replica, 0);
  await space.mesh.revoke(dev).catch(() => undefined);
  const members = { ...space.record.members };
  delete members[dev];
  space.record.members = members;
  await mutate(vault, (f) => {
    f.spaces = f.spaces.map((x) => (x.id === space.record.id ? { ...x, members } : x));
  });
}

// ---------- the guest's side ----------

/** Joins a space with a code: a new folder at `path`, filled from the space. The owner has to say yes - its Obsidian
 * must be open meanwhile (`waiting` is called while it decides). */
export async function joinSpace(vault: string, configDir: string, code: string, path: string, o: SpaceOptions & { waiting?: () => void; timeoutMs?: number } = {}): Promise<Space> {
  const x = decodeSpaceCode(code);
  const list = await readSpaces(vault);
  if (list.spaces.length >= MAX_SPACES) throw new SyncError("too_many", `at most ${MAX_SPACES} shared folders for now`);
  if (list.spaces.some((s) => s.id === x.folder)) throw new SyncError("already", "this shared folder is set up here already");
  const rel = checkSpacePath(path, list.spaces.map((s) => s.path), configDir);
  const abs = join(vault, ...rel.split("/"));
  if (existsSync(abs) && (await readdir(abs)).length) throw new SyncError("not_empty", `${rel} holds files already: choose a new folder`);
  const mesh = await joinMesh(x.invite, { ...meshOptions(vault, x.folder, o), name: o.name ?? hostname(), ...(o.waiting ? { onWaiting: o.waiting } : {}), timeoutMs: o.timeoutMs ?? 60_000 });
  try {
    const link = await new Promise<SyncLink>((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        off();
        reject(new SyncError("no_offer", "the owner's computer did not offer the folder (is Obsidian open there?)"));
      }, o.timeoutMs ?? 60_000);
      const off = onOffer(mesh, (offer) => {
        if (offer.folder !== x.folder) return;
        timers.clearTimeout(timer);
        off();
        // the personal sync leaves the folder alone before anything of the space is written into it
        writePersonalIgnore(vault, [...list.spaces.map((y) => y.path), rel])
          .then(() => mkdir(abs, { recursive: true }))
          .then(() => accept(mesh, offer, { path: abs, ...linkOptions(vault, x.folder, o) }))
          .then(resolve, reject);
      });
    });
    const record: SpaceRecord = { id: x.folder, path: rel, label: x.label, role: link.folder.mode === "receive" ? "reader" : "editor" };
    try {
      await mutate(vault, (f) => {
        if (f.spaces.some((y) => y.id === x.folder)) throw new SyncError("already", "this shared folder is set up here already");
        f.spaces.push(record);
      });
    } catch (e) {
      await link.close();
      throw e;
    }
    await syncPersonalIgnore(vault);
    return new RunningSpace(vault, record, mesh, link, o);
  } catch (e) {
    await mesh.stop();
    await rm(spaceDir(vault, x.folder), { recursive: true, force: true }).catch(() => undefined);
    await syncPersonalIgnore(vault).catch(() => undefined);
    throw e;
  }
}

// ---------- opening, leaving ----------

async function openOne(vault: string, record: SpaceRecord, o: SpaceOptions, ref: { record?: SpaceRecord } = {}): Promise<Space> {
  ref.record = record;
  const mesh = await createMesh({ ...meshOptions(vault, record.id, o), ...(record.role === "owner" ? { onEnroll: enrollHook(vault, ref, o) } : {}) });
  try {
    const mode = record.role === "reader" ? { mode: "receive" as const } : {};
    const link = await syncFolder(mesh, { path: join(vault, ...record.path.split("/")), id: record.id, ...linkOptions(vault, record.id, o), ...mode });
    return new RunningSpace(vault, record, mesh, link, o);
  } catch (e) {
    await mesh.stop();
    throw e;
  }
}

/** Locks this very process left behind in the spaces' state (a plugin turned off and on in the same window): once the
 * previous instance's close has been waited for, a lock with this process's own PID can only be stale. */
export async function clearOwnSpaceLocks(vault: string): Promise<void> {
  for (const r of (await readSpaces(vault).catch(() => ({ spaces: [] as SpaceRecord[] }))).spaces) {
    for (const f of [join(spaceDir(vault, r.id), "state", "lock"), join(spaceDir(vault, r.id), "mesh", "slot-0.lock")]) {
      const pid = Number((await readFile(f, "utf8").catch(() => "")).trim());
      if (pid === process.pid) await rm(f, { force: true }).catch(() => undefined);
    }
  }
}

/** Opens every space of this vault (after Obsidian starts). One that fails to open is reported, the others run. */
export async function openSpaces(vault: string, o: SpaceOptions = {}): Promise<Space[]> {
  const out: Space[] = [];
  for (const r of (await readSpaces(vault)).spaces) {
    try {
      out.push(await openOne(vault, r, o));
    } catch (e) {
      o.onError?.(e, r.id);
    }
  }
  return out;
}

/** Leaves a space on this computer: the folder's files stay (as plain files), the space's state here goes. */
export async function leaveSpace(vault: string, space: Space): Promise<void> {
  await space.close().catch(() => undefined);
  await rm(spaceDir(vault, space.record.id), { recursive: true, force: true });
  await mutate(vault, (f) => {
    f.spaces = f.spaces.filter((x) => x.id !== space.record.id);
  });
  await syncPersonalIgnore(vault);
}
