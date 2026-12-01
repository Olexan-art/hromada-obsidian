// The shared core, step 2.1 (first cut): one vault synced whole between the user's own computers.
// - "Create": a hromada mesh of this user's devices, a synced folder at the vault's root, and a one-use code (the mesh
//   invite and the folder id). Every device that joins the mesh is offered the folder: only devices that came in with a
//   code ever join it, so they are the user's own.
// - "Connect": joins the mesh with the code and accepts the offer for exactly that folder (typing the code is the
//   consent), into this vault.
// Everything of sync lives in one stateDir inside the vault - the record log, the replica key and the mesh's keys -
// which @hromada/sync never scans nor writes from a record. No Obsidian API here: the plugin and the background app
// both use it, and scripts/load-check.mjs runs it in one process with two vaults.
import { hostname } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
// the core runs in Node (the self-check, the load-check) as well as in Obsidian: Node's own timers, named as such
import * as timers from "node:timers";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import { SyncError, accept, onOffer, syncFolder, type SyncLink } from "@hromada/sync";

/** Obsidian's configuration folder in the vault (`Vault#configDir`), told by the plugin with {@link useConfigDir}
 * before anything else; never assumed. */
let configDir: string | undefined;
export function useConfigDir(dir: string): void {
  configDir = dir;
}
/** Where the sync state lives in a vault, relative to it. */
export const stateRel = (): string => {
  if (!configDir) throw new Error("useConfigDir() first: the vault's configuration folder is not known");
  return `${configDir}/plugins/hromada-sync/data/state`;
};

/** What .hromada-ignore starts with in a vault: what differs per computer and this plugin itself. */
export const ignorePreset = (): string => `# Hromada Sync: not synced between computers.
# Obsidian's own settings stay on each computer for now (each one writes its own, and they would meet as conflicts);
# syncing settings, themes and plugins is a later, opt-in step.
${configDir ?? ""}/
# Obsidian's own trash in the vault (when the system trash is off or not there): each computer keeps its own
.trash/
`;

export interface VaultSync {
  mesh: Mesh;
  link: SyncLink;
  folderId: string;
  role: "owner" | "member";
  activity: Activity;
  close(): Promise<void>;
}

/** One thing that happened, as the user sees it. */
export interface Event {
  at: number;
  kind: "sent" | "received" | "removed" | "peer_on" | "peer_off" | "error";
  paths?: string[];
  peer?: string;
  message?: string;
}

/** What happened lately: the last 100 events, the time of the last change either way, and a listener. */
export class Activity {
  readonly log: Event[] = [];
  /** The other computers' last answers to a status request. */
  peers: (PeerStatus & { dev: string })[] = [];
  lastChange = 0;
  lastPass = 0;
  private fns = new Set<(e: Event) => void>();
  on(fn: (e: Event) => void): () => void {
    this.fns.add(fn);
    return () => void this.fns.delete(fn);
  }
  add(e: Omit<Event, "at">) {
    const ev = { at: Date.now(), ...e };
    this.log.push(ev);
    if (this.log.length > 100) this.log.shift();
    if (e.kind === "sent" || e.kind === "received" || e.kind === "removed") this.lastChange = ev.at;
    for (const fn of this.fns) {
      try {
        fn(ev);
      } catch {
        // a listener's own failure is its own
      }
    }
  }
}

/** Watches a link: every pass (asked for, after a peer's news, on the timer) and the peers coming and going. */
function watchActivity(link: SyncLink, mesh: Mesh): { activity: Activity; stop: () => void } {
  const activity = new Activity();
  const folder = link.folder;
  // every pass goes through folder.sync - the link's own after a peer's news included - so its reports are taken here
  const pass = folder.sync.bind(folder);
  folder.sync = async (o) => {
    const r = await pass(o);
    activity.lastPass = Date.now();
    const sent = r.recorded.filter((p) => !r.applied.includes(p));
    if (sent.length) activity.add({ kind: "sent", paths: sent });
    const got = r.applied; // written here from another computer (a replaced file is in trashed too: its old version)
    if (got.length) activity.add({ kind: "received", paths: got });
    const gone = r.trashed.filter((p) => !r.applied.includes(p));
    if (gone.length) activity.add({ kind: "removed", paths: gone });
    return r;
  };
  const names = () => new Map(mesh.members().map((m) => [m.dev, m.name]));
  let online = new Set<string>();
  const look = () => {
    const now = new Set(link.peers().map((p) => p.dev));
    const n = names();
    for (const d of now) if (!online.has(d)) activity.add({ kind: "peer_on", peer: n.get(d) ?? d.slice(0, 8) });
    for (const d of online) if (!now.has(d)) activity.add({ kind: "peer_off", peer: n.get(d) ?? d.slice(0, 8) });
    online = now;
  };
  const timer = timers.setInterval(look, 2000);
  timer.unref?.();
  return { activity, stop: () => timers.clearInterval(timer) };
}

