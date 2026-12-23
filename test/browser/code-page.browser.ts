// A whole file as code in a real browser, over made-up files. CODE_SHOTS=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, it } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { UI_SCALE_ROOT_PX, type UiScale } from "../../src/shared/ui-tokens.ts";

const LINES = 10_000;
/** Loose limits that catch a file drawn line by line, not a slow machine. */
const FILL_MAX_MS = 1_000;
const FRAME_MAX_MS = 200;
const SCROLL_STEPS = 60;
const SCALES = Object.keys(UI_SCALE_ROOT_PX) as UiScale[];

interface View {
  scrollTop: number;
  scrollLeft: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}
type Style = Record<"backgroundColor" | "borderTopWidth" | "borderRadius" | "boxShadow" | "fontSize" | "whiteSpace", string>;
interface PageGlobals {
  __codePage: { fill(lines: number): Promise<number> };
  document: { documentElement: View };
  navigator: { clipboard: { writeText(text: string): Promise<void> } };
  __copied: string[];
  getComputedStyle(element: unknown): Style;
  requestAnimationFrame(callback: () => void): number;
}

let browser: Browser;
let vite: ViteDevServer;
let origin: string;
let shots: string;

before(async () => {
  shots = process.env.CODE_SHOTS ? resolve(process.env.CODE_SHOTS) : mkdtempSync(join(tmpdir(), "code-page-"));
  mkdirSync(shots, { recursive: true });
  vite = await createServer({
    configFile: false, root: resolve(import.meta.dirname, "../../src/web"), plugins: [react(), tailwindcss()], logLevel: "error",
    cacheDir: mkdtempSync(join(tmpdir(), "code-page-vite-")), server: { host: "127.0.0.1", port: 0 },
  });
  await vite.listen();
  origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
  console.log(`pictures: ${shots}`);
});

after(async () => {
  await browser?.close();
  await vite?.close();
});

async function open(t: { after(fn: () => unknown): void }, query: Record<string, string>): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  t.after(() => assert.deepEqual(problems, []));
  await page.goto(`${origin}/bench/code-page.html?${new URLSearchParams(query).toString()}`);
  await page.locator(".t-panel").first().waitFor();
  return page;
}

const codeOf = (page: Page) => page.locator(".t-code-page");
const viewOf = (target: Locator) => target.evaluate((element) => {
  const { scrollTop, scrollLeft, scrollHeight, clientHeight, scrollWidth, clientWidth } = element as unknown as View;
  return { scrollTop, scrollLeft, scrollHeight, clientHeight, scrollWidth, clientWidth };
});
const styleOf = (target: Locator) => target.evaluate((element) => {
  const { backgroundColor, borderTopWidth, borderRadius, boxShadow, fontSize, whiteSpace } = (globalThis as unknown as PageGlobals).getComputedStyle(element);
  return { backgroundColor, borderTopWidth, borderRadius, boxShadow, fontSize, whiteSpace };
});
const leftOf = async (target: Locator) => (await target.boundingBox())!.x;

for (const theme of ["light", "dark"]) {
  for (const scale of SCALES) {
    void it(`fills the panel without a card, ${theme} ${scale}`, async (t) => {
      const page = await open(t, { sample: "code", theme, scale });
      const { fontSize, ...frame } = await styleOf(codeOf(page));
      assert.deepEqual(frame, { backgroundColor: "rgba(0, 0, 0, 0)", borderTopWidth: "0px", borderRadius: "0px", boxShadow: "none", whiteSpace: "normal" });
      assert.ok(Math.abs(parseFloat(fontSize) - UI_SCALE_ROOT_PX[scale] * 0.875) < 0.01, fontSize);
      const panel = (await page.locator(".t-panel").boundingBox())!;
      const code = (await codeOf(page).boundingBox())!;
      assert.ok(Math.abs(code.width - panel.width) < 1 && Math.abs(code.y + code.height - panel.y - panel.height) < 1, "the page reaches the edges of the panel");
      assert.ok(Math.abs(await leftOf(page.locator(".t-code-page code")) - await leftOf(page.locator(".t-panel-title"))) < 1, "code starts under the title");
      await page.screenshot({ path: join(shots, `page-${theme}-${scale}.png`) });
      await page.setViewportSize({ width: 1760, height: 1200 });
      await page.goto(`${origin}/bench/code-page.html?theme=${theme}&scale=${scale}`);
      await page.locator(".t-code").last().waitFor();
      await page.screenshot({ path: join(shots, `samples-${theme}-${scale}.png`) });
    });
  }
}

void it("leaves the card in a message as it was", async (t) => {
  const page = await open(t, {});
  const cards = await page.locator(".t-code").all();
  assert.equal(cards.length, 2, "one in Markdown and one alone");
  for (const card of cards) {
    const style = await styleOf(card);
    assert.equal(style.borderRadius, "18px");
    assert.match(style.boxShadow, /inset/);
    assert.equal((await styleOf(card.locator(".t-code-body"))).whiteSpace, "pre-wrap");
    assert.equal(await card.getByRole("button", { name: "Copy" }).count(), 1);
  }
});

