import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import type { StateSnapshot } from "../../src/shared/index.ts";
import { seedScenario, workerReport, type IsolatedDaemon } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const visits = createMachine({
  initial: "start",
  states: {
    start: { on: { router: "worker", files: "fromFile", project: "worker", profile: "worker", direct: "loading", reload: "pending" } },
    fromFile: { on: { repeat: "worker", back: "returned" } },
    returned: { on: { forward: "worker", lateSuccess: "done", lateError: "done" } },
    loading: { on: { success: "worker", failure: "done" } },
    worker: { on: { back: "done" } },
    pending: { on: { answer: "done" } },
    done: { type: "final" },
  },
});
const paths = getSimplePaths(visits, { toState: state => state.status === "done" })
  .map(path => path.steps.slice(1).map(step => step.event.type));
assert.equal(paths.length, 10);

const dir = mkdtempSync(join(tmpdir(), "work-browser-"));
let daemon: IsolatedDaemon;
let browser: Browser;
let conversation: number;
let worker: number;
before(async () => {
  const home = join(dir, "home");
  await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const other = s.pm("other", "Alpha");
    const pm = s.pm("owner", "Bravo", s.repo("owner"));
    writeFileSync(join(dir, "projects", "owner", "docs", "plan.md"), "# Plan\n\n" + "Check this line.\n\n".repeat(150));
    conversation = pm.conversationId;
    for (const [owner, count] of [[pm, 30], [other, 21]] as const) {
      for (let i = 0; i < count; i++) {
        s.ledger.hubCall(owner.sessionId, "ask", { text: `${owner === pm ? "Decision" : "Foreign"} ${i}?`, options: ["Accept", "Reject"] });
      }
    }
    for (let i = 0; i < 110; i++) s.turn(pm, "Update " + i, ["Done"]);
    assert.equal(s.ledger.snapshot().router.items.filter(item => item.pmId === pm.pmId).length, 29);
    worker = s.worker(pm, undefined, "Review plan", "Review", workerReport("做完了", "Checked")).workerConversationId;
    s.ledger.hubCall(pm.sessionId, "router.report", { summary: "Checked", links: [{ label: "Inspect report", target: "worker:" + worker }] });
  } });
  daemon = await startSideChatServer(home);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await daemon?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function answer(page: Page) {
  const region = page.getByRole("region", { name: "Needs you" });
  const rows = region.getByRole("button");
  await rows.first().waitFor();
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "pending.png") });
  assert.equal(await rows.count(), 30);
  await region.getByRole("button", { name: /^Decision 0\?/ }).click();
  const main = page.getByRole("main");
  await main.getByText("Decision 0?", { exact: true }).waitFor();
  const card = main.locator("[data-ask-card]").filter({ hasText: "Decision 0?" });
  const answered = page.waitForResponse(response => response.url().endsWith("/answer"));
  await card.locator("[data-ask-option]").first().click();
  assert.ok((await answered).ok());
  await region.getByRole("button", { name: /^Decision 0\?/ }).waitFor({ state: "detached" });
  await rows.nth(28).waitFor();
  assert.equal(await rows.count(), 29);
  assert.equal(await rows.filter({ hasText: "Foreign" }).count(), 0);
}

async function probeOwner(page: Page) {
  const input = page.getByRole("main").getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Local routing probe");
  const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/messages"));
  await input.press("Enter");
  assert.equal(new URL((await request).url()).pathname, `/api/conversations/${conversation}/messages`);
}

