// The Obsidian plugin, step 2.1 (first cut): start syncing this vault, connect another computer with a code, keep
// syncing while Obsidian is open. Obsidian's vault events become passes over just those paths; a full pass runs every
// minute as a safety net. The status bar says what is going on.
import { type App, FileSystemAdapter, Modal, Notice, Plugin, PluginSettingTab, Setting, type TAbstractFile } from "obsidian";
import { nodeOk, selfCheck } from "../core/selfcheck.js";
import { createVaultSync, joinVaultSync, newCode, openVaultSync, type VaultSync } from "../core/vault.js";

interface Saved {
  folderId: string;
  role: "owner" | "member";
  label?: string;
  /** Show a short notice when notes arrive from another computer (default on). */
  notify?: boolean;
}

/** "12 s ago", "3 min ago", "at 14:05". */
export function ago(t: number, now = Date.now()): string {
  if (!t) return uk ? "ще нічого" : "nothing yet";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return uk ? "щойно" : "just now";
  if (s < 60) return uk ? `${s} с тому` : `${s} s ago`;
  if (s < 3600) return uk ? `${Math.round(s / 60)} хв тому` : `${Math.round(s / 60)} min ago`;
  const d = new Date(t);
  return (uk ? "о " : "at ") + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
const listNames = (paths: string[]) => (paths.length <= 3 ? paths.map((p) => "«" + p.replace(/.md$/, "") + "»").join(", ") : (uk ? `${paths.length} файлів` : `${paths.length} files`));

const uk = (() => {
  try {
    return (window.localStorage.getItem("language") ?? "").startsWith("uk");
  } catch {
    return false;
  }
})();
const T = {
  idle: uk ? "Hromada: не налаштовано" : "Hromada: not set up",
  synced: (n: number) => (n > 0 ? (uk ? `Hromada: підключено (${n})` : `Hromada: connected (${n})`) : uk ? "Hromada: немає з'єднання" : "Hromada: not connected"),
  syncing: uk ? "Hromada: синхронізація…" : "Hromada: syncing…",
  stopped: (c: string) => (uk ? `Hromada: зупинено (${c})` : `Hromada: stopped (${c})`),
  oldNode: uk ? "Hromada: застарілий Node" : "Hromada: Node too old",
  create: uk ? "Почати синхронізацію цього сховища" : "Start syncing this vault",
  join: uk ? "Підключити це сховище за кодом" : "Connect this vault with a code",
  code: uk ? "Показати код для нового комп'ютера" : "Show a code for another computer",
  now: uk ? "Синхронізувати зараз" : "Sync now",
  check: uk ? "Самоперевірка (мережа й синхронізація в тимчасовій теці)" : "Self-check (mesh and sync in a temporary folder)",
};

export default class HromadaSyncPlugin extends Plugin {
  sync?: VaultSync;
  status?: HTMLElement;
  pending = new Set<string>();
  flushTimer?: number;
  firstPending = 0;

  get vaultPath(): string | undefined {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : undefined;
  }

  setStatus(text: string) {
    this.status?.setText(text);
  }

  showStatus() {
    if (!this.sync) return this.setStatus(T.idle);
    const n = this.sync.link.peers().length;
    const when = this.sync.activity.lastChange;
    this.setStatus(n > 0 ? `Hromada ● ${n} · ${uk ? "оновлено" : "updated"} ${ago(when)}` : `Hromada ○ ${uk ? "немає з'єднання" : "not connected"}`);
  }

  saved?: Saved;
  /** A sync just started or opened: listen to what it does (notices for notes that arrive, the status at once). */
  attach(sync: VaultSync) {
    this.sync = sync;
    sync.activity.on((e) => {
      this.showStatus();
      if (e.kind === "received" && e.paths?.length && this.saved?.notify !== false) new Notice((uk ? "Hromada: отримано " : "Hromada: received ") + listNames(e.paths), 4000);
      if (e.kind === "peer_on") new Notice((uk ? "Hromada: підключився " : "Hromada: connected ") + (e.peer ?? ""), 3000);
    });
    this.showStatus();
  }

  openSettings() {
    const s = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (!s) return this.home();
    s.open();
    s.openTabById(this.manifest.id);
  }

  override async onload(): Promise<void> {
    this.status = this.addStatusBarItem();
    if (!nodeOk()) {
      this.setStatus(T.oldNode);
      return;
    }
    this.setStatus(T.idle);
    this.addSettingTab(new HromadaSettingTab(this.app, this));
    this.addCommand({ id: "create", name: T.create, callback: () => this.create() });
    this.addCommand({ id: "join", name: T.join, callback: () => new CodeModal(this.app, (code) => this.join(code)).open() });
    this.addCommand({ id: "code", name: T.code, callback: () => this.showCode() });
    this.addCommand({ id: "sync-now", name: T.now, callback: () => this.pass() });
    this.addCommand({
      id: "self-check",
      name: T.check,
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
    // one place to start: the ribbon icon, and the same window on the first start of a vault not set up yet
    this.addRibbonIcon("refresh-cw", "Hromada Sync", () => this.home());
    this.status.addClass("mod-clickable");
    this.status.onClickEvent(() => this.openSettings());
    this.app.workspace.onLayoutReady(() => void this.reopen().then(() => (this.sync ? undefined : this.home())));
  }

  /** Not set up: the welcome window (start, or connect with a code). Set up: a code for the next computer. */
  home() {
    if (this.sync) return this.sync.role === "owner" ? this.showCode() : new Notice(T.synced(this.sync.link.peers().length));
    new WelcomeModal(this.app, () => void this.create(), (code) => void this.join(code)).open();
  }

  override async onunload(): Promise<void> {
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    await this.sync?.close().catch(() => undefined);
    this.sync = undefined;
  }

  onError = (e: unknown) => console.warn("[hromada-sync]", e);

  async reopen() {
    const saved = (await this.loadData()) as Saved | null;
    const vault = this.vaultPath;
    if (!saved?.folderId || !vault) return;
    try {
      this.saved = saved;
      this.attach(await openVaultSync(vault, saved, { onError: this.onError, app: this.manifest.version }));
    } catch (e) {
      this.fail(e);
    }
  }

  fail(e: unknown) {
    const code = (e as { code?: string })?.code ?? "error";
    this.setStatus(T.stopped(code));
    new Notice(`Hromada Sync: ${(e as Error)?.message ?? String(e)}`, 12_000);
    console.error("[hromada-sync]", e);
  }

  async create() {
    const vault = this.vaultPath;
    if (!vault || this.sync) return void new Notice(this.sync ? (uk ? "Це сховище вже синхронізується" : "This vault syncs already") : "Desktop only");
    try {
      this.setStatus(T.syncing);
      const label = this.app.vault.getName();
      const { sync, code } = await createVaultSync(vault, label, { onError: this.onError, app: this.manifest.version });
      this.saved = { folderId: sync.folderId, role: "owner", label };
      await this.saveData(this.saved);
      this.attach(sync);
      new CodeShowModal(this.app, code).open();
    } catch (e) {
      this.fail(e);
    }
  }

  showCode() {
    if (!this.sync) return void new Notice(T.idle);
    try {
      new CodeShowModal(this.app, newCode(this.sync)).open();
    } catch (e) {
      this.fail(e);
    }
  }

  async join(code: string) {
    const vault = this.vaultPath;
    if (!vault || this.sync) return void new Notice(this.sync ? (uk ? "Це сховище вже синхронізується" : "This vault syncs already") : "Desktop only");
    try {
      this.setStatus(uk ? "Hromada: підключення…" : "Hromada: connecting…");
      const sync = await joinVaultSync(vault, code, { onError: this.onError, app: this.manifest.version });
      this.saved = { folderId: sync.folderId, role: "member" };
      await this.saveData(this.saved);
      this.attach(sync);
      new Notice(uk ? "Підключено. Нотатки надходять." : "Connected. Notes are arriving.", 8000);
    } catch (e) {
      this.fail(e);
    }
  }

  /** A path Obsidian saw change: gathered for a second, then one pass over just those paths. */
  changed(...paths: string[]) {
    if (!this.sync) return;
    for (const p of paths) this.pending.add(p);
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    // ~2.5 s of quiet: while someone types, a note is saved every second or two, and each pass sent a version that the
    // other computer then kept in its trash; a pause in typing sends it (at most 10 s after the first change)
    if (!this.firstPending) this.firstPending = Date.now();
    const wait = Math.max(0, Math.min(2500, this.firstPending + 10_000 - Date.now()));
    this.flushTimer = window.setTimeout(() => {
      this.firstPending = 0;
      void this.pass(this.takePending());
    }, wait);
  }
  takePending(): string[] {
    const out = [...this.pending];
    this.pending.clear();
    return out;
  }

  async pass(paths?: string[]) {
    if (!this.sync) return;
    this.setStatus(T.syncing);
    try {
      await this.sync.link.syncNow(paths ? { paths } : {});
      this.showStatus();
    } catch (e) {
      this.fail(e);
    }
  }
}

class CodeShowModal extends Modal {
  constructor(app: App, private code: string) {
    super(app);
  }
  override onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: uk ? "Код для іншого комп'ютера" : "A code for another computer" });
    contentEl.createEl("p", { text: uk ? "Діє 10 хвилин і спрацьовує один раз. На іншому комп'ютері: відкрийте порожнє сховище, увімкніть Hromada Sync і виконайте команду «Підключити це сховище за кодом»." : "Valid for 10 minutes, works once. On the other computer: open an empty vault, enable Hromada Sync and run “Connect this vault with a code”." });
    const area = contentEl.createEl("textarea", { text: this.code });
    area.setAttr("readonly", "true");
    area.style.width = "100%";
    area.style.minHeight = "90px";
    area.style.fontFamily = "var(--font-monospace)";
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(uk ? "Копіювати" : "Copy")
        .setCta()
        .onClick(async () => {
          await navigator.clipboard.writeText(this.code);
          new Notice(uk ? "Код скопійовано" : "Code copied");
        }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

/** The first window: start syncing this vault here, or connect it to a computer that syncs already. */
class WelcomeModal extends Modal {
  constructor(app: App, private start: () => void, private connect: (code: string) => void) {
    super(app);
  }
  override onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: uk ? "Hromada Sync" : "Hromada Sync" });
    contentEl.createEl("p", { text: uk ? "Синхронізація цього сховища між вашими комп'ютерами: без сервера, без хмари, без акаунта." : "Sync this vault between your own computers: no server, no cloud, no account." });
    contentEl.createEl("h4", { text: uk ? "Перший комп'ютер" : "The first computer" });
    contentEl.createEl("p", { cls: "setting-item-description", text: uk ? "Почніть тут — і отримаєте код для інших комп'ютерів." : "Start here and get a code for your other computers." });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(uk ? "Почати синхронізацію цього сховища" : "Start syncing this vault")
        .setCta()
        .onClick(() => {
          this.close();
          this.start();
        }),
    );
    contentEl.createEl("h4", { text: uk ? "Інший комп'ютер" : "Another computer" });
    contentEl.createEl("p", { cls: "setting-item-description", text: uk ? "Вставте код із комп'ютера, де синхронізацію вже запущено. Краще — у порожнє сховище." : "Paste the code from the computer where sync is running. An empty vault is best." });
    const area = contentEl.createEl("textarea", { attr: { placeholder: "hromada-sync:…" } });
    area.style.width = "100%";
    area.style.minHeight = "70px";
    area.style.fontFamily = "var(--font-monospace)";
    new Setting(contentEl).addButton((b) =>
      b.setButtonText(uk ? "Підключити за кодом" : "Connect with the code").onClick(() => {
        if (!area.value.trim()) return void new Notice(uk ? "Спершу вставте код" : "Paste the code first");
        this.close();
        this.connect(area.value);
      }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

class CodeModal extends Modal {
  constructor(app: App, private done: (code: string) => void) {
    super(app);
  }
  override onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: uk ? "Підключити за кодом" : "Connect with a code" });
    contentEl.createEl("p", { text: uk ? "Вставте код з комп'ютера, де синхронізацію вже запущено. Файли цього сховища не зникнуть: однакові зіллються, різні стануть конфліктними копіями." : "Paste the code from the computer where sync is running. This vault's files are kept: equal ones merge, different ones become conflict copies." });
    const area = contentEl.createEl("textarea");
    area.style.width = "100%";
    area.style.minHeight = "90px";
    area.style.fontFamily = "var(--font-monospace)";
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(uk ? "Підключити" : "Connect")
        .setCta()
        .onClick(() => {
          this.close();
          this.done(area.value);
        }),
    );
  }
  override onClose() {
    this.contentEl.empty();
  }
}

