import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Browser, Locator, Page } from "playwright";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import { seedGraph } from "../../src/daemon/ledger/task-graph-fixture.ts";
import { WORKER_RETENTION_MS } from "../../src/shared/limits.ts";
import type { StateSnapshot } from "../../src/shared/api.ts";
import { workerReportHeader } from "../../src/shared/worker.ts";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../sandbox-approval-fixture.ts";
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

async function seed(t: TestContext, dir: string, options: { reportSize?: number; legacyReports?: boolean } = {}) {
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
    s.ids.bConversation = b.workerConversationId;
    const c = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Review CSV escaping", groupId, requestId: "c" }).data.worker;
    s.ids.c = c.id;
    s.ids.worker = c.workerConversationId;
    const msg = s.ledger.snapshot().conversations.find(v => v.conversation.id === c.workerConversationId)!.messages.find(m => m.sender === "pm")!;
    const review = (verdict: string, pr = "") => "Inspect quoted fields\n=== 汇报 ===\n状态: 做完了\n摘要: Quotes missing\n结论: " + verdict +
      "\n验证提交: " + "a".repeat(40) + pr + "\n=== 汇报结束 ===";
    const report = options.reportSize ? "".padEnd(options.reportSize - workerReportHeader(c.id, c.title).length - 2, "Quoted field ") : review("FAIL");
    s.reply({ sessionId: s.sessionOf(c.workerConversationId) }, msg.id, [report]);
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: c.id });
    s.ids.second = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Export receipts", newGroup: "Invoice export", requestId: "d" }).data.worker.taskGroup!.id;
    s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Translate column names" });
    for (let i = 0; i < 3; i++) {
      const w = s.ledger.hubCall(pm.sessionId, "worker.start", { ...job, title: "Validate totals " + i, group: "Legacy checks" }).data.worker;
      s.ids.legacy = w.id;
      if (!options.legacyReports) continue;
      if (i < 2) {
        const first = s.ledger.snapshot().conversations.find(v => v.conversation.id === w.workerConversationId)!.messages.find(m => m.sender === "pm")!;
        s.reply({ sessionId: s.sessionOf(w.workerConversationId) }, first.id, [review(i ? "PASS" : "FAIL", "\nPR: https://github.com/example/project/pull/123")]);
      }
      s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: w.id });
    }
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  return { ids, server };
}

