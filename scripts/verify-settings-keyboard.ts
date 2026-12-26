import assert from "node:assert/strict";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { DESKTOP_WINDOW_MIN_PX } from "../src/web/limits.ts";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { clickWorkspaceSettings } from "./verify-steps.ts";

// Copy of UI_SCALE_KEY: src/web/ui-scale.ts needs the DOM lib, which scripts/ compile without.
const SCALE_KEY = "agent-hub.uiScale";
const WIDE_PX = 1280;
const PHONE_PX = 390;
const MATRIX_WIDTHS_PX = [WIDE_PX, DESKTOP_WINDOW_MIN_PX.width, 700] as const;
const SETTINGS_CATEGORIES = ["General", "Providers", "Channels", "Capabilities", "Resources", "Computers", "Security & Access"] as const;
const PHONE_PAGES = [
  ["scale", "Interface scale"],
  ["notifications", "Notifications"],
  ["updates", "Updates"],
  ["providers", "Providers"],
  ["vendor-sync", "Vendor sync"],
  ["channels", "Channels"],
  ["capabilities", "Capabilities"],
  ["resources", "Resources"],
  ["computers", "Computers"],
  ["sign-in", "Sign in on another device"],
  ["browsers", "Signed-in browsers"],
] as const;
const HEIGHT_PX = 800;
// A focus trap cycles back to the first stop well before this; more stops means focus escaped the dialog.
const MAX_STOPS = 60;

export interface FocusStop {
  name: string;
  role: string;
  focusVisible: boolean;
  outline: string;
  boxShadow: string;
  ring: boolean;
}

export interface FocusStyle {
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  boxShadow: string;
}

interface RawStop extends FocusStyle {
  key: string;
  inside: boolean;
  name: string;
  role: string;
  field: boolean;
  focusVisible: boolean;
}

const alphaOf = (color: string): number => {
  if (color === "transparent") return 0;
  const args = /^[a-z-]+\(([^)]*)\)/.exec(color)?.[1];
  if (args === undefined) return 1;
  const slash = args.split("/");
  if (slash.length === 2) return Number.parseFloat(slash[1]!);
  const parts = args.split(",");
  return parts.length === 4 ? Number.parseFloat(parts[3]!) : 1;
};

/** Splits a computed box-shadow list at the commas between shadows, not the ones inside rgb(). */
const shadowsOf = (boxShadow: string): string[] => (boxShadow === "none" ? [] : boxShadow.split(/,(?![^(]*\))/).map((s) => s.trim()));

/**
 * Postcondition: true when the computed style draws a mark a person can see: a 2px or wider opaque solid outline, or on a
 * text field a field-focus shadow with a 1px or wider spread in an opaque color. Transparent or zero-spread shadows do not count.
 */
export function focusMarkVisible(style: FocusStyle, field: boolean): boolean {
  const outlinePx = style.outlineStyle === "solid" ? Number.parseFloat(style.outlineWidth) : 0;
  if (outlinePx >= 2 && alphaOf(style.outlineColor) > 0) return true;
  if (!field) return false;
  return shadowsOf(style.boxShadow).some((shadow) => {
    const color = /^([a-z-]+\([^)]*\)|transparent)/.exec(shadow)?.[1] ?? "rgb(0, 0, 0)";
    const lengths = shadow.slice(color.length).trim().split(/\s+/).filter((p) => p.endsWith("px")).map(Number.parseFloat);
    const spread = lengths[3] ?? 0;
    return spread >= 1 && alphaOf(color) > 0;
  });
}

interface BrowserGlobal {
  document: {
    activeElement: (FocusElement & { closest(selector: string): unknown }) | null;
    documentElement: { scrollWidth: number; clientWidth: number };
    querySelectorAll(selector: string): ArrayLike<{ scrollWidth: number; clientWidth: number }>;
  };
  getComputedStyle(el: unknown): FocusStyle;
  localStorage: { setItem(key: string, value: string): void };
}

interface FocusElement {
  tagName: string;
  getAnimations(): { finished: Promise<unknown> }[];
  labels?: ArrayLike<{ textContent: string | null }> | null;
  textContent: string | null;
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
}

async function readStop(): Promise<RawStop> {
  const g = globalThis as unknown as BrowserGlobal;
  const el = g.document.activeElement;
  // The field-focus line and ring fade in; reading mid-transition sees the transparent start.
  if (el !== null) await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
  if (el === null) return { key: "", inside: false, name: "", role: "", field: false, focusVisible: false, outlineStyle: "", outlineWidth: "", outlineColor: "", boxShadow: "" };
  const cs = g.getComputedStyle(el.closest(".t-field") ?? el);
  const name = el.getAttribute("aria-label") ?? el.labels?.[0]?.textContent ?? el.getAttribute("placeholder") ?? (el.textContent ?? "").trim().slice(0, 60);
  const role = el.getAttribute("role") ?? el.tagName.toLowerCase();
  return {
    key: `${role}|${name}|${el.getAttribute("id") ?? ""}`,
    inside: el.closest('[role="dialog"]') !== null,
    name,
    role,
    field: el.matches("input, textarea"),
    focusVisible: el.matches(":focus-visible"),
    outlineStyle: cs.outlineStyle,
    outlineWidth: cs.outlineWidth,
    outlineColor: cs.outlineColor,
    boxShadow: cs.boxShadow,
  };
}

