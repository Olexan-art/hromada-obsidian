import { getLanguage } from "obsidian";

// Ukrainian when Obsidian runs in Ukrainian, English otherwise: every text of the plugin is written here twice.
export const uk = (() => {
  try {
    return getLanguage().startsWith("uk");
  } catch {
    return false;
  }
})();

/** The text in the user's language. */
export const L = (ukText: string, enText: string): string => (uk ? ukText : enText);

/** "12 s ago", "3 min ago", "at 14:05". */
export function ago(t: number, now = Date.now()): string {
  if (!t) return L("ще нічого", "nothing yet");
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return L("щойно", "just now");
  if (s < 60) return L(`${s} с тому`, `${s} s ago`);
  if (s < 3600) return L(`${Math.round(s / 60)} хв тому`, `${Math.round(s / 60)} min ago`);
  return L("о ", "at ") + new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** A few notes by name, or how many. */
export const listNames = (paths: string[]): string => (paths.length <= 3 ? paths.map((p) => L("«", "“") + p.replace(/\.md$/, "") + L("»", "”")).join(", ") : L(`${paths.length} файлів`, `${paths.length} files`));

/** A conflict copy's name (`name.sync-conflict-20261130-141203-a8c3….md`) and the note it belongs to. */
export const CONFLICT = /^(.*)\.sync-conflict-\d{8}-\d{6}-[0-9a-f]+(\.[^/.]+)?$/;
export const originalOf = (path: string): string | undefined => {
  const m = CONFLICT.exec(path);
  return m ? m[1]! + (m[2] ?? "") : undefined;
};
