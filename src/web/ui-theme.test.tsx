import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsDialogFixture } from "./components/settings-dialog-fixture.tsx";
import { installUiTheme, saveUiTheme, UI_THEME_KEY, useResolvedTheme, useUiTheme } from "./ui-theme.ts";

const notify = { permission: "granted" as const, enabled: false, setEnabled: async () => {} };
const root = document.documentElement;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete root.dataset.uiTheme;
  useUiTheme.setState("system");
});

it("leaves new and existing profiles on System without writing a preference", () => {
  for (const stored of [null, "invalid"]) {
    if (stored) localStorage.setItem(UI_THEME_KEY, stored);
    const stop = installUiTheme();
    expect(root.dataset.uiTheme).toBe("light");
    expect(localStorage.getItem(UI_THEME_KEY)).toBe(stored);
    stop();
  }
});

it("applies the General choice immediately, restores it before rendering and follows other tabs", async () => {
  const user = userEvent.setup();
  const stop = installUiTheme();
  render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} />);
  const trigger = screen.getByRole("combobox", { name: "Theme" });
  const choose = async (name: "Dark" | "Light" | "System") => {
    await user.click(trigger);
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name }));
  };
  expect(trigger).toHaveTextContent("System");
  await choose("Dark");
  expect(root.dataset.uiTheme).toBe("dark");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("dark");
  await choose("Light");
  expect(root.dataset.uiTheme).toBe("light");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("light");
  stop();
  delete root.dataset.uiTheme;
  const uninstall = installUiTheme();
  expect(root.dataset.uiTheme).toBe("light");
  await choose("System");
  expect(root.dataset.uiTheme).toBe("light");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("system");
  localStorage.setItem(UI_THEME_KEY, "light");
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: UI_THEME_KEY })); });
  expect(trigger).toHaveTextContent("Light");
  localStorage.clear();
  act(() => { window.dispatchEvent(new StorageEvent("storage")); });
  expect(trigger).toHaveTextContent("System");
  uninstall();
});

it("keeps the visible choice usable for this session when storage is blocked", async () => {
  const blocked = () => { throw new Error("blocked"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  const stop = installUiTheme();
  expect(root.dataset.uiTheme).toBe("light");
  render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} />);
  const trigger = screen.getByRole("combobox", { name: "Theme" });
  await userEvent.click(trigger);
  await userEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: "Light" }));
  expect(trigger).toHaveTextContent("Light");
  expect(root.dataset.uiTheme).toBe("light");
  stop();
});

it.each([["original", "light"], ["bay", "light"], ["bay-blue", "light"], ["carbon", "dark"]])("migrates %s exactly once", (old, next) => {
  localStorage.setItem(UI_THEME_KEY, old);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  installUiTheme()();
  installUiTheme()();
  expect(writes).toHaveBeenCalledExactlyOnceWith(UI_THEME_KEY, next);
  expect(root.dataset.uiTheme).toBe(next);
});

it("follows the system until explicitly overridden and unsubscribes on disposal", () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  try {
    const stop = installUiTheme();
    expect(useUiTheme.getState()).toBe("system");
    expect(useResolvedTheme.getState()).toBe("dark");
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    expect(root.style.colorScheme).toBe("light");
    saveUiTheme("light");
    media.matches = true;
    media.dispatchEvent(new Event("change"));
    expect(useResolvedTheme.getState()).toBe("light");
    saveUiTheme("system");
    stop();
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    expect(useResolvedTheme.getState()).toBe("dark");
  } finally {
    vi.unstubAllGlobals();
  }
});
