// The editor side of live editing: which notes are open in an editor here, and binding an open note's editor to its
// live session (y-codemirror.next: the shared text, the other computer's cursor and name in the note).
import { Compartment, EditorState, type Extension, StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { type App, type EventRef, MarkdownView, type Plugin, setTooltip } from "obsidian";
import { yCollab } from "y-codemirror.next";
import * as Y from "yjs";
import { LiveHub, type LiveSession } from "../core/live.js";
import type { Mesh } from "hromada/mesh";
import type { SyncLink } from "@hromada/sync";

/** A colour for a computer's cursor, the same on every computer for one name. */
const COLORS = ["#e0457b", "#2f9e44", "#1c7ed6", "#e8590c", "#7048e8", "#0c8599", "#d6336c", "#5c940d"];
export function colorOf(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

/** The CodeMirror view under an Obsidian editor (Obsidian keeps it as `editor.cm`). */
const cmOf = (v: MarkdownView): EditorView | undefined => (v.editor as unknown as { cm?: EditorView }).cm;

export class LiveEditors {
  readonly hub: LiveHub;
  /** One compartment per editor, where the live binding goes and comes out. */
  private slots = new WeakMap<EditorView, Compartment>();
  private bound = new Map<string, Set<EditorView>>();
  /** 0.3.0: the undo history of each bound editor, destroyed with its binding (it listens to the shared text). */
  private undos = new Map<string, Y.UndoManager[]>();
  private timer?: number;
  private closed = false;
  private refs: EventRef[] = [];

  constructor(
    private app: App,
    plugin: Plugin,
    /** The mesh and the synced folder (the personal vault's, or a shared folder's). */
    sync: { mesh: Mesh; link: SyncLink },
    name: string,
    /** A computer's name by its device id (for the faces at the top of a note). */
    private nameOf: (dev: string) => string,
    /** Opens the history of a note (from the faces at the top). */
    private history: (path: string) => void,
    /** 0.3.0: where the folder lies in the vault ("" for the whole vault, "Shared/Team/" for a shared folder): the
     * session's paths are the folder's own. */
    private prefix = "",
    /** 0.3.0: notes this binding leaves alone (the personal vault leaves the shared folders to their own). */
    private exclude: (vaultPath: string) => boolean = () => false,
  ) {
    // "Shared/Team" must not take "Shared/Team2/...": a folder's prefix always ends with a slash
    if (this.prefix && !this.prefix.endsWith("/")) this.prefix += "/";
    this.hub = new LiveHub(sync.mesh, sync.link, {
      user: { name, color: colorOf(name) },
      text: (p) => this.textOf(p),
      started: (s) => this.bind(s),
      ended: (p) => this.unbind(p),
      peersChanged: (s) => {
        for (const v of this.views()) if (this.inFolder(v) === s.path) this.faces(v, s);
      },
    });
    // the notes open here: when the layout or the open file changes, and (debounced) when their text changes, so a
    // session starts as soon as both sides hold the same text
    // kept, so a binding closed before the plugin (a pause, a shared folder left) lets go of them and of its hub
    this.refs = [this.app.workspace.on("layout-change", () => this.look()), this.app.workspace.on("file-open", () => this.look()), this.app.workspace.on("editor-change", () => this.soon())];
    for (const r of this.refs) plugin.registerEvent(r);
    this.look();
  }

  private views(): MarkdownView[] {
    return this.app.workspace.getLeavesOfType("markdown").map((l) => l.view).filter((v): v is MarkdownView => v instanceof MarkdownView && !!v.file && !!cmOf(v) && v.file.path.startsWith(this.prefix) && !this.exclude(v.file.path));
  }
  /** A view's note as the folder names it. */
  private inFolder(v: MarkdownView): string {
    return v.file!.path.slice(this.prefix.length);
  }

  private textOf(path: string): string | undefined {
    const v = this.views().find((x) => this.inFolder(x) === path);
    return v ? v.editor.getValue() : undefined;
  }

  /** Tells the hub which notes are open here now. */
  look(): void {
    if (this.closed) return;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = undefined;
    const paths = new Set(this.views().map((v) => this.inFolder(v)));
    this.hub.setOpen(paths);
    // an editor opened on a note already in a session joins the binding
    for (const p of paths) {
      const s = this.hub.session(p);
      if (s) this.bind(s);
    }
  }

  private soon(): void {
    if (this.closed) return;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.look(), 800);
  }

  /** Puts the live binding into every editor of the session's note. */
  private bind(s: LiveSession): void {
    const set = this.bound.get(s.path) ?? new Set<EditorView>();
    this.bound.set(s.path, set);
    for (const v of this.views()) {
      if (this.inFolder(v) !== s.path) continue;
      const cm = cmOf(v)!;
      if (set.has(cm)) continue;
      // the editor holds the session's text (that is how it started); if a keystroke came in between, the
      // session's text is the one both computers see
      const want = s.text.toString();
      if (cm.state.doc.toString() !== want) cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: want } });
      const undo = new Y.UndoManager(s.text);
      this.undos.set(s.path, [...(this.undos.get(s.path) ?? []), undo]);
      // 0.3.0: on a computer that may only read the folder, the editor is read-only - a comfort for the person, not the
      // guard: the others take edits only from computers that may write (LiveHub)
      this.put(cm, [yCollab(s.text, s.awareness, { undoManager: undo }), ...(s.readOnly ? [EditorState.readOnly.of(true)] : [])]);
      set.add(cm);
      this.faces(v, s);
      this.joined(v, [...s.peers].map(this.nameOf));
    }
  }

  /** The faces of the computers in the note, at the top right of the note (as shared documents show them). */
  private faces(v: MarkdownView, s: LiveSession): void {
    const actions = v.containerEl.querySelector(".view-actions");
    if (!actions) return;
    actions.querySelector(".hromada-presence")?.remove();
    const names = [...s.peers].map(this.nameOf);
    const pill = createDiv({ cls: "hromada-presence" });
    pill.createSpan({ cls: "hromada-live-dot" });
    const stack = pill.createSpan({ cls: "hromada-faces" });
    for (const n of names) {
      const f = stack.createSpan({ cls: "hromada-avatar", text: (n.trim()[0] ?? "?").toUpperCase() });
      f.setCssProps({ "--hromada-person": colorOf(n) });
    }
    pill.createSpan({ cls: "hromada-presence-label", text: "Live" });
    setTooltip(pill, `Hromada Sync · ${names.join(", ")} · live`, { placement: "bottom" });
    pill.addEventListener("click", () => this.history(s.path));
    actions.prepend(pill);
  }

  /** "Laptop joined": a small capsule at the top of the note for a moment. */
  private joined(v: MarkdownView, names: string[]): void {
    if (!names.length) return;
    const cap = v.contentEl.createDiv({ cls: "hromada-joined" });
    for (const n of names) {
      const f = cap.createSpan({ cls: "hromada-avatar", text: (n.trim()[0] ?? "?").toUpperCase() });
      f.setCssProps({ "--hromada-person": colorOf(n) });
    }
    cap.createSpan({ text: `${names.join(", ")} · live` });
    window.setTimeout(() => cap.remove(), 3600);
  }

  private unbind(path: string): void {
    for (const cm of this.bound.get(path) ?? []) this.put(cm, []);
    this.bound.delete(path);
    for (const u of this.undos.get(path) ?? []) u.destroy();
    this.undos.delete(path);
    for (const v of this.views()) if (this.inFolder(v) === path) v.containerEl.querySelector(".hromada-presence")?.remove();
  }

  private put(cm: EditorView, ext: Extension): void {
    let slot = this.slots.get(cm);
    if (!slot) {
      slot = new Compartment();
      this.slots.set(cm, slot);
      cm.dispatch({ effects: StateEffect.appendConfig.of(slot.of(ext)) });
      return;
    }
    cm.dispatch({ effects: slot.reconfigure(ext) });
  }

  /** Notes in a live session now, with the names of the other computers in each. */
  sessions(names: (dev: string) => string): { path: string; with: string[] }[] {
    return this.views()
      .map((v) => this.inFolder(v))
      .filter((p, i, all) => all.indexOf(p) === i)
      .flatMap((p) => {
        const s = this.hub.session(p);
        return s ? [{ path: this.prefix + p, with: [...s.peers].map(names) }] : [];
      });
  }

  close(): void {
    this.closed = true;
    for (const r of this.refs) this.app.workspace.offref(r);
    this.refs = [];
    if (this.timer) window.clearTimeout(this.timer);
    for (const p of [...this.bound.keys()]) this.unbind(p);
    this.hub.close();
  }
}