/** Postcondition: the focused element's name, role, and whether it shows a visible focus mark. */
export async function readFocus(page: Page): Promise<FocusStop & { key: string; inside: boolean }> {
  const raw = await page.evaluate(readStop);
  return {
    key: raw.key,
    inside: raw.inside,
    name: raw.name,
    role: raw.role,
    focusVisible: raw.focusVisible,
    outline: `${raw.outlineStyle} ${raw.outlineWidth} ${raw.outlineColor}`,
    boxShadow: raw.boxShadow,
    ring: focusMarkVisible(raw, raw.field),
  };
}

/**
 * Postcondition: presses `key` from the focused element until focus cycles back, returning every stop in order.
 * WebKit moves Tab between text fields only; Alt+Tab reaches every control there but does not wrap inside a dialog's focus trap.
 */
export async function walkFocus(page: Page, label: string, shotDir?: string, key = "Tab"): Promise<FocusStop[]> {
  const stops: FocusStop[] = [];
  const seen = new Set<string>();
  let first: string | undefined;
  for (let i = 0; i < MAX_STOPS; i++) {
    await page.keyboard.press(key);
    const { key: id, inside, ...stop } = await readFocus(page);
    assert.ok(inside, `${label}: Tab moved focus out of the dialog after ${stops.map((s) => s.name).join(", ")}`);
    if (seen.has(id)) {
      assert.equal(id, first, `${label}: focus stuck on ${stop.role} "${stop.name}" instead of cycling back to the first stop`);
      return stops;
    }
    if (first === undefined) first = id;
    seen.add(id);
    stops.push(stop);
    if (shotDir !== undefined) await page.getByRole("dialog").last().screenshot({ path: join(shotDir, `${label}-${String(stops.length).padStart(2, "0")}.png`), animations: "disabled" });
  }
  throw new Error(`${label}: focus did not cycle within ${MAX_STOPS} Tab presses`);
}

export function assertRings(stops: readonly FocusStop[], label: string): void {
  assert.ok(stops.length > 1, `${label}: Tab reached ${stops.length} control`);
  const missing = stops.filter((s) => !s.focusVisible || !s.ring);
  assert.deepEqual(missing, [], `${label}: keyboard focus shows no 2px outline on ${missing.map((s) => `${s.role} "${s.name}"`).join(", ")}`);
}

function assertReaches(stops: readonly FocusStop[], expected: readonly string[], label: string): void {
  const names = stops.map((s) => s.name);
  const order = expected.map((name) => names.findIndex((n) => n === name || n.startsWith(`${name} `)));
  const missing = expected.filter((_, i) => order[i] === -1);
  assert.deepEqual(missing, [], `${label}: Tab never reached ${missing.join(", ")} (stops: ${names.join(", ")})`);
  const rotated = order.map((i) => (i - order[0]! + names.length) % names.length);
  assert.ok(rotated.every((v, i) => i === 0 || v > rotated[i - 1]!), `${label}: Tab order ${names.join(", ")} breaks ${expected.join(", ")}`);
}

export function assertNewPmStops(stops: readonly FocusStop[], folderPicker: boolean): void {
  const expected = ["Name", "Memory", "Main folder", "Model", "Create", "Close"];
  assertReaches(stops, ["Folder path", ...(folderPicker ? ["Choose…"] : [])], "Main folder");
  assertReaches(stops, expected, "New PM");
  assertRings(stops, "New PM");
}

