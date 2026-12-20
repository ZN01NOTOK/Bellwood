import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import { WORKER_RETENTION_MS } from "../../src/shared/limits.ts";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const model = createMachine({
  initial: "work",
  states: {
    work: { on: { history: "search", group: "members" } },
    search: { on: { choose: "members" } },
    members: { on: { worker: "detail", activity: "events" } },
    events: { on: { original: "report" } },
    report: { on: { back: "returnedEvents" } },
    returnedEvents: { on: { back: "returnedMembers" } },
    detail: { on: { back: "returnedMembers" } },
    returnedMembers: { on: { back: "done" } },
    done: { type: "final" },
  },
});
const paths = getSimplePaths(model, { toState: state => state.status === "done" })
  .map(path => path.steps.slice(1).map(step => step.event.type));
assert.equal(paths.length, 4);

async function seed(t: TestContext, dir: string) {
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("primary", "Data tools", s.repo("primary"));
    const other = s.pm("elsewhere", "Mobile", s.repo("mobile"));
    s.ids.session = pm.sessionId;
    const job = { task: "Check quoted fields", title: "Export invoices", noWorktree: true };
    s.turn(pm, "Can we export invoices to CSV?", ["I’ll check how quoted fields are handled."]);
    s.ledger.hubCall(other.sessionId, "worker.start", { ...job, newGroup: "Foreign group", requestId: "other" });
    const a = s.worker(pm, undefined, "Investigate export", job.task, workerReport("做完了", "Old invoice record"));
    s.ids.a = a.id;
    s.ids.aSession = s.sessionOf(a.workerConversationId);
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: a.id });
    const b = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, newGroup: "Invoice export", requestId: "b", include: [a.id] }).data.worker;
    const groupId = b.taskGroup!.id;
    s.ids.group = groupId;
    s.ids.b = b.id;
    const c = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Review CSV escaping", groupId, requestId: "c" }).data.worker;
    s.ids.c = c.id;
    s.ids.worker = c.workerConversationId;
    const msg = s.ledger.snapshot().conversations.find(v => v.conversation.id === c.workerConversationId)!.messages.find(m => m.sender === "pm")!;
    s.reply({ sessionId: s.sessionOf(c.workerConversationId) }, msg.id,
      ["Inspect quoted fields\n=== 汇报 ===\n状态: 做完了\n摘要: Quotes missing\n结论: FAIL\n验证提交: " + "a".repeat(40) + "\n=== 汇报结束 ==="]);
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: c.id });
    s.ids.second = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Export receipts", newGroup: "Invoice export", requestId: "d" }).data.worker.taskGroup!.id;
    s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Translate column names" });
    for (let i = 0; i < 3; i++) {
      s.ids.legacy = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Validate totals " + i, group: "Legacy checks" }).data.worker.id;
    }
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  return { ids, server };
}

async function open(t: TestContext, browser: Browser, f: Awaited<ReturnType<typeof seed>>, width = 960, scale = "md", theme = "light") {
  const page = await browser.newPage({ viewport: { width, height: width === 960 ? 560 : width === 600 ? 800 : 900 },
    deviceScaleFactor: 2, serviceWorkers: "block", reducedMotion: "reduce", colorScheme: theme === "light" ? "light" : "dark" });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (r.method() !== "GET" && /\/(messages|end|task-groups|graph)$/.test(r.url())) errors.push(r.url()); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(4500);
  await page.addInitScript(value => localStorage.setItem("agent-hub.uiScale", value), scale);
  await page.goto(f.server.loginUrl);
  await page.goto(f.server.origin + "/#/c/" + f.ids["c.primary"]);
  await page.getByRole("button", { name: "View all history" }).waitFor();
  return page;
}

const panel = (page: Page) => page.locator(".work-panel:visible");
const row = (page: Page, key: string) => panel(page).locator('[data-work-row="' + key + '"] button').first();
const back = (page: Page) => panel(page).getByRole("button", { name: /^Back/ }).first().click();
const search = (page: Page) => page.getByLabel("Search work history");
const offset = (page: Page, key: string) => row(page, key).evaluate(el => el.getBoundingClientRect().top - el.closest("[data-panel-body]")!.getBoundingClientRect().top);

