import { create } from "zustand";
import { DEFAULT_UI_THEME, UI_THEMES, type UiTheme } from "../shared/ui-tokens.ts";

export const UI_THEME_KEY = "agent-hub.uiTheme";
export const useUiTheme = create<UiTheme>(() => DEFAULT_UI_THEME);

function applyUiTheme(theme: UiTheme) {
  const root = document.documentElement;
  if (theme === DEFAULT_UI_THEME) delete root.dataset.uiTheme;
  else root.dataset.uiTheme = theme;
  useUiTheme.setState(theme);
}

function restoreUiTheme() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(UI_THEME_KEY);
  } catch {
  }
  applyUiTheme(UI_THEMES.find((theme) => theme === stored) ?? DEFAULT_UI_THEME);
}

export function installUiTheme() {
  restoreUiTheme();
  const sync = (event: StorageEvent) => {
    if (event.key === UI_THEME_KEY || event.key === null) restoreUiTheme();
  };
  window.addEventListener("storage", sync);
  return () => window.removeEventListener("storage", sync);
}

export function saveUiTheme(theme: UiTheme) {
  applyUiTheme(theme);
  try {
    localStorage.setItem(UI_THEME_KEY, theme);
  } catch {
  }
}
