import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { API_PATHS, type CreatePmResponse, type QuotaResponse } from "../src/shared/api.ts";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import type { WorkPage } from "../src/shared/task-groups.ts";
import { UI_TARGET } from "../src/shared/ui-target.ts";
import { RECENT_WORK_ROWS, SHELL_CHAT_MIN_REM, SHELL_GAP_PX, SHELL_LIST_REM, SHELL_PANEL_REM } from "../src/web/limits.ts";

// Copies of UI_SCALES and UI_SCALE_KEY: src/web/ui-scale.ts needs the DOM lib, which scripts/ compile without.
const SCALES = ["sm", "md", "lg", "xl"] as const;
const MIN_WIDTH = { sm: 876, md: 960, lg: 1040, xl: 1120 };
const SIDE_WIDTH = { sm: 552, md: 609, lg: 666, xl: 723 };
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
      textContent: string | null;
      matches(selector: string): boolean;
      getAttribute(name: string): string | null;
    } | null;
    documentElement: { scrollWidth: number; dataset: Record<string, string | undefined> };
    querySelector(selector: string): { getAttribute(name: string): string | null; getBoundingClientRect(): { width: number } } | null;
    elementFromPoint(x: number, y: number): { closest(selector: string): unknown } | null;
  };
  getComputedStyle(el: unknown, pseudoElt?: string | null): {
    fontSize: string;
    outlineStyle: string;
    outlineWidth: string;
    borderRadius: string;
    overflow: string;
  };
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
        shell: g.document.documentElement.dataset.startShell ?? null,
        rootPx: Number.parseFloat(g.getComputedStyle(g.document.documentElement).fontSize),
        listPx: width('[data-panel][id="list"]'),
        chatPx: width('[data-panel][id="chat"]'),
        panelPx: width('#panel'),
        shellPx: width('#workbench'),
        layout: g.document.querySelector("#panel") ? (g.document.querySelector("#chat [inert]") ? "sheet" : "side") : null,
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
  assert.deepEqual(actual, { borderRadius: "0px", overflow: "hidden" }, "The panel must clip its contents at the shell radius");
}

