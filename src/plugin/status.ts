// The status bar item and its menu. The bar is one small icon (and a number only when it matters): its colour and shape
// say the state at a glance - files moving, all in step, no other computer, paused, a decision needed. Hovering tells
// it in a sentence; a click opens the menu with every computer, what can be done, and what each thing does.
import { type App, Menu, setIcon, setTooltip } from "obsidian";
import type { VaultSync } from "../core/vault.js";
import { L, ago } from "./i18n.js";

/** What the status bar and the menu need from the plugin. */
export interface StatusHost {
  app: App;
  sync?: VaultSync;
  stopped?: { code: string; message: string };
  paused: boolean;
  version: string;
  /** Files are being sent or received right now (a pass running, or something moved a moment ago). */
  busy(): boolean;
  conflicts(): number;
  /** Notes edited live now, with whom. */
  liveNotes(): { path: string; with: string[] }[];
  /** Every other computer this one has seen, online or not, with its version and when it was last online. */
  computers(): Computer[];
  resume(): void;
  pass(): Promise<void>;
  pause(): Promise<void>;
  unpause(): Promise<void>;
  welcome(): void;
  invite(): void;
  openConflicts(): void;
  openSettings(): void;
  unlink(): Promise<void>;
  history(): void;
  /** 0.3.0: a path in a shared folder (its history is not the personal one). */
  inShared?(path: string): boolean;
  /** 0.3.0: the shared folders: their part of the menu, and (with no personal sync) the state. */
  spaces?: { menu(m: Menu): void; spaces: unknown[]; online(): string[] };
}

export interface Computer {
  name: string;
  online: boolean;
  app?: string;
  lastSeen: number;
}

type State = "setup" | "stopped" | "paused" | "busy" | "ok" | "alone";

function stateOf(h: StatusHost): State {
  if (h.stopped) return "stopped";
  if (h.paused) return "paused";
  // 0.3.0: a computer with shared folders only (a guest who installed the plugin for one) is set up all the same
  if (!h.sync) return h.spaces?.spaces.length ? (h.busy() ? "busy" : h.spaces.online().length ? "ok" : "alone") : "setup";
  if (h.busy()) return "busy";
  return h.computers().some((c) => c.online) ? "ok" : "alone";
}

const ICON: Record<State, string> = { setup: "circle-dashed", stopped: "alert-triangle", paused: "pause-circle", busy: "refresh-cw", ok: "check-circle-2", alone: "cloud-off" };