async function shot(page: Page, name: string) {
  const folder = process.env.WORK_SCREENSHOTS;
  if (!folder) return;
  await page.screenshot({ path: join(folder, name + ".png") });
  await panel(page).screenshot({ path: join(folder, name + "-panel.png") });
}

async function checkPath(page: Page, ids: Record<string, number>, path: string[]) {
  const group = "group:" + ids.group;
  const worker = "worker:" + ids.c;
  let entry = 0;
  let member = 0;
  let returns = 0;
  for (const action of path) {
    switch (action) {
      case "history":
        await page.getByRole("button", { name: "View all history" }).click();
        await search(page).and(page.locator(":focus")).waitFor();
        await search(page).fill("Invoice export");
        await row(page, "group:" + ids.second).waitFor();
        break;
      case "choose": case "group":
        entry = await offset(page, group);
        await row(page, group).click();
        await row(page, worker).waitFor();
        assert.match(await row(page, worker).innerText(), /Reported review failure/);
        assert.equal(await row(page, "worker:" + ids.a).count(), 1);
        break;
      case "worker":
        member = await offset(page, worker);
        await row(page, worker).click();
        await panel(page).getByRole("status").getByText("Worker ended", { exact: true }).waitFor();
        await panel(page).getByRole("button", { name: "View reports" }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/w/" + ids.worker);
        assert.match(await panel(page).innerText(), /Reported review failure/);
        break;
      case "activity":
        await page.getByRole("button", { name: "Group activity" }).click();
        break;
      case "original":
        await panel(page).getByRole("button", { name: /Reported review failure/ }).click();
        await panel(page).getByText(/Reported commit .*aaaa/).waitFor();
        assert.match(await panel(page).innerText(), /Quotes missing/);
        break;
      case "back": {
        await back(page);
        returns++;
        if (returns === path.filter(a => a === "back").length) {
          await row(page, group).and(page.locator(":focus")).waitFor();
          assert.ok(Math.abs(await offset(page, group) - entry) <= 1);
          if (path.includes("history")) assert.equal(await search(page).inputValue(), "Invoice export");
        } else if (path.includes("worker")) {
          await row(page, worker).and(page.locator(":focus")).waitFor();
          assert.ok(Math.abs(await offset(page, worker) - member) <= 1);
        } else if (returns === 1) await panel(page).getByRole("heading", { name: /Group activity/ }).waitFor();
        else {
          await row(page, worker).waitFor();
          await panel(page).getByRole("button", { name: "Group activity" }).and(page.locator(":focus")).waitFor();
        }
      }
    }
  }
}

export function registerGroupTests(browser: () => Browser, root: string) {
  void it("desktop group coexists with graphs and user decisions", async t => coexist(t, browser(), join(root, "coexist")));
  void it("desktop group retained evidence and empty roster", async t => retained(t, browser(), join(root, "retained")));
  void it("desktop group devices and disconnect", { timeout: 30000 }, async t => devices(t, browser(), join(root, "devices")));
  void it("desktop group long history", { timeout: 60000 }, async t => longHistory(t, browser(), join(root, "long")));
  void it("desktop group paging recovery", async t => recover(t, browser(), join(root, "recover")));
  void it("desktop group overflow injection", async t => inject(t, browser(), join(root, "inject")));
  void it("desktop group changes", { timeout: 30000 }, async t => changes(t, browser(), join(root, "changes")));
  void it("desktop group stale and denied", { timeout: 30000 }, async t => races(t, browser(), join(root, "races")));
  if (process.env.WORK_SCREENSHOTS) void it("group visual matrix", async t => matrix(t, browser(), join(root, "matrix")));
  void it("desktop group visits", async t => {
    const f = await seed(t, join(root, "visits"));
    for (const path of paths) {
      const page = await open(t, browser(), f);
      try {
        await checkPath(page, f.ids, path);
      } catch (error) {
        console.log(path, await panel(page).innerText(), await page.evaluate("document.activeElement.outerHTML.slice(0,200)"));
        await shot(page, "error");
        throw error;
      }
    }
  });
}

async function scan(page: Page, name: string) {
  const result = await panel(page).evaluate(el => {
    const body = el.querySelector("[data-panel-body]")!;
    const button = el.querySelector('header button')!;
    const rect = button.getBoundingClientRect();
    const root = parseFloat(el.ownerDocument.defaultView.getComputedStyle(el.ownerDocument.documentElement).fontSize);
    const visible = Array.from(el.querySelectorAll("header button, [data-work-row] button") as ArrayLike<typeof el>).filter(b => {
      const box = b.getBoundingClientRect();
      return b.closest("header") || box.top >= body.getBoundingClientRect().top && box.bottom <= body.getBoundingClientRect().bottom;
    });
    return {
      root, header: el.querySelector("header")!.getBoundingClientRect().height,
      width: el.clientWidth, overflow: Math.max(el.scrollWidth - el.clientWidth, body.scrollWidth - body.clientWidth),
      size: rect.width, visible: visible.length,
      missingIds: Array.from(el.querySelectorAll('[data-work-row^="group:"] .work-item-meta') as ArrayLike<typeof el>).filter(id =>
        !id.getClientRects().length || id.scrollWidth > id.clientWidth).length,
      missed: visible.filter(b => {
        const r = b.getBoundingClientRect();
        return !b.contains(el.ownerDocument.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).length,
    };
  });
  assert.equal(result.overflow, 0);
  assert.equal(result.missingIds, 0, name + " group identifier");
  assert.ok(result.visible >= 1, name);
  assert.equal(result.missed, 0);
  assert.equal(result.size, 2 * result.root);
  assert.equal(result.header, 2.75 * result.root);
  console.log(JSON.stringify({ name, ...result }));
  await shot(page, name);
}

async function matrix(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server } = f;
  const groupId = ids.group!;
  const long = "Invoice export for emergency dispatches";
  server.ledger.hubCall(ids.session!, "group.set", { groupId, name: long });
  for (let i = 1; i <= 24; i++) {
    const { worker } = server.ledger.hubCall(ids.session!, "worker.start", {
      groupId, requestId: "p" + i, title: "Export validation " + i, task: "Verify", noWorktree: true,
    }).data;
    server.ledger.hubCall(ids.session!, "worker.end", { workerId: worker.id });
  }
  for (const width of [960, 1440, 600]) for (const scale of ["md", "xl"]) for (const theme of ["light", "dark"]) {
    const page = await open(t, browser, f, width, scale, theme);
    const suffix = [width, scale, theme].join("-");
    const group = row(page, "group:" + groupId);
    await group.waitFor();
    await row(page, "worker:" + (ids.legacy! + 24)).waitFor();
    await scan(page, "work-" + suffix);
    await page.getByRole("button", { name: "View all history" }).click();
    await search(page).fill("Invoice export");
    await group.waitFor();
    await scan(page, "search-" + suffix);
    await group.click();
    await row(page, "worker:" + ids.b).waitFor();
    await scan(page, "group-" + suffix);
    if (width === 1440) {
      const handle = await page.getByRole("separator", { name: "Resize side panel" }).boundingBox();
      assert.ok(handle);
      await page.mouse.move(handle.x + 1, handle.y + 10);
      await page.mouse.down();
      await page.mouse.move(1420, handle.y + 10, { steps: 8 });
      await page.mouse.up();
      await scan(page, "minimum-" + suffix);
    }
    const scroll = panel(page).locator("[data-panel-body]");
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const review = row(page, "worker:" + ids.c);
    await review.waitFor();
    await review.scrollIntoViewIfNeeded();
    const before = await offset(page, "worker:" + ids.c);
    assert.equal(await review.locator('[data-status="failed"]').count(), 1);
    await scan(page, "deep-" + suffix);
    await review.click();
    await panel(page).getByRole("button", { name: "View reports" }).waitFor();
    await scan(page, "worker-" + suffix);
    await back(page);
    await review.and(page.locator(":focus")).waitFor();
    const after = await offset(page, "worker:" + ids.c);
    assert.ok(Math.abs(before - after) <= 1, JSON.stringify({ suffix, before, after }));
    await page.getByRole("button", { name: "Group activity" }).click();
    await panel(page).getByText(long, { exact: true }).waitFor();
    await scan(page, "activity-" + suffix);
    await page.close();
  }
}

async function changes(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f);
  const { ids, server } = f;
  const ledger = server.ledger;
  const groupId = ids.group!;
  const pmId = ids["pm.primary"]!;
  const session = ids.session!;
  const legacy = (n: number) => panel(page).getByRole("button", { name: new RegExp("Legacy checks, " + n + " Workers") });
  await legacy(3).waitFor();
  ledger.hubCall(session, "group.set", { groupId, add: [ids.legacy!] });
  await legacy(2).waitFor();
  assert.equal(await legacy(3).count(), 0);
  ledger.hubCall(session, "group.set", { groupId, remove: [ids.legacy!] });
  await panel(page).getByRole("button", { name: /Validate totals 2/ }).waitFor();
  await legacy(2).waitFor();
  const a = row(page, "worker:" + ids.a);
  const group = row(page, "group:" + groupId);
  const reviewer = row(page, "worker:" + ids.c);
  const view = page.getByRole("button", { name: "View reports" });
  await group.click();
  await page.route("**/task-groups?window=workers*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await a.click();
  const error = panel(page).getByRole("alert").filter({ hasText: "Couldn’t load Worker records" });
  await error.getByRole("button", { name: "Retry" }).click();
  await view.click();
  const prior = panel(page).getByRole("button", { name: /Before joining/ });
  await prior.waitFor();
  assert.match(await prior.innerText(), /Ungrouped/);
  await prior.click();
  await panel(page).getByText(/Old invoice record/).waitFor();
  await shot(page, "before-joining");
  await back(page);
  await prior.waitFor();
  await back(page);
  await view.and(page.locator(":focus")).waitFor();
  await back(page);
  await a.waitFor();
  await back(page);
  await page.getByRole("button", { name: "View all history" }).click();
  await search(page).fill("Invoice export");
  await group.click();
  await reviewer.waitFor();
  ledger.hubCall(session, "group.set", { groupId, name: "CSV fields" });
  await panel(page).getByRole("heading", { name: /CSV fields/ }).waitFor();
  await reviewer.click();
  await view.waitFor();
  const more = page.getByRole("button", { name: "More worker actions" });
  const menu = (id: number) => page.getByRole("button", { name: "View group G" + id });
  await more.click();
  await menu(groupId).waitFor();
  await shot(page, "menu");
  await menu(groupId).click();
  await reviewer.waitFor();
  await back(page);
  await more.and(page.locator(":focus")).waitFor();
  const reports = ledger.taskGroupPage(pmId, { groupId, workerId: ids.c });
  assert.equal(reports.kind, "reports");
  const messageId = reports.items[0]!.messageId;
  ledger.hubCall(session, "group.set", { groupId: ids.second!, fromGroupId: groupId, add: [ids.c!] });
  await more.click();
  await menu(ids.second!).waitFor();
  assert.equal(await menu(groupId).count(), 0);
  await page.keyboard.press("Escape");
  await back(page);
  await a.and(page.locator(":focus")).waitFor();
  assert.equal(await reviewer.count(), 0);
  await back(page);
  await group.and(page.locator(":focus")).waitFor();
  assert.match(await group.innerText(), /Previously Invoice export/);
  await page.goForward();
  await a.waitFor();
  await page.getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByText("moved to G" + ids.second, { exact: false }).waitFor();
  await panel(page).getByRole("button", { name: /Reported review failure/ }).click();
  await panel(page).getByText(new RegExp("M" + messageId)).waitFor();
  await page.getByRole("button", { name: "View original message" }).click();
  await page.locator('main [data-message-id="' + messageId + '"][data-highlighted=true]').waitFor();
  await shot(page, "original");
  await panel(page).getByRole("button", { name: "Close work panel" }).click();
  await page.getByRole("button", { name: "Show work panel" }).click();
  await group.waitFor();
  assert.equal(await search(page).count(), 0);
  await group.click();
  await row(page, "worker:" + ids.b).click();
  const draft = panel(page).getByRole("textbox").first();
  await draft.fill("Keep my unsent text");
  ledger.hubCall(session, "worker.end", { workerId: ids.b! });
  await panel(page).getByRole("status").getByText("Worker ended", { exact: true }).waitFor();
  assert.equal(await draft.count(), 0);
  assert.match(await panel(page).innerText(), /Keep my unsent text/);
  await shot(page, "draft");
  await back(page);
  await row(page, "worker:" + ids.b).and(page.locator(":focus")).waitFor();
  assert.equal(await panel(page).getByText("Active", { exact: true }).count(), 0);
  await back(page);
  await page.getByRole("button", { name: "View all history" }).waitFor();
  assert.equal(await group.count(), 0);
  for (const workerId of [ids.legacy! - 1, ids.legacy! - 2]) ledger.hubCall(session, "worker.end", { workerId });
  await panel(page).locator("[data-completed-key]").getByRole("button", { name: "Legacy checks, 2 Workers" }).click();
  await panel(page).getByRole("button", { name: /Validate totals 0/ }).waitFor();
  await page.getByRole("button", { name: "View all history" }).click();
  await legacy(2).click();
  const old = row(page, "worker:" + (ids.legacy! - 1));
  await old.click();
  await panel(page).getByRole("status").getByText("Worker ended", { exact: true }).waitFor();
  await back(page);
  await old.and(page.locator(":focus")).waitFor();
  assert.equal(await legacy(2).getAttribute("aria-expanded"), "true");
  await search(page).fill("Legacy checks");
  await old.waitFor();
  await panel(page).getByRole("region", { name: "Workers" }).waitFor();
  assert.equal(await panel(page).getByRole("region", { name: "Groups" }).count(), 0);
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { resolve, promise };
}

async function races(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f);
  const group = row(page, "group:" + f.ids.group);
  const path = "**/task-groups?*";
  await page.getByRole("button", { name: "View all history" }).click();
  const release = gate();
  const held = gate();
  const done = gate();
  await page.route(path, async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("search") !== "Invoice" || url.searchParams.get("window") !== "groups") return route.continue();
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    done.resolve();
  });
  await search(page).fill("Invoice");
  await search(page).press("Enter");
  await held.promise;
  await shot(page, "loading");
  await search(page).fill("#" + f.ids.c);
  await search(page).press("Enter");
  await row(page, "worker:" + f.ids.c).waitFor();
  release.resolve();
  await done.promise;
  assert.equal(await group.count(), 0);
  await search(page).fill("G" + f.ids.group);
  await group.waitFor();
  await page.route(path, route => route.fulfill({ status: 403, json: {} }));
  await group.click();
  await page.getByText("Work history unavailable").waitFor();
  await shot(page, "revoked");
  assert.equal(await panel(page).getByText("Review CSV escaping").count(), 0);
  await page.unroute(path);
  const calls: string[] = [];
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const state = await response.json();
    delete state.workCapabilities;
    await route.fulfill({ json: state });
  });
  page.on("request", req => { if (req.url().includes("/task-groups")) calls.push(req.url()); });
  await page.reload();
  await panel(page).getByRole("button", { name: /Export invoices/ }).waitFor();
  await page.getByRole("button", { name: "View all history" }).click();
  await panel(page).getByRole("heading", { name: "History" }).waitFor();
  assert.equal(await search(page).count(), 0);
  assert.equal(calls.length, 0);
  await page.unroute("**/api/state");
  for (const status of [501, 400]) {
    calls.length = 0;
    await page.route(path, route => route.fulfill({ status, json: {} }));
    await page.reload();
    await panel(page).getByRole("button", { name: /Export invoices/ }).waitFor();
    assert.ok(calls.some(url => url.includes("window=recent")));
    await page.getByRole("button", { name: "View all history" }).click();
    await panel(page).getByRole("heading", { name: "History" }).waitFor();
    assert.equal(await search(page).count(), 0);
    await page.unroute(path);
  }
}