async function holdLookup(page: Page) {
  let release!: (status: number) => void;
  let begin!: () => void;
  const gate = new Promise<number>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { begin = resolve; });
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const snapshot: StateSnapshot = await response.json();
    snapshot.conversations = snapshot.conversations.filter(row => row.conversation.id !== worker);
    await route.fulfill({ json: snapshot });
  });
  await page.route("**/api/conversations/lookup?*", async route => {
    if (new URL(route.request().url()).searchParams.get("ids") !== String(worker)) return route.continue();
    begin();
    const status = await gate;
    if (status === 200) await route.continue();
    else await route.fulfill({ status, json: { error: "Unavailable" } });
  });
  return {
    started,
    release: async (status: number) => {
      const result = page.waitForResponse(r => r.url().includes("lookup?ids=" + worker + "&"));
      release(status);
      assert.equal((await result).status(), status);
      await (await result).finished();
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    },
  };
}

async function run(page: Page, path: string[]) {
  const cold = path.includes("direct");
  const late = path.includes("lateSuccess") || path.includes("lateError");
  const lookup = cold || late ? await holdLookup(page) : null;
  await page.route("**/messages", route => route.request().method() === "POST"
    ? route.fulfill({ json: { messageId: 90000 } }) : route.continue());
  await page.goto(daemon.loginUrl);
  const project = daemon.origin + "/#/c/" + conversation;
  await page.goto(cold ? daemon.origin + "/#/w/" + worker : path[0] === "router" ? daemon.origin + "/#/router" : project);
  const main = page.getByRole("main");
  const report = main.getByRole("button", { name: /Review plan/ }).last();
  const plan = page.getByRole("heading", { name: "Plan", exact: true });
  const panel = page.getByRole("complementary", { name: "Review plan" });
  const scroll = page.locator("[data-file-scroll]");
  let source = cold ? project : page.url();
  for (const action of path) {
    switch (action) {
      case "files": {
        await page.getByRole("button", { name: "Browse project files" }).click();
        const files = page.getByRole("complementary", { name: "Files", exact: true });
        await files.getByRole("button", { name: "docs" }).click();
        await files.locator('button[title="plan.md"]').click();
        await plan.waitFor();
        await scroll.evaluate(node => { node.scrollTop = 400; });
        assert.equal(await scroll.evaluate(node => node.scrollTop), 400);
        source = page.url();
        await report.click();
        if (late) await lookup!.started;
        break;
      }
      case "profile":
        await page.getByRole("button", { name: "View Bravo's profile" }).click();
        await page.waitForURL(url => url.hash.startsWith("#/pm/"));
        source = page.url();
        await report.click();
        break;
      case "router":
        await page.getByRole("button", { name: "Inspect report" }).click();
        break;
      case "repeat":
      case "project":
        await report.click();
        break;
      case "forward":
        await page.goForward();
        break;
      case "reload":
        await report.waitFor();
        await page.reload();
        break;
      case "answer":
        await answer(page);
        break;
      case "direct":
        await lookup!.started;
        await page.getByRole("button", { name: /^Back/ }).first().waitFor();
        assert.equal(await main.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
        break;
      case "success":
        await lookup!.release(200);
        await panel.waitFor();
        await probeOwner(page);
        break;
      case "failure":
        await lookup!.release(503);
        await page.getByText("Worker not found", { exact: true }).waitFor();
        assert.equal(await main.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
        break;
      case "lateSuccess":
      case "lateError":
        await lookup!.release(action === "lateSuccess" ? 200 : 503);
        assert.equal(page.url(), source);
        await plan.waitFor();
        await probeOwner(page);
        break;
      case "back":
        await page.waitForURL(url => url.hash === "#/w/" + worker);
        await (late ? page.getByRole("button", { name: "Back to files" }) : panel.getByRole("button", { name: /^Back/ })).click();
        await page.waitForURL(url => url.hash !== "#/w/" + worker);
        assert.equal(page.url(), source);
        if (path[0] === "files") {
          await plan.waitFor();
          assert.equal(await scroll.evaluate(node => node.scrollTop), 400);
        }
        break;
      default:
        assert.fail(action);
    }
  }
}

for (const path of paths) void it(path.join(" "), { timeout: 30000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  try {
    await run(page, path);
  } finally {
    await page.close();
  }
});
