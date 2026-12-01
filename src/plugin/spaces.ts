// 0.3.0: shared folders in Obsidian - make one, invite someone in a role (for a while), let them in when they ask, see
// who has access and change it, join one with a code; each shared folder marked in the file tree with its colour and
// role. The work itself is in ../core/spaces.ts; this is the windows, the menus and the marks.
import { type App, type Menu, Modal, Notice, Setting, type TextComponent, TFolder, setTooltip } from "obsidian";
import type { EnrollRequest } from "hromada/mesh";
import {
  clearOwnSpaceLocks, createSpace, decodeSpaceCode, inviteToSpace, joinSpace, leaveSpace, openSpaces, removeMember, setRole, setUntil,
  type Space, type SpaceOptions, type SpaceRole,
} from "../core/spaces.js";
import { L } from "./i18n.js";
import { LiveEditors } from "./live.js";
import { ConfirmModal, destructive } from "./modals.js";

/** What the shared folders need from the plugin. */
export interface SpacesHost {
  app: App;
  readonly vaultPath: string | undefined;
  readonly paused: boolean;
  saved: { deviceName?: string; internet?: boolean };
  manifest: { version: string };
  registerEvent: (e: import("obsidian").EventRef) => void;
  addCommand: (c: { id: string; name: string; callback: () => unknown }) => unknown;
  onError: (e: unknown) => void;
  showStatus: () => void;
}

const DAY = 86_400_000;
/** A name in quotes as the language writes them: «Team» in Ukrainian, “Team” in English. */
const q = (name: string) => L(`«${name}»`, `“${name}”`);
const roleName = (r: SpaceRole) => (r === "owner" ? L("власник", "owner") : r === "editor" ? L("редагування", "can edit") : L("лише читання", "read only"));

export class SharedSpaces {
  spaces: Space[] = [];
  private live = new Map<string, LiveEditors>();
  private pending = new Map<string, Set<string>>();
  private timers = new Map<string, number>();
  private marked = new Set<HTMLElement>();
  private closed = false;

  constructor(private host: SpacesHost) {}

  // ---------- running ----------

  private opts(): SpaceOptions {
    return {
      ...(this.host.saved.deviceName ? { name: this.host.saved.deviceName } : {}),
      ...(this.host.saved.internet === false ? { internet: false } : {}),
      hold: (id, p) => this.live.get(id)?.hub.held(p) ?? false,
      approve: (req) => new ApproveModal(this.host.app, req).ask(),
      onChange: () => this.refresh(),
      onError: (e, id) => this.error(e, id),
    };
  }

  /** A shared folder's trouble is its own: told with its name, the personal vault's state untouched (a safety stop of a
   * shared folder pauses it alone; its own window comes in 0.3.1). */
  private shownErrors = new Set<string>();
  private error(e: unknown, id?: string): void {
    const code = (e as { code?: string })?.code ?? "";
    const label = this.spaces.find((s) => s.record.id === id)?.record.label ?? L("спільна тека", "shared folder");
    console.warn(`[hromada-sync] shared folder ${label}:`, e);
    if (code !== "mass_change" && code !== "root_changed" && code !== "locked") return;
    const key = `${id}:${code}`;
    if (this.shownErrors.has(key)) return;
    this.shownErrors.add(key);
    window.setTimeout(() => this.shownErrors.delete(key), 60_000);
    const what =
      code === "mass_change"
        ? L("зникло або змінилося дуже багато файлів одразу — нічого не відправлено", "a great many files vanished or changed at once — nothing was sent")
        : code === "root_changed"
          ? L("тека вже не та, що синхронізувалась — нічого не видалено", "the folder is not the one that was synced — nothing was deleted")
          : L("її веде інший процес", "another process runs it");
    new Notice(`Hromada · ${q(label)}: ${what}.`, 15_000);
  }

  /** Opens the shared folders of this vault (after Obsidian starts, or after a pause). */
  async open(): Promise<void> {
    const vault = this.host.vaultPath;
    if (!vault || this.host.paused || this.spaces.length) return;
    try {
      // this window's own previous instance closed first (the caller waited for it): its locks are stale
      await clearOwnSpaceLocks(vault);
      for (const s of await openSpaces(vault, this.opts())) this.attach(s);
    } catch (e) {
      this.host.onError(e);
    }
    this.refresh();
  }

