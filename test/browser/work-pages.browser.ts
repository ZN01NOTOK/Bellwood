// The Work pages of the new desktop in a real browser, over made-up groups. WORK_SHOTS=<folder> keeps the pictures.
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
import { UI_TARGET } from "../../src/shared/ui-target.ts";

const VIEWPORT = { width: 1440, height: 900 };
const NOW = new Date("2026-11-24T14:38:00");
const ROW_HEIGHT = UI_TARGET.rhythmRem.row.height * 16;
const REPORT_BLOCKS = 400;

interface Controls {
  log(): string[];
  clearLog(): void;
  add(workerId: number, needsYou?: boolean): void;
  end(workerId: number): void;
  refuse(which: "pages" | "all" | "none"): void;
  hold(): void;
  release(): void;
  check(): void;
  online(value: boolean): void;
  isReading(): boolean;
}
interface Body {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}
interface PageGlobals {
  __work: Controls;
  document: { activeElement: { textContent: string; getAttribute(name: string): string | null; closest(selector: string): { textContent: string } | null } | null };
}

let browser: Browser;
let vite: ViteDevServer;
let origin: string;
let shots: string;

before(async () => {
  shots = process.env.WORK_SHOTS ? resolve(process.env.WORK_SHOTS) : mkdtempSync(join(tmpdir(), "work-pages-"));
  mkdirSync(shots, { recursive: true });
  vite = await createServer({
    configFile: false, root: resolve(import.meta.dirname, "../../src/web"), plugins: [react(), tailwindcss()], logLevel: "error",
    optimizeDeps: { entries: ["bench/work-groups.tsx"] },
    cacheDir: mkdtempSync(join(tmpdir(), "work-pages-vite-")), server: { host: "127.0.0.1", port: 0 },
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

async function open(t: { after(fn: () => unknown): void }, query: Record<string, string> = {}, viewport = VIEWPORT): Promise<Page> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  t.after(() => context.close());
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== origin) problems.push(`asked ${url.origin}`);
    if (url.pathname.endsWith("one.png")) problems.push(`asked for a local file: ${url.pathname}`);
  });
  t.after(() => assert.deepEqual(problems, []));
  // The clock has to run on, since a notice counts the half second in which it takes no press.
  await page.clock.install({ time: NOW });
  await page.clock.resume();
  await page.goto(`${origin}/bench/work-groups.html?${new URLSearchParams(query).toString()}`);
  await page.locator(".t-panel").waitFor();
  return page;
}

