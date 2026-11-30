// The Obsidian plugin, step 2.1 (first cut): start syncing this vault, connect another computer with a code, keep
// syncing while Obsidian is open. Obsidian's vault events become passes over just those paths; a full pass runs every
// minute as a safety net. The status bar says what is going on.
import { type App, FileSystemAdapter, Modal, Notice, Plugin, Setting, type TAbstractFile } from "obsidian";
import { nodeOk, selfCheck } from "../core/selfcheck.js";
import { createVaultSync, joinVaultSync, newCode, openVaultSync, type VaultSync } from "../core/vault.js";

interface Saved {
  folderId: string;
  role: "owner" | "member";
  label?: string;
}

const uk = (() => {
  try {
    return (window.localStorage.getItem("language") ?? "").startsWith("uk");
  } catch {
    return false;
  }
})();
const T = {
  idle: uk ? "Hromada: не налаштовано" : "Hromada: not set up",
  synced: (n: number) => (uk ? `Hromada: синхронізовано (${n})` : `Hromada: synced (${n})`),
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

  get vaultPath(): string | undefined {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : undefined;
  }

  setStatus(text: string) {
    this.status?.setText(text);
  }

  showStatus() {
    if (!this.sync) return this.setStatus(T.idle);
    this.setStatus(T.synced(this.sync.link.peers().length));
  }

  override async onload(): Promise<void> {
    this.status = this.addStatusBarItem();
    if (!nodeOk()) {
      this.setStatus(T.oldNode);
      return;
    }
    this.setStatus(T.idle);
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
    this.registerInterval(window.setInterval(() => this.showStatus(), 5000));
    // one place to start: the ribbon icon, and the same window on the first start of a vault not set up yet
    this.addRibbonIcon("refresh-cw", "Hromada Sync", () => this.home());
    this.status.addClass("mod-clickable");
    this.status.onClickEvent(() => this.home());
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
      this.sync = await openVaultSync(vault, saved, { onError: this.onError });
      this.showStatus();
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
      const { sync, code } = await createVaultSync(vault, label, { onError: this.onError });
      this.sync = sync;
      await this.saveData({ folderId: sync.folderId, role: "owner", label } satisfies Saved);
      this.showStatus();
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
      this.sync = await joinVaultSync(vault, code, { onError: this.onError });
      await this.saveData({ folderId: this.sync.folderId, role: "member" } satisfies Saved);
      this.showStatus();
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
    this.flushTimer = window.setTimeout(() => void this.pass(this.takePending()), 1000);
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