  private attach(s: Space): void {
    this.spaces = [...this.spaces.filter((x) => x.record.id !== s.record.id), s];
    this.live.get(s.record.id)?.close();
    const plugin = this.host as unknown as import("obsidian").Plugin;
    this.live.set(
      s.record.id,
      new LiveEditors(
        this.host.app,
        plugin,
        s,
        this.host.saved.deviceName ?? s.mesh.name,
        (dev) => s.mesh.members().find((m) => m.dev === dev)?.name ?? dev.slice(0, 8),
        () => new Notice(L("Історія нотаток спільної теки з'явиться в наступній версії.", "The history of a shared folder's notes comes in a later version.")),
        s.record.path + "/",
      ),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers.values()) window.clearTimeout(t);
    for (const l of this.live.values()) l.close();
    this.live.clear();
    const all = this.spaces;
    this.spaces = [];
    this.unmark();
    await Promise.all(all.map((s) => s.close().catch(() => undefined)));
  }

  /** Pause: every shared folder closes until resumed. */
  async pause(): Promise<void> {
    await this.close();
    this.closed = false;
  }

  /** Members online across the shared folders, for the status bar of a computer that has only them. */
  online(): string[] {
    return [...new Set(this.spaces.flatMap((s) => s.people().filter((p) => p.online).map((p) => p.name)))];
  }
  /** A pass over every shared folder now. */
  async passAll(): Promise<void> {
    await Promise.all(this.spaces.map((s) => s.link.syncNow().catch((e) => this.error(e, s.record.id))));
  }

  /** The shared folder a vault path is in (its folder, or a note in it). */
  spaceOf(vaultPath: string): Space | undefined {
    return this.spaces.find((s) => vaultPath === s.record.path || vaultPath.startsWith(s.record.path + "/"));
  }
  /** Whether a vault path belongs to a shared folder (the personal sync and its live editing leave it alone). */
  contains(vaultPath: string): boolean {
    return !!this.spaceOf(vaultPath);
  }

  /** Obsidian saw a path change: a shared folder's pass over it after a moment of quiet. True when it was one. */
  changed(vaultPath: string): boolean {
    const s = this.spaceOf(vaultPath);
    if (!s || vaultPath === s.record.path || this.closed) return !!s;
    const id = s.record.id;
    const set = this.pending.get(id) ?? new Set<string>();
    set.add(vaultPath.slice(s.record.path.length + 1));
    this.pending.set(id, set);
    const t = this.timers.get(id);
    if (t) window.clearTimeout(t);
    this.timers.set(
      id,
      window.setTimeout(() => {
        const paths = [...set];
        this.pending.delete(id);
        void s.link.syncNow({ paths }).catch((e) => this.error(e, id));
      }, 2500),
    );
    return true;
  }

  // ---------- the file tree: a mark on each shared folder ----------