const bodyOf = (page: Page) => page.locator(".t-panel-body");
const lines = (page: Page, section: string) => page.locator(`section[aria-label="${section}"] li`);
const lineOf = (page: Page, workerId: number) => page.locator("li").filter({ hasText: new RegExp(`#${workerId}(?!\\d)`) });
const texts = async (list: Locator) => (await list.allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
const focused = (page: Page) => page.evaluate(() => {
  const active = (globalThis as unknown as PageGlobals).document.activeElement;
  return active?.closest("li")?.textContent ?? active?.getAttribute("aria-label") ?? active?.textContent ?? "";
});
const topOf = async (item: Locator) => (await item.boundingBox())!.y;
const scrollTo = (page: Page, top: number) => bodyOf(page).evaluate((body, to) => { (body as unknown as Body).scrollTop = to; }, top);
const sizes = (page: Page) => bodyOf(page).evaluate((element) => {
  const { scrollTop, scrollHeight, clientHeight, scrollWidth, clientWidth } = element as unknown as Body;
  return { scrollTop, scrollHeight, clientHeight, scrollWidth, clientWidth };
});

/** Until nothing is read and two frames have passed. */
async function calm(page: Page): Promise<void> {
  await page.waitForFunction(() => !(globalThis as unknown as PageGlobals).__work.isReading());
  await page.evaluate(() => new Promise<void>((done) => {
    const { requestAnimationFrame: frame } = globalThis as unknown as { requestAnimationFrame(run: () => void): void };
    frame(() => frame(() => done()));
  }));
}

const APPROVED = {
  group: { title: "Payment fixes G12", shot: "01-group-members" },
  activity: { title: "Activity", shot: "02-group-activity" },
  reports: { title: "Reports", shot: "03-worker-reports" },
  original: { title: "Report", shot: "04-report-original" },
} as const;

void it("shows the four approved pages, in light and dark", async (t) => {
  for (const [view, { title, shot }] of Object.entries(APPROVED)) {
    for (const theme of ["light", "dark"]) {
      const page = await open(t, { view, theme });
      await calm(page);
      await page.getByRole("region", { name: title, exact: true }).waitFor();
      assert.equal(await page.locator(".t-panel-title").count(), view === "group" ? 0 : 1);
      await page.screenshot({ path: join(shots, `${shot}-${theme}.png`) });
    }
  }
});

void it("writes the group as approved", async (t) => {
  const page = await open(t);
  await calm(page);
  assert.deepEqual(await texts(lines(page, "Active")), [
    "#24 Replay old callbacks", "#21 Split quota windows 12m", "#23 Add failover tests 3m", "#22 Compare retry delays Waiting for PM", "#20 Trace the timeout Turn failed",
  ]);
  assert.deepEqual(await texts(lines(page, "History")), [
    "#19 Fix the double charge 14:32", "#16 Cache in the database Gave up", "#18 Reproduce the charge 13:26", "#17 Log each webhook Yesterday", "#14 Map payment calls Yesterday",
  ]);
  assert.equal(await topOf(lines(page, "Active").nth(1)) - await topOf(lines(page, "Active").first()), ROW_HEIGHT);
});

void it("writes the activity, the reports and the report as approved", async (t) => {
  const activity = await open(t, { view: "activity" });
  await calm(activity);
  const today = await texts(lines(activity, "Today"));
  assert.deepEqual(today.slice(0, 3), ["#23 Add failover tests Joined 14:37", "#19 Fix the double charge Ended 14:33", "#19 Fix the double charge Reported 14:32"]);
  assert.ok(today.includes("Renamed to Payment fixes 13:40"));
  assert.ok((await texts(lines(activity, "Yesterday"))).includes("#15 Moved to G9 17:40"));
  const reports = await open(t, { view: "reports" });
  await calm(reports);
  assert.deepEqual(await texts(reports.locator("li")), ["#19 Reported Today 14:32", "#19 Flagged for PM Today 13:12", "#19 Reported Yesterday 17:20"]);
  const original = await open(t, { view: "original" });
  await calm(original);
  assert.deepEqual(await texts(original.locator(".t-set")), ["Worker #19 Fix the double charge", "Reported Today 14:32", "Commit 7c1e0f4, not verified", "Original message M1632"]);
  assert.equal(await original.locator(".t-prose li").count(), 3);
});

void it("lists the group and the single Workers on the first page as approved, and opens the group from there", async (t) => {
  for (const theme of ["light", "dark"]) {
    const page = await open(t, { view: "home", theme });
    await calm(page);
    assert.deepEqual(await texts(lines(page, "In progress")), ["Payment fixes G12 2 working", "#26 Check the probe timeout 4m", "#25 Update the SDK Waiting for PM"]);
    await page.screenshot({ path: join(shots, `01a-work-home-${theme}.png`) });
  }
  const page = await open(t, { view: "home" });
  await calm(page);
  await lines(page, "In progress").first().getByRole("button").focus();
  await page.keyboard.press("Enter");
  await lines(page, "Active").first().waitFor();
  await calm(page);
  await page.getByRole("region", { name: "Payment fixes G12" }).waitFor();
  assert.equal(await focused(page), "Group activity");
  assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0);
  const groups = await open(t, { view: "home", scene: "groups" });
  await calm(groups);
  assert.deepEqual(await texts(lines(groups, "In progress")), [
    "Payment fixes G12 2 working", "Refund report G15 1 working", "Checkout copy G14 3 working", "Move every gateway to the new retry rules G13 4 working", "Retry storm review G11 Waiting for PM",
  ]);
  await groups.screenshot({ path: join(shots, "01b-work-home-groups.png") });
});