export interface VaultOptions {
  /** This computer's name in the mesh (default: the host name). */
  name?: string;
  /** A full pass this often (ms) as well as the changes Obsidian reports (default 60 s). */
  every?: number;
  /** This app's version, told to the user's other computers (the status they can see). */
  app?: string;
  /** A relay the user runs (npx hromada relay --token ...), for computers that cannot reach each other directly. */
  relay?: { host: string; port: number; token?: string };
  /** Keep only the version from before a burst of replacements in the trash (ms; default 60 s: someone typing on another
   * computer saves every second or two). 0 keeps every replaced version. */
  trashBurstMs?: number;
  /** The vault's folder was moved or restored on purpose: take it as it is now (after a root_changed stop). */
  confirmRoot?: boolean;
  /** Reachable from the internet with nothing in between (default on): the router forwards a port to this computer
   * (UPnP or NAT-PMP), the computers tell each other where they can be reached, and an invitation carries the public
   * address. Off: only the local network (and a relay, if set). */
  internet?: boolean;
  /** Addresses this computer can be reached at that its router does not tell - a dynamic DNS name with the port
   * forwarded here ("office.example.org:41820"): told to the other computers, dialled while apart. */
  announce?: string[];
  /** Notes the file sync leaves alone for now (a live session keeps them in step): asked on every pass. */
  hold?: (path: string) => boolean;
  onError?: (e: unknown) => void;
}

/** What an invitation says, shown to the person before anything is written. */
export interface OfferPreview {
  from: string;
  label: string;
  mode: string;
}

/**
 * A connection that went dead without closing (a laptop off the LAN, a Wi-Fi that dropped) is noticed after this much
 * silence, and the relay takes over then. hromada's default (a ping every 15 s, 45 s of silence) left a minute
 * without sync; a ping every 5 s and 20 s of silence notice it within 20 s. Pings go one way, so a computer still on
 * 0.1 (a ping every 15 s) stays inside the 20 s too. Nothing on the wire changes.
 */
export const TIMINGS = { pingMs: 5_000, silentMs: 20_000 };
const meshOpts = (vault: string, o: VaultOptions) => ({ dir: meshDirOf(vault), node: { timings: TIMINGS }, ...(o.internet !== false ? { nat: { label: "Hromada Sync", ...(o.announce?.length ? { announce: o.announce } : {}) } } : {}), ...(o.name ? { name: o.name } : {}), ...(o.relay ? { relay: o.relay } : {}) });
const linkOpts = (vault: string, o: VaultOptions) => ({ stateDir: stateOf(vault), every: o.every ?? 60_000, trashBurstMs: o.trashBurstMs ?? 60_000, ...(o.hold ? { hold: o.hold } : {}), ...(o.onError ? { onError: o.onError } : {}) });

const stateOf = (vault: string) => join(vault, ...stateRel().split("/"));
const meshDirOf = (vault: string) => join(stateOf(vault), "mesh");

/** A code another computer types to join: the mesh invite and the folder, in one string. */
export function encodeCode(invite: string, folderId: string): string {
  return "hromada-sync:" + Buffer.from(JSON.stringify({ v: 1, i: invite, f: folderId })).toString("base64url");
}
export function decodeCode(code: string): { invite: string; folderId: string } {
  const s = code.trim();
  if (!s.startsWith("hromada-sync:")) throw new SyncError("bad_code", "not a Hromada Sync code");
  try {
    const x = JSON.parse(Buffer.from(s.slice("hromada-sync:".length), "base64url").toString("utf8")) as { v?: number; i?: unknown; f?: unknown };
    if (x.v !== 1 || typeof x.i !== "string" || typeof x.f !== "string" || !/^[0-9a-f]{32}$/.test(x.f)) throw new Error("shape");
    return { invite: x.i, folderId: x.f };
  } catch {
    throw new SyncError("bad_code", "the code is damaged or incomplete");
  }
}

async function writeIgnore(vault: string) {
  const f = join(vault, ".hromada-ignore");
  if (!existsSync(f)) await writeFile(f, ignorePreset());
}