async function recover(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server } = f;
  const groupId = ids.group!;
  for (let i = 0; i < 23; i++) {
    const { worker } = server.ledger.hubCall(ids.session!, "worker.start", {
      groupId, requestId: "active" + i, title: "Verify " + i, task: "Verify", noWorktree: true,
    }).data;
    assert.ok(worker.id);
  }
  const page = await open(t, browser, f, 600, "xl", "dark");
  await row(page, "group:" + groupId).click();
  const active = panel(page).getByRole("region", { name: "Active" });
  await active.getByRole("button", { name: "Show more" }).waitFor();
  const visible = active.locator("[data-work-row]");
  assert.equal(await visible.count(), 20);
  const path = "**/task-groups?*cursor=*";
  await page.route(path, route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await active.getByRole("button", { name: "Show more" }).click();
  await active.getByRole("alert").waitFor();
  assert.equal(await visible.count(), 20);
  await shot(page, "next-error");
  await active.getByRole("button", { name: "Retry" }).click();
  await row(page, "worker:" + ids.b).waitFor();
  assert.equal(await visible.count(), 24);
  await page.getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByRole("button", { name: "Show more" }).click();
  await panel(page).getByRole("button", { name: /Reported review failure/ }).click();
  await page.getByRole("button", { name: "View original message" }).click();
  await page.locator("main [data-highlighted=true]").waitFor();
  assert.equal(await panel(page).count(), 0);
  await page.goBack();
  await panel(page).getByRole("button", { name: "View original message" }).waitFor();
}