export { selfCheck };
// for scripts/load-check.mjs: the core as bundled, driven without Obsidian
export { createVaultSync, joinVaultSync } from "../core/vault.js";

/** Settings -> Hromada Sync: the state in plain words, and the one or two things to do from it. */
class HromadaSettingTab extends PluginSettingTab {
  private timer?: number;
  constructor(app: App, private plugin: HromadaSyncPlugin) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Hromada Sync" });
    const state = containerEl.createDiv();
    const paint = () => this.paintState(state);
    paint();
    if (this.timer) window.clearInterval(this.timer);
    this.timer = window.setInterval(paint, 2000);

    const sync = this.plugin.sync;
    if (!sync) {
      new Setting(containerEl)
        .setName(uk ? "Перший комп'ютер" : "The first computer")
        .setDesc(uk ? "Почніть тут — отримаєте код для інших комп'ютерів." : "Start here and get a code for your other computers.")
        .addButton((b) =>
          b
            .setButtonText(uk ? "Почати синхронізацію" : "Start syncing")
            .setCta()
            .onClick(async () => {
              await this.plugin.create();
              this.display();
            }),
        );
      let code = "";
      new Setting(containerEl)
        .setName(uk ? "Інший комп'ютер" : "Another computer")
        .setDesc(uk ? "Вставте код із комп'ютера, де синхронізацію вже запущено, і натисніть «Підключити»." : "Paste the code from the computer where sync is running, then Connect.")
        .addTextArea((t) => {
          t.setPlaceholder("hromada-sync:…").onChange((v) => {
            code = v;
          });
          t.inputEl.rows = 3;
          t.inputEl.style.width = "100%";
          t.inputEl.style.fontFamily = "var(--font-monospace)";
        })
        .addButton((b) =>
          b.setButtonText(uk ? "Підключити" : "Connect").onClick(async () => {
            if (!code.trim()) return void new Notice(uk ? "Спершу вставте код" : "Paste the code first");
            b.setDisabled(true).setButtonText(uk ? "Підключення…" : "Connecting…");
            await this.plugin.join(code);
            this.display();
          }),
        );
      return;
    }

