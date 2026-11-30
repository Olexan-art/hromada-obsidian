// The plugin's windows: welcome, a code for another computer, an invitation to accept, the safety stops, conflicts and
// the trash. Plain Obsidian modals and settings rows, so they look like the rest of Obsidian in any theme.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type App, type ButtonComponent, Modal, Notice, Setting, TFile } from "obsidian";
import type { Activity, OfferPreview } from "../core/vault.js";
import { L, ago, originalOf } from "./i18n.js";

/** A text area for a code or rules: full width, monospace (styles.css). */
const mono = (el: HTMLElement) => el.addClass("hromada-mono");

/** A destructive button: `setDestructive` from Obsidian 1.13, the older `setWarning` before. */
export const destructive = (b: ButtonComponent): ButtonComponent => {
  const newer = (b as Partial<Pick<ButtonComponent, "setDestructive">>).setDestructive;
  return newer ? newer.call(b) : b.setWarning();
};

/** `notes/plan.md` + "restored" -> `notes/plan (restored).md`. */
export function withSuffix(path: string, suffix: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? `${path.slice(0, dot)} (${suffix})${path.slice(dot)}` : `${path} (${suffix})`;
}

/** A path no file uses yet: the one given, else with -2, -3... before the extension. */
export function freePath(app: App, path: string): string {
  if (!app.vault.getAbstractFileByPath(path)) return path;
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const [stem, ext] = dot > slash + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  for (let n = 2; ; n++) if (!app.vault.getAbstractFileByPath(`${stem}-${n}${ext}`)) return `${stem}-${n}${ext}`;
}

/** A question with two answers; closing the window is "no". */
export class ConfirmModal extends Modal {
  private answer = false;
  private done?: (v: boolean) => void;
  constructor(app: App, private title: string, private text: string, private yes: string, private danger = false) {
    super(app);
  }
  ask(): Promise<boolean> {
    return new Promise((res) => {
      this.done = res;
      this.open();
    });
  }
  override onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(L("Скасувати", "Cancel")).onClick(() => this.close()))
      .addButton((b) => {
        b.setButtonText(this.yes).onClick(() => {
          this.answer = true;
          this.close();
        });
        if (this.danger) destructive(b);
        else b.setCta();
      });
  }
  override onClose() {
    this.contentEl.empty();
    this.done?.(this.answer);
  }
}

/** The first window: start syncing here, or connect to a computer that syncs already. */
export class WelcomeModal extends Modal {
  constructor(app: App, private name: string, private setName: (name: string) => Promise<void>, private start: () => void, private connect: (code: string) => void) {
    super(app);
  }
  override onOpen() {
    const c = this.contentEl;
    this.titleEl.setText("Hromada Sync");
    c.createEl("p", { text: L("Синхронізація цього сховища між вашими комп'ютерами: без сервера, без хмари, без акаунта. Усе шифрується наскрізно.", "Sync this vault between your own computers: no server, no cloud, no account. Everything is end-to-end encrypted.") });
    new Setting(c)
      .setName(L("Ім'я цього комп'ютера", "This computer's name"))
      .setDesc(L("Так його бачитимуть ваші інші комп'ютери. Після старту змінити не можна.", "How your other computers will see it. It cannot be changed after starting."))
      .addText((t) =>
        t.setValue(this.name).onChange(async (v) => {
          this.name = v.trim();
          await this.setName(this.name);
        }),
      );
    new Setting(c)
      .setName(L("Це перший комп'ютер", "This is the first computer"))
      .setDesc(L("Почніть тут — отримаєте код для інших.", "Start here and get a code for the others."))
      .addButton((b) =>
        b
          .setButtonText(L("Почати синхронізацію", "Start syncing"))
          .setCta()
          .onClick(() => {
            this.close();
            this.start();
          }),
      );
    const s = new Setting(c).setName(L("Інший комп'ютер уже синхронізує", "Another computer syncs already")).setDesc(L("Вставте код, який він показав.", "Paste the code it showed."));
    const area = c.createEl("textarea", { attr: { placeholder: "hromada-sync:…", rows: "3" } });
    mono(area);
    new Setting(c).addButton((b) =>
      b.setButtonText(L("Підключити за кодом", "Connect with the code")).onClick(() => {
        if (!area.value.trim()) return void new Notice(L("Спершу вставте код", "Paste the code first"));
        this.close();
        this.connect(area.value);
      }),
    );
    void s;
  }
  override onClose() {
    this.contentEl.empty();
  }
}

