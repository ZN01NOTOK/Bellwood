// The model picker of the new desktop in a real browser, on its three openers. MODEL_SHOTS=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, it } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";

const PLACES = ["chat", "profile", "create"] as const;
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 800, height: 700 };
const THREE = ["Provider: Harbor", "Model: Model 12", "Effort: High"];

interface Box { x: number; y: number; width: number; height: number }
interface PageGlobals {
  __picker: { log(): string[] };
  document: { activeElement: { textContent: string; getAttribute(name: string): string | null } | null };
}

let browser: Browser;
let vite: ViteDevServer;
let origin: string;
let shots: string;

before(async () => {
  shots = process.env.MODEL_SHOTS ? resolve(process.env.MODEL_SHOTS) : mkdtempSync(join(tmpdir(), "model-picker-"));
  mkdirSync(shots, { recursive: true });
  vite = await createServer({
    configFile: false, root: resolve(import.meta.dirname, "../../src/web"), plugins: [react(), tailwindcss()], logLevel: "error",
    optimizeDeps: { entries: ["bench/model-picker.tsx"] },
    cacheDir: mkdtempSync(join(tmpdir(), "model-picker-vite-")), server: { host: "127.0.0.1", port: 0 },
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

async function open(t: { after(fn: () => unknown): void }, query: Record<string, string>, viewport = WIDE): Promise<Page> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  t.after(() => assert.deepEqual(problems, []));
  await page.goto(`${origin}/bench/model-picker.html?${new URLSearchParams(query).toString()}`);
  await opener(page).waitFor();
  return page;
}

const opener = (page: Page) => page.getByRole("button", { name: /^(?:Open the picker|Model)/ });
const picker = (page: Page) => page.getByRole("dialog", { name: "Change model" });
const row = (page: Page, name: string) => picker(page).getByRole("menuitem", { name: new RegExp(`^${name}(?::|$)`) });
const choices = (page: Page) => page.locator(".t-menu[data-branch]");
const choice = (page: Page, name: string) => choices(page).getByRole("menuitemradio", { name, exact: true });
const button = (page: Page, name: string) => picker(page).getByRole("button", { name, exact: true });
const names = (page: Page) => picker(page).getByRole("menuitem").evaluateAll((rows) => rows.map((one) => (one as unknown as { getAttribute(name: string): string }).getAttribute("aria-label")));
const log = (page: Page) => page.evaluate(() => (globalThis as unknown as PageGlobals).__picker.log());
const boxOf = async (part: { boundingBox(): Promise<Box | null> }) => (await part.boundingBox())!;
const press = async (page: Page, ...keys: string[]) => {
  for (const key of keys) await page.keyboard.press(key);
};
/** Until the focus is on what has this name. */
const focusOn = (page: Page, name: string) => page.waitForFunction((want) => {
  const active = (globalThis as unknown as PageGlobals).document.activeElement;
  return (active?.getAttribute("aria-label") ?? active?.textContent) === want;
}, name, { timeout: 3000 });
const inside = (inner: Box, outer: Box) => inner.y >= outer.y - 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;

for (const place of PLACES) {
  void it(`walks ${place} with the keyboard alone and gives the focus back at each step`, async (t) => {
    const page = await open(t, { place });
    await opener(page).focus();
    const name = (await opener(page).getAttribute("aria-label")) ?? (await opener(page).textContent())!;
    await press(page, "Enter");
    await focusOn(page, THREE[0]!);
    assert.deepEqual(await names(page), THREE);
    assert.equal(await picker(page).getByRole("button", { name: /Cancel|Save/ }).count(), 0);
    await press(page, "ArrowDown");
    for (const back of ["ArrowLeft", "Escape"]) {
      await press(page, "ArrowRight");
      await focusOn(page, "Model 12");
      await press(page, back);
      await focusOn(page, THREE[1]!);
      assert.equal(await choices(page).count(), 0);
    }
    await press(page, "ArrowRight");
    await focusOn(page, "Model 12");
    await press(page, "ArrowDown", "Enter");
    await focusOn(page, "Model: Model 13");
    await press(page, "ArrowDown", "ArrowRight");
    await focusOn(page, "High");
    await press(page, "ArrowUp", "Enter");
    await focusOn(page, "Effort: Medium");
    await press(page, "Tab");
    await focusOn(page, "Cancel");
    assert.deepEqual(await log(page), []);
    await press(page, "Tab", "Enter");
    await picker(page).waitFor({ state: "detached" });
    assert.deepEqual(await log(page), [`${place}: Harbor Model 13 medium`]);
    await page.waitForFunction((want) => {
      const active = (globalThis as unknown as PageGlobals).document.activeElement;
      return (active?.getAttribute("aria-label") ?? active?.textContent)?.slice(0, 5) === want;
    }, name.slice(0, 5));
    await press(page, "Enter");
    await focusOn(page, THREE[0]!);
    await press(page, "Escape");
    await picker(page).waitFor({ state: "detached" });
  });

  void it(`shows part of a long list in ${place} around the model in use, and the wheel moves it`, async (t) => {
    const page = await open(t, { place });
    await opener(page).click();
    await row(page, "Model").click();
    await focusOn(page, "Model 12");
    const list = await boxOf(choices(page));
    const line = await boxOf(choice(page, "Model 12"));
    assert.ok(inside(line, list), "the model in use shows");
    assert.ok(list.height >= 8 * line.height && list.height < 10 * line.height, `about eight rows, not ${list.height}`);
    const area = choices(page).locator("[data-scrolls]");
    const at = await area.evaluate((element) => {
      const { scrollTop, scrollHeight, clientHeight } = element as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number };
      const { maskImage } = (globalThis as unknown as { getComputedStyle(node: unknown): { maskImage: string } }).getComputedStyle(element);
      return { above: scrollTop, below: scrollHeight - clientHeight - scrollTop, maskImage };
    });
    assert.ok(at.above > 0 && at.below > 0, "goes on past both edges");
    assert.equal(at.maskImage, "none");
    await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2);
    await page.mouse.wheel(0, -2000);
    await page.waitForFunction((element) => (element as unknown as { scrollTop: number }).scrollTop === 0, await area.elementHandle());
    assert.ok(inside(await boxOf(choices(page).getByRole("menuitemradio").first()), list));
    await choice(page, "Model 2").click();
    await focusOn(page, "Model: Model 2");
    await button(page, "Cancel").click();
    await picker(page).waitFor({ state: "detached" });
    assert.deepEqual(await log(page), []);
  });

  void it(`opens the choices of ${place} beside their row, right where there is room and left where there is none`, async (t) => {
    for (const viewport of [WIDE, NARROW]) {
      const page = await open(t, { place }, viewport);
      await opener(page).click();
      for (const name of ["Provider", "Model", "Effort"]) {
        // One press goes from the choices of one row to those of the next.
        await row(page, name).click();
        await choices(page).getByRole("menuitemradio").first().waitFor();
        const [window, list] = [await boxOf(picker(page)), await boxOf(choices(page))];
        assert.equal(await choices(page).count(), 1);
        const right = list.x >= window.x + window.width;
        assert.ok(right || list.x + list.width <= window.x, `${name} stands beside the rows at ${viewport.width}`);
        if (right) assert.ok(list.x + list.width <= viewport.width);
        else assert.ok(window.x + window.width + list.width + 4 > viewport.width - 12, `${name} goes left only without room`);
        assert.ok(list.x >= 0 && list.y >= 0 && list.y + list.height <= viewport.height);
      }
    }
  });
}

void it("keeps the filled row inside its window on every side", async (t) => {
  const page = await open(t, { place: "chat" });
  await opener(page).click();
  await row(page, "Provider").click();
  await choice(page, "Harbor").waitFor();
  for (const [part, line] of [[picker(page), row(page, "Provider")], [choices(page), choice(page, "Harbor")]] as const) {
    const [outer, inner] = [await boxOf(part), await boxOf(line)];
    assert.deepEqual([inner.x - outer.x, inner.y - outer.y, outer.x + outer.width - inner.x - inner.width].map(Math.round), [6, 6, 6]);
  }
});

void it("takes a name you write, says what is wrong with it and saves it with Enter", async (t) => {
  const page = await open(t, { place: "create" });
  await opener(page).click();
  await row(page, "Model").click();
  await choice(page, "Custom…").click();
  await focusOn(page, "Model name");
  await page.keyboard.type("my model");
  await picker(page).getByText("A model name has no spaces").waitFor();
  assert.equal(await button(page, "Save").getAttribute("aria-disabled"), "true");
  // The pointer over the rows must not take the focus from the name.
  await row(page, "Effort").hover();
  await press(page, "Backspace", "Backspace", "Backspace", "Backspace", "Backspace", "Backspace");
  await page.keyboard.type("-next");
  await press(page, "Enter");
  await picker(page).waitFor({ state: "detached" });
  assert.deepEqual(await log(page), ["create: Harbor my-next high"]);
});

void it("keeps the choice and says why when it was not saved, and drops it with Escape", async (t) => {
  const page = await open(t, { place: "chat", state: "refuse" });
  await opener(page).click();
  await row(page, "Provider").click();
  await choice(page, "Meadow").click();
  await focusOn(page, "Provider: Meadow");
  assert.deepEqual(await names(page), ["Provider: Meadow", "Model: Sol (default)", "Effort: Default"]);
  await button(page, "Save").click();
  await picker(page).getByRole("alert").getByText("Not saved: Too busy right now").waitFor();
  assert.equal((await names(page))[0], "Provider: Meadow");
  await press(page, "Escape");
  await opener(page).click();
  assert.deepEqual(await names(page), THREE);
});

void it("says what is special only when it is", async (t) => {
  const lines: Record<string, (string | RegExp)[]> = { limit: ["Until 15:05"], switching: [/^Switching to .+ after this turn$/], loading: [], "": [] };
  for (const [state, want] of Object.entries(lines)) {
    const page = await open(t, { place: "chat", state });
    await opener(page).click();
    assert.deepEqual(await names(page), THREE);
    const said = await picker(page).locator(".t-model-line").allInnerTexts();
    assert.equal(said.length, want.length);
    want.forEach((line, i) => (typeof line === "string" ? assert.equal(said[i], line) : assert.match(said[i]!, line)));
    assert.equal(await row(page, "Model").isDisabled(), state === "switching");
    if (state !== "loading") continue;
    await row(page, "Model").click();
    await choices(page).getByRole("img", { name: "Loading models" }).waitFor();
  }
  const page = await open(t, { place: "chat" });
  await opener(page).click();
  await row(page, "Provider").click();
  await choices(page).getByRole("menuitemradio", { name: /^Summit/ }).click();
  assert.equal(await button(page, "Save").getAttribute("aria-disabled"), "true");
  await button(page, "Sign in").click();
  await row(page, "Provider").click();
  await choices(page).getByRole("menuitem", { name: "Manage providers" }).click();
  await picker(page).waitFor({ state: "detached" });
  assert.deepEqual(await log(page), ["sign in Summit", "manage"]);
});

void it("keeps its pictures, in light and dark", async (t) => {
  for (const place of PLACES) {
    for (const theme of ["light", "dark"]) {
      const page = await open(t, { place, theme });
      await opener(page).click();
      await row(page, "Model").click();
      await focusOn(page, "Model 12");
      await page.screenshot({ path: join(shots, `${place}-${theme}.png`) });
    }
  }
});