    if (sync.role === "owner") {
      const box = containerEl.createDiv();
      new Setting(containerEl)
        .setName(uk ? "Ще один комп'ютер" : "One more computer")
        .setDesc(uk ? "Новий код діє 10 хвилин і спрацьовує один раз." : "A new code is valid for 10 minutes and works once.")
        .addButton((b) =>
          b.setButtonText(uk ? "Показати код" : "Show a code").onClick(() => {
            box.empty();
            const c = newCode(sync);
            const area = box.createEl("textarea", { text: c });
            area.setAttr("readonly", "true");
            area.style.width = "100%";
            area.style.minHeight = "70px";
            area.style.fontFamily = "var(--font-monospace)";
            const copy = box.createEl("button", { text: uk ? "Копіювати" : "Copy", cls: "mod-cta" });
            copy.onclick = async () => {
              await navigator.clipboard.writeText(c);
              new Notice(uk ? "Код скопійовано" : "Code copied");
            };
          }),
        );
      containerEl.appendChild(box);
    }
    new Setting(containerEl)
      .setName(uk ? "Сповіщати про отримані нотатки" : "Notify when notes arrive")
      .setDesc(uk ? "Коротке повідомлення, коли щось прийшло з іншого комп'ютера." : "A short notice when something arrives from another computer.")
      .addToggle((t) =>
        t.setValue(this.plugin.saved?.notify !== false).onChange(async (v) => {
          if (!this.plugin.saved) return;
          this.plugin.saved.notify = v;
          await this.plugin.saveData(this.plugin.saved);
        }),
      );
    new Setting(containerEl)
      .setName(uk ? "Синхронізувати зараз" : "Sync now")
      .setDesc(uk ? "Зазвичай не потрібно: зміни йдуть самі за ~1 с." : "Rarely needed: changes go on their own within about a second.")
      .addButton((b) => b.setButtonText(uk ? "Синхронізувати" : "Sync").onClick(() => void this.plugin.pass()));
  }

  /** The state, repainted every 2 s while the tab is open. */
  private paintState(el: HTMLElement) {
    el.empty();
    const sync = this.plugin.sync;
    const box = el.createDiv({ cls: "setting-item" });
    const info = box.createDiv({ cls: "setting-item-info" });
    if (!sync) {
      info.createDiv({ cls: "setting-item-name", text: uk ? "Стан: не налаштовано" : "State: not set up" });
      info.createDiv({ cls: "setting-item-description", text: uk ? "Це сховище ще не синхронізується." : "This vault does not sync yet." });
      return;
    }
    const peers = sync.link.peers();
    const names = new Map(sync.mesh.members().map((m) => [m.dev, m.name]));
    const on = peers.length > 0;
    const title = info.createDiv({ cls: "setting-item-name" });
    title.createSpan({ text: on ? "● " : "○ ", attr: { style: `color: var(${on ? "--color-green" : "--text-muted"})` } });
    title.createSpan({ text: on ? (uk ? `Підключено: ${peers.length}` : `Connected: ${peers.length}`) : uk ? "Немає з'єднання" : "Not connected" });
    const desc = info.createDiv({ cls: "setting-item-description" });
    if (on) desc.setText((uk ? "Онлайн: " : "Online: ") + peers.map((p) => names.get(p.dev) ?? p.dev.slice(0, 8)).join(", "));
    else desc.setText(uk ? "Інший комп'ютер вимкнено або Obsidian там закрито, або мережа чи брандмауер Windows не пускає Obsidian." : "The other computer is off or Obsidian is closed there, or the network or firewall does not let Obsidian through.");
    info.createDiv({ cls: "setting-item-description", text: (uk ? "Остання зміна: " : "Last change: ") + ago(sync.activity.lastChange) + " · " + (uk ? "остання перевірка: " : "last pass: ") + ago(sync.activity.lastPass) });
    if (sync.activity.peers.length) {
      const peers = el.createDiv();
      peers.createEl("h4", { text: uk ? "Інші комп'ютери" : "Other computers" });
      for (const p of sync.activity.peers) {
        const row = peers.createDiv({ cls: "setting-item-description", attr: { style: "padding:2px 0" } });
        row.setText(`${p.name}: Hromada Sync ${p.app} · ${p.files} ${uk ? "файлів" : "files"} · ${uk ? "остання зміна" : "last change"} ${ago(p.lastChange)} · ${uk ? "бачить" : "sees"} ${p.online.join(", ") || "-"}`);
      }
    }
    const log = el.createDiv();
    log.createEl("h4", { text: uk ? "Останні події" : "Recent events" });
    const events = sync.activity.log.slice(-30).reverse();
    if (!events.length) log.createDiv({ cls: "setting-item-description", text: uk ? "Поки нічого не відбувалося." : "Nothing has happened yet." });
    const label = (k: string) => ({ sent: uk ? "↑ надіслано" : "↑ sent", received: uk ? "↓ отримано" : "↓ received", removed: uk ? "✕ видалено" : "✕ removed", peer_on: uk ? "● підключився" : "● connected", peer_off: uk ? "○ відключився" : "○ disconnected", error: uk ? "! помилка" : "! error" })[k] ?? k;
    for (const e of events) {
      const row = log.createDiv({ attr: { style: "display:flex;gap:10px;padding:3px 0;border-bottom:1px solid var(--background-modifier-border);font-size:var(--font-ui-small)" } });
      row.createSpan({ text: new Date(e.at).toLocaleTimeString(), attr: { style: "color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap" } });
      row.createSpan({ text: label(e.kind), attr: { style: "white-space:nowrap" } });
      row.createSpan({ text: e.paths ? listNames(e.paths) : (e.peer ?? e.message ?? "") });
    }
    info.createDiv({ cls: "setting-item-description", text: sync.role === "owner" ? (uk ? "Цей комп'ютер почав синхронізацію." : "This computer started the sync.") : uk ? "Це сховище підключено за кодом." : "This vault was connected with a code." });
  }

  override hide(): void {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = undefined;
  }
}
