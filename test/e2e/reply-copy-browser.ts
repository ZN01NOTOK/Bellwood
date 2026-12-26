import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { seedScenario } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const REPLY = "The invoices are out.\n\n- Every customer got one\n- **Two** came back";
/** Longer than the fade of the button. */
const SHOWN_MS = 400;
const CLEAR = "rgba(0, 0, 0, 0)";

let browser: Browser;
let server: Awaited<ReturnType<typeof startSideChatServer>>;
let dir = "";
let conversation = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "reply-copy-"));
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("billing", "Billing");
    s.turn(pm, "Send the invoices", [REPLY]);
    s.turn(pm, "And the reminders", ["They go out tomorrow."]);
    s.routerCommand("How is billing?", "answered", { intent: "answer", reply: REPLY, actions: [] });
  } });
  conversation = ids["c.billing"]!;
  server = await startSideChatServer(home);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function open(t: TestContext, place: string, hasTouch = false): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, hasTouch, locale: "en-US" });
  t.after(() => context.close());
  await context.addInitScript(() => { sessionStorage.setItem("agent-hub.desktopProgress.v1", "new"); });
  const page = await context.newPage();
  await page.goto(server.loginUrl);
  await page.goto(`${server.origin}/#/${place}`);
  await page.getByText("The invoices are out.").waitFor();
  await page.mouse.move(600, 20);
  await page.waitForTimeout(1000);
  return page;
}

const copyOf = (page: Page) => page.locator(".t-reply", { hasText: "The invoices are out." }).getByRole("button", { name: /^Cop/ });
const colorOf = (page: Page) => copyOf(page).evaluate((node) => (globalThis as unknown as { getComputedStyle(node: unknown): { color: string } }).getComputedStyle(node).color);
const placesOf = (page: Page) => page.locator(".t-reply *, .t-own, .t-box").evaluateAll((nodes) => nodes.map((node) => {
  const { x, y, width, height } = node.getBoundingClientRect();
  return [x, y, width, height];
}));

void describe("Copy under a reply", () => {
  for (const place of ["conversation", "router"]) {
    void it(`shows with the pointer on the reply and moves nothing: ${place}`, async (t) => {
      const page = await open(t, place === "router" ? "router" : `c/${conversation}`);
      const text = (await page.getByText("The invoices are out.").boundingBox())!;
      const button = (await copyOf(page).boundingBox())!;
      const places = await placesOf(page);
      assert.equal(await colorOf(page), CLEAR);

      await page.mouse.move(text.x + 20, text.y + 8);
      await page.waitForTimeout(SHOWN_MS);
      const shown = await colorOf(page);
      assert.notEqual(shown, CLEAR);
      const end = { x: button.x + button.width / 2, y: button.y + button.height / 2 };
      for (let i = 1; i <= 12; i++) {
        await page.mouse.move(text.x + 20 + ((end.x - text.x - 20) * i) / 12, text.y + 8 + ((end.y - text.y - 8) * i) / 12);
        await page.waitForTimeout(30);
        assert.doesNotMatch(await colorOf(page), /^rgba/);
      }
      assert.deepEqual(await placesOf(page), places);

      const drawing = (await copyOf(page).locator("svg").boundingBox())!;
      assert.ok(button.width >= 24 && button.height >= 24);
      assert.ok(Math.abs(drawing.x + drawing.width * (1.125 / 16) - text.x) < 0.5, "the drawing starts where the text does");

      await page.mouse.move(600, 20);
      await page.waitForTimeout(SHOWN_MS);
      assert.equal(await colorOf(page), CLEAR);
      await copyOf(page).focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await page.waitForTimeout(SHOWN_MS);
      assert.notEqual(await colorOf(page), CLEAR);
      assert.deepEqual(await placesOf(page), places);
    });
  }

  void it("always shows without a pointer that hovers", async (t) => {
    const page = await open(t, `c/${conversation}`, true);
    assert.notEqual(await colorOf(page), CLEAR);
  });

  void it("is never under your own message", async (t) => {
    const page = await open(t, `c/${conversation}`);
    await page.getByText("Send the invoices").hover();
    await page.waitForTimeout(SHOWN_MS);
    assert.equal(await colorOf(page), CLEAR);
    assert.equal(await page.getByRole("button", { name: "Copy", exact: true }).count(), 2);
  });
});