async function open(t: TestContext, browser: Browser, f: Awaited<ReturnType<typeof seed>>, width = 960, scale = "md", theme = "light", hasTouch = false) {
  const page = await browser.newPage({ viewport: { width, height: hasTouch ? 720 : width === 960 ? 560 : width === 600 ? 800 : 900 },
    deviceScaleFactor: 2, hasTouch, serviceWorkers: "block", reducedMotion: "reduce", colorScheme: theme === "light" ? "light" : "dark" });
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
const details = (page: Page, id: number) => panel(page).locator('[data-work-row="group:' + id + '"] [data-control="details"]');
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
  const entryButton = path.includes("history") ? row(page, group) : details(page, ids.group!);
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
        await entryButton.click();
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
          await entryButton.and(page.locator(":focus")).waitFor();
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
  void it("desktop group disclosure stays local through updates and Worker visits", t => disclosure(t, browser(), join(root, "disclosure")));
  void it("desktop group keeps the visible Worker during live removals", t => readingPosition(t, browser(), join(root, "reading")));
  void it("desktop group cold Worker entry", t => coldWorker(t, browser(), join(root, "cold")));
  void it("desktop group original return", t => originalReturn(t, browser(), join(root, "original")));
  void it("desktop group touch original return", t => originalReturn(t, browser(), join(root, "touch"), true));
  void it("desktop group bounded report window", t => reportWindow(t, browser(), join(root, "window")));
  void it("desktop group legacy evidence", t => legacyEvidence(t, browser(), join(root, "legacy")));
  void it("desktop Work keeps approvals and failures across grouping and search", t => liveEvidence(t, browser(), join(root, "live")));
  for (const theme of ["dark", "light"] as const) {
    void it("desktop Work distinguishes live flags from history in " + theme, t => flags(t, browser(), join(root, theme), theme));
  }
  void it("phone Work shows failed, cancelled, waiting and PM-waiting words", { timeout: 30000 }, async t => phoneStatuses(t, browser(), join(root, "phone-statuses")));
  void it("phone Work shows the flagged word on a standalone flagged Worker", { timeout: 30000 }, async t => phoneFlagged(t, browser(), join(root, "phone-flagged")));
  void it("desktop Work shows distinct waits, neutral groups and individual outcomes", async t => listStates(t, browser(), join(root, "states")));
  void it("desktop group coexists with graphs and user decisions", async t => coexist(t, browser(), join(root, "coexist")));
  void it("desktop group retained evidence and empty roster", async t => retained(t, browser(), join(root, "retained")));
  void it("desktop group devices and disconnect", { timeout: 30000 }, async t => devices(t, browser(), join(root, "devices")));
  void it("desktop group long history", { timeout: 60000 }, async t => longHistory(t, browser(), join(root, "long")));
  for (const input of ["keyboard", "mouse"] as const) {
    void it("desktop group paging recovery " + input, t => recover(t, browser(), join(root, "recover-" + input), input));
  }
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

async function checkTextStatus(item: ReturnType<typeof row>, status: "failed" | "cancelled" | "flagged", label: string) {
  const text = item.locator(`[data-work-status="${status}"][data-status="${status}"]`);
  assert.equal(await text.count(), 1);
  assert.equal(await text.innerText(), label);
  assert.ok(await text.isVisible());
  assert.ok(await text.evaluate(el => el.scrollWidth <= el.clientWidth), label);
  assert.match(await item.ariaSnapshot(), new RegExp(label));
  assert.equal(await item.locator("svg:not(.work-row-chevron)").count(), 0);
}

async function flags(t: TestContext, browser: Browser, dir: string, theme: "dark" | "light") {
  const home = join(dir, "home");
  const title = "Blind browser trial: creator assistant";
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("primary", "Browser trials", s.repo("primary"));
    s.ids.session = pm.sessionId;
    const issue = workerReport("有问题", "Needs a test profile", { question: "Which profile?" });
    const prior = s.worker(pm, undefined, "Earlier trial", "Check the browser", issue);
    s.ids.prior = prior.id;
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: prior.id });
    const done = s.worker(pm, undefined, "Update browser tests", "Add coverage",
      "=== 汇报 ===\n状态: 做完了\n摘要: Tested\nPR: https://github.com/example/project/pull/790\n=== 汇报结束 ===");
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: done.id });
    const worker = s.worker(pm, undefined, title, "Check the browser", issue);
    s.ids.live = worker.id;
    s.ids.conversation = worker.workerConversationId;
    seedGraph(s.db, s.ledger, pm.sessionId, { specJson: JSON.stringify({
      title: "Backend leak", steps: [{ key: "review", title: "Review the backend leak fix" }],
    }) });
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await open(t, browser, { ids, server }, 1440, "md", theme);
  await page.addInitScript(() => localStorage.setItem("agent-hub.paneWidths", JSON.stringify({ panel: 36.5 })));
  await page.route("**/api/state", async route => {
    const state: StateSnapshot = await (await route.fetch()).json();
    Object.assign(state.activeTaskGraphs[0]!.nodes[0]!, { status: "waiting", waitingFor: "pm", waitReason: "review_failed" });
    await route.fulfill({ json: state });
  });
  await page.reload();
  const live = row(page, "worker:" + ids.live);
  const prior = row(page, "worker:" + ids.prior);
  const review = panel(page).getByRole("button", { name: /Backend leak,/ });
  await review.getByText("Review failed").waitFor();
  await prior.waitFor();
  await live.hover();
  await scan(page, "flags-" + theme);
  const pr = panel(page).getByRole("link", { name: "#790" });
  assert.deepEqual(await pr.evaluate(el => {
    const css = el.ownerDocument.defaultView.getComputedStyle(el);
    return [css.backgroundColor, css.color, css.padding, css.borderRadius];
  }), [...(theme === "dark" ? ["rgb(185, 155, 234)", "rgb(52, 25, 81)"] : ["rgb(241, 236, 247)", "rgb(94, 61, 134)"]), "0px 6px", "4px"]);
  assert.equal(await review.locator('svg[data-status="failed"]').count(), 1);
  assert.equal(await review.locator("svg:not(.work-row-chevron)").count(), 1);
  assert.equal(await live.getAttribute("aria-label"), title + ", flagged for PM");
  assert.match(await live.innerText(), /Flagged for PM/);
  const checkFlag = async () => {
    assert.equal(await live.locator('[data-work-status="flagged"][data-status="flagged"]').count(), 1);
    assert.equal(await live.locator("svg:not(.work-row-chevron)").count(), 0);
    assert.match(await live.innerText(), /Flagged for PM/);
    await checkTextStatus(prior, "flagged", "Flagged for PM");
  };
  await checkFlag();
  await live.press("Enter");
  await page.waitForURL(url => url.hash === "#/w/" + ids.conversation);
  const header = panel(page).locator("header");
  assert.equal(await header.locator('svg[data-status="flagged"], [data-status="flagged"]').count(), 1);
  assert.match(await header.innerText(), /Flagged for PM/);
  await back(page);
  await live.and(page.locator(":focus")).waitFor();
  const group = server.ledger.hubCall(ids.session!, "group.set", {
    newGroup: "Browser trials", requestId: "group", add: [ids.live!, ids.prior!],
  }).data.group;
  await details(page, group.id).click();
  await live.waitFor();
  await checkFlag();
  await scan(page, "flags-members-" + theme);
  await prior.click();
  await panel(page).getByRole("button", { name: "View reports" }).click();
  const reports = panel(page).getByRole("button", { name: /Flagged for PM/ });
  await reports.first().waitFor();
  assert.equal(await reports.locator("svg:not(.work-row-chevron)").count(), 0);
  await back(page);
  await back(page);
  await back(page);
  await page.getByRole("button", { name: "View all history" }).click();
  await prior.waitFor();
  await checkTextStatus(prior, "flagged", "Flagged for PM");
  await search(page).fill("trial");
  await live.waitFor();
  await checkFlag();
}

