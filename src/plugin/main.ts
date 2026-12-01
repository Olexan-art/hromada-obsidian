// The Obsidian plugin: start syncing a vault, connect another computer with a code, and keep the computers in step
// while Obsidian is open. Obsidian's vault events become passes over just those paths (after ~2.5 s of quiet); a full
// pass runs every minute as a safety net. The status bar says what is going on; a click opens a menu with the rest.
import { hostname, networkInterfaces } from "node:os";
import { FileSystemAdapter, Notice, Plugin, type TAbstractFile, TFile } from "obsidian";
import { nodeOk, selfCheck } from "../core/selfcheck.js";
import { clearOwnLocks, copyWrittenHere, createVaultSync, useConfigDir, joinVaultSync, newCode, openVaultSync, unlinkVaultSync, type VaultOptions, type VaultSync } from "../core/vault.js";
import { syncPersonalIgnore } from "../core/spaces.js";
import { SharedSpaces } from "./spaces.js";

/** The previous instance's close, kept on the window across a plugin reload (an update by BRAT, off and on again): the
 * new instance waits for it before it opens the same folder. */
const closing = window as unknown as { __hromadaSyncClosing?: Promise<unknown> };
import { L, listNames, originalOf } from "./i18n.js";
import { HistoryModal, historyNames } from "./history.js";
import { LiveEditors } from "./live.js";
import { type Computer, drawStatus, openMenu } from "./status.js";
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
  /** Sync paused on this computer by the person (kept across restarts). */
  paused?: boolean;
  /** The other computers seen online, by name: their version and when (for the menu, also when they are off). */
  seen?: Record<string, { app?: string; at: number }>;
  /** Reachable from the internet through the router (UPnP / NAT-PMP); default on. */
  internet?: boolean;
  /** This computer's public address the router does not tell (dynamic DNS, a forwarded port): "host:port". */
  announce?: string;
  /** The other computers' names by their replica (principal), for the history when they are off. */
  names?: Record<string, string>;
}

/** This computer's addresses on its networks, in one string: it changes with the network (Wi-Fi, a hotspot, a cable). */
function netSignature(): string {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.internal && (a.family === "IPv4" || !a.address.startsWith("fe80"))) out.push(a.address);
  return out.sort().join(",");
}

export default class HromadaSyncPlugin extends Plugin {
  sync?: VaultSync;
  /** Live editing of open notes with the other computers (0.2). */
  live?: LiveEditors;
  /** 0.3.0: folders shared with other people, each with its own mesh, sync and live editing. */
  spaces = new SharedSpaces(this);
  saved: Saved = {};
  status?: HTMLElement;
  /** A safety stop in force (mass_change, root_changed, locked): passes wait for the person's answer. */
  stopped?: { code: string; message: string };
  pending = new Set<string>();
  flushTimer?: number;
  firstPending = 0;
  private shown = new Set<string>();
  /** Passes running now, and when files last moved: the status bar turns busy for a moment. */
  private running = 0;
  private movedAt = 0;
  private seenSavedAt = 0;

  get paused(): boolean {
    return this.saved.paused === true;
  }

  get version(): string {
    return this.manifest.version;
  }

  busy(): boolean {
    return this.running > 0 || Date.now() - this.movedAt < 2500;
  }