for (const width of ["narrow", "default", "wide"]) {
  void it(`scrolls a long line sideways inside the page, ${width}`, async (t) => {
    const page = await open(t, { sample: "code", width });
    const code = codeOf(page);
    const atRest = await viewOf(code);
    assert.ok(atRest.scrollWidth > atRest.clientWidth * 1.5, "the long line does not wrap");
    const title = await leftOf(page.locator(".t-panel-title"));
    await page.getByRole("button", { name: "Copy" }).focus();
    await page.keyboard.press("Tab");
    assert.ok(await code.evaluate((element) => (element as unknown as { matches(selector: string): boolean }).matches(":focus-visible")), "Tab reaches the code");
    await page.screenshot({ path: join(shots, `focus-${width}.png`) });
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction((element) => (element as unknown as View).scrollLeft > 0, await code.elementHandle());
    await code.evaluate((element) => {
      (element as unknown as View).scrollLeft = 1_000_000;
    });
    const atEnd = await viewOf(code);
    assert.ok(Math.abs(atEnd.scrollLeft + atEnd.clientWidth - atEnd.scrollWidth) <= 1);
    const text = (await page.locator(".t-code-page code").boundingBox())!;
    const box = (await code.boundingBox())!;
    assert.ok(box.x + box.width - text.x - text.width >= 0, "the end of the longest line can be read");
    assert.equal(await leftOf(page.locator(".t-panel-title")), title, "the header stays");
    const whole = await page.evaluate(() => {
      const { scrollWidth, clientWidth } = (globalThis as unknown as PageGlobals).document.documentElement;
      return scrollWidth - clientWidth;
    });
    assert.equal(whole, 0, "the window does not scroll sideways");
  });
}

void it(`stays quick with ${LINES} lines`, async (t) => {
  const page = await open(t, { sample: "long" });
  const times: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    await page.evaluate(() => (globalThis as unknown as PageGlobals).__codePage.fill(0));
    times.push(await page.evaluate((lines) => (globalThis as unknown as PageGlobals).__codePage.fill(lines), LINES));
  }
  const code = codeOf(page);
  const { scrollHeight } = await viewOf(code);
  assert.ok(scrollHeight >= LINES * 22, `every line has its height: ${scrollHeight}`);
  assert.equal(await page.locator(".t-code-page *").count(), 2, "lines are text, not elements");
  const slowest = await code.evaluate(async (element, steps) => {
    const view = element as unknown as View;
    const frame = () => new Promise<void>((done) => (globalThis as unknown as PageGlobals).requestAnimationFrame(() => done()));
    let longest = 0;
    let last = performance.now();
    for (let step = 1; step <= steps; step += 1) {
      view.scrollTop = ((view.scrollHeight - view.clientHeight) * step) / steps;
      await frame();
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }
    return longest;
  }, SCROLL_STEPS);
  const end = await viewOf(code);
  assert.ok(end.scrollTop + end.clientHeight >= end.scrollHeight - 1, "the last line can be reached");
  await page.screenshot({ path: join(shots, "long-end.png") });
  console.log(`${LINES} lines: shown in ${times.map((ms) => ms.toFixed(0)).join(", ")} ms, longest frame ${slowest.toFixed(0)} ms`);
  assert.ok(Math.max(...times) < FILL_MAX_MS, `shown in ${times.join(", ")} ms`);
  assert.ok(slowest < FRAME_MAX_MS, `longest frame ${slowest} ms`);
});

void it("turns Markdown into its source and back, and copies again after a failure", async (t) => {
  const page = await open(t, { sample: "markdown" });
  await page.evaluate(() => {
    const scope = globalThis as unknown as PageGlobals;
    scope.__copied = [];
    let refused = false;
    scope.navigator.clipboard.writeText = (text) => {
      if (!refused) {
        refused = true;
        return Promise.reject(new Error("denied"));
      }
      scope.__copied.push(text);
      return Promise.resolve();
    };
    Object.defineProperty((globalThis as unknown as { document: object }).document, "execCommand", { configurable: true, value: () => false });
  });
  const source = page.getByRole("button", { name: "Source" });
  assert.equal(await page.getByRole("heading", { name: "Why" }).count(), 1);
  await source.focus();
  await page.keyboard.press("Enter");
  const text = (await page.locator(".t-code-page code").textContent())!;
  assert.ok(text.startsWith("# Refund rules\n\nA failed answer is kept for **60 seconds**.") && text.endsWith("```\n"), text);
  assert.equal(await page.getByRole("heading", { name: "Why" }).count(), 0);
  assert.equal(await source.evaluate((element) => (element as unknown as { matches(selector: string): boolean }).matches(":focus")), true, "the keyboard stays on the button");
  await page.screenshot({ path: join(shots, "markdown-source.png") });
  await page.getByRole("button", { name: "Copy" }).click();
  await page.getByRole("alert").waitFor();
  assert.match((await page.getByRole("alert").textContent())!, /^Couldn’t copy/);
  await page.screenshot({ path: join(shots, "copy-failed.png") });
  // A strip takes no press in its first half second.
  await page.waitForTimeout(600);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  assert.deepEqual(await page.evaluate(() => (globalThis as unknown as PageGlobals).__copied), [text]);
  await source.click();
  await page.getByRole("heading", { name: "Why" }).waitFor();
  assert.equal(await codeOf(page).count(), 0);
});