async function liveEvidence(t: TestContext, browser: Browser, dir: string) {
  const home = join(dir, "home");
  const group = "Invoice checks";
  const task = { task: "Check the export", noWorktree: true };
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("primary", "Data tools", s.repo("primary"), { vendor: "codex" });
    s.ids.session = pm.sessionId;
    s.ledger.patchCapabilities({ kind: "pm", pmId: pm.pmId }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
    const report = "=== 汇报 ===\n状态: 做完了\n摘要: Quotes missing\n结论: FAIL\n=== 汇报结束 ===";
    const single = s.worker(pm, undefined, "Check quoting", task.task, report);
    s.ids.single = single.id;
    s.ids.retrySession = s.sessionOf(single.workerConversationId);
    const { worker } = s.ledger.hubCall(pm.sessionId, "worker.start", { ...task, group, title: "Check totals" }).data;
    s.ids.failed = worker.id;
    const view = s.ledger.snapshot().conversations.find(c => c.conversation.id === worker.workerConversationId)!;
    s.reply({ sessionId: s.sessionOf(worker.workerConversationId) }, view.messages.find(m => m.sender === "pm")!.id, [report]);
  } });
  const server = await startSideChatServer(home, "darwin");
  t.after(() => server.stop());
  const { ledger } = server;
  const start = (title: string, group?: string) => ledger.hubCall(ids.session!, "worker.start", {
    ...task, title, group, vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE],
  }, { capabilityInventory: COMPUTER_USE_INVENTORY }).data.worker.id;
  const single = start("Check workbook");
  const running = ledger.hubCall(ids.session!, "worker.start", { ...task, group, title: "Check dates" }).data.worker;
  const snapshot = ledger.snapshot();
  const session = snapshot.sessions.find(s => s.conversationId === running.workerConversationId)!;
  const messageIds = [snapshot.conversations.find(c => c.conversation.id === running.workerConversationId)!.messages.find(m => m.sender === "pm")!.id];
  for (const type of ["message.delivered", "message.processing"] as const) {
    ledger.applyDriverEvent(session.sessionId, { type, messageIds, at: Date.now() });
  }
  const page = await open(t, browser, { ids, server }, 1440);
  const worker = (id: number) => row(page, "worker:" + id);
  const status = (id: number, value: string) => worker(id).locator('[data-status="' + value + '"]').waitFor();
  await status(single, "waiting");
  assert.equal(await worker(single).locator('svg[data-status="waiting"]').count(), 1);
  assert.match(await worker(single).innerText(), /Waiting on you/);
  assert.match(await worker(single).ariaSnapshot(), /waiting on you/);
  await status(ids.single!, "failed");
  const approval = start("Check preview", group);
  const summary = "1 waiting on you, 1 failed, 1 working";
  const legacy = panel(page).getByRole("button", { name: group + ", 3 Workers, " + summary });
  await legacy.waitFor();
  assert.equal(await legacy.getAttribute("aria-expanded"), "false");
  await scan(page, "live-collapsed");
  await legacy.click();
  const members = () => Promise.all([status(approval, "waiting"), status(ids.failed!, "failed"), status(running.id, "running")]);
  await members();
  await scan(page, "live-expanded");
  const old = await open(t, browser, { ids, server }, 960, "xl", "dark");
  await old.route("**/api/state", async route => {
    const state: StateSnapshot = await (await route.fetch()).json();
    delete state.workCapabilities;
    state.sessions = state.sessions.filter(s => s.sessionId !== session.sessionId);
    const pm = state.conversations.find(c => c.conversation.id === ids["c.primary"])!;
    pm.messages = pm.messages.filter(m => m.kind !== "worker");
    await route.fulfill({ json: state });
  });
  await old.reload();
  await panel(old).getByRole("button", { name: group + ", 3 Workers, 1 waiting on you, 1 failed, 1 active" }).click();
  const active = row(old, "worker:" + running.id);
  assert.match(await active.innerText(), /Active/);
  assert.equal(await active.locator("svg:not(.work-row-chevron)").count(), 0);
  await row(old, "worker:" + approval).locator('[data-status="waiting"]').waitFor();
  await row(old, "worker:" + ids.failed).locator('[data-status="failed"]').waitFor();
  await scan(old, "live-legacy");
  await row(old, "worker:" + ids.failed).click();
  await panel(old).locator('header [data-status="failed"]').waitFor();
  await old.close();
  await worker(approval).click();
  await panel(page).locator('header [data-status="waiting"]').waitFor();
  await back(page);
  await page.getByRole("button", { name: "View all history" }).click();
  await search(page).fill("Check");
  await members();
  await status(single, "waiting");
  await status(ids.single!, "failed");
  await scan(page, "live-search");
  const retry = ledger.hubCall(ids.session!, "worker.send", { workerId: ids.single!, text: "Check again" }).data.messageId;
  for (const type of ["message.delivered", "message.processing"] as const) {
    ledger.applyDriverEvent(ids.retrySession!, { type, messageIds: [retry], at: Date.now() });
  }
  await status(ids.single!, "running");
  await status(ids.failed!, "failed");
  await scan(page, "live-retry");
  await back(page);
  await legacy.waitFor();
  ledger.hubCall(ids.session!, "group.set", { newGroup: "Stable", requestId: "stable", add: [ids.failed!, approval, running.id] });
  await panel(page).getByRole("button", { name: new RegExp("Stable G[0-9]+, " + summary) }).waitFor();
  await panel(page).getByRole("button", { name: /View group details for Stable G/ }).click();
  await members();
  await scan(page, "live-regrouped");
  const card = ledger.snapshot().pendingSandboxApprovals!.find(a => a.workerId === approval)!;
  ledger.decideSandboxApproval!(card.id, { decision: "approve", clientId: "approved" });
  await status(approval, "running");
  await status(ids.failed!, "failed");
  await back(page);
  await status(single, "waiting");
  await scan(page, "live-resolved");
}

