import { byId, h } from "./dom.js";

const THEME_GROUPS: { label: string | null; themes: [string, string][] }[] = [
  { label: null, themes: [["auto", "自動"]] },
  {
    label: "明るいテーマ",
    themes: [
      ["std-light", "標準 ライト"],
      ["solarized-light", "Solarized Light"],
      ["github-light", "GitHub Light"],
    ],
  },
  {
    label: "暗いテーマ",
    themes: [
      ["std-dark", "標準 ダーク"],
      ["solarized-dark", "Solarized Dark"],
      ["nord", "Nord"],
    ],
  },
];
const THEME_KEY = "agent-board.theme";

const themeSelect = byId<HTMLSelectElement>("theme");
const favicon = byId<HTMLLinkElement>("favicon");

// Colours come from the theme tokens, so the favicon follows the theme.
function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
let iconSig = "";
export function setFavicon(state: "none" | "wait" | "lost"): void {
  const sig = `${state}|${document.documentElement.dataset.theme ?? ""}`;
  if (sig === iconSig) return;
  iconSig = sig;
  const paint =
    state === "none"
      ? `fill="none" stroke="${token("--ink-4")}" stroke-width="2"`
      : state === "wait"
        ? `fill="${token("--wait-fill")}" stroke="${token("--wait-edge")}" stroke-width="1"`
        : `fill="none" stroke="${token("--fail-text")}" stroke-width="2" stroke-dasharray="3 2"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="2.5" y="2.5" width="11" height="11" ${paint}/></svg>`;
  favicon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
const themeIds = new Set(THEME_GROUPS.flatMap((g) => g.themes.map(([id]) => id)));

function applyTheme(choice: string): void {
  const valid = themeIds.has(choice) ? choice : "auto";
  const root = document.documentElement;
  root.dataset.themeChoice = valid;
  root.dataset.theme = valid === "auto" ? (darkQuery?.matches ? "std-dark" : "std-light") : valid;
  themeSelect.value = valid;
}
function saveTheme(choice: string): boolean {
  try {
    localStorage.setItem(THEME_KEY, choice);
    return true;
  } catch {
    return false;
  }
}

themeSelect.replaceChildren(
  ...THEME_GROUPS.flatMap((g) => {
    const options = g.themes.map(([value, label]) => h("option", { text: label, value }));
    return g.label ? [h("optgroup", { label: g.label }, ...options)] : options;
  }),
);
export function startTheme(changed: () => void): void {
  themeSelect.addEventListener("change", () => {
    saveTheme(themeSelect.value);
    applyTheme(themeSelect.value);
    changed();
  });
  darkQuery?.addEventListener("change", () => {
    if (document.documentElement.dataset.themeChoice !== "auto") return;
    applyTheme("auto");
    changed();
  });
  applyTheme(document.documentElement.dataset.themeChoice ?? "auto");
}