void it("says that a group could not be refreshed, over the rows that were read, and gets well on Try again", async (t) => {
  for (const theme of ["light", "dark"]) {
    const page = await open(t, { theme });
    await calm(page);
    const read = await texts(page.locator("li"));
    const notice = page.getByText("Couldn’t refresh this group");
    assert.equal(await notice.count(), 0);
    await page.evaluate(() => {
      const { __work: work } = globalThis as unknown as PageGlobals;
      work.refuse("all");
      work.check();
    });
    await notice.waitFor();
    await calm(page);
    assert.deepEqual(await texts(page.locator("li")), read);
    await page.screenshot({ path: join(shots, `11a-group-not-refreshed-${theme}.png`) });
    await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.hold());
    // The notice takes no press in its first half second.
    await page.waitForTimeout(700);
    await page.getByRole("button", { name: "Try again" }).press("Enter");
    await page.locator('button[aria-busy="true"]').waitFor();
    assert.equal(await notice.count(), 1);
    assert.deepEqual(await texts(page.locator("li")), read);
    await page.screenshot({ path: join(shots, `11b-group-trying-again-${theme}.png`) });
    await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.release());
    await notice.waitFor({ state: "detached" });
    await calm(page);
    assert.deepEqual(await texts(page.locator("li")), read);
    assert.equal(await focused(page), "Group activity");
  }
});

void it("fits every width and text size without scrolling sideways", async (t) => {
  for (const view of ["home", ...Object.keys(APPROVED)]) {
    for (const [width, scale] of [["15.5rem", "md"], ["23rem", "sm"], ["23rem", "xl"], ["40rem", "lg"]] as const) {
      const page = await open(t, { view, width, scale });
      await calm(page);
      const { scrollWidth, clientWidth } = await sizes(page);
      assert.ok(scrollWidth <= clientWidth, `${view} at ${width} ${scale}: ${scrollWidth} in ${clientWidth}`);
      await page.screenshot({ path: join(shots, `${view}-${width}-${scale}.png`) });
    }
  }
});

void it("comes back from a Worker to the same row, height and focus, with everybody there and #60 first", async (t) => {
  const page = await open(t, { scene: "large" });
  await calm(page);
  assert.equal(await lines(page, "Active").count(), 60);
  assert.match((await texts(lines(page, "Active")))[0]!, /^#60 /);
  const first = await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.log().filter((line) => line.startsWith("active")));
  assert.deepEqual(first, ["active top", "active 20", "active 40"]);
  const row = lineOf(page, 31);
  await row.scrollIntoViewIfNeeded();
  await calm(page);
  const before = { top: await topOf(row), ...(await sizes(page)) };
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.clearLog());
  await row.getByRole("button").click();
  await page.getByText("Another page").waitFor();
  await page.getByRole("button", { name: "Back" }).click();
  await calm(page);
  assert.equal(await lines(page, "Active").count(), 60);
  assert.ok(Math.abs(await topOf(row) - before.top) <= 1);
  assert.ok(Math.abs((await sizes(page)).scrollTop - before.scrollTop) <= 1);
  assert.match(await focused(page), /#31 /);
  const asked = await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.log().filter((line) => line.startsWith("active")));
  assert.deepEqual(asked, first);
});

void it("shows a new row to a reader at the very top, and holds the line of one further down", async (t) => {
  const page = await open(t, { scene: "large" });
  await calm(page);
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.add(120, true));
  await lineOf(page, 120).waitFor();
  await calm(page);
  assert.equal((await sizes(page)).scrollTop, 0);
  assert.ok(await lineOf(page, 120).isVisible());
  await scrollTo(page, 900);
  await calm(page);
  const row = lineOf(page, 7);
  await row.scrollIntoViewIfNeeded();
  await calm(page);
  const before = await topOf(row);
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.add(121, true));
  await lineOf(page, 121).waitFor({ state: "attached" });
  await calm(page);
  assert.ok(Math.abs(await topOf(row) - before) <= 1);
});

void it("keeps the focus on a Worker that finishes, and takes it to History", async (t) => {
  const page = await open(t);
  await calm(page);
  await lineOf(page, 22).getByRole("button").focus();
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.end(22));
  await page.waitForFunction(() => (globalThis as unknown as PageGlobals).document.activeElement?.closest('section[aria-label="History"]'));
  assert.match(await focused(page), /#22 /);
});