async function typeNarrowDraft(page: Page, label: string): Promise<void> {
  const draft = page.locator("#chat .t-box textarea");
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

const HEADER_WIDTHS = [320, 375, 390, 600, 839];
const CLICK_WIDTHS = { xl: [320, 375, 390], lg: [320, 390], md: [320], sm: [320] };
const SMOKE_DELIVERY = { workerId: 1, conversationId: 1001, title: "Smoke delivery" };
const HEADER_BUTTONS = ["Side chat", "Terminal", "Files", "Show side panel"];

interface HeaderProbe {
  header: Rect | null;
  controls: Array<{ name: string; box: Rect; parts: Array<{ part: string; box: Rect; hits: boolean }> }>;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HeaderDom {
  textContent: string | null;
  querySelector(selector: string): HeaderDom | null;
  querySelectorAll(selector: string): Iterable<HeaderDom>;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): Rect;
}

function probeHeader(profileName: string): HeaderProbe {
  const g = globalThis as unknown as { document: HeaderDom & BrowserGlobal["document"] };
  const rect = (el: HeaderDom): Rect => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const header = g.document.querySelector("#chat header");
  const controls = Array.from(header?.querySelectorAll("button") ?? [], (button, i) => {
    const name = button.getAttribute("aria-label") ?? button.textContent?.trim() ?? `button ${i}`;
    const targets: Array<[string, HeaderDom | null]> = name === profileName
      ? [["name", button.querySelector(".t-cut")], ["center", button]]
      : [["center", button]];
    const parts = targets.map(([part, el]) => {
      const box: Rect = el ? rect(el) : { x: 0, y: 0, width: 0, height: 0 };
      const hit = g.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { part, box, hits: hit?.closest("button") === button };
    });
    return { name, box: rect(button), parts };
  });
  return { header: header ? rect(header) : null, controls };
}

async function assertHeaderHits(page: Page, pmName: string, label: string, width: number, open = false): Promise<void> {
  const profileName = pmName;
  const { header, controls } = await page.evaluate(probeHeader, profileName);
  assert.ok(header, `${label}: the conversation header is missing`);
  const names = controls.map((c) => c.name);
  for (const expected of [profileName, ...HEADER_BUTTONS.filter(name => !open || name !== "Show side panel")]) {
    assert.ok(names.includes(expected), `${label}: the header lacks ${String(expected)}`);
  }
  for (const [i, a] of controls.entries()) {
    const right = a.box.x + a.box.width;
    assert.ok(a.box.width > 0 && a.box.x >= header.x - 0.5 && right <= Math.min(header.x + header.width, width) + 0.5, `${label}: ${a.name} sticks out of the header`);
    for (const b of controls.slice(i + 1)) {
      const apart = right <= b.box.x + 0.5 || b.box.x + b.box.width <= a.box.x + 0.5 ||
        a.box.y + a.box.height <= b.box.y + 0.5 || b.box.y + b.box.height <= a.box.y + 0.5;
      assert.ok(apart, `${label}: ${a.name} overlaps ${b.name}`);
    }
    for (const { part, box, hits } of a.parts) {
      assert.ok(box.width > 0 && box.height > 0, `${label}: ${a.name} ${part} is hidden`);
      assert.ok(hits, `${label}: the ${a.name} ${part} at ${Math.round(box.x + box.width / 2)},${Math.round(box.y + box.height / 2)} lands on another control`);
    }
  }
}

async function verifyMacHeader(page: Page, pmName: string): Promise<void> {
  const listToggle = page.getByRole("button", { name: "Open projects" });
  await page.evaluate(() => {
    (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.macosApp = "true";
  });
  try {
    await page.getByRole("button", { name: "Show side panel", exact: true }).click();
    await page.setViewportSize({ width: 850, height: HEIGHT_PX });
    await settledWidths(page);
    await listToggle.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    const listBounds = await listToggle.boundingBox();
    assert.ok(listBounds && listBounds.x >= 88, `Project list overlaps the native controls: ${JSON.stringify(listBounds)}`);
    await assertHeaderHits(page, pmName, "macOS side panel", 850, true);
    await listToggle.click();
    const drawer = page.getByRole("dialog", { name: "Projects" });
    await drawer.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });

    await page.setViewportSize({ width: 390, height: HEIGHT_PX });
    await settledWidths(page);
    const panel = page.locator("#panel");
    const title = await panel.getByRole("tab", { name: "Work" }).boundingBox();
    assert.ok(title && title.x >= 88, "Work title overlaps window controls");
    await panel.getByRole("button", { name: "Hide side panel" }).click();
    const head = page.locator("#chat header");
    await head.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    assert.ok(((await head.locator("h2").boundingBox())?.x ?? 0) >= 88, "Compact chat overlaps window controls");
    await assertHeaderHits(page, pmName, "macOS compact chat", 390);
  } finally {
    await page.evaluate(() => {
      delete (globalThis as unknown as BrowserGlobal).document.documentElement.dataset.macosApp;
    });
  }
}

