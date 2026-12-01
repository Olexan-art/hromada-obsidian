// "History of this note": every version the computers wrote, from the signed records - who (the computer whose key
// signed it), when, and what changed against the note as it is now. A version whose text this computer still holds
// can be shown, compared and restored (restoring writes it as a new version: nothing is lost).
import { type App, Modal, Notice, type TFile, setIcon } from "obsidian";
import { type NoteVersion, noteHistory, ownPrincipal, versionBytes, type VaultSync } from "../core/vault.js";
import { L } from "./i18n.js";
import { colorOf } from "./live.js";

/** Lines added and removed between two texts (a longest common subsequence of lines; notes are small). */
export function lineDiff(before: string, after: string): { kind: "same" | "add" | "del"; text: string }[] {
  const a = before.split("\n");
  const b = after.split("\n");
  // too large to compare line by line in a moment: show the version as it is
  if (a.length * b.length > 4_000_000) return b.map((text) => ({ kind: "same", text }));
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { kind: "same" | "add" | "del"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}

const day = (t: number) => {
  const d = new Date(t);
  const today = new Date();
  const y = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return L("Сьогодні", "Today");
  if (d.toDateString() === y.toDateString()) return L("Учора", "Yesterday");
  return d.toLocaleDateString([], { day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};
const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const size = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB`);

/** A small round badge with the first letter of a computer's name, in its colour (the same as its live cursor). */
export function avatar(parent: HTMLElement, name: string, cls = "hromada-avatar"): HTMLElement {
  const el = parent.createSpan({ cls, text: (name.trim()[0] ?? "?").toUpperCase() });
  el.setCssProps({ "--hromada-person": colorOf(name) });
  el.setAttr("aria-label", name);
  return el;
}

export class HistoryModal extends Modal {
  private versions: NoteVersion[] = [];
  private chosen = 0;
  private list!: HTMLElement;
  private pane!: HTMLElement;

  constructor(
    app: App,
    private file: TFile,
    private sync: VaultSync,
    /** A computer's name by its replica (principal); this computer's own is marked. */
    private nameOf: (principal: string) => string,
  ) {
    super(app);
  }

  override onOpen() {
    this.modalEl.addClass("hromada-history");
    this.titleEl.setText(L(`Історія «${this.file.basename}»`, `History of “${this.file.basename}”`));
    this.versions = noteHistory(this.sync, this.file.path);
    const body = this.contentEl.createDiv({ cls: "hromada-history-body" });
    this.list = body.createDiv({ cls: "hromada-history-list" });
    this.pane = body.createDiv({ cls: "hromada-history-pane" });
    if (!this.versions.length) {
      this.list.createDiv({ cls: "hromada-history-empty", text: L("Ще немає записаних версій.", "No versions recorded yet.") });
      return;
    }
    this.drawList();
    void this.show(0);
  }

  private drawList() {
    this.list.empty();
    let lastDay = "";
    this.versions.forEach((v, k) => {
      const d = day(v.at);
      if (d !== lastDay) {
        this.list.createDiv({ cls: "hromada-history-day", text: d });
        lastDay = d;
      }
      const row = this.list.createDiv({ cls: `hromada-history-row${k === this.chosen ? " is-chosen" : ""}` });
      const who = this.nameOf(v.by);
      avatar(row, who);
      const text = row.createDiv({ cls: "hromada-history-text" });
      text.createDiv({ cls: "hromada-history-who", text: who });
      text.createDiv({ cls: "hromada-history-when", text: `${time(v.at)} · ${v.deleted ? L("видалено", "deleted") : size(v.size)}` });
      if (v.current) row.createSpan({ cls: "hromada-history-now", text: L("зараз", "now") });
      row.addEventListener("click", () => void this.show(k));
    });
  }

  private async show(k: number) {
    this.chosen = k;
    this.drawList();
    const v = this.versions[k]!;
    this.pane.empty();
    const head = this.pane.createDiv({ cls: "hromada-history-head" });
    const who = head.createDiv({ cls: "hromada-history-headwho" });
    avatar(who, this.nameOf(v.by), "hromada-avatar is-large");
    const t = who.createDiv();
    t.createDiv({ cls: "hromada-history-who", text: this.nameOf(v.by) });
    t.createDiv({ cls: "hromada-history-when", text: `${day(v.at)}, ${time(v.at)}` });
    const actions = head.createDiv({ cls: "hromada-history-actions" });
    const bytes = await versionBytes(this.sync, v);
    if (bytes === undefined) {
      this.pane.createDiv({ cls: "hromada-history-gone", text: L("Текст цієї версії на цьому комп'ютері вже не зберігається — лише запис про неї: хто й коли.", "The text of this version is no longer kept on this computer - only the record of it: who and when.") });
      return;
    }
    const then = new TextDecoder().decode(bytes);
    const now = await this.app.vault.read(this.file);
    if (!v.current) {
      const restore = actions.createEl("button", { cls: "mod-cta", text: L("Відновити цю версію", "Restore this version") });
      restore.addEventListener("click", () => {
        void (async () => {
          await this.app.vault.modify(this.file, then);
          new Notice(L("Відновлено. Попередній текст лишився в історії.", "Restored. The text before stays in the history."));
          this.close();
        })();
      });
    }
    const copy = actions.createEl("button", { text: L("Копіювати текст", "Copy the text") });
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(then).then(() => new Notice(L("Скопійовано", "Copied")));
    });
    const legend = this.pane.createDiv({ cls: "hromada-history-legend" });
    legend.setText(v.current ? L("Це текст нотатки зараз.", "This is the note's text now.") : L("Порівняно з тим, що в нотатці зараз: червоне — було в цій версії, зелене — з'явилося потім.", "Against the note as it is now: red was in this version, green came after."));
    const box = this.pane.createDiv({ cls: "hromada-history-diff" });
    for (const line of v.current ? then.split("\n").map((text) => ({ kind: "same" as const, text })) : lineDiff(then, now)) {
      const row = box.createDiv({ cls: `hromada-diff-line is-${line.kind}` });
      const mark = row.createSpan({ cls: "hromada-diff-mark" });
      if (line.kind !== "same") setIcon(mark, line.kind === "add" ? "plus" : "minus");
      row.createSpan({ cls: "hromada-diff-text", text: line.text || " " });
    }
  }

  override onClose() {
    this.contentEl.empty();
  }
}

/** The history's names: this computer by its own name, the others by what they said on the mesh (kept for when off). */
export function historyNames(sync: VaultSync, me: string, known: Record<string, string>): (principal: string) => string {
  const own = ownPrincipal(sync);
  const names = new Map(sync.mesh.members().map((m) => [m.dev, m.name]));
  for (const p of sync.link.peers()) {
    const n = names.get(p.dev);
    if (n) known[p.replica] = n;
  }
  return (principal) => (principal === own ? L(`${me} (цей комп'ютер)`, `${me} (this computer)`) : (known[principal] ?? L("інший комп'ютер", "another computer")));
}