async function inject(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f);
  await row(page, "group:" + f.ids.group).waitFor();
  await scan(page, "clean");
  const style = await page.addStyleTag({ content: ".work-panel [data-work-row] { width: 200vw }" });
  await assert.rejects(scan(page, "broken"), assert.AssertionError);
  await style.evaluate(el => el.remove());
  const hide = await page.addStyleTag({ content: ".work-panel [data-work-row^='group:'] .work-item-meta { display: none }" });
  await assert.rejects(scan(page, "missing-id"), /group identifier/);
  await hide.evaluate(el => el.remove());
  await scan(page, "restored");
}

async function coexist(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  const session = ids.session!;
  const create = (title: string) => ledger.hubCall(session, "graph.create", {
    specJson: JSON.stringify({ title, steps: [{ key: "ship", title: "Ship changes" }] }),
  }).data.graph.id;
  const graphId = create("Prior release");
  ledger.hubCall(session, "graph.done", { graphId, nodeKey: "ship", summary: "Packaged" });
  ledger.hubCall(session, "graph.finish", { graphId, summary: "Released", unmergedOk: true });
  const current = create("Current release");
  const graph = () => ledger.hubCall(session, "graph.show", { graphId: current }).data.graph;
  const before = graph();
  const ask = ledger.hubCall(session, "ask", { text: "Which delimiter?" }).data;
  const page = await open(t, browser, f);
  await panel(page).locator('[data-decision-key="ask:' + ask.messageId + '"]').waitFor();
  assert.equal(await panel(page).locator("[data-decision-key]").count(), 1);
  await panel(page).getByRole("button", { name: /Current release,/ }).click();
  await panel(page).getByRole("region", { name: "Current release" }).waitFor();
  await row(page, "group:" + ids.group).click();
  await row(page, "worker:" + ids.c).waitFor();
  await back(page);
  await page.getByRole("button", { name: "View all history" }).click();
  const prior = row(page, "graph:" + graphId);
  await prior.click();
  assert.equal(await prior.getAttribute("aria-expanded"), "true");
  await search(page).fill("release");
  await panel(page).getByText("No matches").waitFor();
  await search(page).press("Escape");
  await prior.waitFor();
  assert.deepEqual(graph(), before);
}

