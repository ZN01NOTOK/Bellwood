import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { API_PATHS, type CreatePmResponse } from "../src/shared/api.ts";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "../src/web/limits.ts";

// Copies of UI_SCALES and UI_SCALE_KEY: src/web/ui-scale.ts needs the DOM lib, which scripts/ compile without.
const SCALES = ["sm", "md", "lg", "xl"] as const;
const MIN_WIDTH = { sm: 876, md: 960, lg: 1040, xl: 1120 };
const SIDE_WIDTH = { sm: 690, md: 754, lg: 818, xl: 882 };
const SCALE_KEY = "agent-hub.uiScale";
const WIDE_PX = 1280;
const HEIGHT_PX = 800;
const DRAFT = "narrow window";
const SETTLE_SAMPLES = 15;

interface ShellWidths {
  shell: string | null;
  rootPx: number;
  listPx: number | null;
  chatPx: number | null;
  panelPx: number | null;
  scrollPx: number;
  shellPx: number | null;
  layout: string | null;
}

interface BrowserGlobal {
  document: {
    activeElement: {
      matches(selector: string): boolean;
      getAttribute(name: string): string | null;
    } | null;
    documentElement: { scrollWidth: number };
    querySelector(selector: string): { getAttribute(name: string): string | null; getBoundingClientRect(): { width: number } } | null;
    elementFromPoint(x: number, y: number): { closest(selector: string): unknown } | null;
  };
  getComputedStyle(el: unknown): { fontSize: string; outlineStyle: string; outlineWidth: string; borderRadius: string; overflow: string };
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  requestAnimationFrame(cb: () => void): void;
}

