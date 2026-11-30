// The Obsidian plugin: start syncing a vault, connect another computer with a code, and keep the computers in step
// while Obsidian is open. Obsidian's vault events become passes over just those paths (after ~2.5 s of quiet); a full
// pass runs every minute as a safety net. The status bar says what is going on; a click opens a menu with the rest.
import { hostname } from "node:os";
import { FileSystemAdapter, Menu, Notice, Plugin, type TAbstractFile } from "obsidian";
import { nodeOk, selfCheck } from "../core/selfcheck.js";
import { clearOwnLocks, copyWrittenHere, createVaultSync, useConfigDir, joinVaultSync, newCode, openVaultSync, unlinkVaultSync, type VaultOptions, type VaultSync } from "../core/vault.js";

/** The previous instance's close, kept on the window across a plugin reload (an update by BRAT, off and on again): the
 * new instance waits for it before it opens the same folder. */
const closing = window as unknown as { __hromadaSyncClosing?: Promise<unknown> };
import { L, ago, listNames, originalOf } from "./i18n.js";
import { AcceptModal, ConfirmModal, ConflictsModal, InviteModal, StopModal, WelcomeModal } from "./modals.js";
import { HromadaSettingTab } from "./settings.js";

export interface Saved {
  folderId?: string;
  role?: "owner" | "member";
  label?: string;
  /** A short notice when notes arrive from another computer (default on). */
  notify?: boolean;
  /** The user's own relay, for computers that cannot reach each other directly. */
  relay?: { host: string; port: number; token?: string };
  /** This computer's name as the user's other computers see it; set before starting or connecting (the mesh keeps it). */
  deviceName?: string;
  /** Sync trash items already restored here (their trash paths): shown as restored, not offered again. */
  restored?: string[];
}

export default class HromadaSyncPlugin extends Plugin {
  sync?: VaultSync;
  saved: Saved = {};
  status?: HTMLElement;
  /** A safety stop in force (mass_change, root_changed, locked): passes wait for the person's answer. */
  stopped?: { code: string; message: string };
  pending = new Set<string>();
  flushTimer?: number;
  firstPending = 0;
  private shown = new Set<string>();

  get vaultPath(): string | undefined {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : undefined;
  }

  opts(extra: Partial<VaultOptions> = {}): VaultOptions {
    return { onError: this.onError, app: this.manifest.version, ...(this.saved.relay ? { relay: this.saved.relay } : {}), ...(this.saved.deviceName ? { name: this.saved.deviceName } : {}), ...extra };
  }

  conflicts(): number {
    return this.app.vault.getFiles().filter((f) => originalOf(f.path)).length;
  }

  copyWrittenHere(copy: string, note: string): boolean | undefined {
    return this.sync ? copyWrittenHere(this.sync, copy, note) : undefined;
  }

  trashed() {
    return this.sync ? [...this.sync.link.folder.trashed()] : [];
  }

  /** Whether a sync trash item was restored here already. */
  wasRestored(trash: string): boolean {
    return this.saved.restored?.includes(trash) ?? false;
  }

  /** Remembers a restored item; items gone from the sync trash (after 30 days) are forgotten. */
  async markRestored(trash: string) {
    const still = new Set(this.trashed().map((t) => t.trash));
    this.saved.restored = [...(this.saved.restored ?? []).filter((x) => still.has(x)), trash];
    await this.save();
  }

  showStatus() {
    const n = this.conflicts();
    const tail = n ? ` · ⚠ ${n}` : "";
    if (this.stopped) return this.status?.setText(`Hromada ⚠ ${L("зупинено", "stopped")}${tail}`);
    if (!this.sync) return this.status?.setText(`Hromada: ${L("не налаштовано", "not set up")}`);
    const peers = this.sync.link.peers().length;
    this.status?.setText(peers > 0 ? `Hromada ● ${peers} · ${L("оновлено", "updated")} ${ago(this.sync.activity.lastChange)}${tail}` : `Hromada ○ ${L("немає з'єднання", "not connected")}${tail}`);
  }

