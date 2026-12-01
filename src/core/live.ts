// Live editing of one note by two computers at once: the note's text as a Yjs document, its updates and the cursors
// (Yjs awareness) carried over the mesh hromada already keeps - end-to-end encrypted, on the LAN or through the relay,
// only between computers of this folder. No server.
//
// A session for a note starts only when every computer in it has the note open with the same text (the same
// sha256): if the texts differ, the file sync brings them together first. One computer - the lowest device id among
// them - puts the text into the document and hands its state to the others, who join it; so the text is never put in
// twice. While a session is on, the note is held from the file sync (neither recorded nor written from the network):
// the editors keep it in step themselves, and when the session ends both disks hold the same bytes, which the file
// sync then records once, with no conflict copy.
//
// 0.3.0 (folders shared with other people): every edit and every state is taken only from a computer whose replica may
// write the folder now (link.canWrite: its role, not revoked, its time not over) - checked on each one, so a role
// lowered or a time that ran out stops its edits at once; a reader joins a session and sees the edits, read-only. A
// note's path must be a plain path inside the folder. Sizes are checked before anything is decoded, and a computer
// that floods a session is dropped from it.
import { createHash } from "node:crypto";
import type { Mesh } from "hromada/mesh";
import { normalizePath, type SyncLink } from "@hromada/sync";
import * as timers from "node:timers";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";

const LIVE = "pvm-hsync-live";
const REMOTE = "hromada-remote";
/** Each computer tells the others which notes it has open this often, and at once when that changes. */
const PRESENCE_MS = 10_000;

export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** One note edited live: its document, its text, the cursors, and the computers in it. */
export interface LiveSession {
  path: string;
  doc: Y.Doc;
  text: Y.Text;
  awareness: Awareness;
  /** The other computers in the session (device ids). */
  peers: Set<string>;
  /** The computer that started it (put the text in): every message of the session names it, so two sessions of one
   * note started at once (one computer not yet told of the other) never mix - the one of the lower id is kept. */
  origin: string;
  /** 0.3.0: this computer may not write the folder: the editor is read-only, and nothing typed here is sent. */
  readOnly: boolean;
  /** 0.3.0: computers dropped from this session (an edit they may not make, a flood): nothing more is taken from them in
   * it, and they are not let back in. */
  kicked: Set<string>;
}

export interface LiveOptions {
  /** This computer's name and colour for its cursor on the others. */
  user: { name: string; color: string };
  /** The current text of a note this computer has open (its editor), or undefined when it is not open. */
  text(path: string): string | undefined;
  /** A session started: bind the note's editor to it. */
  started(s: LiveSession): void;
  /** A session ended: unbind the editor (its text stays as it is). */
  ended(path: string): void;
  /** Someone joined or left a session (the faces at the top of the note). */
  peersChanged?(s: LiveSession): void;
}

type Msg =
  | { k: "open"; notes: { p: string; h: string }[] }
  | { k: "state"; p: string; d: string; o: string; w?: string[] }
  | { k: "up"; p: string; d: string; o: string }
  | { k: "aw"; p: string; d: string; o: string }
  | { k: "end"; p: string; o?: string };

/** 0.3.0: the largest messages taken, before decoding (base64 of 4 KB, 1 MB). A state is bounded by the folder's file
 * limit (64 MB without one). */
const B64 = (bytes: number) => Math.ceil(bytes / 3) * 4;
const MAX_AW = B64(4 * 1024);
const MAX_UP = B64(1024 * 1024);
const MAX_STATE = 64 * 1024 * 1024;
/** 0.3.0: per computer and second: cursors past this are dropped; edits past this drop the computer from the session. */
const RATE = { aw: 20, up: 60, state: 5 };

/** 0.3.0: a note's path as the folder holds it - relative, no "..", no sync names; anything else is not taken. */
export function plainPath(p: string): boolean {
  return normalizePath(p) === p && !p.split("/").some((seg) => seg === ".hromada" || seg === ".hromada-trash" || seg.endsWith(".hromada.part"));
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** Checks what came from another computer: the shape, and sizes a note can have. */
function clean(x: unknown, maxState: number): Msg | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const o = x as Record<string, unknown>;
  const str = (v: unknown, n: number) => (typeof v === "string" && v.length <= n ? v : undefined);
  if (o.k === "open") {
    if (!Array.isArray(o.notes)) return undefined;
    const notes = o.notes.slice(0, 200).flatMap((n: unknown) => {
      const r = n as Record<string, unknown>;
      const p = str(r?.p, 1024);
      const h = str(r?.h, 64);
      return p && h && plainPath(p) ? [{ p, h }] : [];
    });
    return { k: "open", notes };
  }
  const p = str(o.p, 1024);
  if (!p || !plainPath(p)) return undefined;
  const origin = str(o.o, 128);
  if (o.k === "end") return { k: "end", p, ...(origin ? { o: origin } : {}) };
  if (!origin) return undefined;
  // the size is checked on the base64 text, before anything is decoded
  const d = str(o.d, o.k === "aw" ? MAX_AW : o.k === "up" ? MAX_UP : B64(maxState));
  if (d === undefined) return undefined;
  if (o.k === "state") {
    // the others already in the session, so a newcomer exchanges edits with each of them, not only with the sender
    const w = Array.isArray(o.w) ? o.w.filter((v): v is string => typeof v === "string" && v.length <= 128).slice(0, 64) : [];
    return { k: "state", p, d, o: origin, w };
  }
  if (o.k === "up" || o.k === "aw") return { k: o.k, p, d, o: origin };
  return undefined;
}

