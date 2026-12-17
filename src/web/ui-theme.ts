import { create } from "zustand";
import { DEFAULT_UI_THEME, THEME_CONFIG, UI_THEMES, type ResolvedTheme, type UiTheme } from "../shared/ui-tokens.ts";

export const UI_THEME_KEY = THEME_CONFIG.key;
export const useUiTheme = create<UiTheme>(() => DEFAULT_UI_THEME);
export const useResolvedTheme = create<ResolvedTheme>(() => "light");

function applyUiTheme(theme: UiTheme, dark = window.matchMedia?.(THEME_CONFIG.query).matches) {
  const resolved = theme === "system" ? (dark ? "dark" : "light") : theme;
  const root = document.documentElement;
  root.dataset.uiTheme = resolved;
  root.style.colorScheme = resolved;
  root.style.backgroundColor = THEME_CONFIG.backgrounds[resolved];
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_CONFIG.backgrounds[resolved]);
  useResolvedTheme.setState(resolved);
  useUiTheme.setState(theme);
}

function restoreUiTheme() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(UI_THEME_KEY);
  } catch {
  }
  const { legacy } = THEME_CONFIG;
  if (stored && Object.hasOwn(legacy, stored)) return saveUiTheme(legacy[stored as keyof typeof legacy]);
  applyUiTheme(UI_THEMES.find((theme) => theme === stored) ?? DEFAULT_UI_THEME);
}

export function installUiTheme() {
  restoreUiTheme();
  const media = window.matchMedia?.(THEME_CONFIG.query);
  const change = () => {
    if (useUiTheme.getState() === "system") applyUiTheme("system", media?.matches);
  };
  const sync = (event: StorageEvent) => {
    if (event.key === UI_THEME_KEY || event.key === null) restoreUiTheme();
  };
  media?.addEventListener?.("change", change);
  window.addEventListener("storage", sync);
  return () => {
    media?.removeEventListener?.("change", change);
    window.removeEventListener("storage", sync);
  };
}

export function saveUiTheme(theme: UiTheme) {
  applyUiTheme(theme);
  try {
    localStorage.setItem(UI_THEME_KEY, theme);
  } catch {
  }
}