async function longHistory(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server } = f;
  const order: number[] = [];
  for (let i = 0; i < 421; i++) {
    const { worker } = server.ledger.hubCall(ids.session!, "worker.start", {
      title: "Batch " + i, task: "Check rows", noWorktree: true,
    }).data;
    server.ledger.hubCall(ids.session!, "worker.end", { workerId: worker.id });
    order.unshift(worker.id);
  }
  const page = await open(t, browser, f);
  const groupId = ids.group!;
  const session = ids.session!;
  await page.getByRole("button", { name: "View all history" }).click();
  for (let end = 20; end <= 420; end += 20) {
    await row(page, "worker:" + order[end - 1]).waitFor();
    await panel(page).locator('[data-panel-body="virtual"]').evaluate(el => { el.scrollTop = el.scrollHeight; });
  }
  const target = "worker:" + ids.a;
  const a = row(page, target);
  await a.waitFor();
  assert.equal(await row(page, "worker:" + order[0]).count(), 0);
  const original = server.ledger.taskGroupPage(ids["pm.primary"]!, { groupId, workerId: ids.a });
  assert.equal(original.kind, "reports");
  const report = original.items[0]!;
  await a.scrollIntoViewIfNeeded();
  const before = await offset(page, target);
  const action = panel(page).locator('[data-work-row="' + target + '"] [data-control=group]');
  await action.waitFor();
  server.ledger.hubCall(session, "group.set", { groupId, remove: [ids.a!] });
  await action.waitFor({ state: "detached" });
  await a.waitFor();
  server.ledger.hubCall(session, "group.set", { groupId, add: [ids.a!] });
  await action.waitFor();
  const updated = server.ledger.taskGroupPage(ids["pm.primary"]!, { groupId, workerId: ids.a });
  assert.deepEqual(updated.items, [report]);
  assert.ok(Math.abs(await offset(page, target) - before) <= 1);
  await action.click();
  await panel(page).getByRole("heading", { name: /Invoice export/ }).waitFor();
  await a.click();
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
  await back(page);
  await a.and(page.locator(":focus")).waitFor();
  await back(page);
  await action.and(page.locator(":focus")).waitFor();
  assert.ok(Math.abs(await offset(page, target) - before) <= 1);
  await shot(page, "row-423");
  await panel(page).getByRole("button", { name: "Show newer" }).click();
  await row(page, "worker:" + order[399]).waitFor();
  await a.click();
  await panel(page).getByRole("button", { name: "View reports" }).click();
  await panel(page).getByRole("button", { name: /Before joining/ }).click();
  const source = page.locator('main [data-message-id="' + report.messageId + '"][data-highlighted=true]');
  assert.equal(await source.count(), 0);
  await panel(page).getByRole("button", { name: "View original message" }).click();
  await source.waitFor();
  await shot(page, "older-message");
}