/** The live sessions of one synced vault on this computer. */
export class LiveHub {
  private sessions = new Map<string, LiveSession>();
  /** What each other computer said it has open: device -> path -> text hash. */
  private theirs = new Map<string, Map<string, string>>();
  /** What this computer has open: path -> text hash (as last told). */
  private mine = new Map<string, string>();
  private told = "";
  private timer: ReturnType<typeof timers.setInterval>;
  private closed = false;
  /** 0.3.0: messages per computer in the current second, by kind. */
  private counts = new Map<string, { at: number; aw: number; up: number; state: number }>();

  constructor(
    private mesh: Mesh,
    private link: SyncLink,
    private o: LiveOptions,
  ) {
    try {
      mesh.serve(LIVE, () => true, (m, body) => {
        // only a computer whose replica of this folder may read it takes part
        if (!this.link.allowed(m.dev)) throw Object.assign(new Error("no replica of this folder there may read it"), { code: "not_allowed" });
        const msg = clean(body, this.maxState());
        if (msg) this.receive(m.dev, msg);
        return true;
      });
    } catch {
      // served already by another hub of this mesh
    }
    this.timer = timers.setInterval(() => void this.tell(true), PRESENCE_MS);
    this.timer.unref?.();
  }

  /** 0.3.0: may that computer write the folder now? (its role, revocation and time, as the folder's ACL says) */
  private writer(dev: string): boolean {
    try {
      return this.link.canWrite(dev);
    } catch {
      return false;
    }
  }
  /** May this computer write it? */
  private writesHere(): boolean {
    return this.link.folder.replica.canWrite() && this.link.folder.mode !== "receive";
  }
  private maxState(): number {
    return this.link.folder.limits.maxFileBytes ?? MAX_STATE;
  }
  /** Counts a message of a computer; false when it is over this second's allowance. */
  private within(dev: string, k: "aw" | "up" | "state"): boolean {
    const now = Date.now();
    let c = this.counts.get(dev);
    if (!c || now - c.at >= 1000) {
      c = { at: now, aw: 0, up: 0, state: 0 };
      this.counts.set(dev, c);
    }
    c[k]++;
    return c[k] <= RATE[k];
  }

  /** Whether the file sync must leave a note alone now (a session keeps it in step). */
  held(path: string): boolean {
    return this.sessions.has(path);
  }

  session(path: string): LiveSession | undefined {
    return this.sessions.get(path);
  }

  /** The notes open here changed (or their text, before a session): tell the others, start or end sessions. */
  setOpen(paths: Iterable<string>): void {
    const next = new Map<string, string>();
    for (const p of paths) {
      const s = this.sessions.get(p);
      const t = s ? s.text.toString() : this.o.text(p);
      if (t !== undefined) next.set(p, textHash(t));
    }
    for (const p of this.sessions.keys()) if (!next.has(p)) this.end(p, true);
    this.mine = next;
    void this.tell(false);
    for (const p of next.keys()) this.consider(p);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    timers.clearInterval(this.timer);
    for (const p of [...this.sessions.keys()]) this.end(p, true);
  }

  // ---------- the other computers ----------

  private allowedPeers(): string[] {
    return this.link.peers().map((p) => p.dev).filter((d) => this.link.allowed(d));
  }

  private send(dev: string, msg: Msg): void {
    if (this.closed) return;
    void this.mesh.call(dev, LIVE, msg, { timeoutMs: 10_000 }).catch(() => undefined);
  }