/** The owner offers the folder to every device of its mesh that is not in it yet. */
function offerToMembers(mesh: Mesh, link: SyncLink, label: string, onError?: (e: unknown) => void): () => void {
  const offered = new Set<string>();
  const look = () => {
    for (const m of mesh.members()) {
      if (offered.has(m.dev) || link.allowed(m.dev)) continue;
      offered.add(m.dev);
      link.share(m.dev, { mode: "both", label }).catch((e) => {
        offered.delete(m.dev); // not there yet, or not listening yet: offered again on the next look
        onError?.(e);
      });
    }
  };
  const off = mesh.onMembers(look);
  const timer = timers.setInterval(look, 3000);
  timer.unref?.();
  look();
  return () => {
    off();
    timers.clearInterval(timer);
  };
}

/** What a computer tells the user's other computers about itself (only devices of this user's own mesh ask). */
export interface PeerStatus {
  name: string;
  app: string;
  role: "owner" | "member";
  files: number;
  online: string[];
  lastPass: number;
  lastChange: number;
  at: number;
}

const STATUS = "pvm-hsync-status";

/** Another computer's answer, kept only as the fields and sizes this side expects (it is written to a file and shown). */
function cleanStatus(x: unknown): PeerStatus | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const o = x as Record<string, unknown>;
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : undefined);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const name = str(o.name, 80);
  const app = str(o.app, 40);
  if (name === undefined || app === undefined) return undefined;
  const online = Array.isArray(o.online) ? o.online.filter((v): v is string => typeof v === "string").slice(0, 50).map((v) => v.slice(0, 80)) : [];
  return { name, app, role: o.role === "owner" ? "owner" : "member", files: num(o.files), online, lastPass: num(o.lastPass), lastChange: num(o.lastChange), at: num(o.at) };
}

/** Answers the other computers' status requests, asks theirs every 20 s, and keeps the last answers in
 * <stateDir>/peers.json (never synced): so each computer - and whoever helps the user - sees the others' version and
 * state without anyone at the other computer. */
function peerStatus(mesh: Mesh, link: SyncLink, activity: Activity, role: "owner" | "member", app: string, stateDir: string): () => void {
  const names = () => new Map(mesh.members().map((m) => [m.dev, m.name]));
  const mine = (): PeerStatus => {
    const n = names();
    return { name: mesh.name, app, role, files: link.folder.replica.view().size, online: link.peers().map((p) => n.get(p.dev) ?? p.dev.slice(0, 8)), lastPass: activity.lastPass, lastChange: activity.lastChange, at: Date.now() };
  };
  try {
    // only a computer whose replica of this folder may read it gets an answer: a mesh may later hold guests, or a
    // device whose access was taken back
    mesh.serve(STATUS, () => true, (m) => {
      if (!link.allowed(m.dev)) throw new SyncError("not_allowed", "no replica of this folder there may read it");
      return mine();
    });
  } catch {
    // served already by another link of this mesh
  }
  let written = "";
  const look = async () => {
    const out: (PeerStatus & { dev: string })[] = [];
    for (const p of link.peers()) {
      try {
        const st = cleanStatus(await mesh.call(p.dev, STATUS, {}, { timeoutMs: 5000 }));
        if (st) out.push({ ...st, dev: p.dev });
      } catch {
        // an older version, or gone for a moment
      }
    }
    activity.peers = out;
    // written only when something in it changed (not every 20 s)
    const body = JSON.stringify({ me: { ...mine(), at: 0 }, peers: out.map((p) => ({ ...p, at: 0 })) });
    if (body === written) return;
    written = body;
    await writeFile(join(stateDir, "peers.json"), JSON.stringify({ at: Date.now(), me: mine(), peers: out }, null, 2)).catch(() => undefined);
  };
  const timer = timers.setInterval(() => void look(), 20_000);
  timer.unref?.();
  void look();
  return () => timers.clearInterval(timer);
}

function wrap(mesh: Mesh, link: SyncLink, folderId: string, role: "owner" | "member", stop: (() => void) | undefined, o: { app: string; stateDir: string }): VaultSync {
  const watched = watchActivity(link, mesh);
  const stopStatus = peerStatus(mesh, link, watched.activity, role, o.app, o.stateDir);
  return {
    mesh,
    link,
    folderId,
    role,
    activity: watched.activity,
    async close() {
      stop?.();
      stopStatus();
      watched.stop();
      await link.close();
      await mesh.stop();
    },
  };
}