  /** Marks each shared folder in the file tree: its colour by this computer's role, a word, who is in it on hover. */
  refresh(): void {
    this.unmark();
    for (const s of this.spaces) {
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(".nav-folder-title"))) {
        if (el.dataset.path !== s.record.path) continue;
        el.addClass("hromada-space", `hromada-space-${s.record.role}`);
        el.setAttr("data-hromada-badge", roleName(s.record.role));
        const people = s.people();
        const online = people.filter((p) => p.online).length;
        setTooltip(el, `${L("Спільна тека", "Shared folder")} ${q(s.record.label)} · ${L("ви", "you")}: ${roleName(s.record.role)} · ${people.length} ${L("учасн.", "people")}${online ? ` (${online} ${L("онлайн", "online")})` : ""}`, { placement: "right" });
        this.marked.add(el);
      }
    }
    this.host.showStatus();
  }
  private unmark(): void {
    for (const el of this.marked) {
      el.removeClass("hromada-space", "hromada-space-owner", "hromada-space-editor", "hromada-space-reader");
      el.removeAttribute("data-hromada-badge");
    }
    this.marked.clear();
  }

  // ---------- commands and menus ----------

  register(): void {
    const h = this.host;
    h.addCommand({ id: "space-new", name: L("Нова спільна тека", "New shared folder"), callback: () => this.create() });
    h.addCommand({ id: "space-join", name: L("Приєднатися до спільної теки за кодом", "Join a shared folder with a code"), callback: () => this.join() });
    h.addCommand({
      id: "space-access",
      name: L("Хто має доступ до цієї спільної теки", "Who has access to this shared folder"),
      callback: () => {
        const f = h.app.workspace.getActiveFile();
        const s = f ? this.spaceOf(f.path) : this.spaces[0];
        if (!s) return void new Notice(L("Відкрийте нотатку зі спільної теки.", "Open a note from a shared folder."));
        new AccessModal(h.app, this, s).open();
      },
    });
    h.registerEvent(
      h.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFolder)) return;
        const s = this.spaces.find((x) => x.record.path === file.path);
        if (s) {
          menu.addItem((i) => i.setTitle(L("Хто має доступ (Hromada)", "Who has access (Hromada)")).setIcon("users").onClick(() => new AccessModal(h.app, this, s).open()));
          if (s.record.role === "owner") menu.addItem((i) => i.setTitle(L("Запросити до цієї теки (Hromada)", "Invite to this folder (Hromada)")).setIcon("user-plus").onClick(() => new InviteSpaceModal(h.app, s).open()));
          return;
        }
        if (!file.isRoot() && !file.children.length && !this.spaceOf(file.path))
          menu.addItem((i) => i.setTitle(L("Зробити спільною текою (Hromada)", "Make it a shared folder (Hromada)")).setIcon("share-2").onClick(() => this.create(file.path)));
      }),
    );
    h.registerEvent(h.app.workspace.on("layout-change", () => this.refresh()));
    h.registerEvent(h.app.vault.on("create", () => window.setTimeout(() => this.refresh(), 100)));
    h.registerEvent(h.app.vault.on("rename", () => window.setTimeout(() => this.refresh(), 100)));
  }

  /** The shared folders in the status menu: each with this computer's role, and what can be done. */
  menu(m: Menu): void {
    m.addSeparator();
    for (const s of this.spaces) {
      const people = s.people();
      const online = people.filter((p) => p.online).length;
      m.addItem((i) =>
        i
          .setTitle(`${L("Спільна", "Shared")}: ${q(s.record.label)} — ${roleName(s.record.role)} · ${online}/${people.length} ${L("онлайн", "online")}`)
          .setIcon(s.record.role === "reader" ? "eye" : "users")
          .onClick(() => new AccessModal(this.host.app, this, s).open()),
      );
    }
    m.addItem((i) => i.setTitle(L("Нова спільна тека — поділитися з іншими людьми", "New shared folder — share with other people")).setIcon("folder-plus").onClick(() => this.create()));
    m.addItem((i) => i.setTitle(L("Приєднатися до спільної теки за кодом", "Join a shared folder with a code")).setIcon("log-in").onClick(() => this.join()));
  }

  create(path?: string): void {
    new NewSpaceModal(this.host.app, path ?? `${L("Спільне", "Shared")}/`, async (p, label) => {
      const vault = this.host.vaultPath;
      if (!vault) return;
      try {
        const s = await createSpace(vault, this.host.app.vault.configDir, p, label, this.opts());
        this.attach(s);
        this.refresh();
        new InviteSpaceModal(this.host.app, s).open();
      } catch (e) {
        new Notice(`Hromada: ${(e as Error).message}`, 8000);
      }
    }).open();
  }

  join(): void {
    new JoinSpaceModal(this.host.app, async (code, path) => {
      const vault = this.host.vaultPath;
      if (!vault) return;
      const wait = new Notice(L("Чекаємо, поки власник вас впустить… Його Obsidian має бути відкритий.", "Waiting for the owner to let you in… Their Obsidian has to be open."), 0);
      try {
        const s = await joinSpace(vault, this.host.app.vault.configDir, code, path, { ...this.opts(), waiting: () => undefined });
        wait.hide();
        this.attach(s);
        this.refresh();
        new Notice(L(`Приєднано до «${s.record.label}» (${roleName(s.record.role)}). Нотатки надходять.`, `Joined “${s.record.label}” (${roleName(s.record.role)}). Notes are arriving.`), 8000);
      } catch (e) {
        wait.hide();
        const code = (e as { code?: string }).code;
        new Notice(code === "declined" ? L("Власник не впустив цей пристрій. Нічого не записано.", "The owner did not let this device in. Nothing was written.") : `Hromada: ${(e as Error).message}`, 10_000);
      }
    }).open();
  }

  async leave(s: Space): Promise<void> {
    const vault = this.host.vaultPath;
    if (!vault) return;
    const yes = await new ConfirmModal(
      this.host.app,
      L("Вийти зі спільної теки?", "Leave the shared folder?"),
      L("Тека й нотатки лишаться на цьому комп'ютері як звичайні файли, але більше не синхронізуватимуться з іншими.", "The folder and its notes stay on this computer as plain files, but no longer sync with the others."),
      L("Вийти", "Leave"),
      true,
    ).ask();
    if (!yes) return;
    this.live.get(s.record.id)?.close();
    this.live.delete(s.record.id);
    this.spaces = this.spaces.filter((x) => x !== s);
    await leaveSpace(vault, s);
    this.refresh();
  }

  vault(): string | undefined {
    return this.host.vaultPath;
  }
}