/** "0.1.2" < "0.2.0": an older plugin on another computer (new features work only where both have them). */
export function older(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/** One sentence for the state: the tooltip, and the first line of the menu. */
export function sentence(h: StatusHost, short = false): string {
  const online = h.sync ? h.computers().filter((c) => c.online).map((c) => c.name) : (h.spaces?.online() ?? []);
  const last = h.sync ? ago(h.sync.activity.lastChange) : "";
  switch (stateOf(h)) {
    case "setup":
      return L("Синхронізацію не налаштовано. Натисніть, щоб почати або підключити.", "Sync is not set up. Click to start or connect.");
    case "stopped":
      return L("Синхронізацію зупинено: потрібне ваше рішення. Натисніть.", "Sync stopped: your answer is needed. Click.");
    case "paused":
      return L("Синхронізацію поставлено на паузу на цьому комп'ютері.", "Sync is paused on this computer.");
    case "busy":
      return L(`Передаються зміни з ${online.join(", ") || "іншим комп'ютером"}…`, `Changes on their way with ${online.join(", ") || "another computer"}…`);
    case "ok":
      return L(`Усе синхронізовано · онлайн: ${online.join(", ")} · остання зміна ${last}`, `All in step · online: ${online.join(", ")} · last change ${last}`);
    case "alone":
      if (short) return L("Немає з'єднання з іншими комп'ютерами — зміни підуть, щойно з'явиться", "Not connected — changes go as soon as another computer is back");
      return L(
        "Немає з'єднання: інший комп'ютер вимкнено, Obsidian там закрито, або мережа не пускає. Зміни підуть, щойно він з'явиться.",
        "Not connected: the other computer is off, Obsidian is closed there, or the network blocks it. Changes go as soon as it is back.",
      );
  }
}

/** Draws the status bar item: an icon, a number only for conflicts, and the sentence on hover. */
export function drawStatus(el: HTMLElement, h: StatusHost): void {
  const s = stateOf(h);
  el.empty();
  for (const k of Object.keys(ICON)) el.removeClass(`hromada-status-${k}`);
  el.addClass("hromada-status", `hromada-status-${s}`);
  setIcon(el.createSpan({ cls: "hromada-status-icon" }), ICON[s]);
  const n = h.conflicts();
  if (n) el.createSpan({ cls: "hromada-status-count", text: `⚠ ${n}` });
  const tip = `Hromada Sync — ${sentence(h)}${n ? L(` Конфліктів: ${n}.`, ` Conflicts: ${n}.`) : ""}`;
  setTooltip(el, tip, { placement: "top" });
  el.setAttr("aria-label", tip);
}

/** The menu from the status bar or the ribbon: the state, every computer, and what can be done (each item says it). */
export function openMenu(evt: MouseEvent, h: StatusHost): void {
  const m = new Menu();
  const s = stateOf(h);
  m.addItem((i) =>
    i
      .setTitle(sentence(h, true))
      .setIcon(ICON[s])
      .setDisabled(s !== "stopped" && s !== "setup")
      .onClick(() => (s === "stopped" ? h.resume() : h.welcome())),
  );
  if (s === "setup") {
    h.spaces?.menu(m);
    m.addSeparator();
    m.addItem((i) => i.setTitle(L("Налаштування…", "Settings…")).setIcon("settings").onClick(() => h.openSettings()));
    m.showAtMouseEvent(evt);
    return;
  }

  // every computer: online or when last seen, its version, a hint when it is older
  const cs = h.computers();
  if (cs.length) m.addSeparator();
  for (const c of cs) {
    const ver = c.app ? ` · Hromada ${c.app}` : "";
    const when = c.online ? L("онлайн", "online") : `${L("офлайн, востаннє", "offline, last seen")} ${ago(c.lastSeen)}`;
    const hint = older(c.app, h.version) ? L(" · старіша версія: оновіть там", " · an older version: update it there") : "";
    m.addItem((i) => i.setTitle(`${c.name} — ${when}${ver}${hint}`).setIcon(c.online ? "monitor-check" : "monitor-off").setDisabled(true));
  }

  // notes edited live now: the other computer's cursor is in them
  for (const n of h.liveNotes())
    m.addItem((i) =>
      i
        .setTitle(L(`Наживо: «${n.path.replace(/\.md$/, "")}» разом із ${n.with.join(", ")}`, `Live: “${n.path.replace(/\.md$/, "")}” with ${n.with.join(", ")}`))
        .setIcon("users")
        .setDisabled(true),
    );

  m.addSeparator();
  if ((h.sync || h.spaces?.spaces.length) && !h.paused) {
    m.addItem((i) => i.setTitle(L("Синхронізувати зараз — зміни й так ідуть самі за кілька секунд", "Sync now — changes go by themselves within seconds anyway")).setIcon("refresh-cw").onClick(() => void h.pass()));
    m.addItem((i) => i.setTitle(L("Пауза — нічого не відправляти й не приймати на цьому комп'ютері", "Pause — send and take nothing on this computer")).setIcon("pause").onClick(() => void h.pause()));
  }
  if (h.paused) m.addItem((i) => i.setTitle(L("Продовжити синхронізацію", "Resume sync")).setIcon("play").onClick(() => void h.unpause()));
  if (h.sync?.role === "owner") m.addItem((i) => i.setTitle(L("Підключити ще один комп'ютер — показати код", "Connect one more computer — show a code")).setIcon("plus").onClick(() => h.invite()));
  // the personal sync's own items: not on a computer that has shared folders only
  const n = h.conflicts();
  if (h.sync)
    m.addItem((i) =>
      i
        .setTitle(n ? L(`Конфлікти (${n}) і кошик — вирішити, яку версію залишити`, `Conflicts (${n}) and the trash — choose which version stays`) : L("Кошик синхронізації — попередні версії за 30 днів", "Sync trash — previous versions for 30 days"))
        .setIcon(n ? "alert-triangle" : "trash-2")
        .onClick(() => h.openConflicts()),
    );
  if (h.sync && h.app.workspace.getActiveFile() && !h.inShared?.(h.app.workspace.getActiveFile()!.path)) m.addItem((i) => i.setTitle(L("Історія цієї нотатки — хто, що і коли змінив", "History of this note — who changed what, and when")).setIcon("history").onClick(() => h.history()));
  h.spaces?.menu(m);
  m.addSeparator();
  m.addItem((i) => i.setTitle(L("Останні події й налаштування…", "Recent events and settings…")).setIcon("settings").onClick(() => h.openSettings()));
  if (h.sync) {
    m.addSeparator();
    m.addItem((i) => i.setTitle(L("Від'єднати цей комп'ютер… (нотатки лишаються)", "Unlink this computer… (the notes stay)")).setIcon("unlink").onClick(() => void h.unlink()));
  }
  m.showAtMouseEvent(evt);
}