  override async onload(): Promise<void> {
    useConfigDir(this.app.vault.configDir);
    this.status = this.addStatusBarItem();
    if (!nodeOk()) {
      this.status.setText(`Hromada: ${L("застарілий Obsidian (Node)", "Obsidian too old (Node)")}`);
      return;
    }
    this.saved = ((await this.loadData()) as Saved | null) ?? {};
    this.addSettingTab(new HromadaSettingTab(this.app, this));
    this.status.addClass("mod-clickable");
    this.status.onClickEvent((e) => this.menu(e));
    this.addRibbonIcon("refresh-cw", "Hromada Sync", (e) => this.menu(e));
    this.addCommand({ id: "sync-now", name: L("Синхронізувати зараз", "Sync now"), callback: () => void this.pass() });
    this.addCommand({ id: "add-computer", name: L("Підключити ще один комп'ютер", "Connect one more computer"), callback: () => this.invite() });
    this.addCommand({ id: "conflicts", name: L("Конфлікти й кошик", "Conflicts and the trash"), callback: () => new ConflictsModal(this.app, this).open() });
    this.addCommand({ id: "start", name: L("Почати або підключити синхронізацію", "Start or connect sync"), callback: () => this.welcome() });
    this.addCommand({
      id: "self-check",
      name: L("Самоперевірка", "Self-check"),
      callback: async () => {
        const r = await selfCheck();
        new Notice(`Hromada self-check ${r.ok ? "passed" : "failed"}\n${r.steps.join("\n")}${r.error ? `\n${r.error}` : ""}`, 15_000);
      },
    });
    this.registerEvent(this.app.vault.on("create", (f: TAbstractFile) => this.changed(f.path)));
    this.registerEvent(this.app.vault.on("modify", (f: TAbstractFile) => this.changed(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f: TAbstractFile) => this.changed(f.path)));
    this.registerEvent(this.app.vault.on("rename", (f: TAbstractFile, old: string) => this.changed(f.path, old)));
    this.registerInterval(window.setInterval(() => this.showStatus(), 2000));
    this.showStatus();
    this.app.workspace.onLayoutReady(() => void this.reopen().then(() => (this.sync || this.saved.folderId ? undefined : this.welcome())));
  }

  override onunload(): void {
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    // Obsidian does not wait for this: the next instance waits for `closing` before it opens the same folder
    closing.__hromadaSyncClosing = (this.sync?.close() ?? Promise.resolve()).catch(() => undefined);
    this.sync = undefined;
  }

  /** The status bar's and the ribbon's menu: the state, and what can be done from it. */
  menu(evt: MouseEvent) {
    const m = new Menu();
    const peers = this.sync?.link.peers().length ?? 0;
    const state = this.stopped
      ? L("Синхронізацію зупинено — потрібне ваше рішення", "Sync stopped: your answer is needed")
      : this.sync
        ? peers
          ? L(`Підключено: ${peers} · оновлено ${ago(this.sync.activity.lastChange)}`, `Connected: ${peers} · updated ${ago(this.sync.activity.lastChange)}`)
          : L("Немає з'єднання з іншими комп'ютерами", "Not connected to the other computers")
        : L("Синхронізацію не налаштовано", "Sync is not set up");
    m.addItem((i) => i.setTitle(state).setIcon(this.stopped ? "alert-triangle" : peers ? "check-circle" : "circle").setDisabled(!this.stopped).onClick(() => this.resume()));
    for (const p of this.sync?.activity.peers ?? []) m.addItem((i) => i.setTitle(`${p.name} · Hromada ${p.app}`).setIcon("monitor").setDisabled(true));
    m.addSeparator();
    if (!this.sync) m.addItem((i) => i.setTitle(L("Почати або підключити…", "Start or connect…")).setIcon("play").onClick(() => this.welcome()));
    else {
      m.addItem((i) => i.setTitle(L("Синхронізувати зараз", "Sync now")).setIcon("refresh-cw").onClick(() => void this.pass()));
      if (this.sync.role === "owner") m.addItem((i) => i.setTitle(L("Підключити ще один комп'ютер…", "Connect one more computer…")).setIcon("plus").onClick(() => this.invite()));
      const n = this.conflicts();
      m.addItem((i) => i.setTitle(n ? L(`Конфлікти (${n}) і кошик…`, `Conflicts (${n}) and the trash…`) : L("Кошик синхронізації…", "Sync trash…")).setIcon(n ? "alert-triangle" : "trash").onClick(() => new ConflictsModal(this.app, this).open()));
    }
    m.addItem((i) => i.setTitle(L("Налаштування…", "Settings…")).setIcon("settings").onClick(() => this.openSettings()));
    m.showAtMouseEvent(evt);
  }

  openSettings() {
    const s = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (!s) return;
    s.open();
    s.openTabById(this.manifest.id);
  }