async function verifyHeaderClicks(page: Page, scale: typeof SCALES[number], pmName: string): Promise<void> {
  const profile = page.locator("#chat header").getByRole("button", { name: pmName, exact: true });
  await page.getByRole("button", { name: "Files", exact: true }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  for (const width of [...HEADER_WIDTHS, MIN_WIDTH[scale]]) {
    const label = `${scale} header at ${width}px`;
    await page.setViewportSize({ width, height: HEIGHT_PX });
    const widths = await settledWidths(page);
    assert.equal(widths.shell, "desktop");
    assert.equal(widths.panelPx, null);
    assert.ok(widths.scrollPx <= width, `${label}: page scrolls sideways (${widths.scrollPx}px)`);
    await assertHeaderHits(page, pmName, label, width);
    if (!CLICK_WIDTHS[scale].includes(width)) continue;
    for (const part of ["name", "button"]) {
      const box = await (part === "button" ? profile : profile.locator(".t-cut")).boundingBox();
      assert.ok(box, `${label}: the profile ${part} is hidden`);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const menu = page.getByRole("dialog", { name: pmName });
      await menu.getByRole("menuitem", { name: /^Memory/ }).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      await profile.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    }
  }
  if (scale === "xl") await verifyMacHeader(page, pmName);
}

async function verifyWorkPanelRoundTrip(page: Page, scale: typeof SCALES[number], outDir: string, folder: string): Promise<void> {
  const origin = new URL(page.url()).origin;
  const name = `Fern ${scale}`;
  const response = await page.request.post(origin + API_PATHS.pms, {
    headers: { origin },
    data: { name, persona: "", folder },
  });
  assert.equal(response.status(), 201);
  const { pmId, conversationId } = await response.json() as CreatePmResponse;
  const recent = origin + API_PATHS.taskGroups(pmId, { window: "recent", limit: RECENT_WORK_ROWS });
  const history = origin + API_PATHS.taskGroups(pmId, { window: "completed" });
  const matches = (url: URL) => url.href === recent || url.href === history;
  const finishedAt = Date.now();
  const delivery = {
    kind: "completed", pmId, revision: 0, total: 1, next: null, previous: null,
    items: [{
      kind: "worker", ...SMOKE_DELIVERY, outcome: "done", finishedAt, prUrl: null,
      latestReport: {
        workerId: SMOKE_DELIVERY.workerId, pmConversationId: conversationId, messageId: 1, createdAt: finishedAt,
        source: { kind: "ungrouped" }, status: "done", summary: "All checks passed",
      },
    }],
  } satisfies WorkPage;
  const served = new Set<string>();
  await page.route(matches, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    served.add(route.request().url());
    return route.fulfill({ json: delivery });
  });
  try {
    await page.goto(`${origin}/#/c/${conversationId}`);
    await verifyHeaderClicks(page, scale, name);
    await verifyWorkPanelWidths(page, scale, outDir);
    assert.deepEqual(served, new Set([recent, history]), `${scale}: expected both work windows`);
  } finally {
    await page.unroute(matches);
  }
}