async function retained(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f);
  const { ids, server: { ledger } } = f;
  const pmId = ids["pm.primary"]!;
  const groupId = ids.group!;
  const workerId = ids.a!;
  const reports = ledger.taskGroupPage(pmId, { groupId, workerId });
  assert.equal(reports.kind, "reports");
  const messageId = reports.items[0]!.messageId;
  await row(page, "group:" + groupId).click();
  await row(page, "worker:" + workerId).click();
  const view = panel(page).getByRole("button", { name: "View reports" });
  await view.waitFor();
  ledger.applyDriverEvent(ids.aSession!, { type: "session.exited", reason: "interrupt", exitCode: null,
    signal: "SIGINT", hadResult: true, messageIds: [], at: Date.now() });
  const purged = ledger.purgeExpiredWorkerConversations(Date.now() + WORKER_RETENTION_MS);
  assert.ok(purged.purged.includes(workerId));
  await panel(page).getByText(/Conversation cleared/).waitFor();
  await shot(page, "purged");
  await view.click();
  await panel(page).getByRole("button", { name: /Before joining/ }).click();
  await panel(page).getByText("M" + messageId, { exact: true }).waitFor();
  assert.match(await panel(page).innerText(), /Old invoice record/);
  ledger.hubCall(ids.session!, "group.set", { groupId, remove: [workerId, ids.b!, ids.c!] });
  await panel(page).getByText("Original message unavailable").waitFor();
  assert.equal(await panel(page).getByText(/Old invoice record/).count(), 0);
  await back(page);
  await panel(page).getByText("Record unavailable").waitFor();
  await back(page);
  await panel(page).getByText(/Conversation cleared/).waitFor();
  await back(page);
  await panel(page).getByText("No current members").waitFor();
  await panel(page).getByRole("heading", { name: /Invoice export/ }).and(page.locator(":focus")).waitFor();
  await shot(page, "empty");
  await panel(page).getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByText("#" + workerId + " left", { exact: true }).waitFor();
  await panel(page).getByRole("button", { name: /Reported review failure/ }).click();
  await panel(page).getByText(/Quotes missing/).waitFor();
}