/** A code for one more computer: copy it, watch it run out, see the other computer arrive. */
export class InviteModal extends Modal {
  private timer?: number;
  private off?: () => void;
  private code = "";
  private until = 0;
  constructor(app: App, private make: () => string, private activity?: Activity) {
    super(app);
  }
  override onOpen() {
    this.titleEl.setText(L("Підключити ще один комп'ютер", "Connect one more computer"));
    this.fresh();
    this.off = this.activity?.on((e) => {
      if (e.kind === "peer_on") this.connected(e.peer ?? "");
    });
    this.timer = window.setInterval(() => this.tick(), 1000);
  }
  private fresh() {
    try {
      this.code = this.make();
    } catch (e) {
      this.contentEl.setText(String((e as Error).message ?? e));
      return;
    }
    this.until = Date.now() + 10 * 60_000;
    const c = this.contentEl;
    c.empty();
    c.createEl("p", { text: L("На іншому комп'ютері: Hromada Sync → «Інший комп'ютер уже синхронізує» → вставте цей код. Він діє 10 хвилин і спрацьовує один раз.", "On the other computer: Hromada Sync → “Another computer syncs already” → paste this code. It is valid for 10 minutes and works once.") });
    const area = c.createEl("textarea", { text: this.code, attr: { readonly: "true", rows: "4" } });
    mono(area);
    const row = new Setting(c).setName(L("Діє ще", "Valid for")).setDesc("10:00");
    row.descEl.addClass("hromada-timer");
    row.addButton((b) =>
      b
        .setButtonText(L("Копіювати", "Copy"))
        .setCta()
        .onClick(async () => {
          await navigator.clipboard.writeText(this.code);
          new Notice(L("Код скопійовано", "Code copied"));
        }),
    );
    c.createEl("p", { cls: "setting-item-description", text: L("У локальній мережі комп'ютери знайдуть одне одного самі. Через інтернет — лише через ваш relay (Налаштування → Hromada Sync → Relay).", "On a local network the computers find each other. Over the internet only through your relay (Settings → Hromada Sync → Relay).") });
  }
  private tick() {
    const left = Math.max(0, Math.round((this.until - Date.now()) / 1000));
    const el = this.contentEl.querySelector(".hromada-timer");
    if (el) el.textContent = `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
    if (left === 0 && this.until) {
      this.until = 0;
      const c = this.contentEl;
      c.empty();
      c.createEl("p", { text: L("Код більше не діє: минуло 10 хвилин. Попередній код нічого не відкриває.", "The code no longer works: 10 minutes have passed. The old code opens nothing.") });
      new Setting(c).addButton((b) => b.setButtonText(L("Новий код", "A new code")).setCta().onClick(() => this.fresh()));
    }
  }
  private connected(name: string) {
    this.until = 0;
    const c = this.contentEl;
    c.empty();
    const p = c.createEl("p");
    p.createSpan({ text: "✓ ", attr: { style: "color: var(--color-green)" } });
    p.createSpan({ text: L(`Підключено: ${name}. Нотатки вже йдуть туди.`, `Connected: ${name}. The notes are on their way.`) });
    new Setting(c).addButton((b) => b.setButtonText(L("Готово", "Done")).setCta().onClick(() => this.close()));
  }
  override onClose() {
    if (this.timer) window.clearInterval(this.timer);
    this.off?.();
    this.contentEl.empty();
  }
}

/** Before anything is written: who invites, which folder, what happens to this vault's notes. */
export class AcceptModal extends Modal {
  private answer = false;
  private done?: (v: boolean) => void;
  constructor(app: App, private offer: OfferPreview, private localFiles: number) {
    super(app);
  }
  ask(): Promise<boolean> {
    return new Promise((res) => {
      this.done = res;
      this.open();
    });
  }
  override onOpen() {
    this.titleEl.setText(L("Прийняти запрошення?", "Accept the invitation?"));
    const c = this.contentEl;
    new Setting(c).setName(L("Запрошує", "Invited by")).setDesc(this.offer.from);
    new Setting(c).setName(L("Сховище", "Vault")).setDesc(this.offer.label);
    new Setting(c).setName(L("Доступ", "Access")).setDesc(this.offer.mode === "receive" ? L("лише читання", "read only") : L("читання й запис", "read and write"));
    if (this.localFiles > 0) c.createEl("p", { text: L(`У цьому сховищі вже є ${this.localFiles} нотаток. Вони не зникнуть: однакові зіллються, а різні версії однієї нотатки стануть копіями поруч з оригіналом.`, `This vault already holds ${this.localFiles} notes. They are kept: equal ones merge, different versions of one note become copies next to it.`) });
    else c.createEl("p", { text: L("Сховище порожнє — нотатки просто з'являться.", "The vault is empty: the notes will simply appear.") });
    new Setting(c)
      .addButton((b) => b.setButtonText(L("Відхилити", "Decline")).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(L("Прийняти й синхронізувати", "Accept and sync"))
          .setCta()
          .onClick(() => {
            this.answer = true;
            this.close();
          }),
      );
  }
  override onClose() {
    this.contentEl.empty();
    this.done?.(this.answer);
  }
}

/** A safety stop: what happened, and the safe choice first. */
export class StopModal extends Modal {
  constructor(app: App, private title: string, private text: string, private detail: string, private safe: string, private risky: string, private onRisky: () => void, private onSafe?: () => void) {
    super(app);
  }
  override onOpen() {
    this.titleEl.setText(this.title);
    const c = this.contentEl;
    c.createEl("p", { text: this.text });
    if (this.detail) c.createEl("p", { cls: "setting-item-description", text: this.detail });
    // the safe choice first, highlighted and focused: Enter or a hurried click never confirms a mass deletion
    let safe: HTMLElement | undefined;
    new Setting(c)
      .addButton((b) => {
        safe = b.buttonEl;
        b.setButtonText(this.safe)
          .setCta()
          .onClick(() => {
            this.close();
            this.onSafe?.();
          });
      })
      .addButton((b) =>
        b.setButtonText(this.risky).onClick(() => {
          this.close();
          this.onRisky();
        }),
      );
    window.setTimeout(() => safe?.focus(), 0);
  }
  override onClose() {
    this.contentEl.empty();
  }
}

export interface ConflictHost {
  app: App;
  vaultPath?: string;
  trashed(): { trash: string; path: string; time: number }[];
  /** Whether this computer wrote a conflict copy's text (undefined: not known). */
  copyWrittenHere(copy: string, note: string): boolean | undefined;
  wasRestored(trash: string): boolean;
  markRestored(trash: string): Promise<void>;
}

/** Conflict copies next to their notes, and the trash of replaced and deleted notes. */
/**
 * Moves a file to the trash the user chose in Obsidian. The system trash can report success and keep the file (no trash
 * on that disk: a network drive, some Linux desktops, a container): then it goes to the vault's own .trash/ folder.
 */
async function toTrash(app: App, file: TFile) {
  await app.fileManager.trashFile(file);
  const still = app.vault.getAbstractFileByPath(file.path);
  if (still === file) await app.vault.adapter.trashLocal(file.path);
}

export class ConflictsModal extends Modal {
  constructor(app: App, private host: ConflictHost) {
    super(app);
  }
  override onOpen() {
    this.titleEl.setText(L("Конфлікти й кошик", "Conflicts and the trash"));
    this.render();
  }
  private render() {
    const c = this.contentEl;
    c.empty();
    const copies = this.app.vault.getFiles().filter((f) => originalOf(f.path));
    new Setting(c).setHeading().setName(L(`Конфліктні копії (${copies.length})`, `Conflict copies (${copies.length})`));
    if (!copies.length) c.createEl("p", { cls: "setting-item-description", text: L("Немає. Коли одну нотатку змінять на двох комп'ютерах одночасно, обидві версії збережуться, і тут з'явиться копія.", "None. When one note is changed on two computers at once, both versions are kept and a copy shows up here.") });
    for (const copy of copies) {
      const orig = this.app.vault.getAbstractFileByPath(originalOf(copy.path)!);
      const s = new Setting(c).setName(copy.path.replace(/\.md$/, "")).setDesc(orig ? L(`Інша версія нотатки «${orig.path.replace(/\.md$/, "")}»`, `Another version of “${orig.path.replace(/\.md$/, "")}”`) : L("Оригінальну нотатку перейменовано або видалено", "The note itself was renamed or deleted"));
      if (orig instanceof TFile) {
        s.addButton((b) =>
          b.setButtonText(L("Поруч", "Side by side")).onClick(async () => {
            await this.app.workspace.getLeaf(false).openFile(orig);
            await this.app.workspace.getLeaf("split").openFile(copy);
            this.close();
          }),
        );
        // the copy holds the version that lost the name - it can be this computer's own edit or the other's
        const here = this.host.copyWrittenHere(copy.path, orig.path);
        const keepNote = async (said: string) => {
          await toTrash(this.app, copy);
          new Notice(said);
          this.render();
        };
        // the note's text is kept first (a copy, then moved to the trash), then the copy's text is written into the note,
        // and only once that is written the conflict copy goes: no moment holds neither version
        const keepCopy = async (said: string) => {
          const before = await this.app.vault.copy(orig, freePath(this.app, withSuffix(orig.path, L("замінена версія", "replaced version"))));
          await this.app.vault.modifyBinary(orig, await this.app.vault.readBinary(copy));
          await toTrash(this.app, copy);
          await toTrash(this.app, before);
          new Notice(said);
          this.render();
        };
        if (here !== undefined)
          s.setDesc(
            here
              ? L(`Ця копія — ваша версія (з цього комп'ютера); у нотатці «${orig.basename}» — версія з іншого.`, `This copy is your version (from this computer); the note “${orig.basename}” holds the other computer's.`)
              : L(`Ця копія — версія з іншого комп'ютера; у нотатці «${orig.basename}» — ваша.`, `This copy is the other computer's version; the note “${orig.basename}” holds yours.`),
          );
        const mine = L("Залишено вашу версію; інша — у кошику", "Kept yours; the other is in the trash");
        const theirs = L("Залишено іншу версію; ваша — у кошику", "Kept the other; yours is in the trash");
        if (here === undefined) {
          s.addButton((b) => b.setButtonText(L("Залишити нотатку", "Keep the note")).onClick(() => keepNote(L("Залишено нотатку; копія — у кошику", "Kept the note; the copy is in the trash"))));
          s.addButton((b) => b.setButtonText(L("Залишити копію", "Keep the copy")).onClick(() => keepCopy(L("Залишено копію; попередня нотатка — у кошику", "Kept the copy; the note before is in the trash"))));
        } else {
          s.addButton((b) => b.setButtonText(L("Залишити мою", "Keep mine")).onClick(() => (here ? keepCopy(mine) : keepNote(mine))));
          s.addButton((b) => b.setButtonText(L("Залишити іншу", "Keep the other")).onClick(() => (here ? keepNote(theirs) : keepCopy(theirs))));
        }
      }
      s.addButton((b) =>
        b.setButtonText(L("Обидві", "Both")).onClick(async () => {
          const base = copy.path.replace(/\.sync-conflict-[^.]+/, "");
          const dot = base.lastIndexOf(".");
          const name = `${dot > 0 ? base.slice(0, dot) : base} (${L("інша версія", "other version")} ${new Date(copy.stat.mtime).toISOString().slice(0, 16).replace("T", " ").replace(":", "-")})${dot > 0 ? base.slice(dot) : ""}`;
          await this.app.fileManager.renameFile(copy, name);
          new Notice(L("Обидві версії збережено як окремі нотатки", "Both versions kept as separate notes"));
          this.render();
        }),
      );
    }
    const trash = this.host.trashed().slice().sort((a, b) => b.time - a.time).slice(0, 50);
    const waiting = trash.filter((t) => !this.host.wasRestored(t.trash)).length;
    new Setting(c).setHeading().setName(L(`Кошик синхронізації (${waiting})`, `Sync trash (${waiting})`));
    c.createEl("p", { cls: "setting-item-description", text: L("Нотатки, які змінили або видалили з іншого комп'ютера: попередні версії лежать тут 30 днів.", "Notes changed or deleted from another computer: their previous versions stay here for 30 days.") });
    for (const t of trash) {
      const row = new Setting(c).setName(t.path.replace(/\.md$/, "")).setDesc(ago(t.time));
      if (this.host.wasRestored(t.trash)) {
        row.setDesc(`${ago(t.time)} · ${L("відновлено", "restored")}`).addButton((b) => b.setButtonText(L("✓ Відновлено", "✓ Restored")).setDisabled(true));
        continue;
      }
      row.addButton((b) =>
          b.setButtonText(L("Відновити", "Restore")).onClick(async () => {
            const vault = this.host.vaultPath;
            if (!vault) return;
            const data = await readFile(join(vault, t.trash));
            let target = t.path;
            if (this.app.vault.getAbstractFileByPath(target)) {
              const stamp = new Date(t.time).toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
              target = freePath(this.app, withSuffix(target, `${L("відновлено", "restored")} ${stamp}`));
            }
            const dir = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
            if (dir && !this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
            await this.app.vault.createBinary(target, new Uint8Array(data).buffer);
            await this.host.markRestored(t.trash);
            new Notice(L(`Відновлено: ${target}`, `Restored: ${target}`));
            this.render();
          }),
        );
    }
  }
  override onClose() {
    this.contentEl.empty();
  }
}