  /** Tells the others which notes are open here (when it changed, or every 10 s so a computer that came back knows). */
  private async tell(always: boolean): Promise<void> {
    const notes = [...this.mine].map(([p, h]) => ({ p, h }));
    const body = JSON.stringify(notes);
    if (!always && body === this.told) return;
    this.told = body;
    for (const dev of this.allowedPeers()) this.send(dev, { k: "open", notes });
    // a computer gone from the network leaves the sessions
    const online = new Set(this.link.peers().map((p) => p.dev));
    for (const s of this.sessions.values()) for (const d of [...s.peers]) if (!online.has(d)) this.leave(s, d);
    // 0.3.0: what a computer gone said it had open, and its counters, go with it
    for (const d of [...this.theirs.keys()]) if (!online.has(d)) this.theirs.delete(d);
    for (const d of [...this.counts.keys()]) if (!online.has(d)) this.counts.delete(d);
    this.ownRightsChanged();
  }

  /** 0.3.0: this computer's right to write changed (made a reader, or an editor): its sessions end and start again,
   * read-only or not as it now is (the editor is bound anew). */
  private ownRightsChanged(): void {
    const ro = !this.writesHere();
    const stale = [...this.sessions.values()].filter((x) => x.readOnly !== ro).map((x) => x.path);
    for (const p of stale) this.end(p, true);
    for (const p of stale) this.consider(p);
  }

  private receive(dev: string, m: Msg): void {
    if (this.closed) return;
    if (m.k === "open") {
      const map = new Map(m.notes.map((n) => [n.p, n.h]));
      this.theirs.set(dev, map);
      // left a session (closed the note there)
      for (const s of this.sessions.values()) if (s.peers.has(dev) && !map.has(s.path)) this.leave(s, dev);
      for (const [p] of map) if (this.mine.has(p)) this.consider(p);
      return;
    }
    if (m.k === "state") {
      // 0.3.0: a session's text comes only from a computer that may write the folder
      if (!this.writer(dev)) {
        this.send(dev, { k: "end", p: m.p, o: m.o });
        return;
      }
      // a few a second at most, and nothing decoded that would be dropped anyway: the same session, one of a higher
      // origin than the one here, a note not open here, a computer dropped from this note's session
      if (!this.within(dev, "state")) return;
      const now = this.sessions.get(m.p);
      if (now && (now.origin === m.o || m.o > now.origin || now.kicked.has(dev))) return;
      if (!now && this.o.text(m.p) === undefined) {
        this.send(dev, { k: "end", p: m.p, o: m.o });
        return;
      }
      this.join(dev, m.p, unb64(m.d), m.w ?? [], m.o);
      return;
    }
    const s = this.sessions.get(m.p);
    if (m.k === "end") {
      if (s && (!m.o || m.o === s.origin)) this.leave(s, dev);
      return;
    }
    // an edit or a cursor of another session of this note (started at once elsewhere): never mixed in
    if (!s || m.o !== s.origin) return;
    // 0.3.0: a computer dropped from this session stays out of it
    if (s.kicked.has(dev)) return;
    // 0.3.0: an edit from a computer that may not write the folder (now): it is dropped from the session at once; so is
    // one that floods it. Cursors over the allowance are only dropped.
    if (m.k === "up" && (!this.writer(dev) || !this.within(dev, "up"))) {
      s.kicked.add(dev);
      if (s.peers.has(dev)) this.leave(s, dev);
      this.send(dev, { k: "end", p: s.path, o: s.origin });
      return;
    }
    if (m.k === "aw" && !this.within(dev, "aw")) return;
    // with three or more, a computer that joined through another one is met by its first edit or cursor
    if (!s.peers.has(dev)) {
      if (!this.link.allowed(dev)) return;
      s.peers.add(dev);
      this.o.peersChanged?.(s);
      // and it gets this computer's cursor at once
      this.send(dev, { k: "aw", p: s.path, o: s.origin, d: b64(encodeAwarenessUpdate(s.awareness, [s.doc.clientID])) });
    }
    // a damaged frame is dropped (Yjs throws on it), never thrown out of the handler
    try {
      if (m.k === "up") Y.applyUpdate(s.doc, unb64(m.d), REMOTE);
      else applyAwarenessUpdate(s.awareness, unb64(m.d), REMOTE);
    } catch {
      // ignored: the next edit carries what is missing
    }
  }

  // ---------- sessions ----------