async function disclosure(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  const page = await open(t, browser, f, 1440);
  const url = page.url();
  const group = row(page, "group:" + ids.group);
  const other = row(page, "group:" + ids.second);
  const entry = details(page, ids.group!);
  const member = row(page, "worker:" + ids.b);
  await row(page, "worker:" + ids.a).waitFor();
  const reads: string[] = [];
  page.on("request", req => {
    const { pathname, searchParams } = new URL(req.url());
    if (pathname.endsWith("/task-groups")) reads.push(searchParams.get("window")!);
  });
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  assert.equal(await member.count(), 0);
  await group.locator(".work-item-lead svg").click();
  await member.waitFor();
  assert.equal(await group.locator(".lucide-chevron-down").count(), 1);
  assert.equal(await other.getAttribute("aria-expanded"), "false");
  await group.locator(".work-item-title").click();
  assert.equal(await member.count(), 0);
  await group.press("Enter");
  await member.waitFor();
  await page.keyboard.press("Space");
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  await other.click();
  await group.click();
  await page.keyboard.press("Tab");
  await entry.and(page.locator(":focus")).waitFor();
  assert.equal(await other.getAttribute("aria-expanded"), "true");
  assert.equal(page.url(), url);
  assert.equal(reads.length, 0);
  const worker = ledger.hubCall(ids.session!, "worker.start", {
    task: "Verify", title: "New invoice", noWorktree: true, groupId: ids.group!, requestId: "new",
  }).data.worker;
  const added = row(page, "worker:" + worker.id);
  await added.waitFor();
  await row(page, "worker:" + ids.a).waitFor();
  assert.ok(await entry.evaluate(el => el.matches(":focus")));
  assert.ok(!reads.includes("members"));
  await member.press("Enter");
  await page.waitForURL(url => url.hash === "#/w/" + ids.bConversation);
  await back(page);
  await member.and(page.locator(":focus")).waitFor();
  assert.equal(await group.getAttribute("aria-expanded"), "true");
  await page.goForward();
  await page.waitForURL(url => url.hash === "#/w/" + ids.bConversation);
  await page.goBack();
  await member.and(page.locator(":focus")).waitFor();
  await entry.press("Space");
  await panel(page).getByRole("button", { name: "Group activity" }).waitFor();
  assert.ok(reads.includes("members"));
  await back(page);
  await entry.and(page.locator(":focus")).waitFor();
  assert.equal(await group.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Shift+Tab");
  ledger.hubCall(ids.session!, "group.set", { groupId: ids.group!, name: "Revised export" });
  await group.getByText("Revised export").waitFor();
  await row(page, "worker:" + ids.a).waitFor();
  assert.ok(await group.evaluate(el => el.matches(":focus")));
  await added.press("Enter");
  await page.waitForURL(url => url.hash === "#/w/" + worker.workerConversationId);
  await back(page);
  await added.and(page.locator(":focus")).waitFor();
  ledger.hubCall(ids.session!, "worker.end", { workerId: worker.id });
  await member.and(page.locator(":focus")).waitFor();
  await entry.press("Enter");
  await panel(page).getByRole("button", { name: "Group activity" }).waitFor();
  await back(page);
  await entry.and(page.locator(":focus")).waitFor();
  ledger.hubCall(ids.session!, "worker.end", { workerId: ids.b! });
  await details(page, ids.second!).and(page.locator(":focus")).waitFor();
}

async function readingPosition(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  const workers = Array.from({ length: 44 }, (_, i) => ledger.hubCall(ids.session!, "worker.start", {
    groupId: ids.group!, requestId: "read" + i, title: "Invoice " + i, task: "Verify", noWorktree: true,
  }).data.worker);
  const page = await open(t, browser, f, 960, "xl", "dark");
  const group = row(page, "group:" + ids.group);
  await row(page, "worker:" + ids.a).waitFor();
  await group.click();
  const body = panel(page).locator("[data-panel-body]");
  await body.hover();
  await page.mouse.wheel(0, 600);
  await page.waitForFunction(el => el.scrollTop === 600, await body.elementHandle());
  const key = "worker:" + workers[14]!.id;
  const y = await offset(page, key);
  assert.ok(y > 0 && y < await body.evaluate(el => el.clientHeight));
  for (const { id } of workers.slice(0, 2)) {
    ledger.hubCall(ids.session!, "worker.end", { workerId: id });
    await panel(page).locator('[data-nested][data-worker-id="' + id + '"]').waitFor({ state: "detached" });
    await row(page, "worker:" + id).waitFor();
    assert.ok(Math.abs(await offset(page, key) - y) <= 1);
    assert.ok(await group.evaluate(el => el.matches(":focus")));
  }
}

async function phoneStatuses(t: TestContext, browser: Browser, dir: string) {
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("primary", "Data tools", s.repo("primary"));
    s.ids.session = pm.sessionId;
    const job = { task: "Check exports", noWorktree: true, title: "Check exports" };
    const review = "Inspect exports\n=== 汇报 ===\n状态: 做完了\n摘要: Quotes missing\n结论: FAIL\n验证提交: " + "a".repeat(40) + "\n=== 汇报结束 ===";
    const failed = s.ledger.hubCall(pm.sessionId, "worker.start", job).data.worker;
    const reply = s.ledger.snapshot().conversations.find(v => v.conversation.id === failed.workerConversationId)!.messages.find(m => m.sender === "pm")!;
    s.reply({ sessionId: s.sessionOf(failed.workerConversationId) }, reply.id, [review]);
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: failed.id });
    const cancelled = s.ledger.hubCall(pm.sessionId, "worker.start", job).data.worker;
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: cancelled.id });
    s.ids.failed = failed.id;
    s.ids.cancelled = cancelled.id;
    const steps = ["failed", "cancelled", "user", "pm"].map(key => ({ key, title: "Step " + key }));
    seedGraph(s.db, s.ledger, pm.sessionId, { specJson: JSON.stringify({ title: "Phone statuses", steps }) });
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, serviceWorkers: "block", reducedMotion: "reduce" });
  t.after(() => page.close());
  page.setDefaultTimeout(4500);
  const nodes = (key: string): Record<string, unknown> => ({
    failed: { status: "waiting", waitingFor: "pm", waitReason: "review_failed", skipped: false, workerIds: [ids.failed], activeWorkerId: ids.failed },
    cancelled: { status: "cancelled", waitingFor: null, skipped: false, workerIds: [ids.cancelled], activeWorkerId: ids.cancelled },
    user: { status: "waiting", waitingFor: "user", skipped: false },
    pm: { status: "waiting", waitingFor: "pm", skipped: false },
  })[key]!;
  await page.route("**/api/state", async route => {
    const state = await (await route.fetch()).json();
    for (const node of state.activeTaskGraphs[0].nodes) Object.assign(node, nodes(node.key));
    await route.fulfill({ json: state });
  });
  await page.goto(server.loginUrl);
  await page.goto(server.origin + "/#/c/" + ids["c.primary"]);
  await page.getByRole("button", { name: /^Show work panel/ }).click();
  const panelOf = page.locator(".work-panel:visible");
  const stepOf = (key: string) => panelOf.locator('[data-live-step="' + key + '"]');
  const shownText = async (loc: Locator, text: string) => {
    assert.equal((await loc.innerText()).trim(), text);
    const box = await loc.boundingBox();
    assert.ok(box && box.width > 4 && box.height > 4, "visible " + text);
  };
  const names = new Set<string>();
  for (const [key, text] of [["failed", "Failed"], ["cancelled", "Cancelled"], ["user", "Waiting on you"], ["pm", "Waiting on PM"]] as const) {
    const card = stepOf(key);
    await card.waitFor();
    await shownText(card.locator(".work-step-state"), text);
    const name = (await card.locator(".work-live-card-main").getAttribute("aria-label")) ?? "";
    assert.ok(name.endsWith(" " + text), name);
    names.add(name);
  }
  assert.equal(names.size, 4, [...names].join(" | "));
  for (const [key, id, text] of [["failed", ids.failed, "Failed"], ["cancelled", ids.cancelled, "Cancelled"]] as const) {
    await stepOf(key).locator(".work-live-card-main").click();
    const header = page.locator('div[data-worker-status-source="header"]');
    await header.waitFor();
    assert.equal(await header.getAttribute("data-worker-id"), String(id));
    await shownText(header.locator("span").last(), text);
    await panelOf.getByRole("button", { name: /^Back/ }).first().click();
  }
}