/** Starts syncing this vault as a new folder; returns it and a one-use code for the next computer (10 minutes). */
export async function createVaultSync(vault: string, label: string, o: VaultOptions = {}): Promise<{ sync: VaultSync; code: string }> {
  await writeIgnore(vault);
  const mesh = await createMesh({ ...meshOpts(vault, o), name: o.name ?? hostname() });
  try {
    const link = await syncFolder(mesh, { path: vault, label, ...linkOpts(vault, o) });
    const stop = offerToMembers(mesh, link, label, o.onError);
    await link.syncNow();
    return { sync: wrap(mesh, link, link.folderHex, "owner", stop, { app: o.app ?? "?", stateDir: stateOf(vault) }), code: encodeCode(mesh.createInvite({ ttl: "10m" }), link.folderHex) };
  } catch (e) {
    await mesh.stop();
    throw e;
  }
}

/** A new one-use code for the next computer (owner only). */
export function newCode(sync: VaultSync): string {
  if (sync.role !== "owner") throw new SyncError("not_owner", "only the computer that started the sync makes codes");
  return encodeCode(sync.mesh.createInvite({ ttl: "10m" }), sync.folderId);
}

/** Joins with a code from another computer: this vault becomes a replica of that folder. With `confirm`, the person sees
 * who invites and what before anything of the folder is written; a no undoes the joining (the mesh's state here goes). */