interface Box {
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

/** Postcondition: returns the shell's widths once two samples, each two frames apart, measure the same, or the last sample. */
async function settledWidths(page: Page): Promise<ShellWidths> {
  return page.evaluate(async (samples) => {
    const g = globalThis as unknown as BrowserGlobal;
    // A frame runs its animation callbacks before its resize observers, so only the frame after next sees their layout.
    const nextLayout = () => new Promise<void>((done) => g.requestAnimationFrame(() => g.requestAnimationFrame(() => done())));
    const measure = async (): Promise<string> => {
      await nextLayout();
      const width = (selector: string) => g.document.querySelector(selector)?.getBoundingClientRect().width ?? null;
      const m: ShellWidths = {
        shell: g.document.querySelector("[data-shell]")?.getAttribute("data-shell") ?? null,
        rootPx: Number.parseFloat(g.getComputedStyle(g.document.documentElement).fontSize),
        listPx: width('[data-panel][id="list"]'),
        chatPx: width('[data-panel][id="chat"]'),
        panelPx: width('aside.work-panel'),
        shellPx: width('[data-shell="desktop"]'),
        layout: g.document.querySelector("aside.work-panel")?.getAttribute("data-layout") ?? null,
        scrollPx: g.document.documentElement.scrollWidth,
      };
      return JSON.stringify(m);
    };
    let last = await measure();
    for (let i = 0; i < samples; i++) {
      const next = await measure();
      if (next === last) break;
      last = next;
    }
    return JSON.parse(last) as ShellWidths;
  }, SETTLE_SAMPLES);
}

function assertColumns(m: ShellWidths, label: string): void {
  assert.equal(m.shell, "desktop", `${label}: expected the PM column beside the conversation, got the ${m.shell} shell`);
  const listMinPx = SHELL_LIST_REM.min * m.rootPx;
  const chatUsablePx = SHELL_CHAT_MIN_REM * m.rootPx;
  assert.ok(m.listPx !== null && m.listPx >= listMinPx - 0.5, `${label}: PM column ${m.listPx}px is under its ${listMinPx}px minimum`);
  assert.ok(m.chatPx !== null && m.chatPx >= chatUsablePx - 1, `${label}: conversation ${m.chatPx}px is under its usable ${chatUsablePx}px`);
}

async function assertPanelCorners(panel: Locator): Promise<void> {
  const actual = await panel.evaluate((el) => {
    const { borderRadius, overflow } = (globalThis as unknown as BrowserGlobal).getComputedStyle(el);
    return { borderRadius, overflow };
  });
  assert.deepEqual(actual, { borderRadius: "12px", overflow: "hidden" }, "The panel must clip its contents at the shell radius");
}

async function typeNarrowDraft(page: Page, label: string): Promise<void> {
  const draft = page.locator("main.chat-main .composer-frame textarea");
  await draft.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  await draft.scrollIntoViewIfNeeded();
  const onTop = await draft.evaluate((el) => {
    const r = (el as unknown as Box).getBoundingClientRect();
    const g = globalThis as unknown as BrowserGlobal;
    return r.width > 0 && g.document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
  });
  assert.ok(onTop, `${label}: the composer is covered or has no width`);
  await draft.click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  await draft.fill("");
  await page.keyboard.type(DRAFT);
  assert.equal(await draft.inputValue(), DRAFT, `${label}: typing did not reach the composer`);
}

async function verifyNarrowProfileClicks(page: Page): Promise<void> {
  using folder = mkdtempDisposableSync(join(tmpdir(), "bellwood-header-"));
  const previousUrl = page.url();
  const origin = new URL(previousUrl).origin;
  const response = await page.request.post(origin + API_PATHS.pms, {
    headers: { origin },
    data: { name: "Fern", mode: "manage_only", persona: "", folder: folder.path },
  });
  assert.equal(response.status(), 201);
  const { pmId, conversationId } = await response.json() as CreatePmResponse;
  await page.goto(`${origin}/#/c/${conversationId}`);
  const profile = page.getByRole("button", { name: "View Fern's profile" });
  await page.getByRole("button", { name: "Browse project files" }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  for (const width of [320, 375, 390]) {
    await page.setViewportSize({ width, height: HEIGHT_PX });
    const widths = await settledWidths(page);
    assert.equal(widths.shell, "desktop");
    assert.equal(widths.panelPx, null);
    assert.ok(widths.scrollPx <= width);
    for (const [part, selector] of [["avatar", '[data-slot="avatar"]'], ["chevron", ":scope > svg"]] as const) {
      const box = await profile.locator(selector).boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `XL at ${width}px hides the profile ${part}`);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const hitsProfile = await profile.evaluate((button, { x, y }) =>
        (globalThis as unknown as BrowserGlobal).document.elementFromPoint(x, y)?.closest("button") === button, point);
      assert.ok(hitsProfile, `XL at ${width}px: the profile ${part} misses its button`);
      await page.mouse.click(point.x, point.y);
      await page.waitForURL(`${origin}/#/pm/${pmId}`, { timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.getByRole("tabpanel", { name: "Info" }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.getByRole("button", { name: "Close work panel" }).click();
      await profile.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    }
  }
  await page.goto(previousUrl);
}

async function verifyWorkPanelRoundTrip(page: Page, scale: typeof SCALES[number], outDir: string): Promise<void> {
  const atWidth = async (width: number) => {
    await page.setViewportSize({ width, height: HEIGHT_PX });
    const widths = await settledWidths(page);
    assert.ok(widths.scrollPx <= width, `Work panel at ${width}px: page scrolls sideways (${widths.scrollPx}px)`);
    return widths;
  };
  const readSaved = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).localStorage.getItem("agent-hub.paneWidths"));

  await page.setViewportSize({ width: 1800, height: HEIGHT_PX });
  await page.locator('#chat header button[aria-label^="Show work panel"]').click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  const grip = page.getByRole("separator", { name: "Resize side panel" });
  await grip.focus({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  for (let i = 0; i < 6; i++) await grip.press("ArrowLeft");
  const initial = await settledWidths(page);
  const saved = await readSaved();
  assert.ok(initial.panelPx !== null && initial.panelPx > SHELL_PANEL_REM.default * initial.rootPx, "Keyboard resize did not widen the work panel");
  assert.ok(saved !== null, "Keyboard resize did not save a width");

  for (const width of [MIN_WIDTH[scale], 839, 640, 480, 375]) {
    const widths = await atWidth(width);
    assert.equal(widths.shell, "desktop");
    assert.equal(widths.shellPx, width);
    assert.equal(widths.layout, width >= SIDE_WIDTH[scale] ? "side" : "sheet");
    assert.equal(widths.chatPx !== null, widths.layout === "side");
    assert.equal(widths.listPx !== null, width === MIN_WIDTH[scale]);
    if (width === MIN_WIDTH[scale]) assertColumns(widths, scale);
    if (widths.layout === "side") {
      const chat = await page.locator("#chat").boundingBox();
      const work = await page.locator("aside.work-panel").boundingBox();
      assert.ok(chat && work && chat.x + chat.width <= work.x + 0.5, "Chat overlaps the work panel");
      assert.ok(widths.chatPx !== null && widths.chatPx >= SHELL_CHAT_MIN_REM * widths.rootPx - 1);
      assert.ok(widths.panelPx !== null && widths.panelPx >= SHELL_PANEL_REM.min * widths.rootPx - 1);
    }
    if (widths.layout === "sheet") await assertPanelCorners(page.locator(".shell-frame > .shell-sheet"));
    const panel = page.locator("aside.work-panel");
    const bounds = await panel.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 0.5);
    const controls = panel.locator('.work-panel-header [role="tab"], .work-panel-close');
    const usable = await controls.evaluateAll((items) => items.map((item) => {
      const el = item as unknown as Box & { contains(node: unknown): boolean };
      const r = el.getBoundingClientRect();
      const doc = (globalThis as unknown as BrowserGlobal).document;
      return { left: r.left, right: r.left + r.width, onTop: el.contains(doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
    }));
    assert.equal(usable.length, 4, "Expected three work panel tabs and Close");
    for (const control of usable) {
      assert.ok(control.onTop && control.left >= bounds.x && control.right <= bounds.x + bounds.width + 0.5,
        `${scale} at ${width}px clips or covers a work panel control: ${JSON.stringify(control)}`);
    }
    if (width === MIN_WIDTH[scale] || (scale === "md" && [839, 640, 480].includes(width))) {
      await page.screenshot({ animations: "disabled", path: join(outDir, `desktop-${scale}-${width}.png`) });
    }
    if (scale === "md" && width === 839) {
      await page.getByRole("button", { name: "Show project list" }).click();
      await assertPanelCorners(page.getByRole("dialog", { name: "Project list" }));
      await page.screenshot({ animations: "disabled", path: join(outDir, "desktop-md-839-list.png") });
      await page.keyboard.press("Escape");
    }
    if (scale === "md" && (width === 839 || width === 960)) {
      await page.getByRole("button", { name: /usage/i }).click();
      await page.getByRole("dialog", { name: "Usage" }).waitFor();
      await page.screenshot({ animations: "disabled", path: join(outDir, `desktop-usage-${width}.png`) });
      await page.keyboard.press("Escape");
    }
  }
  const restored = await atWidth(1800);
  assert.ok(
    restored.listPx !== null && initial.listPx !== null && Math.abs(restored.listPx - initial.listPx) <= 0.25 &&
      restored.panelPx !== null && Math.abs(restored.panelPx - initial.panelPx) <= 0.25,
    `1800px round trip did not restore the panes: list ${initial.listPx}px → ${restored.listPx}px, work panel ${initial.panelPx}px → ${restored.panelPx}px`,
  );
  assert.equal(await readSaved(), saved, "Resizing the window changed the saved pane widths");
}

export async function verifyShellWidths(browser: Browser, loginUrl: string, origin: string, outDir: string): Promise<void> {
  const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: WIDE_PX, height: HEIGHT_PX } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(loginUrl);
    await page.waitForURL(`${origin}/`, { timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    for (const scale of SCALES) {
      await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
      await page.evaluate(({ key, value }) => {
        const g = globalThis as unknown as BrowserGlobal;
        g.localStorage.removeItem("agent-hub.paneWidths");
        g.localStorage.setItem(key, value);
        g.localStorage.setItem("agent-hub.rightRail", "closed");
      }, { key: SCALE_KEY, value: scale });
      await page.reload();
      await page.locator("#root textarea").first().waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.locator('nav[aria-label="Workspace"] button:has([data-testid^="rail-device-dot-"])').first().click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.locator('[data-panel][id="list"]').waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });

      for (const width of [MIN_WIDTH[scale], 839, 700, 480, 375]) {
        const label = `${scale} at ${width}px`;
        await page.setViewportSize({ width, height: HEIGHT_PX });
        const m = await settledWidths(page);
        assert.ok(m.scrollPx <= width, `${label}: page scrolls sideways (${m.scrollPx}px)`);
        assert.equal(m.shellPx, width);
        assert.equal(m.shell, "desktop");
        if (width >= SIDE_WIDTH[scale]) assertColumns(m, label);
        else {
          assert.equal(m.listPx, null);
          assert.ok(m.chatPx !== null && m.chatPx > 0);
        }
        if (width === 375) await typeNarrowDraft(page, label);
      }

      await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
      assertColumns(await settledWidths(page), `${scale} back at ${WIDE_PX}px`);
      const draft = page.locator("#chat .composer-frame textarea");
      assert.equal(await draft.inputValue(), DRAFT, `${scale} back at ${WIDE_PX}px: the draft typed in the narrow window is gone`);
      await draft.fill("");

      if (scale === "xl") await verifyNarrowProfileClicks(page);
      await verifyWorkPanelRoundTrip(page, scale, outDir);
      if (scale === "md") {

        // Keyboard Tab focus onto a standard Button renders a visible 2px solid focus outline.
        await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
        const search = page.locator('#list input[type="search"]');
        await search.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
        await search.focus();
        await page.keyboard.press("Shift+Tab");
        const ring = await page.evaluate(() => {
          const g = globalThis as unknown as BrowserGlobal;
          const el = g.document.activeElement;
          if (!el) return null;
          const cs = g.getComputedStyle(el);
          return {
            label: el.getAttribute("aria-label"),
            focusVisible: el.matches(":focus-visible"),
            outlineStyle: cs.outlineStyle,
            outlineWidth: cs.outlineWidth,
          };
        });
        assert.ok(
          ring !== null && ring.label === "New project manager" && ring.focusVisible && ring.outlineStyle === "solid" && Number.parseFloat(ring.outlineWidth) >= 2,
          `Keyboard focus ring is hidden on ${ring?.label ?? "unknown"}: ${JSON.stringify(ring)}`,
        );
      }
    }
    assert.deepEqual(errors, [], `Shell width check hit page errors: ${errors.join("; ")}`);
  } finally {
    await context.close();
  }
}
