import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsDialogFixture } from "./components/settings-dialog-fixture.tsx";
import { installUiTheme, UI_THEME_KEY, useUiTheme } from "./ui-theme.ts";

const notify = { permission: "granted" as const, enabled: false, setEnabled: async () => {} };
const root = document.documentElement;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete root.dataset.uiTheme;
  useUiTheme.setState("original");
});

it("leaves new and existing profiles on Original without writing a preference", () => {
  for (const stored of [null, "invalid"]) {
    if (stored) localStorage.setItem(UI_THEME_KEY, stored);
    const stop = installUiTheme();
    expect(root).not.toHaveAttribute("data-ui-theme");
    expect(localStorage.getItem(UI_THEME_KEY)).toBe(stored);
    stop();
  }
});

it("applies the General choice immediately, restores it before rendering and follows other tabs", async () => {
  const user = userEvent.setup();
  const stop = installUiTheme();
  render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} />);
  const group = within(screen.getByRole("radiogroup", { name: "Theme" }));
  const original = group.getByRole("radio", { name: "Original" });
  const bay = group.getByRole("radio", { name: "Bay Blue" });
  expect(original).toBeChecked();
  await user.click(group.getByRole("radio", { name: "Carbon" }));
  expect(root.dataset.uiTheme).toBe("carbon");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("carbon");
  await user.click(bay);
  expect(root.dataset.uiTheme).toBe("bay");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("bay");
  stop();
  delete root.dataset.uiTheme;
  const uninstall = installUiTheme();
  expect(root.dataset.uiTheme).toBe("bay");
  await user.click(original);
  expect(root).not.toHaveAttribute("data-ui-theme");
  expect(localStorage.getItem(UI_THEME_KEY)).toBe("original");
  localStorage.setItem(UI_THEME_KEY, "bay");
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: UI_THEME_KEY })); });
  expect(bay).toBeChecked();
  localStorage.clear();
  act(() => { window.dispatchEvent(new StorageEvent("storage")); });
  expect(original).toBeChecked();
  uninstall();
});

it("keeps the visible choice usable for this session when storage is blocked", async () => {
  const blocked = () => { throw new Error("blocked"); };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  const stop = installUiTheme();
  expect(root).not.toHaveAttribute("data-ui-theme");
  render(<SettingsDialogFixture open onOpenChange={() => {}} notify={notify} />);
  const bay = screen.getByRole("radio", { name: "Bay Blue" });
  await userEvent.click(bay);
  expect(bay).toBeChecked();
  expect(root.dataset.uiTheme).toBe("bay");
  stop();
});