async function noSidewaysScroll(page: Page, label: string): Promise<void> {
  const over = await page.evaluate(() => {
    const g = globalThis as unknown as BrowserGlobal;
    const scrollers = Array.from(g.document.querySelectorAll(".dialog-body-fade, main, [role=dialog], [role=dialog] [data-scrolls], [role=dialog] .t-panel-body"));
    const page = g.document.documentElement;
    return [page, ...scrollers].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.scrollWidth}>${el.clientWidth}`);
  });
  assert.deepEqual(over, [], `${label}: Settings scrolls sideways`);
}

async function noCloseOverlap(page: Page, label: string): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const nav = await dialog.getByRole("navigation", { name: "Settings sections" }).boundingBox();
  const body = await dialog.locator(".t-panel-body").boundingBox();
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const cross = await close.boundingBox();
  assert.ok(nav && body && cross, label + ": missing navigation, content or Close");
  assert.ok(nav.x + nav.width <= body.x + 0.5 && body.width > 0, label + ": categories overlap the page");
  assert.ok(cross.y + cross.height <= body.y + 0.5, label + ": Close overlaps the scrolling content");
  await close.click({ trial: true, timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
}

async function verifySettingsWidths(page: Page, origin: string): Promise<void> {
  for (const scale of ["sm", "xl"] as const) {
    await page.evaluate(({ key, value }) => (globalThis as unknown as BrowserGlobal).localStorage.setItem(key, value), { key: SCALE_KEY, value: scale });
    for (const width of MATRIX_WIDTHS_PX) {
      const label = `${scale} at ${width}px`;
      await page.setViewportSize({ width, height: HEIGHT_PX });
      await page.goto(`${origin}/`);
      const list = page.getByRole("button", { name: "Open projects" });
      await list.or(page.getByRole("navigation", { name: "Projects" })).first().waitFor();
      if (await list.isVisible()) await list.click();
      await clickWorkspaceSettings(page);
      const dialog = page.locator('[role="dialog"][data-area="settings"]');
      await dialog.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      assert.equal(await dialog.getByRole("switch", { name: "New desktop" }).count(), 0);
      for (const category of SETTINGS_CATEGORIES) {
        await dialog.getByRole("navigation").getByRole("button", { name: category, exact: true }).click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
        await dialog.getByRole("region", { name: category, exact: true }).getByRole("heading", { name: category, level: 2, exact: true }).first().waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
        await noSidewaysScroll(page, `${label} ${category}`);
        await noCloseOverlap(page, `${label} ${category}`);
      }
    }
  }
}

/**
 * Postcondition: General settings, New PM, and their phone and scale variants keep every control keyboard-visible and in bounds,
 * and every Settings category holds its layout at Compact and XL at 960px and 700px.
 */
export async function verifySettingsKeyboard(browser: Browser, loginUrl: string, origin: string, folderPicker: boolean, shotDir?: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: WIDE_PX, height: HEIGHT_PX } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(loginUrl);
    await page.waitForURL(`${origin}/`, { timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    const phone = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: PHONE_PX, height: HEIGHT_PX }, storageState: await context.storageState() });
    try {
      const phonePage = await phone.newPage();
      for (const scale of ["sm", "xl"]) {
        await phonePage.goto(origin);
        await phonePage.evaluate(({ key, value }) => (globalThis as unknown as BrowserGlobal).localStorage.setItem(key, value), { key: SCALE_KEY, value: scale });
        await phonePage.goto(`${origin}/#/settings`);
        await phonePage.reload();
        await phonePage.locator('html[data-start-shell="mobile"]').getByRole("heading", { name: "Settings", level: 1 }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
        await noSidewaysScroll(phonePage, `${scale} phone Settings`);
        for (const [section, title] of PHONE_PAGES) {
          await phonePage.goto(`${origin}/#/settings/${section}`);
          await phonePage.getByRole("heading", { name: title, level: 1 }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
          await noSidewaysScroll(phonePage, `${scale} phone ${title}`);
        }
      }
    } finally {
      await phone.close();
    }
    await verifySettingsWidths(page, origin);
    await page.evaluate((key) => (globalThis as unknown as BrowserGlobal).localStorage.setItem(key, "md"), SCALE_KEY);
    await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
    await page.goto(`${origin}/`);
    await clickWorkspaceSettings(page);
    await page.getByRole("button", { name: "General", exact: true }).focus({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    const general = await walkFocus(page, "settings-general", shotDir);
    assertReaches(general, [...SETTINGS_CATEGORIES, "Close", "Interface scale", "Theme"], "Settings General");
    assertRings(general, "Settings General");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "detached", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await page.getByRole("button", { name: "New project manager" }).first().click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    const dialog = page.getByRole("dialog", { name: "New project manager" });
    await dialog.getByRole("textbox", { name: "Name" }).fill("Keyboard check", { timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await dialog.getByRole("textbox", { name: "Memory" }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    assert.ok(await dialog.getByRole("button", { name: "Create" }).isEnabled(), "New PM: Create stays disabled with a valid name");
    await dialog.getByRole("textbox", { name: "Name" }).focus();
    const stops = await walkFocus(page, "new-pm", shotDir);
    const folder = dialog.getByRole("button", { name: "Main folder" });
    await folder.focus();
    await folder.press("Enter");
    const path = page.getByRole("textbox", { name: "Folder path" });
    await path.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    stops.push(await readFocus(page));
    if (folderPicker) {
      await page.keyboard.press("Tab");
      stops.push(await readFocus(page));
    }
    await page.keyboard.press("Escape");
    const focused = page.locator(":focus");
    await folder.and(focused).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await page.keyboard.press("Tab");
    await dialog.getByRole("button", { name: "Model", exact: true }).and(focused).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await page.keyboard.press("Enter");
    const model = page.getByRole("dialog", { name: "Change model" });
    await model.getByRole("menuitem", { name: /^Provider:/ }).and(focused).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    const rows = [await readFocus(page)];
    for (const key of ["ArrowDown", "ArrowDown"]) {
      await page.keyboard.press(key);
      rows.push(await readFocus(page));
    }
    assert.deepEqual(rows.map((row) => row.name.split(":")[0]), ["Provider", "Model", "Effort"]);
    assertRings(rows, "Model menu");
    assertNewPmStops(stops, folderPicker);
    assert.deepEqual(errors, [], `Settings keyboard check hit page errors: ${errors.join("; ")}`);
  } finally {
    await context.close();
  }
}