export async function joinVaultSync(vault: string, code: string, o: VaultOptions & { timeoutMs?: number; confirm?: (offer: OfferPreview) => Promise<boolean> } = {}): Promise<VaultSync> {
  const { invite, folderId } = decodeCode(code);
  const mesh = await joinMesh(invite, { ...meshOpts(vault, o), name: o.name ?? hostname() });
  try {
    const link = await new Promise<SyncLink>((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        off();
        reject(new SyncError("no_offer", "the other computer did not offer the vault (is Obsidian open there, with Hromada Sync on?)"));
      }, o.timeoutMs ?? 60_000);
      const off = onOffer(mesh, (offer) => {
        if (offer.folder !== folderId) return; // only the folder the code was for
        timers.clearTimeout(timer);
        off();
        const ok = o.confirm ? o.confirm({ from: offer.fromName ?? offer.from.slice(0, 8), label: offer.label ?? "vault", mode: offer.mode }) : Promise.resolve(true);
        ok.then(async (yes) => {
          if (!yes) throw new SyncError("declined", "the invitation was declined: nothing was written");
          await writeIgnore(vault);
          return accept(mesh, offer, { path: vault, ...linkOpts(vault, o) });
        }).then(resolve, reject);
      });
    });
    return wrap(mesh, link, folderId, "member", undefined, { app: o.app ?? "?", stateDir: stateOf(vault) });
  } catch (e) {
    await mesh.stop();
    // nothing of the folder was opened here: the joining itself is undone, so the code's computer is not half-joined
    if (!existsSync(join(stateOf(vault), "folder.json"))) await rm(meshDirOf(vault), { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

/** Stops syncing this vault on this computer: the notes stay, this computer's sync state (its keys, the log) goes. */
export async function unlinkVaultSync(vault: string, sync?: VaultSync): Promise<void> {
  await sync?.close().catch(() => undefined);
  await rm(stateOf(vault), { recursive: true, force: true });
}

/** Locks this very process left behind (a plugin turned off and on, or reloaded by an update, in the same Obsidian
 * window): once the previous instance's close has been waited for, a lock with this process's own PID can only be
 * stale. Locks of other processes are never touched. */
export async function clearOwnLocks(vault: string): Promise<string[]> {
  const removed: string[] = [];
  for (const f of [join(stateOf(vault), "lock"), join(meshDirOf(vault), "slot-0.lock")]) {
    const pid = Number((await readFile(f, "utf8").catch(() => "")).trim());
    if (pid === process.pid) {
      await rm(f, { force: true });
      removed.push(f);
    }
  }
  return removed;
}

/** Opens a vault that syncs already (after a restart of Obsidian). */
export async function openVaultSync(vault: string, saved: { folderId: string; role: "owner" | "member"; label?: string }, o: VaultOptions = {}): Promise<VaultSync> {
  const mesh = await createMesh(meshOpts(vault, o));
  try {
    const link = await syncFolder(mesh, { path: vault, id: saved.folderId, ...linkOpts(vault, o), ...(o.confirmRoot ? { confirmRoot: true } : {}) });
    const stop = saved.role === "owner" ? offerToMembers(mesh, link, saved.label ?? "vault", o.onError) : undefined;
    return wrap(mesh, link, saved.folderId, saved.role, stop, { app: o.app ?? "?", stateDir: stateOf(vault) });
  } catch (e) {
    await mesh.stop();
    throw e;
  }
}

/** Whether a vault was set up for sync on this computer. */
export async function readSaved(file: string): Promise<{ folderId: string; role: "owner" | "member"; label?: string } | undefined> {
  try {
    const v: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof v !== "object" || v === null) return undefined;
    const { folderId, role, label } = v as Record<string, unknown>;
    if (typeof folderId !== "string" || (role !== "owner" && role !== "member")) return undefined;
    return { folderId, role, ...(typeof label === "string" ? { label } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Which computer a conflict copy's text came from: `true` when it is this computer's version (another computer's
 * version holds the note's name), `false` when it is another's (this computer's version holds the name), `undefined` when
 * that cannot be told (the note edited since, or the signs disagree). The copy holds whichever version lost - that can be
 * this computer's own edit, so "mine" and "the other" are never simply "the note" and "the copy".
 */
export function copyWrittenHere(sync: VaultSync, copyPath: string, notePath: string): boolean | undefined {
  const replica = (sync.link.folder as unknown as { replica: ReplicaView }).replica;
  const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
  const me = hex(replica.key.replicaId);
  const heads = replica.state().heads;
  const by = (path: string) => {
    const hs = heads.get(path) ?? [];
    return hs.length === 1 ? hex(hs[0]!.origin.replicaId) : undefined;
  };
  const note = by(notePath);
  const copy = by(copyPath);
  if (!note || !copy) return undefined;
  if (note === me) return copy === me ? undefined : false;
  return copy === me ? true : undefined;
}
interface ReplicaView {
  key: { replicaId: Uint8Array };
  state(): { heads: Map<string, { origin: { replicaId: Uint8Array } }[]> };
}

/** One version of a note, as the signed records tell it: who wrote it (their replica), when, how big. */
export interface NoteVersion {
  /** The replica that wrote it (its principal: the same key its computer proves on the mesh). */
  by: string;
  /** When it was saved (the file's time on the computer that wrote it). */
  at: number;
  size: number;
  deleted: boolean;
  /** The text's sha256 (hex), and its chunks - for the text itself, while this computer still holds them. */
  sha256?: string;
  chunks: { len: number; sha: Uint8Array }[];
  /** The version the note holds now. */
  current: boolean;
}

interface HistoryView {
  key: { replicaId: Uint8Array };
  folder: { principalOf?: (replicaId: Uint8Array) => string };
  principal: string;
  state(): {
    versions: Map<string, { origin: { replicaId: Uint8Array }; content?: { type: string; size?: number; mtime?: number; sha256?: Uint8Array; chunks?: { len: number; sha: Uint8Array }[] } }[]>;
    view: Map<string, { sha256?: Uint8Array }>;
  };
}

/**
 * Every version of a note this computer has accepted, newest first: from the signed records, so "who" is the computer
 * whose key signed it - not a name anyone could type.
 */
export function noteHistory(sync: VaultSync, path: string): NoteVersion[] {
  const replica = (sync.link.folder as unknown as { replica: HistoryView }).replica;
  const st = replica.state();
  const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
  const who = (rid: Uint8Array) => replica.folder.principalOf?.(rid) ?? hex(rid);
  const now = st.view.get(path)?.sha256;
  const seen = new Set<string>();
  const out: NoteVersion[] = [];
  for (const h of st.versions.get(path) ?? []) {
    const c = h.content;
    if (c && c.type !== "file") continue;
    const sha = c?.sha256 ? hex(c.sha256) : undefined;
    const key = `${who(h.origin.replicaId)}:${sha ?? "deleted"}:${c?.mtime ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ by: who(h.origin.replicaId), at: c?.mtime ?? 0, size: c?.size ?? 0, deleted: !c, ...(sha ? { sha256: sha } : {}), chunks: c?.chunks ?? [], current: !!sha && !!now && sha === hex(now) });
  }
  out.sort((a, b) => b.at - a.at);
  // the text now may equal an older version too (one restored): "now" is the newest of them
  let first = true;
  for (const x of out) {
    if (x.current && !first) x.current = false;
    else if (x.current) first = false;
  }
  return out;
}

/** This computer's own replica (its principal), to tell "this computer" from the others in the history. */
export const ownPrincipal = (sync: VaultSync): string => (sync.link.folder as unknown as { replica: HistoryView }).replica.principal;

/** The text of a version, when this computer still holds its chunks (the note itself, the sync trash); else undefined. */
export async function versionBytes(sync: VaultSync, v: NoteVersion): Promise<Uint8Array | undefined> {
  if (v.deleted) return new Uint8Array();
  const parts: Uint8Array[] = [];
  for (const c of v.chunks) {
    const b = await sync.link.folder.localChunk(c.sha).catch(() => undefined);
    if (!b) return undefined;
    parts.push(b);
  }
  return new Uint8Array(Buffer.concat(parts));
}
