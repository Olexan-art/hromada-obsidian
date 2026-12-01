// Settings -> Hromada Sync: the state in plain words, then everything the person may want to change, in the order
// they need it. The top part repaints itself every 2 s while the tab is open.
import { connect } from "node:net";
import { hostname } from "node:os";
import { type App, Notice, PluginSettingTab, Setting } from "obsidian";
import { L, ago, listNames } from "./i18n.js";
import { destructive } from "./modals.js";
import { ConflictsModal } from "./modals.js";
import type HromadaSyncPlugin from "./main.js";

export class HromadaSettingTab extends PluginSettingTab {
  private timer?: number;
  constructor(app: App, private plugin: HromadaSyncPlugin) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl: c } = this;
    const p = this.plugin;
    c.empty();
    const state = c.createDiv();
    const paint = () => this.paintState(state);
    paint();
    if (this.timer) window.clearInterval(this.timer);
    this.timer = window.setInterval(paint, 2000);

    const sync = p.sync;
    if (!sync) {
      new Setting(c).setHeading().setName(L("Почати", "Start"));
      new Setting(c)
        .setName(L("Ім'я цього комп'ютера", "This computer's name"))
        .setDesc(L("Так його бачитимуть ваші інші комп'ютери. Після старту змінити не можна.", "How your other computers will see it. It cannot be changed after starting."))
        .addText((t) =>
          t.setValue(p.saved.deviceName ?? hostname()).onChange(async (v) => {
            p.saved.deviceName = v.trim() || undefined;
            await p.save();
          }),
        );
      new Setting(c)
        .setName(L("Це перший комп'ютер", "This is the first computer"))
        .setDesc(L("Почніть тут — отримаєте код для інших комп'ютерів.", "Start here and get a code for your other computers."))
        .addButton((b) =>
          b
            .setButtonText(L("Почати синхронізацію", "Start syncing"))
            .setCta()
            .onClick(async () => {
              await p.create();
              this.display();
            }),
        );
      let code = "";
      new Setting(c)
        .setName(L("Інший комп'ютер уже синхронізує", "Another computer syncs already"))
        .setDesc(L("Вставте код, який він показав, і натисніть «Підключити».", "Paste the code it showed, then Connect."))
        .addTextArea((t) => {
          t.setPlaceholder("hromada-sync:…").onChange((v) => {
            code = v;
          });
          t.inputEl.rows = 3;
          t.inputEl.addClass("hromada-mono");
        })
        .addButton((b) =>
          b.setButtonText(L("Підключити", "Connect")).onClick(async () => {
            if (!code.trim()) return void new Notice(L("Спершу вставте код", "Paste the code first"));
            b.setDisabled(true).setButtonText(L("Підключення…", "Connecting…"));
            await p.join(code);
            this.display();
          }),
        );
    } else {
      new Setting(c).setHeading().setName(L("Комп'ютери й нотатки", "Computers and notes"));
      if (sync.role === "owner")
        new Setting(c)
          .setName(L("Підключити ще один комп'ютер", "Connect one more computer"))
          .setDesc(L("Покаже код на 10 хвилин.", "Shows a code valid for 10 minutes."))
          .addButton((b) => b.setButtonText(L("Показати код", "Show a code")).setCta().onClick(() => p.invite()));
      const n = p.conflicts();
      new Setting(c)
        .setName(L("Конфлікти й кошик", "Conflicts and the trash"))
        .setDesc(n ? L(`Конфліктних копій: ${n}. Тут їх можна порівняти й вирішити.`, `Conflict copies: ${n}. Compare and resolve them here.`) : L("Конфліктів немає. Тут же — попередні версії нотаток за 30 днів.", "No conflicts. Previous versions of notes for 30 days are here too."))
        .addButton((b) => b.setButtonText(L("Відкрити", "Open")).onClick(() => new ConflictsModal(this.app, p).open()));
      new Setting(c)
        .setName(L("Синхронізувати зараз", "Sync now"))
        .setDesc(L("Зазвичай не потрібно: зміни йдуть самі за кілька секунд.", "Rarely needed: changes go on their own within seconds."))
        .addButton((b) => b.setButtonText(L("Синхронізувати", "Sync")).onClick(() => void p.pass()));
      new Setting(c)
        .setName(L("Сповіщати про отримані нотатки", "Notify when notes arrive"))
        .addToggle((t) =>
          t.setValue(p.saved.notify !== false).onChange(async (v) => {
            p.saved.notify = v;
            await p.save();
          }),
        );
    }

    // reachable from the internet: the router forwards a port to this computer (no server in between)
    new Setting(c).setHeading().setName(L("З'єднання з інтернету", "Connections from the internet"));
    const reach = sync?.mesh.reachable();
    const reachText = !p.saved.internet && p.saved.internet !== undefined
      ? L("Вимкнено: лише локальна мережа (і relay, якщо вказано).", "Off: only the local network (and a relay, if set).")
      : !reach
        ? L("Перевіряю роутер…", "Checking the router…")
        : reach.external
          ? L(`✓ Досяжний напряму: роутер відкрив порт (${reach.via === "upnp" ? "UPnP" : "NAT-PMP"}), адреса ${reach.external}. Інші ваші комп'ютери з'єднаються з цим з будь-якої мережі.`, `✓ Reachable directly: the router opened a port (${reach.via === "upnp" ? "UPnP" : "NAT-PMP"}), address ${reach.external}. Your other computers connect to this one from any network.`)
          : reach.ipv6.length
            ? L(`✓ Досяжний через IPv6 (${reach.ipv6[0]}), якщо роутер пропускає вхідні з'єднання IPv6.`, `✓ Reachable over IPv6 (${reach.ipv6[0]}), where the router lets incoming IPv6 in.`)
            : L(`✗ Не досяжний з інтернету: ${reach.why ?? ""}. Досить, щоб досяжним був хоча б один ваш комп'ютер (наприклад, домашній) — інші з'єднуються з ним. Інакше: увімкніть UPnP у налаштуваннях роутера або вкажіть relay нижче.`, `✗ Not reachable from the internet: ${reach.why ?? ""}. One of your computers being reachable is enough (the one at home, say) - the others connect to it. Else: turn UPnP on in the router's settings, or set a relay below.`);
    new Setting(c)
      .setName(L("Дозволити з'єднання з інтернету", "Allow connections from the internet"))
      .setDesc(L("Плагін просить ваш роутер (UPnP / NAT-PMP) переслати один порт на цей комп'ютер, щоб ваші інші комп'ютери з'єднувалися напряму з будь-якої мережі. Ніяких серверів між ними. Порт закривається, коли Obsidian закрито.", "The plugin asks your router (UPnP / NAT-PMP) to forward one port to this computer, so your other computers connect directly from any network. No server in between. The port is closed when Obsidian closes."))
      .addToggle((t) =>
        t.setValue(p.saved.internet !== false).onChange(async (v) => {
          p.saved.internet = v;
          await p.save();
          await p.applyRelay(p.saved.relay);
          this.display();
        }),
      );
    c.createEl("p", { cls: "setting-item-description hromada-reach", text: reachText });
    let announce = p.saved.announce ?? "";
    new Setting(c)
      .setName(L("Публічна адреса (необов'язково)", "Public address (optional)"))
      .setDesc(L("Якщо провайдер щодня змінює вашу адресу, а на роутері налаштовано динамічний DNS і переслано порт: ім'я й порт, наприклад office.duckdns.org:41820. Ваші інші комп'ютери набиратимуть і його.", "If your provider changes your address daily and the router has dynamic DNS with the port forwarded: the name and the port, such as office.duckdns.org:41820. Your other computers dial it too."))
      .addText((t) => t.setPlaceholder("office.example.org:41820").setValue(announce).onChange((v) => (announce = v.trim())))
      .addButton((b) =>
        b.setButtonText(L("Зберегти", "Save")).onClick(async () => {
          if (announce && !parseHost(announce)) return void new Notice(L("Потрібно ім'я:порт, наприклад office.example.org:41820", "A name:port is needed, such as office.example.org:41820"));
          p.saved.announce = announce || undefined;
          await p.save();
          await p.applyRelay(p.saved.relay);
          new Notice(L("Збережено", "Saved"));
        }),
      );

    // the user's own relay, for computers that cannot reach each other on one network
    new Setting(c).setHeading().setName(L("Запасний шлях: свій relay", "A fallback: your own relay"));
    const about = c.createEl("p", { cls: "setting-item-description" });
    about.appendText(L("У локальній мережі relay не потрібен. Щоб з'єднати комп'ютери в різних мережах, запустіть relay на будь-якому сервері: ", "On a local network no relay is needed. To join computers on different networks, run a relay on any server: "));
    about.createEl("code", { text: L("npx hromada relay --token ВАШ_ТОКЕН", "npx hromada relay --token YOUR_TOKEN") });
    about.appendText(L(" — і вкажіть його тут на всіх комп'ютерах. Relay бачить лише зашифровані байти.", ", and enter it here on every computer. The relay sees only encrypted bytes."));
    let host = p.saved.relay ? `${p.saved.relay.host}:${p.saved.relay.port}` : "";
    let token = p.saved.relay?.token ?? "";
    new Setting(c).setName(L("Адреса", "Address")).setDesc("host:port").addText((t) => t.setPlaceholder("relay.example.com:41819").setValue(host).onChange((v) => (host = v.trim())));
    new Setting(c).setName(L("Токен", "Token")).addText((t) => {
      t.setValue(token).onChange((v) => (token = v.trim()));
      t.inputEl.type = "password";
    });
    new Setting(c)
      .addButton((b) =>
        b.setButtonText(L("Перевірити", "Check")).onClick(() => {
          const r = parseHost(host);
          if (!r) return void new Notice(L("Адреса має вигляд host:port", "The address looks like host:port"));
          const s = connect({ host: r.host, port: r.port });
          const t0 = Date.now();
          const end = (ok: boolean) => {
            s.destroy();
            new Notice(ok ? L(`Relay відповідає (${Date.now() - t0} мс)`, `The relay answers (${Date.now() - t0} ms)`) : L("Relay не відповідає з цього комп'ютера", "The relay does not answer from this computer"));
          };
          s.setTimeout(4000, () => end(false));
          s.once("connect", () => end(true));
          s.once("error", () => end(false));
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(L("Зберегти", "Save"))
          .setCta()
          .onClick(async () => {
            if (!host) {
              await p.applyRelay(undefined);
              return void new Notice(L("Relay вимкнено", "Relay off"));
            }
            const r = parseHost(host);
            if (!r) return void new Notice(L("Адреса має вигляд host:port", "The address looks like host:port"));
            await p.applyRelay({ ...r, ...(token ? { token } : {}) });
            new Notice(L("Relay збережено", "Relay saved"));
          }),
      );

    if (sync) {
      new Setting(c).setHeading().setName(L("Що не синхронізується", "What is not synced"));
      c.createEl("p", { cls: "setting-item-description", text: L(`Правила як у .gitignore, у файлі .hromada-ignore сховища (він сам синхронізується). Налаштування Obsidian (${this.app.vault.configDir}/) поки лишаються на кожному комп'ютері.`, `Rules like .gitignore, in the vault's .hromada-ignore (which syncs itself). Obsidian's settings (${this.app.vault.configDir}/) stay on each computer for now.`) });
      const area = c.createEl("textarea", { attr: { rows: "6" } });
      area.addClass("hromada-mono");
      void this.app.vault.adapter.read(".hromada-ignore").then((t) => (area.value = t), () => (area.value = ""));
      new Setting(c).addButton((b) =>
        b.setButtonText(L("Зберегти правила", "Save the rules")).onClick(async () => {
          await this.app.vault.adapter.write(".hromada-ignore", area.value);
          await p.pass();
          new Notice(L("Правила збережено", "Rules saved"));
        }),
      );

      new Setting(c).setHeading().setName(L("Довідка й інше", "Help and more"));
      new Setting(c)
        .setName(L("Діагностика", "Diagnostics"))
        .setDesc(L("Копіює короткий звіт для повідомлення про помилку: версії, стан, коди помилок. Без ключів, токенів і назв нотаток.", "Copies a short report for a bug report: versions, state, error codes. No keys, tokens or note names."))
        .addButton((b) =>
          b.setButtonText(L("Копіювати звіт", "Copy the report")).onClick(async () => {
            await navigator.clipboard.writeText(JSON.stringify(diagnostics(p), null, 2));
            new Notice(L("Звіт скопійовано", "Report copied"));
          }),
        );
      new Setting(c)
        .setName(L("Від'єднати це сховище", "Unlink this vault"))
        .setDesc(L("Зупиняє синхронізацію на цьому комп'ютері. Нотатки лишаються.", "Stops sync on this computer. The notes stay."))
        .addButton((b) =>
          b
            .setButtonText(L("Від'єднати", "Unlink"))
            .then(destructive)
            .onClick(async () => {
              await p.unlink();
              this.display();
            }),
        );
    }
    c.createEl("p", { cls: "setting-item-description", text: `Hromada Sync ${p.manifest.version} · ${L("оновлення приходять через Obsidian або BRAT", "updates come through Obsidian or BRAT")} · ${L("без телеметрії", "no telemetry")}` });
  }

  /** The state, the other computers, recent events: repainted every 2 s while the tab is open. */
  private paintState(el: HTMLElement) {
    el.empty();
    const p = this.plugin;
    const sync = p.sync;
    const head = new Setting(el).setHeading().setName("Hromada Sync");
    void head;
    const row = new Setting(el);
    if (p.stopped) {
      row.setName(`⚠ ${L("Синхронізацію зупинено", "Sync stopped")}`).setDesc(p.stopped.message);
      row.addButton((b) => b.setButtonText(L("Вирішити", "Decide")).setCta().onClick(() => p.resume()));
      return;
    }
    if (!sync) {
      row.setName(L("Не налаштовано", "Not set up")).setDesc(L("Це сховище ще не синхронізується.", "This vault does not sync yet."));
      return;
    }
    const peers = sync.link.peers();
    const on = peers.length > 0;
    row.setName(on ? `● ${L(`Підключено: ${peers.length}`, `Connected: ${peers.length}`)}` : `○ ${L("Немає з'єднання", "Not connected")}`);
    row.setDesc((on ? "" : L("Інший комп'ютер вимкнено, Obsidian там закрито, або мережа не пускає. ", "The other computer is off, Obsidian is closed there, or the network blocks it. ")) + L(`Остання зміна: ${ago(sync.activity.lastChange)} · перевірка: ${ago(sync.activity.lastPass)} · ${sync.role === "owner" ? "синхронізацію почато тут" : "підключено за кодом"}`, `Last change: ${ago(sync.activity.lastChange)} · last pass: ${ago(sync.activity.lastPass)} · ${sync.role === "owner" ? "sync started here" : "connected with a code"}`));
    row.nameEl.toggleClass("hromada-online", on);
    for (const q of sync.activity.peers) new Setting(el).setName(q.name).setDesc(`Hromada Sync ${q.app} · ${q.files} ${L("файлів", "files")} · ${L("остання зміна", "last change")} ${ago(q.lastChange)}`);
    const events = sync.activity.log.slice(-15).reverse();
    if (!events.length) return;
    const box = el.createDiv({ attr: { style: "margin:8px 0 16px;max-height:220px;overflow:auto;border:1px solid var(--background-modifier-border);border-radius:6px;padding:6px 10px" } });
    box.createDiv({ cls: "setting-item-name", text: L("Останні події", "Recent events") });
    const label: Record<string, string> = { sent: L("↑ надіслано", "↑ sent"), received: L("↓ отримано", "↓ received"), removed: L("✕ видалено", "✕ removed"), peer_on: L("● підключився", "● connected"), peer_off: L("○ відключився", "○ disconnected"), error: L("! помилка", "! error") };
    for (const e of events) {
      const r = box.createDiv({ attr: { style: "display:flex;gap:10px;padding:2px 0;font-size:var(--font-ui-small)" } });
      r.createSpan({ text: new Date(e.at).toLocaleTimeString(), attr: { style: "color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap" } });
      r.createSpan({ text: label[e.kind] ?? e.kind, attr: { style: "white-space:nowrap" } });
      r.createSpan({ text: e.paths ? listNames(e.paths) : (e.peer ?? e.message ?? "") });
    }
  }

  override hide(): void {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = undefined;
  }
}