async function assertUsable(controls: Locator, expected: readonly (string | RegExp)[], within: Rect, label: string): Promise<void> {
  const found = await controls.evaluateAll((items) => items.map((item) => {
    const el = item as unknown as Box & { contains(node: unknown): boolean; getAttribute(name: string): string | null; textContent: string | null; scrollWidth: number; clientWidth: number };
    const r = el.getBoundingClientRect();
    const doc = (globalThis as unknown as BrowserGlobal).document;
    return {
      name: el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "",
      left: r.left, right: r.left + r.width, width: r.width, height: r.height,
      clipped: el.scrollWidth > el.clientWidth + 0.5,
      onTop: el.contains(doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    };
  }));
  const names = found.map((control) => control.name);
  assert.equal(found.length, expected.length, `${label}: expected ${expected.map(String).join(", ")}, got ${JSON.stringify(names)}`);
  for (const [i, want] of expected.entries()) {
    assert.ok(typeof want === "string" ? names[i] === want : want.test(names[i]!), `${label}: expected ${String(want)} at ${i}, got ${JSON.stringify(names)}`);
  }
  for (const control of found) {
    assert.ok(control.width > 0 && control.height > 0 && control.onTop && !control.clipped &&
      control.left >= within.x - 0.5 && control.right <= within.x + within.width + 0.5,
    `${label} clips or covers a control: ${JSON.stringify(control)}`);
  }
}

async function assertDelivery(scope: Locator, bounds: Rect, label: string): Promise<void> {
  const { workerId, title } = SMOKE_DELIVERY;
  const text = `#${workerId} ${title}`;
  const row = scope.getByRole("button").filter({ hasText: text });
  const heading = row.getByText(text, { exact: true });
  await heading.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  await assertUsable(row.or(heading), [/^#\d+ /, text], bounds, label);
}

async function verifyWorkPanelWidths(page: Page, scale: typeof SCALES[number], outDir: string): Promise<void> {
  const atWidth = async (width: number) => {
    await page.setViewportSize({ width, height: HEIGHT_PX });
    const widths = await settledWidths(page);
    assert.ok(widths.scrollPx <= width, `Work panel at ${width}px: page scrolls sideways (${widths.scrollPx}px)`);
    return widths;
  };
  const readSaved = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).localStorage.getItem("agent-hub.paneWidths"));

  await page.setViewportSize({ width: 1800, height: HEIGHT_PX });
  await page.locator('#chat header button[aria-label="Show side panel"]').click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  const grip = page.getByRole("separator", { name: "Resize side panel" });
  await grip.focus({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
  for (let i = 0; i < 6; i++) await grip.press("ArrowLeft");
  const initial = await settledWidths(page);
  const saved = await readSaved();
  assert.ok(initial.panelPx !== null && initial.panelPx > UI_TARGET.rhythmRem.columns.right * initial.rootPx, "Keyboard resize did not widen the work panel");
  assert.ok(saved !== null, "Keyboard resize did not save a width");

  for (const width of [MIN_WIDTH[scale], 839, 640, 480, 375]) {
    const widths = await atWidth(width);
    assert.equal(widths.shell, "desktop");
    assert.equal(widths.shellPx, width);
    assert.equal(widths.layout, width >= SIDE_WIDTH[scale] ? "side" : "sheet");
    assert.equal((widths.chatPx ?? 0) > 0, widths.layout === "side");
    assert.equal(widths.listPx !== null, width >= (SHELL_LIST_REM.min + SHELL_CHAT_MIN_REM + SHELL_PANEL_REM.min) * widths.rootPx + SHELL_GAP_PX);
    if (width === MIN_WIDTH[scale]) assertColumns(widths, scale);
    if (widths.layout === "side") {
      const chat = await page.locator("#chat").boundingBox();
      const work = await page.locator("#panel").boundingBox();
      assert.ok(chat && work && chat.x + chat.width <= work.x + 0.5, "Chat overlaps the work panel");
      assert.ok(widths.chatPx !== null && widths.chatPx >= SHELL_CHAT_MIN_REM * widths.rootPx - 1);
      assert.ok(widths.panelPx !== null && widths.panelPx >= SHELL_PANEL_REM.min * widths.rootPx - 1);
    }
    if (widths.layout === "sheet") await assertPanelCorners(page.locator("#project-columns"));
    const panel = page.locator("#panel");
    const bounds = await panel.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 0.5);
    const label = `${scale} at ${width}px`;
    await assertUsable(panel.locator('.t-tabs-head [role="tab"], .t-tabs-head button[aria-label="Hide side panel"]'), ["Work", "Hide side panel"], bounds, `${label} Work header`);
    const recent = panel.getByRole("region", { name: "Done", exact: true });
    await assertDelivery(recent, bounds, `${label} Recent delivery`);
    const historyLink = recent.getByRole("button", { name: "Done", exact: true });
    await assertUsable(historyLink, ["Done"], bounds, `${label} Recent`);
    await historyLink.click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await assertUsable(panel.locator('.t-panel header h2, .t-panel header button:not([aria-label="Open projects"])'), ["Back", "Done"], bounds, `${label} History header`);
    await assertDelivery(panel, bounds, `${label} History delivery`);
    await panel.getByRole("button", { name: "Back", exact: true }).click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await historyLink.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    await assertDelivery(recent, bounds, `${label} returned delivery`);
    if (widths.layout === "side") {
      const chatHeader = page.locator("#chat header").first();
      const header = await chatHeader.boundingBox();
      assert.ok(header, `${label}: the conversation header is hidden beside the work panel`);
      await assertUsable(chatHeader.locator('button[aria-label="Files"], h2 button'),
        [/^Fern /, "Files"], header, `${label} project resources beside the work panel`);
    }
    if (width === MIN_WIDTH[scale] || (scale === "md" && [839, 640, 480].includes(width))) {
      await page.screenshot({ animations: "disabled", path: join(outDir, `desktop-${scale}-${width}.png`) });
    }
    if (scale === "md" && width === 640) {
      await page.getByRole("button", { name: "Open projects" }).click();
      const drawer = page.getByRole("dialog", { name: "Projects" });
      await drawer.getByRole("navigation", { name: "Projects" }).waitFor();
      const drawerBox = await drawer.boundingBox();
      assert.ok(drawerBox && drawerBox.x >= 0 && drawerBox.x + drawerBox.width <= width);
      await page.screenshot({ animations: "disabled", path: join(outDir, "desktop-md-640-list.png") });
      await page.mouse.click(drawerBox.x < width / 2 ? width - 1 : 1, HEIGHT_PX - 1);
      await drawer.waitFor({ state: "hidden", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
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

async function verifyUsageMeters(page: Page): Promise<void> {
  let utilization = 0;
  const quotaUrl = `**${API_PATHS.quota}*`;
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  await page.route(quotaUrl, (route) => route.fulfill({ json: {
    groups: [{ vendor: "claude", id: "claude", windows: { five_hour: { utilization, resetsAt, status: "allowed" } } }],
  } satisfies QuotaResponse }));

  const button = page.getByRole("button", { name: "Usage" });
  const popover = page.getByRole("dialog", { name: "Usage" });
  try {
    for (const used of [0.5, 0.85, 1]) {
      utilization = used;
      await button.click();
      await popover.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      const meter = popover.locator(`[role="progressbar"][aria-valuenow="${used * 100}"]`);
      await meter.waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator(`html[data-ui-theme="${theme}"]`).waitFor({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
        // The opening popover scales both widths, so compare them in the same frame.
        const { bar, fill } = await meter.evaluate((el) => {
          const track = el as unknown as Box & { querySelectorAll(selector: string): ArrayLike<Box> };
          const spans = track.querySelectorAll("span");
          return {
            bar: track.getBoundingClientRect().width,
            fill: spans.length === 1 ? spans[0]!.getBoundingClientRect().width : undefined,
          };
        });
        assert.ok(bar > 0 && fill !== undefined && fill > 0 && Math.abs(fill - bar * used) < 1,
          `${theme}: Usage meter shows the wrong fraction (expected ${used * 100}%, fill ${fill}px, track ${bar}px)`);
      }
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden", timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
    }
  } finally {
    await page.unroute(quotaUrl);
    await page.emulateMedia({ colorScheme: null });
  }
}

export async function verifyShellWidths(browser: Browser, loginUrl: string, origin: string, outDir: string): Promise<void> {
  const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: WIDE_PX, height: HEIGHT_PX } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(VERIFY_SMOKE_STEP_TIMEOUT_MS);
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
      await page.locator("nav li button").first().click({ timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS });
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
      const draft = page.locator("#chat .t-box textarea");
      assert.equal(await draft.inputValue(), DRAFT, `${scale} back at ${WIDE_PX}px: the draft typed in the narrow window is gone`);
      await draft.fill("");

      using folder = mkdtempDisposableSync(join(tmpdir(), "bellwood-header-"));
      const previousUrl = page.url();
      await verifyWorkPanelRoundTrip(page, scale, outDir, folder.path);
      await page.goto(previousUrl);
      if (scale === "md") {

        // Keyboard Tab focus onto a standard Button renders a visible 2px solid focus outline.
        await page.setViewportSize({ width: WIDE_PX, height: HEIGHT_PX });
        await page.locator("nav .t-group-toggle").first().focus();
        await page.keyboard.press("Shift+Tab");
        const ring = await page.evaluate(() => {
          const g = globalThis as unknown as BrowserGlobal;
          const el = g.document.activeElement;
          if (!el) return null;
          const cs = g.getComputedStyle(el);
          return {
            label: el.textContent,
            focusVisible: el.matches(":focus-visible"),
            outlineStyle: cs.outlineStyle,
            outlineWidth: cs.outlineWidth,
          };
        });
        assert.ok(
          ring !== null && ring.label?.startsWith("Router") && ring.focusVisible && ring.outlineStyle === "solid" && Number.parseFloat(ring.outlineWidth) >= 2,
          `Keyboard focus ring is hidden on ${ring?.label ?? "unknown"}: ${JSON.stringify(ring)}`,
        );
      }
    }
    await verifyUsageMeters(page);
    assert.deepEqual(errors, [], `Shell width check hit page errors: ${errors.join("; ")}`);
  } finally {
    await context.close();
  }
}
