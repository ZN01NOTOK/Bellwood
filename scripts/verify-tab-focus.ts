import type { Page } from "playwright";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { readFocus } from "./verify-settings-keyboard.ts";

async function expectKeyboardFocus(page: Page, name: string, role: string) {
  const stop = await readFocus(page);
  if (stop.name !== name || stop.role !== role || !stop.focusVisible || !stop.ring || !stop.outline.startsWith("solid 2px ")) {
    throw new Error(`Expected keyboard focus with a 2px outline on ${name}, got ${JSON.stringify(stop)}`);
  }
}

export async function verifyTabFocus(page: Page): Promise<void> {
  const timeout = VERIFY_SMOKE_STEP_TIMEOUT_MS;
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.click({ timeout });
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  await page.getByRole("button", { name: "Show side panel", exact: true }).click({ timeout });
  await page.getByRole("region", { name: "Work", exact: true }).waitFor({ timeout });
  const pressed = await readFocus(page);
  if (pressed.focusVisible || pressed.ring) {
    throw new Error(`Pressing the work panel toggle after typing drew a keyboard focus mark: ${JSON.stringify(pressed)}`);
  }
  await page.getByRole("button", { name: "Hide side panel" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expectKeyboardFocus(page, "All tabs", "button");
  await page.keyboard.press("Shift+Tab");
  await expectKeyboardFocus(page, "Work", "tab");
  await page.keyboard.press("Tab");
  await expectKeyboardFocus(page, "All tabs", "button");
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", { name: "Work", exact: true }).waitFor({ timeout });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "All tabs" }).and(page.locator(":focus")).waitFor({ timeout });
  await expectKeyboardFocus(page, "All tabs", "button");
  await page.keyboard.press("Tab");
  await expectKeyboardFocus(page, "Hide side panel", "button");
  await page.locator("#panel").getByRole("button", { name: "Hide side panel" }).click({ timeout });
  await page.getByRole("button", { name: "Show side panel", exact: true }).and(page.locator(":focus")).waitFor({ timeout });
}