function parseHost(s: string): { host: string; port: number } | undefined {
  const i = s.lastIndexOf(":");
  const port = Number(s.slice(i + 1));
  if (i <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: s.slice(0, i), port };
}

/** A bug report without secrets: versions, state, counts and error codes - no keys, tokens, paths or note names. */
function diagnostics(p: HromadaSyncPlugin) {
  const s = p.sync;
  return {
    plugin: p.manifest.version,
    node: process.versions.node,
    electron: process.versions.electron,
    platform: `${process.platform} ${process.arch}`,
    role: p.saved.role ?? "none",
    relay: p.saved.relay ? "set" : "none",
    internet: s?.mesh.reachable() ? { via: s.mesh.reachable()!.via, reachable: !!s.mesh.reachable()!.external, cgnat: s.mesh.reachable()!.cgnat } : p.saved.internet === false ? "off" : "unknown",
    stopped: p.stopped?.code ?? null,
    peersOnline: s?.link.peers().length ?? 0,
    peers: s?.activity.peers.map((q) => ({ app: q.app, files: q.files, lastChange: q.lastChange })) ?? [],
    files: s?.link.folder.replica.view().size ?? 0,
    conflicts: p.conflicts(),
    lastChange: s?.activity.lastChange ?? 0,
    lastPass: s?.activity.lastPass ?? 0,
    events: countKinds(s?.activity.log ?? []),
  };
}

function countKinds(log: readonly { kind: string }[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const e of log) m[e.kind] = (m[e.kind] ?? 0) + 1;
  return m;
}
