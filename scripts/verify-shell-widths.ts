import assert from "node:assert/strict";
import type { Browser, Page } from "playwright";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { DESKTOP_WINDOW_MIN_PX, SHELL_CHAT_MIN_REM, SHELL_LIST_REM, SHELL_PANEL_REM } from "../src/web/limits.ts";

// Copies of UI_SCALES and UI_SCALE_KEY: src/web/ui-scale.ts needs the DOM lib, which scripts/ compile without.
const SCALES = ["sm", "md", "lg", "xl"] as const;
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
  floorPx: number;
}

interface BrowserGlobal {
  document: {
    activeElement: {
      matches(selector: string): boolean;
      getAttribute(name: string): string | null;
    } | null;
    documentElement: { scrollWidth: number };
    querySelector(selector: string): { style: { minWidth: string }; getAttribute(name: string): string | null; getBoundingClientRect(): { width: number } } | null;
    elementFromPoint(x: number, y: number): unknown;
  };
  getComputedStyle(el: unknown): { fontSize: string; outlineStyle: string; outlineWidth: string };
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
        panelPx: width('[data-panel][id="panel"]'),
        shellPx: width('[data-shell="desktop"]'),
        floorPx: Number.parseFloat(g.document.querySelector('[data-shell="desktop"]')?.style.minWidth ?? ""),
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

async function verifyWorkPanelRoundTrip(page: Page): Promise<void> {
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

  for (const width of [1084, DESKTOP_WINDOW_MIN_PX.width, 700]) {
    const widths = await atWidth(width);
    assertColumns(widths, `Work panel at ${width}px`);
    assert.ok(widths.panelPx !== null && widths.panelPx >= SHELL_PANEL_REM.min * widths.rootPx - 0.5);
    assert.equal(widths.shellPx, Math.max(width, widths.floorPx));
  }
  const restored = await atWidth(1800);
  assert.ok(
    restored.listPx !== null && initial.listPx !== null && Math.abs(restored.listPx - initial.listPx) <= 0.25 &&
      restored.panelPx !== null && Math.abs(restored.panelPx - initial.panelPx) <= 0.25,
    `1800px round trip did not restore the panes: list ${initial.listPx}px → ${restored.listPx}px, work panel ${initial.panelPx}px → ${restored.panelPx}px`,
  );
  assert.equal(await readSaved(), saved, "Resizing the window changed the saved pane widths");
}

export async function verifyShellWidths(browser: Browser, loginUrl: string, origin: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: WIDE_PX, height: HEIGHT_PX } });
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
        g.localStorage.setItem(key, value);
        g.localStorage.setItem("agent-hub.rightRail", "closed");
      }, { key: SCALE_KEY, value: scale });
      await page.reload();
      await page.locator("#root textarea").first().waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.locator('nav[aria-label="Workspace"] button:has([data-testid^="rail-device-dot-"])').first().click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.locator('[data-panel][id="list"]').waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });

      for (const width of [DESKTOP_WINDOW_MIN_PX.width, 700, 480, 375]) {
        const label = `${scale} at ${width}px`;
        await page.setViewportSize({ width, height: HEIGHT_PX });
        const m = await settledWidths(page);
        assert.ok(m.scrollPx <= width, `${label}: page scrolls sideways (${m.scrollPx}px)`);
        assertColumns(m, label);
        assert.equal(m.shellPx, Math.max(width, m.floorPx));
        if (width === 375) await typeNarrowDraft(page, label);
      }

      await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
      assertColumns(await settledWidths(page), `${scale} back at ${WIDE_PX}px`);
      const draft = page.locator("#chat .composer-frame textarea");
      assert.equal(await draft.inputValue(), DRAFT, `${scale} back at ${WIDE_PX}px: the draft typed in the narrow window is gone`);
      await draft.fill("");

      if (scale === "md") {
        await verifyWorkPanelRoundTrip(page);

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