// ---------- the windows ----------

/** A new shared folder: where, and its name for the others. */
class NewSpaceModal extends Modal {
  constructor(app: App, private path: string, private done: (path: string, label: string) => Promise<void>) {
    super(app);
  }
  override onOpen() {
    const c = this.contentEl;
    this.titleEl.setText(L("Нова спільна тека", "New shared folder"));
    c.createEl("p", { text: L("Тека, яку ви поділите з іншими людьми: їм буде видно лише її, не решту сховища. Почніть з нової порожньої теки.", "A folder you share with other people: they see only it, never the rest of the vault. Start with a new, empty folder.") });
    let label = "";
    new Setting(c).setName(L("Тека у сховищі", "Folder in the vault")).addText((t) => t.setValue(this.path).onChange((v) => (this.path = v.trim())));
    new Setting(c).setName(L("Назва для інших", "Name for the others")).addText((t) => t.setPlaceholder(L("Наприклад, Команда", "For example, Team")).onChange((v) => (label = v.trim())));
    new Setting(c).addButton((b) =>
      b
        .setButtonText(L("Створити", "Create"))
        .setCta()
        .onClick(() => {
          if (!this.path || this.path.endsWith("/")) return void new Notice(L("Вкажіть назву теки", "Give the folder a name"));
          this.close();
          void this.done(this.path, label || (this.path.split("/").pop() ?? this.path));
        }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

/** A code for one person: in a role, for a while; and what to tell them. */
export class InviteSpaceModal extends Modal {
  constructor(app: App, private space: Space) {
    super(app);
  }
  override onOpen() {
    const c = this.contentEl;
    this.titleEl.setText(L(`Запросити до «${this.space.record.label}»`, `Invite to “${this.space.record.label}”`));
    let role: "editor" | "reader" = "editor";
    let days = 0;
    new Setting(c)
      .setName(L("Що можна", "What they can do"))
      .addDropdown((d) => d.addOption("editor", L("Читати й редагувати", "Read and edit")).addOption("reader", L("Лише читати", "Read only")).setValue(role).onChange((v) => (role = v === "reader" ? "reader" : "editor")));
    new Setting(c)
      .setName(L("Як довго", "For how long"))
      .addDropdown((d) => d.addOption("0", L("Без обмеження", "No limit")).addOption("1", L("1 день", "1 day")).addOption("7", L("7 днів", "7 days")).addOption("30", L("30 днів", "30 days")).setValue("0").onChange((v) => (days = Number(v))));
    const out = c.createDiv();
    new Setting(c).addButton((b) =>
      b
        .setButtonText(L("Отримати код", "Get a code"))
        .setCta()
        .onClick(() => {
          out.empty();
          const code = inviteToSpace(this.space, role, days ? Date.now() + days * DAY : undefined);
          const area = out.createEl("textarea", { attr: { rows: "4", readonly: "" } });
          area.addClass("hromada-mono");
          area.value = code;
          new Setting(out).addButton((x) =>
            x.setButtonText(L("Копіювати", "Copy")).onClick(() => {
              void navigator.clipboard.writeText(code);
              new Notice(L("Код скопійовано", "Code copied"));
            }),
          );
          out.createEl("p", { cls: "hromada-hint", text: L("Код діє 10 хвилин і для одного пристрою. Людина вставляє його в Hromada Sync → «Приєднатися до спільної теки». Тримайте Obsidian відкритим на цьому комп'ютері, поки вона підключається: вас запитають, чи впустити її.", "The code works for 10 minutes and one device. They paste it into Hromada Sync → “Join a shared folder”. Keep Obsidian open on this computer while they connect: you will be asked whether to let them in.") });
        }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

/** Joining with a code: the code, and the folder it goes into here. */
class JoinSpaceModal extends Modal {
  constructor(app: App, private done: (code: string, path: string) => Promise<void>) {
    super(app);
  }
  override onOpen() {
    const c = this.contentEl;
    this.titleEl.setText(L("Приєднатися до спільної теки", "Join a shared folder"));
    const area = c.createEl("textarea", { attr: { placeholder: "hromada-space:…", rows: "4" } });
    area.addClass("hromada-mono");
    let path = "";
    let field: TextComponent | undefined;
    const where = new Setting(c).setName(L("Тека для неї тут", "Folder for it here")).addText((t) => {
      field = t;
      t.onChange((v) => (path = v.trim()));
    });
    area.addEventListener("input", () => {
      try {
        const x = decodeSpaceCode(area.value);
        if (!path) {
          // someone else's name for the folder: nothing a folder name cannot hold (Windows' reserved signs, "..")
          const name = x.label.replace(/[\\/:*?"<>|]/g, " ").replace(/\.{2,}/g, ".").replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "") || L("Тека", "Folder");
          path = `${L("Спільне", "Shared")}/${name}`;
          field?.setValue(path);
        }
        where.setDesc(L(`«${x.label}» · ${roleName(x.role)}`, `“${x.label}” · ${roleName(x.role)}`));
      } catch {
        where.setDesc("");
      }
    });
    c.createEl("p", { cls: "hromada-hint", text: L("Власник має тримати Obsidian відкритим: він підтвердить, що це ви.", "The owner has to have Obsidian open: they confirm it is you.") });
    new Setting(c).addButton((b) =>
      b
        .setButtonText(L("Приєднатися", "Join"))
        .setCta()
        .onClick(() => {
          if (!area.value.trim() || !path) return void new Notice(L("Вставте код і вкажіть теку", "Paste the code and give a folder"));
          this.close();
          void this.done(area.value, path);
        }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

/** Someone asks to join: let them in or not (no answer in time is a no). */
class ApproveModal extends Modal {
  private answer = false;
  private done?: (v: boolean) => void;
  private timer?: number;
  constructor(app: App, private req: EnrollRequest & { label: string }) {
    super(app);
  }
  ask(): Promise<boolean> {
    return new Promise((res) => {
      this.done = res;
      this.open();
    });
  }
  override onOpen() {
    const role = this.req.role === "editor" ? "editor" : "reader";
    this.titleEl.setText(L("Впустити до спільної теки?", "Let them into the shared folder?"));
    this.contentEl.createEl("p", { text: L(`«${this.req.name}» просить доступ до «${this.req.label}» — ${roleName(role)}.`, `“${this.req.name}” asks for access to “${this.req.label}” — ${roleName(role)}.`) });
    this.contentEl.createEl("p", { cls: "hromada-hint", text: L("Впускайте лише того, кому ви самі дали код. Без відповіді за хвилину — відмова.", "Let in only someone you gave the code to yourself. No answer within a minute is a no.") });
    new Setting(this.contentEl)
      .addButton((b) => destructive(b.setButtonText(L("Не впускати", "Do not let in")).onClick(() => this.close())))
      .addButton((b) =>
        b
          .setButtonText(L("Впустити", "Let in"))
          .setCta()
          .onClick(() => {
            this.answer = true;
            this.close();
          }),
      );
    this.timer = window.setTimeout(() => this.close(), 80_000);
  }
  override onClose() {
    if (this.timer) window.clearTimeout(this.timer);
    this.contentEl.empty();
    this.done?.(this.answer);
  }
}

/** Who has access: each person, their role and time; the owner changes them here. */
export class AccessModal extends Modal {
  constructor(app: App, private ui: SharedSpaces, private space: Space) {
    super(app);
  }
  override onOpen() {
    this.draw();
  }
  private draw() {
    const c = this.contentEl;
    c.empty();
    const s = this.space, owner = s.record.role === "owner", vault = this.ui.vault();
    this.titleEl.setText(L(`Хто має доступ: «${s.record.label}»`, `Who has access: “${s.record.label}”`));
    c.createEl("p", { text: L(`Тека «${s.record.path}» · ви: ${roleName(s.record.role)}`, `Folder “${s.record.path}” · you: ${roleName(s.record.role)}`) });
    const people = s.people();
    if (!people.length) c.createEl("p", { cls: "hromada-hint", text: owner ? L("Поки нікого. Запросіть когось кодом.", "Nobody yet. Invite someone with a code.") : L("Інших учасників зараз не видно.", "No other members to be seen now.") });
    for (const p of people) {
      const until = p.until ? ` · ${L("до", "until")} ${new Date(p.until).toLocaleDateString()}` : "";
      const row = new Setting(c).setName(`${p.online ? "● " : "○ "}${p.name}`).setDesc(`${roleName(p.role)}${until} · ${p.online ? L("онлайн", "online") : L("офлайн", "offline")}`);
      row.settingEl.addClass(`hromada-person-${p.role}`);
      if (!owner || !vault || p.role === "owner") continue;
      row.addDropdown((d) =>
        d
          .addOption("editor", L("Редагування", "Can edit"))
          .addOption("reader", L("Лише читання", "Read only"))
          .setValue(p.role)
          .onChange(async (v) => {
            await setRole(vault, s, p.dev, v === "reader" ? "reader" : "editor").catch((e) => new Notice(`Hromada: ${(e as Error).message}`));
            this.ui.refresh();
            this.draw();
          }),
      );
      if (p.until)
        row.addButton((b) =>
          b.setButtonText(L("+7 днів", "+7 days")).onClick(async () => {
            await setUntil(vault, s, p.dev, Math.max(p.until!, Date.now()) + 7 * DAY).catch((e) => new Notice(`Hromada: ${(e as Error).message}`));
            this.draw();
          }),
        );
      row.addButton((b) =>
        destructive(b.setButtonText(L("Забрати доступ", "Remove"))).onClick(async () => {
          const yes = await new ConfirmModal(this.app, L("Забрати доступ?", "Remove access?"), L(`«${p.name}» більше не отримуватиме змін і не зможе нічого змінити. Те, що вже скопійовано на його пристрій, там лишиться.`, `“${p.name}” gets no more changes and can change nothing. What is already copied to their device stays there.`), L("Забрати", "Remove"), true).ask();
          if (!yes) return;
          await removeMember(vault, s, p.dev).catch((e) => new Notice(`Hromada: ${(e as Error).message}`));
          this.ui.refresh();
          this.draw();
        }),
      );
    }
    const actions = new Setting(c);
    if (owner) actions.addButton((b) => b.setButtonText(L("Запросити…", "Invite…")).setCta().onClick(() => new InviteSpaceModal(this.app, s).open()));
    // a member may leave; the owner does not (the others would be left without one) - handing over comes later
    if (!owner)
      actions.addButton((b) =>
        destructive(b.setButtonText(L("Вийти з теки…", "Leave the folder…"))).onClick(() => {
          this.close();
          void this.ui.leave(s);
        }),
      );
  }
  override onClose() {
    this.contentEl.empty();
  }
}