  welcome() {
    if (this.sync) return this.openSettings();
    new WelcomeModal(
      this.app,
      this.saved.deviceName ?? hostname(),
      async (name) => {
        this.saved.deviceName = name;
        await this.save();
      },
      () => void this.create(),
      (code) => void this.join(code),
    ).open();
  }

  invite() {
    const sync = this.sync;
    if (!sync) return this.welcome();
    if (sync.role !== "owner") return void new Notice(L("Коди видає комп'ютер, на якому синхронізацію почали.", "Codes come from the computer where sync was started."));
    new InviteModal(this.app, () => newCode(sync), sync.activity).open();
  }

  /** A sync just started or opened: notices for notes that arrive, the status at once. */
  attach(sync: VaultSync) {
    this.sync = sync;
    this.stopped = undefined;
    sync.activity.on((e) => {
      this.showStatus();
      if (e.kind === "received" && e.paths?.length && this.saved.notify !== false) new Notice(L("Hromada: отримано ", "Hromada: received ") + listNames(e.paths), 4000);
      if (e.kind === "peer_on") new Notice(L("Hromada: підключився ", "Hromada: connected ") + (e.peer ?? ""), 3000);
    });
    this.showStatus();
  }

  async save() {
    await this.saveData(this.saved);
  }

  async reopen(confirmRoot = false) {
    const vault = this.vaultPath;
    if (!this.saved.folderId || !this.saved.role || !vault) return;
    try {
      // a previous instance of this plugin in this window (reloaded by an update, or turned off and on) closes first;
      // whatever it could not release, with this process's own PID, is stale
      await closing.__hromadaSyncClosing;
      await clearOwnLocks(vault);
      const saved = { folderId: this.saved.folderId, role: this.saved.role, ...(this.saved.label ? { label: this.saved.label } : {}) };
      this.attach(await openVaultSync(vault, saved, this.opts(confirmRoot ? { confirmRoot: true } : {})));
    } catch (e) {
      this.handle(e);
    }
  }

  async create() {
    const vault = this.vaultPath;
    if (!vault || this.sync) return;
    try {
      this.status?.setText(`Hromada: ${L("запуск…", "starting…")}`);
      const label = this.app.vault.getName();
      const { sync, code } = await createVaultSync(vault, label, this.opts());
      this.saved = { ...this.saved, folderId: sync.folderId, role: "owner", label };
      await this.save();
      this.attach(sync);
      let first: string | undefined = code;
      new InviteModal(
        this.app,
        () => {
          const c = first ?? newCode(sync);
          first = undefined;
          return c;
        },
        sync.activity,
      ).open();
    } catch (e) {
      this.handle(e);
    }
  }

  async join(code: string) {
    const vault = this.vaultPath;
    if (!vault || this.sync) return;
    try {
      this.status?.setText(`Hromada: ${L("підключення…", "connecting…")}`);
      const local = this.app.vault.getFiles().length;
      const sync = await joinVaultSync(vault, code, { ...this.opts(), confirm: (offer) => new AcceptModal(this.app, offer, local).ask() });
      this.saved = { ...this.saved, folderId: sync.folderId, role: "member" };
      await this.save();
      this.attach(sync);
      new Notice(L("Підключено. Нотатки надходять.", "Connected. Notes are arriving."), 6000);
    } catch (e) {
      if ((e as { code?: string }).code === "declined") {
        new Notice(L("Запрошення відхилено: нічого не записано.", "Invitation declined: nothing was written."));
        this.showStatus();
        return;
      }
      this.handle(e);
    }
  }

  /** Stops syncing this vault here: the notes stay, this computer's keys and log go. */
  async unlink() {
    const vault = this.vaultPath;
    if (!vault) return;
    const yes = await new ConfirmModal(this.app, L("Від'єднати це сховище?", "Unlink this vault?"), L("Синхронізація цього сховища на цьому комп'ютері зупиниться. Усі нотатки лишаться на місці. Щоб підключити знову, знадобиться новий код.", "Sync of this vault stops on this computer. All notes stay. To connect again you will need a new code."), L("Від'єднати", "Unlink"), true).ask();
    if (!yes) return;
    await unlinkVaultSync(vault, this.sync);
    this.sync = undefined;
    this.stopped = undefined;
    this.saved = { ...(this.saved.notify !== undefined ? { notify: this.saved.notify } : {}), ...(this.saved.relay ? { relay: this.saved.relay } : {}) };
    await this.save();
    this.showStatus();
    new Notice(L("Від'єднано. Нотатки на місці.", "Unlinked. The notes are where they were."));
  }