async function devices(t: TestContext, browser: Browser, dir: string) {
  const local = await seed(t, join(dir, "local"));
  const remote = await seed(t, join(dir, "remote"));
  const { ids } = remote;
  const groupId = ids.group!;
  assert.equal(local.ids.group, groupId);
  remote.server.ledger.hubCall(ids.session!, "group.set", { groupId, name: "Remote invoices" });
  const peer = await browser.newContext({ serviceWorkers: "block" });
  t.after(() => peer.close());
  await peer.request.get(remote.server.loginUrl);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const prefix = "/d/" + id;
  await page.route("**/api/devices", route => route.fulfill({ json: { devices: [
    { id, name: "Laptop", self: false, platform: "linux", online: true, link: "relay", fingerprint: null },
  ] } }));
  const reads: string[] = [];
  await page.route("**" + prefix + "/**", async route => {
    const url = new URL(route.request().url());
    assert.equal(route.request().method(), "GET");
    if (url.pathname.endsWith("/task-groups")) reads.push(url.pathname);
    const response = await peer.request.get(remote.server.origin + url.pathname.slice(prefix.length) + url.search);
    await route.fulfill({ response });
  });
  let disconnect: (() => Promise<void>) | undefined;
  let offline = false;
  await page.routeWebSocket("**" + prefix + "/api/ws*", async ws => {
    disconnect = () => ws.close({ code: 1000 });
    if (offline) await disconnect();
  });
  await page.goto(local.server.loginUrl);
  const visit = (path: string) => page.goto(local.server.origin + "/#" + path);
  await visit("/c/" + ids["c.primary"]);
  const group = row(page, "group:" + groupId);
  await group.waitFor();
  assert.match(await group.innerText(), /Invoice export/);
  await visit("/c/" + ids["c.elsewhere"]);
  await panel(page).getByText("Foreign group").waitFor();
  assert.equal(await group.count(), 0);
  await visit(prefix + "/c/" + ids["c.primary"]);
  await panel(page).getByText("Remote invoices").waitFor();
  await group.click();
  await row(page, "worker:" + ids.c).waitFor();
  assert.ok(reads.filter(p => p === prefix + "/api/pms/" + ids["pm.primary"] + "/task-groups").length >= 2);
  await shot(page, "remote");
  assert.ok(disconnect);
  offline = true;
  await disconnect();
  await page.getByText("Work history unavailable").waitFor();
  assert.equal(await row(page, "worker:" + ids.c).count(), 0);
  await shot(page, "offline");
  await visit("/c/" + ids["c.primary"]);
  await panel(page).getByText("Invoice export", { exact: true }).first().waitFor();
  assert.equal(await panel(page).getByText("Remote invoices").count(), 0);
}