async function phoneFlagged(t: TestContext, browser: Browser, dir: string) {
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("primary", "Browser trials", s.repo("primary"));
    s.ids.session = pm.sessionId;
    const issue = workerReport("有问题", "Needs a test profile", { question: "Which profile?" });
    const worker = s.worker(pm, undefined, "Standalone trial", "Check the browser", issue);
    s.ids.live = worker.id;
    s.ids.conversation = worker.workerConversationId;
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, serviceWorkers: "block", reducedMotion: "reduce" });
  t.after(() => page.close());
  page.setDefaultTimeout(4500);
  await page.goto(server.loginUrl);
  await page.goto(server.origin + "/#/c/" + ids["c.primary"]);
  await page.getByRole("button", { name: /^Show work panel/ }).click();
  // The phone Active tab lists workers as named buttons without a data-work-row key.
  const live = page.locator(".work-panel:visible").getByRole("button", { name: /^Standalone trial,/ });
  await live.waitFor();
  const word = live.getByText("Flagged for PM", { exact: true });
  await word.waitFor();
  const box = await word.boundingBox();
  assert.ok(box && box.width > 4 && box.height > 4, "flagged word visible on phone");
  assert.equal(await live.locator("svg:not(.work-row-chevron)").count(), 0);
}

async function listStates(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  const owner = ids.session!;
  const task = { task: "Validate input", noWorktree: true };
  ledger.hubCall(owner, "ask", { text: "保留多少天的历史记录？" });
  const start = (title: string, groupId?: number) => {
    const { worker } = ledger.hubCall(owner, "worker.start", { ...task, title, ...(groupId && { groupId, requestId: "running" }) }).data;
    const snapshot = ledger.snapshot();
    const sessionId = snapshot.sessions.find(s => s.conversationId === worker.workerConversationId)!.sessionId;
    const messageIds = [snapshot.conversations.find(c => c.conversation.id === worker.workerConversationId)!.messages.find(m => m.sender === "pm")!.id];
    ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds, at: Date.now() });
    ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds, at: Date.now() });
    return worker.id;
  };
  const running = start("校验导出文件与原始账单的一致性", ids.group);
  const single = start("检查分栏拖动反馈");
  const cancelled = ledger.hubCall(owner, "worker.start", { ...task, title: "Retired check" }).data.worker;
  ledger.hubCall(owner, "worker.end", { workerId: cancelled.id });
  for (const [width, scale, theme, touch] of [[1440, "md", "light", false], [1440, "md", "dark", false], [960, "xl", "dark", true]] as const) {
    const page = await open(t, browser, f, width, scale, theme, touch);
    const name = ["states", width, scale, theme].join("-");
    const root = scale === "md" ? 16 : 19;
    const group = row(page, "group:" + ids.group);
    const other = row(page, "group:" + ids.second);
    await group.waitFor();
    await row(page, "worker:" + ids.a).waitFor();
    assert.match(await group.innerText(), /1 working\s+1 waiting for PM/);
    assert.match(await other.innerText(), /1 waiting for PM/);
    for (const entry of [group, other, panel(page).locator('[data-group="Legacy checks"] > button')]) {
      assert.equal(await entry.locator("svg").count(), 1);
      assert.equal(await entry.locator(".work-item-lead .lucide-chevron-right").count(), 1);
      assert.equal(await entry.getAttribute("aria-expanded"), "false");
      assert.equal(await entry.locator("[data-status]").count(), 0);
    }
    const ask = panel(page).locator('[data-decision-key] [data-status="waiting"]');
    const wait = panel(page).getByRole("button", { name: /Translate column names/ });
    const pm = wait.locator('[data-status="waiting_pm"]');
    assert.match(await wait.innerText(), /Waiting for PM/);
    assert.equal(await ask.locator("path").getAttribute("d"), "M8 4.7v3.5l2.3 1.4");
    assert.equal(await pm.locator("path").first().getAttribute("d"), "M8 4.7v3.5l2.3 1.4");
    assert.equal(await pm.getAttribute("stroke-width"), "1.25");
    const ink = (el: typeof ask) => el.locator("circle").evaluate(c => c.ownerDocument.defaultView.getComputedStyle(c).stroke);
    const colors = [await ink(ask), await ink(pm)];
    assert.deepEqual(colors, theme === "light" ? ["rgb(40, 104, 166)", "rgb(94, 61, 134)"] : ["rgb(112, 175, 255)", "rgb(200, 173, 255)"]);
    const spinner = row(page, "worker:" + single).locator('svg[data-status="running"].loading-ring');
    assert.equal(await spinner.getAttribute("stroke-width"), "1.25");
    assert.equal(await spinner.evaluate(el => el.getAnimations().length), 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(`document.querySelector('.work-panel svg[data-status="running"].loading-ring')?.getAnimations().some(a => Number(a.currentTime) > 0)`);
    const animation = await spinner.evaluate(el => {
      const css = el.ownerDocument.defaultView.getComputedStyle(el);
      return [css.animationName, css.animationDuration, css.animationTimingFunction, css.animationIterationCount, css.width];
    });
    assert.deepEqual(animation, ["spin", "1s", "linear", "infinite", scale === "md" ? "16px" : "19px"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(`document.querySelector('.work-panel svg[data-status="running"].loading-ring')?.getAnimations().length === 0`);
    const check = row(page, "worker:" + ids.a).locator('svg[data-status="done"] path');
    assert.equal(await check.getAttribute("d"), "M5.3 8.2 7.2 10l3.5-3.8");
    assert.equal(await check.evaluate(p => p.ownerDocument.defaultView.getComputedStyle(p).stroke),
      theme === "light" ? "rgb(42, 106, 80)" : "rgb(121, 217, 177)");
    assert.equal(await spinner.locator("path").evaluate(p => p.ownerDocument.defaultView.getComputedStyle(p).stroke),
      theme === "light" ? "rgb(42, 106, 80)" : "rgb(121, 217, 177)");
    await checkTextStatus(row(page, "worker:" + cancelled.id), "cancelled", "Cancelled");
    await checkTextStatus(row(page, "worker:" + ids.c), "failed", "Reported review failure");
    const sizes = await group.evaluate(el => {
      const font = (node: typeof el) => parseFloat(node.ownerDocument.defaultView.getComputedStyle(node).fontSize);
      return [".work-item-title", ".type-section-label", ".work-item-meta", ".work-item-sub"].map(selector =>
        font(el.closest("section")!.querySelector(selector)!));
    });
    assert.deepEqual(sizes, [15, 14, 13, 13].map(n => n * root / 16));
    const height = (await group.boundingBox())!.height;
    if (touch) assert.ok(height >= 44);
    console.log(JSON.stringify({ name, touch, height, sizes, colors, animation, reduced: await spinner.evaluate(el => el.getAnimations().length) }));
    await scan(page, name);
    if (touch) await group.tap();
    else await group.click();
    const member = row(page, "worker:" + running);
    await member.locator('svg[data-status="running"].loading-ring').waitFor();
    await row(page, "worker:" + ids.b).locator('svg[data-status="waiting_pm"]').waitFor();
    await scan(page, "expanded-" + name);
    const entry = details(page, ids.group!);
    if (touch) await entry.tap();
    else await entry.locator(".work-row-chevron").click();
    await panel(page).getByRole("button", { name: "Group activity" }).waitFor();
    await member.waitFor();
    assert.equal(await member.locator(".loading-ring").count(), 1);
    assert.equal(await row(page, "worker:" + ids.b).locator('[data-status="waiting_pm"]').count(), 1);
    assert.equal(await row(page, "worker:" + ids.a).locator('[data-status="done"]').count(), 1);
    await checkTextStatus(row(page, "worker:" + ids.c), "failed", "Reported review failure");
    const memberSizes = await row(page, "worker:" + ids.c).locator("span[title], .type-work-meta:not([title])")
      .evaluateAll(nodes => nodes.map(n => parseFloat(n.ownerDocument.defaultView.getComputedStyle(n).fontSize)));
    assert.deepEqual(memberSizes, [15, 13].map(n => n * root / 16));
    console.log(JSON.stringify({ name, memberSizes }));
    await scan(page, "members-" + name);
    await page.close();
  }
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
  const long = "Invoice export " + "Unbroken".repeat(3);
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
    await checkTextStatus(review, "failed", "Reported review failure");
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
  await details(page, groupId).click();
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
  await details(page, groupId).click();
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
  assert.equal(await legacy(2).locator(".work-group-icon").count(), 1);
  await checkTextStatus(old, "cancelled", "Cancelled");
  await shot(page, "legacy-history");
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
  const fallbackReview = panel(page).getByRole("button", { name: /Review CSV escaping/ });
  await fallbackReview.waitFor();
  await shot(page, "legacy-service");
  assert.equal(await fallbackReview.locator("svg[data-status=done]").count(), 0);
  assert.match(await fallbackReview.innerText(), /Reported/);
  await page.unroute("**/api/state");
  for (const status of [501, 400]) {
    calls.length = 0;
    await page.route(path, route => route.fulfill({ status, json: {} }));
    await page.reload();
    if (status === 501) await panel(page).getByRole("button", { name: /Export invoices/ }).waitFor();
    else await panel(page).getByText("Couldn’t load records").waitFor();
    assert.ok(calls.some(url => url.includes("window=recent")));
    await page.getByRole("button", { name: "View all history" }).click();
    await panel(page).getByRole("heading", { name: "History" }).waitFor();
    assert.equal(await search(page).count(), status === 501 ? 0 : 1);
    await page.unroute(path);
  }
}

async function recover(t: TestContext, browser: Browser, dir: string, input: "keyboard" | "mouse") {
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
  await details(page, groupId).click();
  const active = panel(page).getByRole("region", { name: "Active" });
  await active.getByRole("button", { name: "Show more" }).waitFor();
  const visible = active.locator("[data-work-row]");
  assert.equal(await visible.count(), 20);
  const path = "**/task-groups?*cursor=*";
  await page.route(path, route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await active.getByRole("button", { name: "Show more" }).click();
  await active.getByRole("alert").waitFor();
  assert.equal(await visible.count(), 20);
  await shot(page, "next-error-" + input);
  await active.getByRole("button", { name: "Retry" }).click();
  await row(page, "worker:" + ids.b).waitFor();
  assert.equal(await visible.count(), 24);
  await page.getByRole("button", { name: "Group activity" }).click();
  const more = panel(page).getByRole("button", { name: "Show more" });
  const review = panel(page).getByRole("button", { name: /Reported review failure/ });
  await more.waitFor();
  assert.equal(await review.count(), 0);
  const cursors: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.get("window") === "activity" && url.searchParams.has("cursor")) cursors.push(request.url());
  });
  if (input === "mouse") {
    // Scrolling to the last button triggers edge paging before a click can land.
    const body = panel(page).locator("[data-panel-body]");
    await body.hover();
    await page.mouse.wheel(0, await body.evaluate(el => el.scrollHeight));
  } else {
    await more.evaluate(el => el.focus({ preventScroll: true }));
    await more.and(page.locator(":focus")).press("Enter");
  }
  await review.click();
  assert.equal(cursors.length, 1);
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
  const { ids, server: { db, ledger } } = f;
  const session = ids.session!;
  const create = (title: string) => seedGraph(db, ledger, session, {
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
  await details(page, ids.group!).click();
  await row(page, "worker:" + ids.c).waitFor();
  await back(page);
  await page.getByRole("button", { name: "View all history" }).click();
  const prior = row(page, "graph:" + graphId);
  await prior.locator('[data-status="done"]').waitFor();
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
  const refetch = () => page.waitForResponse(response => response.url().includes("/task-groups"));
  let settled = refetch();
  server.ledger.hubCall(session, "group.set", { groupId, remove: [ids.a!] });
  await settled;
  settled = refetch();
  server.ledger.hubCall(session, "group.set", { groupId, add: [ids.a!] });
  await settled;
  await a.waitFor();
  const updated = server.ledger.taskGroupPage(ids["pm.primary"]!, { groupId, workerId: ids.a });
  assert.deepEqual(updated.items, [report]);
  assert.ok(Math.abs(await offset(page, target) - before) <= 1);
  await a.click();
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
  await back(page);
  await a.and(page.locator(":focus")).waitFor();
  assert.ok(Math.abs(await offset(page, target) - before) <= 1);
  await shot(page, "row-423");
  // A real click scrolls to the button first, and each arrival at the top already loads a page by itself.
  await panel(page).getByRole("button", { name: "Show newer" }).dispatchEvent("click");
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
  await details(page, groupId).click();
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
  let old = false;
  let offline = false;
  await page.route("**" + prefix + "/**", async route => {
    const url = new URL(route.request().url());
    assert.equal(route.request().method(), "GET");
    if (url.pathname.endsWith("/task-groups")) reads.push(url.pathname);
    if (offline) return route.fulfill({ status: 502, json: {} });
    const response = await peer.request.get(remote.server.origin + url.pathname.slice(prefix.length) + url.search);
    if (old && url.pathname.endsWith("/api/state")) {
      const state = await response.json();
      delete state.workCapabilities.windows;
      return route.fulfill({ json: state });
    }
    await route.fulfill({ response });
  });
  let disconnect: (() => Promise<void>) | undefined;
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
  await group.click();
  await row(page, "worker:" + ids.b).waitFor();
  await visit("/c/" + ids["c.elsewhere"]);
  await panel(page).getByText("Foreign group").waitFor();
  assert.equal(await group.count(), 0);
  assert.equal(await row(page, "worker:" + ids.b).count(), 0);
  await visit(prefix + "/c/" + ids["c.primary"]);
  await panel(page).getByText("Remote invoices").waitFor();
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  await details(page, groupId).locator(".work-item-meta").click();
  await row(page, "worker:" + ids.c).waitFor();
  assert.ok(reads.filter(p => p === prefix + "/api/pms/" + ids["pm.primary"] + "/task-groups").length >= 2);
  await shot(page, "remote");
  assert.ok(disconnect);
  offline = true;
  await disconnect();
  await panel(page).getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByText("Work history unavailable").waitFor();
  await shot(page, "offline-unread");
  await back(page);
  await row(page, "worker:" + ids.c).waitFor();
  assert.equal(await panel(page).getByRole("alert").count(), 0);
  await shot(page, "offline");
  offline = false;
  await panel(page).getByText("Remote invoices", { exact: true }).first().waitFor({ timeout: 10000 });
  await visit(prefix + "/w/" + ids.worker);
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
  old = true;
  reads.length = 0;
  await page.reload();
  await panel(page).getByText("Quotes missing", { exact: true }).first().waitFor();
  assert.deepEqual(reads, []);
  assert.equal(await panel(page).getByRole("button", { name: "View reports" }).count(), 0);
  await visit("/c/" + ids["c.primary"]);
  await panel(page).getByText("Invoice export", { exact: true }).first().waitFor();
  assert.equal(await panel(page).getByText("Remote invoices").count(), 0);
}

async function coldWorker(t: TestContext, browser: Browser, dir: string) {
  const { ids, server } = await seed(t, dir);
  const page = await browser.newPage({ serviceWorkers: "block", deviceScaleFactor: 2 });
  t.after(() => page.close());
  page.setDefaultTimeout(4500);
  await page.goto(server.loginUrl);
  const calls: string[] = [];
  let service: "groups" | "legacy" | "current" = "groups";
  await page.route("**/api/state", async route => {
    const state = await (await route.fetch()).json();
    if (service === "groups") state.workCapabilities = { groups: true, version: 1, taskGraphs: "full" };
    if (service === "legacy") delete state.workCapabilities;
    await route.fulfill({ json: state });
  });
  await page.route("**/task-groups?*", route => {
    calls.push(new URL(route.request().url()).search);
    return route.fulfill({ status: 400, json: {} });
  });
  await page.goto(server.origin + "/#/w/" + ids.worker);
  const summary = panel(page).getByText("Quotes missing", { exact: true }).first();
  await summary.waitFor();
  await shot(page, "cold");
  if (process.env.WORK_SCREENSHOTS) console.log("cold Worker", calls);
  assert.deepEqual(calls, []);
  assert.equal(await panel(page).getByRole("alert").count(), 0);
  service = "legacy";
  await page.reload();
  await summary.waitFor();
  assert.deepEqual(calls, []);
  service = "current";
  await page.reload();
  await panel(page).getByText("Couldn’t load Worker records").waitFor();
  assert.match(calls[0]!, /window=workers/);
  await page.unroute("**/task-groups?*");
  await panel(page).getByRole("button", { name: "Retry" }).click();
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
}

async function originalReturn(t: TestContext, browser: Browser, dir: string, touch = false) {
  const f = await seed(t, dir, { reportSize: 8025 });
  const page = await open(t, browser, f, 960, touch ? "xl" : "md", touch ? "dark" : "light", touch);
  const activate = (target: ReturnType<typeof row>) => touch ? target.tap() : target.click();
  await activate(details(page, f.ids.group!));
  await activate(panel(page).getByRole("button", { name: "Group activity" }));
  await activate(panel(page).getByRole("button", { name: "#" + f.ids.c + " Reported" }));
  const openWorker = panel(page).getByRole("button", { name: "Open Worker" });
  const more = panel(page).getByRole("button", { name: "Show more" });
  const text = panel(page).locator(".whitespace-pre-wrap");
  const body = panel(page).locator("[data-panel-body]");
  const read = () => text.evaluate(el => ({ length: el.textContent!.length,
    scroll: el.closest("[data-panel-body]")!.scrollTop, focus: el.ownerDocument.activeElement?.textContent }));
  await more.waitFor();
  assert.equal((await read()).length, 4000);
  for (const size of [8000, 8025]) {
    await activate(more);
    await page.waitForFunction("document.querySelector('.work-panel .whitespace-pre-wrap')?.textContent?.length === " + size);
    await openWorker.focus();
    await body.evaluate((el, top) => { el.scrollTop = top; }, touch ? 40 : 104);
    const before = await read();
    if (touch) await openWorker.tap();
    else await openWorker.press("Enter");
    await panel(page).getByRole("button", { name: "View reports" }).waitFor();
    if (touch) await panel(page).getByRole("button", { name: /^Back/ }).first().tap();
    else await back(page);
    await openWorker.waitFor();
    await openWorker.and(page.locator(":focus")).waitFor();
    await shot(page, (touch ? "touch-report-" : "report-") + size);
    if (process.env.WORK_SCREENSHOTS) console.log("report", before, await read());
    assert.deepEqual(await read(), before);
  }
  const source = panel(page).getByRole("button", { name: "View original message" });
  await page.setViewportSize({ width: 600, height: 800 });
  if (touch) await source.tap();
  else await source.press("Enter");
  await page.locator("main [data-highlighted=true]").waitFor();
  assert.equal(await panel(page).count(), 0);
  await page.goBack();
  await source.and(page.locator(":focus")).waitFor();
  assert.equal((await read()).length, 8025);
  await openWorker.click();
  const reports = panel(page).getByRole("button", { name: "View reports" });
  await reports.click();
  const same = panel(page).getByRole("button", { name: "#" + f.ids.c + " Reported" });
  await same.click();
  await more.waitFor();
  assert.equal((await read()).length, 4000);
  await back(page);
  await same.and(page.locator(":focus")).waitFor();
  await back(page);
  await reports.and(page.locator(":focus")).waitFor();
  await back(page);
  await openWorker.and(page.locator(":focus")).waitFor();
  assert.equal((await read()).length, 8025);
  for (const status of [404, 403]) {
    await openWorker.click();
    await reports.waitFor();
    await page.route("**/task-groups?*messageId=*&cursor=*", route => route.fulfill({ status, json: {} }), { times: 1 });
    await back(page);
    await panel(page).getByText(status === 404 ? "Original message unavailable" : "Work history unavailable").waitFor();
    assert.equal(await text.count(), 0);
    if (status === 404) await panel(page).getByRole("button", { name: "Retry" }).click();
  }
}

async function legacyEvidence(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir, { legacyReports: true });
  const chat = f.server.ledger.startSideChat({ pmId: f.ids["pm.primary"]!, clientId: "discussion", title: "Side discussion", initialText: "Export" });
  f.server.ledger.endWorkerConversation(chat.conversationId);
  const page = await open(t, browser, f);
  const group = panel(page).getByRole("button", { name: "Legacy checks, 3 Workers" });
  const legacy = (index: number) => row(page, "worker:" + (f.ids.legacy! - 2 + index));
  async function check(last: "Cancelled" | "Worker ended") {
    await checkTextStatus(legacy(0), "failed", "Reported review failure");
    if (last === "Cancelled") await checkTextStatus(legacy(2), "cancelled", last);
    for (const [index, fact] of ["Reported review failure", "Review not verified", last].entries()) {
      const item = legacy(index);
      assert.match(await item.ariaSnapshot(), new RegExp(fact));
      assert.equal(await item.locator("[data-work-status=done]").count(), 0);
      assert.equal(await item.locator("[data-work-status=failed]").count(), index === 0 ? 1 : 0);
    }
  }
  await group.click();
  await legacy(0).waitFor();
  await shot(page, "legacy");
  await page.setViewportSize({ width: 320, height: 800 });
  await checkTextStatus(legacy(0), "failed", "Reported review failure");
  await shot(page, "legacy-narrow");
  await page.setViewportSize({ width: 960, height: 560 });
  if (process.env.WORK_SCREENSHOTS) console.log("legacy", await legacy(0).ariaSnapshot());
  await check("Cancelled");
  assert.equal(await panel(page).getByRole("button", { name: /Side discussion/ }).count(), 0);
  await page.getByRole("button", { name: "View all history" }).click();
  const chatRow = panel(page).getByRole("button", { name: "Side discussion, side chat ended", exact: true });
  await chatRow.waitFor();
  assert.equal(await chatRow.locator("svg").count(), 0);
  assert.equal(await chatRow.locator("[data-work-status=done]").count(), 0);
  await group.click();
  await check("Cancelled");
  assert.equal(await legacy(0).locator("..").getByRole("link").getAttribute("href"), "https://github.com/example/project/pull/123");
  assert.ok((await legacy(0).boundingBox())!.x > (await group.boundingBox())!.x);
  await legacy(0).click();
  await panel(page).getByRole("status").getByText("Worker ended", { exact: true }).waitFor();
  await back(page);
  await legacy(0).and(page.locator(":focus")).waitFor();
  await search(page).fill("Validate totals");
  await panel(page).getByRole("region", { name: "Workers" }).waitFor();
  await check("Worker ended");
}

async function reportWindow(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir, { reportSize: 36025 });
  const page = await open(t, browser, f, 1440, "xl", "dark");
  const cursors: (string | null)[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/task-groups") && url.searchParams.has("messageId")) cursors.push(url.searchParams.get("cursor"));
  });
  await details(page, f.ids.group!).click();
  await row(page, "worker:" + f.ids.c).click();
  const reports = panel(page).getByRole("button", { name: "View reports" });
  await reports.click();
  await panel(page).getByRole("button", { name: "#" + f.ids.c + " Reported" }).click();
  const more = panel(page).getByRole("button", { name: "Show more" });
  const newer = panel(page).getByRole("button", { name: "Show newer" });
  const text = panel(page).locator(".whitespace-pre-wrap");
  for (let i = 1; i < 10; i++) {
    const response = page.waitForResponse("**/task-groups?*cursor=*");
    await more.click();
    await response;
  }
  await newer.waitFor();
  await page.waitForFunction("document.querySelector('.work-panel .whitespace-pre-wrap')?.textContent?.length === 28025");
  const expected = await text.textContent();
  const lastWindow = cursors.slice(-8);
  assert.equal(cursors.length, 10);
  const worker = panel(page).getByRole("button", { name: "Open Worker" });
  await worker.click();
  await reports.waitFor();
  cursors.length = 0;
  await back(page);
  await worker.and(page.locator(":focus")).waitFor();
  assert.deepEqual(cursors, lastWindow);
  assert.equal(await text.textContent(), expected);
  await newer.click();
  await more.waitFor();
  await worker.click();
  await reports.waitFor();
  await page.route("**/task-groups?*cursor=*", route => route.fulfill({ status: 400, json: {} }), { times: 1 });
  cursors.length = 0;
  await back(page);
  await more.waitFor();
  assert.equal(cursors.length, 2);
  assert.ok(cursors[0]);
  assert.equal(cursors[1], null);
  assert.equal((await text.textContent())?.length, 4000);
}