  /** Every other computer seen: online now (with the status it told) or when it was last online. */
  computers(): Computer[] {
    this.saved.seen ??= {};
    const seen = this.saved.seen;
    const now = Date.now();
    const online = new Set<string>();
    if (this.sync) {
      const live = new Set(this.sync.link.peers().map((p) => p.dev));
      for (const m of this.sync.mesh.members()) if (live.has(m.dev) && m.name) online.add(m.name);
      for (const p of this.sync.activity.peers) online.add(p.name);
      let fresh = false;
      for (const name of online) {
        const app = this.sync.activity.peers.find((p) => p.name === name)?.app ?? seen[name]?.app;
        if (!seen[name]) fresh = true;
        seen[name] = { ...(app ? { app } : {}), at: now };
      }
      // remembered for the menu when they are off: written when one is new, else at most once a minute
      if (fresh || now - this.seenSavedAt > 60_000) {
        this.seenSavedAt = now;
        void this.save();
      }
    }
    return Object.entries(seen)
      .map(([name, v]) => ({ name, online: online.has(name), ...(v.app ? { app: v.app } : {}), lastSeen: v.at }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  /** Asks the router again, tells the others, dials who is apart (hromada does it by itself within 30 s otherwise). */
  reconnect(why: string) {
    if (this.paused) return;
    // the personal mesh and every shared folder's own
    const meshes = [this.sync?.mesh, ...this.spaces.spaces.map((s) => s.mesh)].filter((m) => m !== undefined);
    if (!meshes.length) return;
    console.debug(`[hromada-sync] reconnecting now (${why})`);
    for (const m of meshes) void m.reconnectNow().catch(() => undefined);
  }

  inShared(path: string): boolean {
    return this.spaces.contains(path);
  }

  endLive() {
    this.live?.close();
    this.live = undefined;
  }

  /** Notes edited live now, with the names of the other computers in each. */
  liveNotes(): { path: string; with: string[] }[] {
    const sync = this.sync;
    if (!this.live || !sync) return [];
    const names = new Map(sync.mesh.members().map((m) => [m.dev, m.name]));
    return this.live.sessions((d) => names.get(d) ?? d.slice(0, 8));
  }

  /** The history of a note: every version, who and when, and what changed. */
  history(path?: string) {
    const sync = this.sync;
    const file = path ? this.app.vault.getFileByPath(path) : this.app.workspace.getActiveFile();
    if (!file) return void new Notice(L("Відкрийте нотатку, щоб побачити її історію.", "Open a note to see its history."));
    if (!sync) return void new Notice(L("Історія з'явиться, коли синхронізацію буде налаштовано.", "The history comes once sync is set up."));
    this.saved.names ??= {};
    const before = JSON.stringify(this.saved.names);
    const names = historyNames(sync, this.saved.deviceName ?? sync.mesh.name, this.saved.names);
    if (JSON.stringify(this.saved.names) !== before) void this.save();
    new HistoryModal(this.app, file, sync, names).open();
  }

  openConflicts() {
    new ConflictsModal(this.app, this).open();
  }

  /** Stops syncing on this computer until resumed (kept across restarts): nothing is sent or taken. */
  async pause() {
    this.saved.paused = true;
    await this.save();
    const s = this.sync;
    this.sync = undefined;
    this.endLive();
    await s?.close().catch(() => undefined);
    await this.spaces.pause();
    this.showStatus();
    new Notice(L("Синхронізацію на цьому комп'ютері поставлено на паузу.", "Sync is paused on this computer."));
  }

  async unpause() {
    this.saved.paused = false;
    await this.save();
    await this.reopen();
    await this.spaces.open();
    this.showStatus();
    if (this.sync || this.spaces.spaces.length) new Notice(L("Синхронізацію продовжено.", "Sync resumed."));
  }

  get vaultPath(): string | undefined {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : undefined;
  }

  opts(extra: Partial<VaultOptions> = {}): VaultOptions {
    return { onError: this.onError, hold: (p: string) => this.live?.hub.held(p) ?? false, app: this.manifest.version, ...(this.saved.relay ? { relay: this.saved.relay } : {}), ...(this.saved.deviceName ? { name: this.saved.deviceName } : {}), ...(this.saved.internet === false ? { internet: false } : {}), ...(this.saved.announce ? { announce: [this.saved.announce] } : {}), ...extra };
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
    if (this.status) drawStatus(this.status, this);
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
    this.spaces.register();
    this.status.addClass("mod-clickable");
    this.status.onClickEvent((e) => openMenu(e, this));
    this.addRibbonIcon("refresh-cw", "Hromada Sync", (e) => openMenu(e, this));
    this.addCommand({ id: "sync-now", name: L("Синхронізувати зараз", "Sync now"), callback: () => void this.pass() });
    this.addCommand({ id: "add-computer", name: L("Підключити ще один комп'ютер", "Connect one more computer"), callback: () => this.invite() });
    this.addCommand({ id: "conflicts", name: L("Конфлікти й кошик", "Conflicts and the trash"), callback: () => this.openConflicts() });
    this.addCommand({ id: "history", name: L("Історія цієї нотатки", "History of this note"), callback: () => this.history() });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || !this.sync || this.spaces.contains(file.path)) return;
        menu.addItem((i) => i.setTitle(L("Історія змін (Hromada)", "Version history (Hromada)")).setIcon("history").onClick(() => this.history(file.path)));
      }),
    );
    this.addCommand({ id: "pause", name: L("Пауза або продовження синхронізації", "Pause or resume sync"), callback: () => void (this.paused ? this.unpause() : this.pause()) });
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
    // back at once after a wake or a change of network (Wi-Fi to a hotspot, another office): the browser's "online",
    // a different set of this computer's addresses, or a jump of the clock (the computer slept)
    this.registerDomEvent(window, "online", () => this.reconnect("online"));
    let lastNet = netSignature();
    let lastTick = Date.now();
    this.registerInterval(
      window.setInterval(() => {
        const now = Date.now();
        const slept = now - lastTick > 30_000;
        lastTick = now;
        const net = netSignature();
        if (net !== lastNet || slept) {
          lastNet = net;
          this.reconnect(slept ? "wake" : "network");
        }
      }, 5000),
    );
    this.showStatus();
    // the previous instance of this plugin in this window (reloaded by an update, off and on) closes first - the personal
    // sync and the shared folders alike, also on a computer that has only shared folders
    this.app.workspace.onLayoutReady(() =>
      void (async () => {
        await closing.__hromadaSyncClosing;
        await this.reopen();
        await this.spaces.open();
        if (!this.sync && !this.saved.folderId && !this.spaces.spaces.length) this.welcome();
      })(),
    );
  }

  override onunload(): void {
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    // Obsidian does not wait for this: the next instance waits for `closing` before it opens the same folder
    this.endLive();
    closing.__hromadaSyncClosing = Promise.all([this.sync?.close(), this.spaces.close()]).catch(() => undefined);
    this.sync = undefined;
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
    this.live?.close();
    this.live = new LiveEditors(
      this.app,
      this,
      sync,
      this.saved.deviceName ?? sync.mesh.name,
      (dev) => sync.mesh.members().find((m) => m.dev === dev)?.name ?? dev.slice(0, 8),
      (path) => this.history(path),
      "",
      (path) => this.spaces.contains(path),
    );
    this.stopped = undefined;
    sync.activity.on((e) => {
      if (e.kind === "sent" || e.kind === "received" || e.kind === "removed") this.movedAt = Date.now();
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
    if (!this.saved.folderId || !this.saved.role || !vault || this.paused) return;
    try {
      // a previous instance of this plugin in this window (reloaded by an update, or turned off and on) closes first;
      // whatever it could not release, with this process's own PID, is stale
      await closing.__hromadaSyncClosing;
      await clearOwnLocks(vault);
      await syncPersonalIgnore(vault);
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
      await syncPersonalIgnore(vault);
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
      await syncPersonalIgnore(vault);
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
    this.endLive();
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
      this.endLive();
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
  changed(...all: string[]) {
    // 0.3.0: a path in a shared folder is that folder's (both sides of a move across its edge are seen)
    const paths = all.filter((p) => !this.spaces.changed(p));
    if (!this.sync || !paths.length) return;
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
    if (!paths) void this.spaces.passAll();
    if (!this.sync || this.stopped) return void this.showStatus();
    this.running++;
    this.showStatus();
    try {
      await this.sync.link.syncNow(paths ? { paths } : {});
    } catch (e) {
      this.handle(e);
    } finally {
      this.running--;
      this.showStatus();
    }
  }
}

export { selfCheck };
// for scripts/load-check.mjs: the core as bundled, driven without Obsidian
export { clearOwnLocks, createVaultSync, decodeCode, useConfigDir, joinVaultSync, newCode, openVaultSync, unlinkVaultSync } from "../core/vault.js";
export { joinMesh } from "hromada/mesh";
export { LiveHub, textHash } from "../core/live.js";