void it("goes from the group to its activity, a report and back with the keyboard alone", async (t) => {
  const page = await open(t);
  await calm(page);
  await page.getByRole("button", { name: "Group activity" }).focus();
  await page.keyboard.press("Enter");
  await page.locator('section[aria-label="Today"]').waitFor();
  await calm(page);
  assert.equal(await focused(page), "Back");
  await lines(page, "Today").nth(2).getByRole("button").focus();
  await page.keyboard.press("Enter");
  await page.locator(".t-prose").waitFor();
  await calm(page);
  assert.equal(await focused(page), "Back");
  await page.keyboard.press("Enter");
  await page.locator('section[aria-label="Today"]').waitFor();
  await calm(page);
  assert.match(await focused(page), /#19 Fix the double charge/);
  await page.getByRole("button", { name: "Back" }).press("Enter");
  await lines(page, "Active").first().waitFor();
  await calm(page);
  assert.equal(await focused(page), "Group activity");
});

void it("reads History page by page to its end, and says so when a page does not come", async (t) => {
  const page = await open(t, { scene: "large" });
  await calm(page);
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.refuse("pages"));
  await scrollTo(page, 1_000_000);
  await page.getByText("Couldn’t load more").waitFor();
  const kept = await lines(page, "History").count();
  assert.ok(kept >= 20);
  await page.screenshot({ path: join(shots, "next-page-failed.png") });
  await page.evaluate(() => (globalThis as unknown as PageGlobals).__work.refuse("none"));
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForFunction((count) => {
    const { document } = globalThis as unknown as { document: { querySelectorAll(selector: string): { length: number } } };
    return document.querySelectorAll('section[aria-label="History"] li').length > count;
  }, kept);
  for (let turns = 0; turns < 5; turns++) {
    await scrollTo(page, 1_000_000);
    await calm(page);
  }
  assert.equal(await lines(page, "History").count(), 45);
  assert.equal(await page.getByText("Couldn’t load more").count(), 0);
});

void it("tells loading, failure and an absent computer apart, and gets well from each", async (t) => {
  const loading = await open(t, { held: "yes" });
  await loading.getByRole("img", { name: "Loading" }).waitFor();
  await loading.screenshot({ path: join(shots, "loading.png") });
  await loading.evaluate(() => (globalThis as unknown as PageGlobals).__work.release());
  await lines(loading, "Active").first().waitFor();
  const failed = await open(t, { refuse: "all" });
  await failed.getByText("Can’t load this group").waitFor();
  await failed.screenshot({ path: join(shots, "failed.png") });
  await failed.evaluate(() => (globalThis as unknown as PageGlobals).__work.refuse("none"));
  await failed.getByRole("button", { name: "Try again" }).click();
  await lines(failed, "Active").first().waitFor();
  const away = await open(t, { online: "no" });
  await away.getByText("Can’t load work from Tokyo Mini").waitFor();
  await away.screenshot({ path: join(shots, "away.png") });
  assert.deepEqual(await away.evaluate(() => (globalThis as unknown as PageGlobals).__work.log()), []);
  await away.evaluate(() => (globalThis as unknown as PageGlobals).__work.online(true));
  await lines(away, "Active").first().waitFor();
  await calm(away);
  await away.evaluate(() => (globalThis as unknown as PageGlobals).__work.online(false));
  assert.equal(await lines(away, "Active").count(), 5);
});

void it("reads a report of more parts than are kept without losing the reader's line", async (t) => {
  const page = await open(t, { scene: "large", view: "original" });
  await calm(page);
  const last = page.getByText(`Paragraph ${REPORT_BLOCKS - 1}.`);
  const seen = new Set<string>();
  const collect = async () => {
    for (const text of await page.locator(".t-prose > p").allInnerTexts()) seen.add(/^Paragraph \d+\./.exec(text)?.[0] ?? "");
  };
  for (let turns = 0; turns < 60 && (await last.count()) === 0; turns++) {
    await collect();
    const { scrollHeight, clientHeight } = await sizes(page);
    await scrollTo(page, scrollHeight - clientHeight - 200);
    await calm(page);
    const reading = await page.locator(".t-prose > p").evaluateAll((blocks) => {
      const at = (blocks as unknown as { getBoundingClientRect(): { top: number }; textContent: string }[]).find((block) => block.getBoundingClientRect().top > 200);
      return at && { text: at.textContent.slice(0, 16), top: at.getBoundingClientRect().top };
    });
    await scrollTo(page, (await sizes(page)).scrollTop + 60);
    await calm(page);
    const moved = page.locator(".t-prose > p").filter({ hasText: reading!.text }).first();
    assert.ok(Math.abs(await topOf(moved) - (reading!.top - 60)) <= 2, `${reading!.text} moved`);
  }
  await collect();
  await last.waitFor();
  for (let i = 0; i < REPORT_BLOCKS; i++) assert.ok(seen.has(`Paragraph ${i}.`), `paragraph ${i} was never shown`);
});
