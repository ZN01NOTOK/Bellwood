import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { API_PATHS } from "../src/shared/api.ts";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";

const PROGRESS_ENTRY_MARKS = ["desktop-progress", "agent-hub.desktopProgress.v1", "Back to current desktop"];

export function progressEntryFiles(dist: string): string[] {
  if (!existsSync(dist)) return [];
  return readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:js|html)$/.test(file))
    .filter((file) => {
      const text = readFileSync(join(dist, file), "utf8");
      return PROGRESS_ENTRY_MARKS.some((mark) => text.includes(mark));
    });
}

export async function verifyDesktopEntry(page: Page): Promise<void> {
  const timeout = VERIFY_SMOKE_STEP_TIMEOUT_MS;
  const desktop = page.locator('html[data-start-shell="desktop"] [data-area="workbench"] #workbench');
  const ready = async () => {
    await desktop.getByRole("navigation", { name: "Projects" }).waitFor({ timeout });
    await desktop.getByRole("region", { name: "Router" }).getByRole("textbox", { name: "Message" }).waitFor({ timeout });
    assert.equal(await page.locator('[data-shell="desktop"], [data-shell="mobile"]').count(), 0);
  };
  await ready();
  for (const choice of ["legacy", "new"]) {
    await page.evaluate((value) => {
      const g = globalThis as unknown as { sessionStorage: { setItem(k: string, v: string): void } };
      g.sessionStorage.setItem("agent-hub.desktopProgress.v1", value);
    }, choice);
    await page.reload({ timeout });
    await ready();
  }
  await page.evaluate(() => {
    const g = globalThis as unknown as { sessionStorage: { removeItem(k: string): void } };
    g.sessionStorage.removeItem("agent-hub.desktopProgress.v1");
  });
  const state = new URL(API_PATHS.state, page.url()).href;
  // A malformed success exercises the retry UI without masking any HTTP console errors.
  await page.route(state, (route) => route.fulfill({ status: 200, body: "invalid" }), { times: 1 });
  await page.reload({ timeout });
  const retry = page.locator('html[data-start-shell="desktop"] .t-empty[role="alert"]').getByRole("button", { name: "Try again" });
  await retry.waitFor({ timeout });
  assert.equal(await page.getByRole("button", { name: "Back to current desktop" }).count(), 0);
  await retry.click({ timeout });
  await ready();
}