  /** A note open here: start a session if this computer is the one to, or let a newcomer in. */
  private consider(path: string): void {
    const online = new Set(this.allowedPeers());
    const s = this.sessions.get(path);
    if (s) {
      // a computer that opened the note with the session's current text joins it
      const h = textHash(s.text.toString());
      for (const [dev, notes] of this.theirs) {
        if (!online.has(dev) || s.peers.has(dev) || s.kicked.has(dev) || notes.get(path) !== h) continue;
        const others = [...s.peers];
        s.peers.add(dev);
        this.send(dev, { k: "state", p: path, o: s.origin, d: b64(Y.encodeStateAsUpdate(s.doc)), w: others });
        this.o.peersChanged?.(s);
      }
      return;
    }
    const h = this.mine.get(path);
    if (!h) return;
    // 0.3.0: only a computer that may write the folder starts a session (puts the text in)
    if (!this.writesHere()) return;
    // only once every writer online has told what it has open: else one not heard from yet (with a lower id) may start
    // the same note at the same moment. A reader that has not told yet holds nothing up (one silent guest could keep
    // every session from starting)
    if ([...online].some((d) => this.writer(d) && !this.theirs.has(d))) return;
    const same = [...this.theirs].filter(([dev, notes]) => online.has(dev) && notes.get(path) === h).map(([dev]) => dev);
    if (!same.length) return;
    // the lowest device id among the writers puts the text in; the others wait for its state
    if (same.some((d) => d < this.mesh.dev && this.writer(d))) return;
    const text = this.o.text(path);
    if (text === undefined || textHash(text) !== h) return;
    const doc = new Y.Doc();
    doc.getText("note").insert(0, text);
    const started = this.start(path, doc, same, this.mesh.dev);
    for (const dev of same) this.send(dev, { k: "state", p: path, o: started.origin, d: b64(Y.encodeStateAsUpdate(started.doc)), w: same.filter((d) => d !== dev) });
  }

  /** The state of a session from the computer that started it: joined when this editor holds exactly that text. */
  private join(dev: string, path: string, state: Uint8Array, others: string[], origin: string): void {
    const now = this.sessions.get(path);
    if (now?.origin === origin) return;
    const text = now ? now.text.toString() : this.o.text(path);
    if (text === undefined) {
      this.send(dev, { k: "end", p: path, o: origin });
      return;
    }
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state, REMOTE);
    } catch {
      doc.destroy();
      return;
    }
    // two sessions of one note: the one started by the lower id is kept - and only while the texts are still the same
    if (now && (origin > now.origin || doc.getText("note").toString() !== text)) {
      doc.destroy();
      return;
    }
    if (doc.getText("note").toString() !== text) {
      // the text changed here meanwhile: not joined; the file sync brings the two together, then they try again
      doc.destroy();
      this.send(dev, { k: "end", p: path, o: origin });
      return;
    }
    if (now) this.end(path, false);
    const online = new Set(this.allowedPeers());
    const s = this.start(path, doc, [dev, ...others.filter((d) => d !== this.mesh.dev && online.has(d))], origin);
    // the cursor goes to everyone in the session at once
    for (const d of s.peers) this.send(d, { k: "aw", p: path, o: origin, d: b64(encodeAwarenessUpdate(s.awareness, [doc.clientID])) });
  }

  private start(path: string, doc: Y.Doc, peers: string[], origin: string): LiveSession {
    const awareness = new Awareness(doc);
    awareness.setLocalStateField("user", { name: this.o.user.name, color: this.o.user.color, colorLight: `${this.o.user.color}33` });
    const s: LiveSession = { path, doc, text: doc.getText("note"), awareness, peers: new Set(peers), origin, readOnly: !this.writesHere(), kicked: new Set() };
    doc.on("update", (u: Uint8Array, from: unknown) => {
      if (from === REMOTE) return;
      // 0.3.0: nothing typed on a computer that may not write goes out (the others would drop it anyway)
      if (s.readOnly) return;
      if (!this.writesHere()) {
        // made a reader mid-session: not sent; the session starts again read-only
        timers.setTimeout(() => this.ownRightsChanged(), 0);
        return;
      }
      for (const d of s.peers) this.send(d, { k: "up", p: path, o: origin, d: b64(u) });
    });
    awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, from: unknown) => {
      if (from === REMOTE) return;
      const changed = [...added, ...updated, ...removed];
      for (const d of s.peers) this.send(d, { k: "aw", p: path, o: origin, d: b64(encodeAwarenessUpdate(awareness, changed)) });
    });
    this.sessions.set(path, s);
    this.o.started(s);
    return s;
  }

  /** Another computer left a session: its cursor goes; the session ends when nobody else is left. */
  private leave(s: LiveSession, dev: string): void {
    s.peers.delete(dev);
    this.o.peersChanged?.(s);
    // the last other computer gone: the session ends (with three or more, a cursor left behind by the one that went
    // times out by itself in awareness, within 30 s)
    if (!s.peers.size) this.end(s.path, false);
  }

  private end(path: string, tellThem: boolean): void {
    const s = this.sessions.get(path);
    if (!s) return;
    this.sessions.delete(path);
    if (tellThem) for (const d of s.peers) this.send(d, { k: "end", p: path, o: s.origin });
    removeAwarenessStates(s.awareness, [...s.awareness.getStates().keys()].filter((id) => id !== s.doc.clientID), REMOTE);
    s.awareness.destroy();
    this.o.ended(path);
    s.doc.destroy();
  }
}