  /** The relay changed: the mesh opens again with it. */
  async applyRelay(relay?: { host: string; port: number; token?: string }) {
    if (relay) this.saved.relay = relay;
    else delete this.saved.relay;
    await this.save();
    if (this.sync) {
      await this.sync.close().catch(() => undefined);
      this.sync = undefined;
      await this.reopen();
    }
  }

  onError = (e: unknown) => {
    const code = (e as { code?: string })?.code;
    if (code === "mass_change" || code === "root_changed" || code === "locked") this.handle(e);
    else console.warn("[hromada-sync]", e);
  };

  /** What went wrong, told plainly - the safety stops as a choice, the safe one first. */
  handle(e: unknown) {
    const code = (e as { code?: string })?.code ?? "error";
    const message = (e as Error)?.message ?? String(e);
    console.error("[hromada-sync]", e);
    if (code === "mass_change" || code === "root_changed" || code === "locked") {
      this.stopped = { code, message };
      this.showStatus();
      if (this.shown.has(code)) return;
      this.shown.add(code);
      const done = () => this.shown.delete(code);
      if (code === "mass_change")
        new StopModal(this.app, L("Синхронізацію призупинено", "Sync paused"), L("Зникло або змінилося дуже багато нотаток одразу. Щоб це випадково не стерло їх на інших комп'ютерах, нічого не відправлено.", "A great many notes vanished or changed at once. So that this cannot wipe them on the other computers, nothing was sent."), message, L("Залишити на паузі", "Keep paused"), L("Я справді це зробив — продовжити", "I really did this — go on"), () => void this.confirmMass().finally(done), done).open();
      else if (code === "root_changed")
        new StopModal(this.app, L("Тека сховища змінилася", "The vault's folder changed"), L("Тека сховища вже не та, що синхронізувалась (диск від'єднано, теку перенесено або відновлено з копії). Поки ви не вирішите, синхронізація стоїть і нічого не видаляє.", "The vault's folder is not the one that was synced (a disk unplugged, the folder moved or restored). Until you decide, sync waits and deletes nothing."), message, L("Почекати", "Wait"), L("Це та сама тека — продовжити", "It is the same folder — go on"), () => void this.reopen(true).finally(done), done).open();
      else
        new StopModal(this.app, L("Сховище синхронізує інша програма", "Another program syncs this vault"), L("Це сховище вже веде інший процес (інше вікно Obsidian або фонова програма Hromada). Два процеси ніколи не пишуть одну теку.", "Another process runs this vault (another Obsidian window or the background Hromada app). Two processes never write one folder."), message, L("Залишити як є", "Leave it"), L("Перевірити знову", "Check again"), () => void this.reopen().finally(done), done).open();
      return;
    }
    this.showStatus();
    new Notice(`Hromada Sync: ${message}`, 10_000);
  }

  resume() {
    if (!this.stopped) return;
    const e = Object.assign(new Error(this.stopped.message), { code: this.stopped.code });
    this.shown.delete(this.stopped.code);
    this.handle(e);
  }

  async confirmMass() {
    if (!this.sync) return;
    try {
      await this.sync.link.syncNow({ confirmMass: true });
      this.stopped = undefined;
      this.showStatus();
      new Notice(L("Підтверджено. Зміни відправлено.", "Confirmed. The changes are sent."));
    } catch (e) {
      this.handle(e);
    }
  }

  /** A path Obsidian saw change: ~2.5 s of quiet (at most 10 s after the first), then one pass over those paths. */
  changed(...paths: string[]) {
    if (!this.sync) return;
    for (const p of paths) this.pending.add(p);
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    if (!this.firstPending) this.firstPending = Date.now();
    const wait = Math.max(0, Math.min(2500, this.firstPending + 10_000 - Date.now()));
    this.flushTimer = window.setTimeout(() => {
      this.firstPending = 0;
      const list = [...this.pending];
      this.pending.clear();
      void this.pass(list);
    }, wait);
  }

  async pass(paths?: string[]) {
    if (!this.sync || this.stopped) return void this.showStatus();
    try {
      await this.sync.link.syncNow(paths ? { paths } : {});
      this.showStatus();
    } catch (e) {
      this.handle(e);
    }
  }
}

export { selfCheck };
// for scripts/load-check.mjs: the core as bundled, driven without Obsidian
export { clearOwnLocks, createVaultSync, decodeCode, useConfigDir, joinVaultSync, newCode, openVaultSync, unlinkVaultSync } from "../core/vault.js";
export { joinMesh } from "hromada/mesh";
