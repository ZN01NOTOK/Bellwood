import type { Page } from "playwright";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { readFocus } from "./verify-settings-keyboard.ts";

/**
 * Precondition: `page` shows a project manager's conversation with the work panel closed.
 * Postcondition: the work panel toggle pressed with the mouse right after typing shows no focus mark, and the Work tab
 * reached again by Shift+Tab shows the 2px keyboard outline. The work panel is closed again and the draft is empty.
 */
export async function verifyTabFocus(page: Page): Promise<void> {
  const timeout = VERIFY_SMOKE_STEP_TIMEOUT_MS;
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.click({ timeout });
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  await page.getByRole("button", { name: "Show side panel", exact: true }).click({ timeout });
  await page.getByRole("region", { name: "Work", exact: true }).waitFor({ timeout });
  const pressed = await readFocus(page);
  if (pressed.focusVisible) {
    throw new Error(`Pressing the work panel toggle after typing drew a keyboard focus mark: ${JSON.stringify(pressed)}`);
  }
  await page.getByRole("button", { name: "Hide side panel" }).focus();
  await page.keyboard.press("Shift+Tab");
  const tabbed = await readFocus(page);
  if (tabbed.name !== "Work" || !tabbed.ring) throw new Error(`Shift+Tab back to the work panel toggle drew no focus mark: ${JSON.stringify(tabbed)}`);
  await page.locator("#panel").getByRole("button", { name: "Hide side panel" }).click({ timeout });
  await page.getByRole("button", { name: "Show side panel", exact: true }).and(page.locator(":focus")).waitFor({ timeout });
}
