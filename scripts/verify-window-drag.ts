import assert from "node:assert/strict";
import type { Page } from "playwright";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { clickWorkspaceSettings } from "./verify-steps.ts";

interface DragProbe {
  document: { elementFromPoint(x: number, y: number): { closest(selector: string): unknown } | null };
  getComputedStyle(el: unknown): { outlineStyle: string; outlineWidth: string; outlineOffset: string };
  dragMessages: unknown[];
}


async function openSettings(page: Page) {
  await clickWorkspaceSettings(page);
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  // Radix starts listening for outside presses one task after the page mounts; a press before that is not an outside press.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return settings;
}

const dragMessages = (page: Page) => page.evaluate(() => (globalThis as unknown as DragProbe).dragMessages);

export async function verifyTopBarUnderSettings(page: Page): Promise<void> {
  await page.evaluate(() => {
    const g = globalThis as unknown as DragProbe;
    g.dragMessages = [];
    const windowDrag = { postMessage: (payload: unknown) => g.dragMessages.push(payload) };
    Object.defineProperty(g, "webkit", { configurable: true, value: { messageHandlers: { windowDrag } } });
  });
  const settings = await openSettings(page);

  const title = settings.locator("[data-window-drag]").first();
  await title.click();
  await title.dblclick();
  assert.deepEqual(await dragMessages(page), [{ doubleClick: false }, { doubleClick: false }, { doubleClick: true }]);
  assert.ok(await settings.isVisible());
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  await page.getByRole("searchbox", { name: "Search conversations" }).click();
  assert.equal((await dragMessages(page)).length, 3);
}
