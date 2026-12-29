import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Browser, Locator, Page } from "playwright";
import sharp from "sharp";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import { SETTLE_MS } from "../../src/web/limits.ts";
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

async function seed(t: TestContext, dir: string, options: { reportSize?: number; legacyReports?: boolean; laterTurns?: number } = {}) {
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
    const tail = "\n\n" + workerReport("做完了", "All rows checked");
    const report = options.reportSize ? "".padEnd(options.reportSize - workerReportHeader(c.id, c.title).length - 2 - tail.length, "Quoted field ") + tail : review("FAIL");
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
    for (let i = 0; i < (options.laterTurns ?? 0); i++) s.turn(pm, "Update " + i, ["Done"]);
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
  const work = page.getByRole("button", { name: "Show side panel", exact: true });
  await work.or(done(page)).first().waitFor();
  if (await work.isVisible()) await work.click();
  await done(page).waitFor();
  return page;
}

const panel = (page: Page) => page.locator('[data-place="side"]:visible');
const body = (page: Page) => panel(page).locator(":scope > .t-panel-body");
const button = (page: Page, name: string | RegExp) => panel(page).getByRole("button", { name, exact: typeof name === "string" });
const done = (page: Page) => button(page, "Done");
const reports = (page: Page) => button(page, "View reports");
const field = (page: Page, name: string) => panel(page).getByRole("group", { name, exact: true }).getByRole("button");
const row = (page: Page, key: string) => {
  const [kind, id] = key.split(":");
  if (kind === "group") return panel(page).locator('[data-work-row="' + key + '"] button');
  return panel(page).locator('[data-work-row^="conversation:"], [data-work-row^="worker:"]').getByRole("button", { name: new RegExp("#" + id + "\\b") });
};
const details = (page: Page, id: number) => row(page, "group:" + id);
const groupTab = (page: Page, id: number) => page.getByRole("tab", { name: new RegExp(" G" + id + "$") });
const workTab = (page: Page) => page.getByRole("tab", { name: "Work", exact: true });
const back = (page: Page) => button(page, "Back").click();
const search = (page: Page) => page.getByLabel("Search work history");
const offset = (page: Page, key: string) => row(page, key).evaluate(el => el.getBoundingClientRect().top - el.closest(".t-panel-body")!.getBoundingClientRect().top);
const mark = (item: Locator, state: string) => item.locator('[data-mark="' + state + '"]').waitFor();
const focused = (item: Locator) => item.and(item.page().locator(":focus")).waitFor();
async function inChat(page: Page, messageId: number) {
  const message = page.locator('[data-place="chat"] [data-message-id="' + messageId + '"]');
  await message.waitFor();
  await page.waitForFunction(el => {
    const rect = el.getBoundingClientRect();
    const log = el.closest('[role="log"]')!.getBoundingClientRect();
    return rect.top >= log.top - 1 && rect.bottom <= log.bottom + 1;
  }, await message.elementHandle());
}

async function pressStrip(item: Locator) {
  await item.waitFor();
  await item.page().waitForTimeout(SETTLE_MS);
  await item.click();
}

async function shot(page: Page, name: string) {
  const folder = process.env.WORK_SCREENSHOTS;
  if (!folder) return;
  await page.screenshot({ path: join(folder, name + ".png") });
  await panel(page).screenshot({ path: join(folder, name + "-panel.png") });
}

async function checkPath(page: Page, ids: Record<string, number>, path: string[]) {
  const group = "group:" + ids.group;
  const entryButton = row(page, group);
  const worker = "worker:" + ids.c;
  let entry = 0;
  let member = 0;
  let returns = 0;
  for (const action of path) {
    switch (action) {
      case "history":
        await done(page).click();
        await search(page).and(page.locator(":focus")).waitFor();
        await search(page).fill("Invoice export");
        await row(page, "group:" + ids.second).waitFor();
        break;
      case "choose": case "group":
        entry = await offset(page, group);
        await entryButton.click();
        await row(page, worker).waitFor();
        assert.match(await row(page, worker).innerText(), /Review failed/);
        assert.equal(await row(page, "worker:" + ids.a).count(), 1);
        break;
      case "worker":
        member = await offset(page, worker);
        await row(page, worker).click();
        await panel(page).getByText(/^Reported /).first().waitFor();
        await panel(page).getByRole("button", { name: "View reports" }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/w/" + ids.worker);
        await mark(panel(page).locator("header"), "error");
        break;
      case "activity":
        await button(page, "Group activity").click();
        break;
      case "original":
        await panel(page).getByRole("button", { name: /Review failed/ }).click();
        await panel(page).getByText(/aaaaaaa, not verified/).waitFor();
        assert.match(await panel(page).innerText(), /Quotes missing/);
        break;
      case "back": {
        if (returns + 1 === path.filter(a => a === "back").length) await workTab(page).click();
        else if (path.includes("worker")) await groupTab(page, ids.group!).click();
        else await back(page);
        returns++;
        if (returns === path.filter(a => a === "back").length) {
          await entryButton.and(page.locator(":focus")).waitFor();
          assert.ok(Math.abs(await offset(page, group) - entry) <= 1);
          if (path.includes("history")) assert.equal(await search(page).inputValue(), "Invoice export");
        } else if (path.includes("worker")) {
          await focused(groupTab(page, ids.group!));
          assert.ok(Math.abs(await offset(page, worker) - member) <= 1);
        } else if (returns === 1) await panel(page).getByRole("heading", { name: /Activity/ }).waitFor();
        else {
          await row(page, worker).waitFor();
          await panel(page).getByRole("button", { name: "Group activity" }).and(page.locator(":focus")).waitFor();
        }
      }
    }
  }
}

async function checkTabJoin(page: Page) {
  const head = page.locator(".t-tabs-head");
  const bounds = await head.boundingBox();
  const active = await head.getByRole("tab", { selected: true }).boundingBox();
  const work = await workTab(page).boundingBox();
  assert.ok(bounds && active && work);
  const { data, info } = await sharp(await head.screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => {
    const start = (y * info.width + Math.round((x - bounds.x) * 2)) * info.channels;
    return data.subarray(start, start + info.channels).toString("hex");
  };
  const bottom = info.height - 1;
  const sheet = pixel(active.x + 10, bottom);
  for (const x of [active.x - 2, active.x + active.width + 2]) {
    assert.equal(pixel(x, bottom - 1), sheet, "Both lower curves extend beyond the selected tab");
    assert.notEqual(pixel(x, bottom - 16), sheet);
  }
  const edge = work.x + work.width - 0.5;
  const bar = pixel(edge, 2);
  assert.equal(pixel(edge - 12, bottom), bar, "No rule below the tabs");
  assert.equal(pixel(edge, Math.floor(info.height / 2)) === bar, Math.abs(active.x - work.x - work.width) < 1,
    "Work has a short separator only next to another inactive tab");
  assert.ok(bounds.height <= 35);
}

export function registerGroupTests(browser: () => Browser, root: string) {
  void it("desktop group navigation stays local through updates and Worker visits", t => disclosure(t, browser(), join(root, "disclosure")));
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
  void it("desktop Work shows distinct waits, group priorities and individual outcomes", async t => listStates(t, browser(), join(root, "states")));
  void it("desktop group coexists with graphs and user decisions", async t => coexist(t, browser(), join(root, "coexist")));
  void it("desktop group retained evidence and empty roster", async t => retained(t, browser(), join(root, "retained")));
  void it("desktop group devices and disconnect", { timeout: 30000 }, async t => devices(t, browser(), join(root, "devices")));
  void it("desktop group long history", { timeout: 60000 }, async t => longHistory(t, browser(), join(root, "long")));
  for (const input of ["keyboard", "mouse"] as const) {
    void it("desktop group paging recovery " + input, t => recover(t, browser(), join(root, "recover-" + input), input));
  }
  void it("desktop group overflow injection", async t => inject(t, browser(), join(root, "inject")));
  for (const count of [19, 20, 21]) {
    void it(`desktop keeps the focused group past ${count} newer groups`, { timeout: 30000 },
      t => focusedEnd(t, browser(), join(root, "focus-" + count), count));
  }
  void it("desktop keeps the focused Worker when a nearby group empties", { timeout: 30000 },
    t => focusedEnd(t, browser(), join(root, "focus-worker"), 19, "worker"));
  void it("desktop keeps the focused page boundary during an unrelated rename", { timeout: 60000 },
    t => fullWindow(t, browser(), join(root, "focus-full")));
  for (const input of ["pointer", "keyboard"] as const) {
    void it("desktop returns to the original group after notice retry by " + input, { timeout: 30000 },
      t => retryGroup(t, browser(), join(root, "retry-group-" + input), input));
  }
  void it("desktop keeps the visible group without keyboard focus", { timeout: 30000 },
    t => focusedEnd(t, browser(), join(root, "visible-end"), 21, "visible"));
  void it("desktop group keeps focus during a stalled final end", { timeout: 30000 }, t => finalEnd(t, browser(), join(root, "end")));
  void it("desktop group changes", { timeout: 30000 }, async t => changes(t, browser(), join(root, "changes")));
  void it("desktop group stale and denied", { timeout: 30000 }, async t => races(t, browser(), join(root, "races")));
  if (process.env.WORK_SCREENSHOTS) void it("group visual matrix", async t => matrix(t, browser(), join(root, "matrix")));
  void it("reveals the recently used group after closing the last tab in an overflowing panel", async t => {
    const f = await seed(t, join(root, "overflow-tabs"));
    for (let i = 0; i < 4; i++) {
      f.server.ledger.hubCall(f.ids.session!, "worker.start", {
        task: "Check", title: "Review " + i, newGroup: "Batch " + i, requestId: "batch" + i, noWorktree: true,
      });
    }
    const page = await open(t, browser(), f);
    const first = groupTab(page, f.ids.group!);
    await details(page, f.ids.group!).click();
    for (let i = 0; i < 4; i++) {
      await workTab(page).click();
      await button(page, new RegExp("Batch " + i)).click();
    }
    const pick = async (name: RegExp) => {
      await page.getByRole("button", { name: "All tabs" }).click();
      await page.getByRole("menuitemradio", { name }).click();
    };
    await pick(new RegExp(" G" + f.ids.group + "$"));
    await checkTabJoin(page);
    await page.emulateMedia({ colorScheme: "dark" });
    await pick(/Batch 3/);
    await checkTabJoin(page);
    const inView = () => first.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.contains(el.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    assert.equal(await inView(), false);
    await page.getByRole("button", { name: /^Close Batch 3/ }).click();
    await focused(first);
    await row(page, "worker:" + f.ids.c).waitFor();
    assert.equal(await inView(), true);
  });
  void it("reopens a closed group from history and keeps reports out of Work", async t => {
    const f = await seed(t, join(root, "group-tabs"));
    const page = await open(t, browser(), f);
    const { group, c } = f.ids;
    const tab = groupTab(page, group!);
    const selected = tab.and(page.locator("[aria-selected=true]"));
    await details(page, group!).click();
    await selected.waitFor();
    await row(page, "worker:" + c).click();
    await pressStrip(reports(page));
    await selected.waitFor();
    await back(page);
    await reports(page).waitFor();
    await page.goBack();
    await selected.waitFor();
    await page.getByRole("button", { name: "Close Invoice export G" + group }).click();
    await reports(page).waitFor();
    assert.equal(await tab.count(), 0);
    await page.goBack();
    await selected.waitFor();
    await panel(page).getByRole("heading", { name: "Reports" }).waitFor();
    await back(page);
    await button(page, "Invoice export G" + group).click();
    await row(page, "worker:" + c).waitFor();
    assert.equal(await tab.count(), 1);
  });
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
    s.ledger.hubCall(pm.sessionId, "graph.create", { specJson: JSON.stringify({
      title: "Backend leak", steps: [{ key: "review", title: "Review the backend leak fix" }],
    }) });
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await open(t, browser, { ids, server }, 1440, "md", theme);
  const live = row(page, "worker:" + ids.live);
  const prior = row(page, "worker:" + ids.prior);
  await mark(live, "waiting");
  assert.match(await live.ariaSnapshot(), /Flagged for PM/);
  await prior.waitFor();
  assert.equal(await prior.locator("[data-mark=done]").count(), 0);
  await live.press("Enter");
  await page.waitForURL(url => url.hash === "#/w/" + ids.conversation);
  await mark(panel(page).locator("header"), "waiting");
  await workTab(page).click();
  await focused(live);
  const group = server.ledger.hubCall(ids.session!, "group.set", {
    newGroup: "Browser trials", requestId: "group", add: [ids.live!, ids.prior!],
  }).data.group;
  await details(page, group.id).click();
  await mark(live, "waiting");
  assert.match(await live.innerText(), /Flagged for PM/);
  await scan(page, "flags-members-" + theme);
  await prior.click();
  await panel(page).getByText("Needs a test profile").waitFor();
  await panel(page).getByText("Question: Which profile?").waitFor();
  await groupTab(page, group.id).click();
  await workTab(page).click();
  await done(page).click();
  await search(page).fill("trial");
  await mark(live, "waiting");
  await prior.waitFor();
  assert.equal(await prior.locator("[data-mark=done]").count(), 0);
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
  const status = (id: number, value: string) => mark(worker(id), value);
  await status(single, "needsYou");
  assert.match(await worker(single).ariaSnapshot(), /Needs you/);
  await status(ids.single!, "error");
  const approval = start("Check preview", group);
  const members = () => Promise.all([status(approval, "needsYou"), status(ids.failed!, "error"), status(running.id, "working")]);
  await members();
  await scan(page, "live-label");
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
  await row(old, "worker:" + running.id).getByText("Active").waitFor();
  await mark(row(old, "worker:" + approval), "needsYou");
  await mark(row(old, "worker:" + ids.failed), "error");
  await scan(old, "live-legacy");
  await row(old, "worker:" + ids.failed).click();
  await mark(panel(old).locator("header"), "error");
  await old.close();
  await worker(approval).click();
  await mark(panel(page).locator("header"), "needsYou");
  await workTab(page).click();
  await done(page).click();
  await search(page).fill("Check");
  await members();
  await status(single, "needsYou");
  await status(ids.single!, "error");
  await scan(page, "live-search");
  const retry = ledger.hubCall(ids.session!, "worker.send", { workerId: ids.single!, text: "Check again" }).data.messageId;
  for (const type of ["message.delivered", "message.processing"] as const) {
    ledger.applyDriverEvent(ids.retrySession!, { type, messageIds: [retry], at: Date.now() });
  }
  const retried = ledger.taskGroupPage(ids["pm.primary"]!, { window: "workers", search: "Check" });
  assert.equal(retried.kind, "workers");
  assert.equal(retried.items.find(item => item.workerId === ids.single)?.activity, "working");
  await status(ids.single!, "working");
  await status(ids.failed!, "error");
  await scan(page, "live-retry");
  await back(page);
  const stable = ledger.hubCall(ids.session!, "group.set", { newGroup: "Stable", requestId: "stable", add: [ids.failed!, approval, running.id] }).data.group;
  const summary = details(page, stable.id);
  await mark(summary, "needsYou");
  assert.match(await summary.innerText(), /1 working/);
  await summary.click();
  await members();
  await scan(page, "live-regrouped");
  const card = ledger.snapshot().pendingSandboxApprovals!.find(a => a.workerId === approval)!;
  ledger.decideSandboxApproval!(card.id, { decision: "approve", clientId: "approved" });
  await status(approval, "working");
  await status(ids.failed!, "error");
  await workTab(page).click();
  await status(single, "needsYou");
  await scan(page, "live-resolved");
}

async function disclosure(t: TestContext, browser: Browser, dir: string) {
  const { ids, server } = await seed(t, dir);
  const page = await open(t, browser, { ids, server });
  const group = details(page, ids.group!);
  const other = details(page, ids.second!);
  const member = row(page, "worker:" + ids.b);
  const url = page.url();
  const reads: string[] = [];
  page.on("request", req => {
    const query = new URL(req.url()).searchParams;
    if (query.get("window") === "members") reads.push(query.get("section")!);
  });
  assert.equal(await member.count(), 0);
  await other.press("Space");
  await button(page, /Export receipts/).waitFor();
  assert.equal(await member.count(), 0);
  await workTab(page).click();
  await focused(other);
  reads.length = 0;
  await group.press("Enter");
  await member.waitFor();
  assert.deepEqual(reads.sort(), ["active", "history"]);
  assert.equal(page.url(), url);
  const added = server.ledger.hubCall(ids.session!, "worker.start", {
    title: "Late addition", task: "Inspect", noWorktree: true, groupId: ids.group!, requestId: "late",
  }).data.worker;
  await button(page, /Late addition/).waitFor();
  await member.press("Enter");
  await page.waitForURL(url => url.hash === "#/w/" + ids.bConversation);
  await groupTab(page, ids.group!).click();
  await focused(groupTab(page, ids.group!));
  server.ledger.hubCall(ids.session!, "group.set", { groupId: ids.group!, remove: [added.id] });
  await button(page, /Late addition/).waitFor({ state: "detached" });
  await workTab(page).click();
  await focused(group);
  await button(page, /Late addition/).waitFor();
}

async function readingPosition(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  const workers = Array.from({ length: 44 }, (_, i) => ledger.hubCall(ids.session!, "worker.start", {
    groupId: ids.group!, requestId: "read" + i, title: "Invoice " + i, task: "Verify", noWorktree: true,
  }).data.worker);
  const page = await open(t, browser, f, 960, "xl", "dark");
  const group = row(page, "group:" + ids.group);
  await group.click();
  const scroll = body(page);
  const key = "worker:" + workers[14]!.id;
  await row(page, key).evaluate(el => el.scrollIntoView({ block: "center" }));
  const y = await offset(page, key);
  assert.ok(y > 0 && y < await scroll.evaluate(el => el.clientHeight));
  for (const { id } of workers.slice(0, 2)) {
    ledger.hubCall(ids.session!, "worker.end", { workerId: id });
    await panel(page).getByRole("region", { name: "History" }).getByRole("button", { name: new RegExp("#" + id + " ") }).waitFor();
    assert.ok(Math.abs(await offset(page, key) - y) <= 1);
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
    s.ledger.hubCall(pm.sessionId, "graph.create", { specJson: JSON.stringify({ title: "Phone statuses", steps }) });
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
    const group = details(page, ids.group!);
    const ask = button(page, /保留多少天/);
    const wait = button(page, /Translate column names/);
    await mark(ask, "needsYou");
    await mark(wait, "waiting");
    assert.match(await wait.innerText(), /Waiting for PM/);
    const ink = (item: Locator) => item.locator("[data-mark]").evaluate(el => el.ownerDocument.defaultView.getComputedStyle(el).color);
    assert.notEqual(await ink(ask), await ink(wait));
    await mark(row(page, "worker:" + single), "working");
    await mark(group, "working");
    assert.match(await group.innerText(), /1 working/);
    await mark(details(page, ids.second!), "waiting");
    assert.match(await row(page, "worker:" + cancelled.id).innerText(), /Cancelled/);
    await scan(page, name);
    if (touch) await group.tap();
    else await group.click();
    await mark(row(page, "worker:" + running), "working");
    await mark(row(page, "worker:" + ids.c), "error");
    await mark(row(page, "worker:" + ids.a), "done");
    await scan(page, name + "-members");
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
  const legacy = row(page, "worker:" + ids.legacy);
  await legacy.waitFor();
  ledger.hubCall(session, "group.set", { groupId, add: [ids.legacy!] });
  await legacy.waitFor({ state: "detached" });
  ledger.hubCall(session, "group.set", { groupId, remove: [ids.legacy!] });
  await legacy.waitFor();
  const a = row(page, "worker:" + ids.a);
  const group = details(page, groupId);
  const reviewer = row(page, "worker:" + ids.c);
  await group.click();
  await page.route("**/task-groups?*window=workers*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await a.click();
  await panel(page).getByText("Couldn’t load Worker records").waitFor();
  await pressStrip(button(page, "Try again"));
  await pressStrip(reports(page));
  const prior = panel(page).getByRole("region", { name: /Before joining.*Ungrouped/ }).getByRole("button");
  await prior.click();
  await panel(page).getByText(/Old invoice record/).waitFor();
  await shot(page, "before-joining");
  await back(page);
  await focused(prior);
  await back(page);
  await reports(page).waitFor();
  await groupTab(page, groupId).click();
  await focused(groupTab(page, groupId));
  await workTab(page).click();
  await done(page).click();
  await search(page).fill("Invoice export");
  await group.click();
  await reviewer.waitFor();
  ledger.hubCall(session, "group.set", { groupId, name: "CSV fields" });
  await page.getByRole("tab", { name: /CSV fields/ }).waitFor();
  await reviewer.click();
  await reports(page).waitFor();
  const records = ledger.taskGroupPage(pmId, { groupId, workerId: ids.c });
  assert.equal(records.kind, "reports");
  const messageId = records.items[0]!.messageId;
  const changed = page.waitForResponse("**/task-groups?*window=workers*");
  ledger.hubCall(session, "group.set", { groupId: ids.second!, fromGroupId: groupId, add: [ids.c!] });
  await changed;
  await pressStrip(reports(page));
  await groupTab(page, ids.second!).and(page.locator("[aria-selected=true]")).waitFor();
  await panel(page).getByRole("heading", { name: "Reports" }).waitFor();
  await back(page);
  await groupTab(page, groupId).click();
  await a.waitFor();
  await reviewer.waitFor({ state: "detached" });
  await workTab(page).click();
  await focused(group);
  assert.match(await group.innerText(), /Was Invoice export/);
  await group.click();
  await a.waitFor();
  await button(page, "Group activity").click();
  await panel(page).getByText("Moved to G" + ids.second, { exact: false }).waitFor();
  await button(page, /Review failed/).click();
  await panel(page).getByText("M" + messageId).waitFor();
  await field(page, "Original message").click();
  await inChat(page, messageId);
  await shot(page, "original");
  await page.getByRole("button", { name: "Hide side panel" }).click();
  await page.getByRole("button", { name: "Show side panel" }).click();
  await back(page);
  await back(page);
  await workTab(page).click();
  await back(page);
  await group.waitFor();
  assert.equal(await search(page).count(), 0);
  await group.click();
  const b = row(page, "worker:" + ids.b);
  const state = ledger.snapshot();
  const workerSession = state.sessions.find(s => s.conversationId === ids.bConversation)!;
  const messageIds = [state.conversations.find(c => c.conversation.id === ids.bConversation)!.messages.find(m => m.sender === "pm")!.id];
  for (const type of ["message.delivered", "message.processing"] as const) {
    ledger.applyDriverEvent(workerSession.sessionId, { type, messageIds, at: Date.now() });
  }
  await page.waitForTimeout(SETTLE_MS);
  await b.click();
  const draft = panel(page).getByRole("textbox", { name: "Message" });
  await draft.fill("Keep my unsent text");
  ledger.hubCall(session, "worker.end", { workerId: ids.b! });
  await panel(page).getByText(/^Ended /).first().waitFor();
  assert.equal(await draft.count(), 0);
  assert.match(await panel(page).innerText(), /Keep my unsent text/);
  await shot(page, "draft");
  await groupTab(page, groupId).click();
  await focused(groupTab(page, groupId));
  assert.equal(await panel(page).getByRole("region", { name: "Active" }).getByRole("listitem").count(), 0);
  await workTab(page).click();
  await done(page).waitFor();
  await group.getByText("0 active").waitFor();
  ledger.hubCall(session, "group.set", { groupId, status: "closed", requestId: "finish" });
  await group.waitFor({ state: "detached" });
  for (const workerId of [ids.legacy! - 1, ids.legacy! - 2]) ledger.hubCall(session, "worker.end", { workerId });
  await done(page).click();
  const old = row(page, "worker:" + (ids.legacy! - 1));
  await old.getByText("Cancelled").waitFor();
  await old.click();
  await panel(page).getByText(/^Ended /).first().waitFor();
  await workTab(page).click();
  await focused(old);
  await search(page).fill("Legacy checks");
  const matches = panel(page).getByRole("region", { name: "Workers" });
  await matches.getByRole("button").nth(1).waitFor();
  assert.equal(await matches.getByRole("button").count(), 2);
  assert.match(await matches.innerText(), /Validate totals 0/);
  assert.match(await matches.innerText(), /Validate totals 1/);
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
  await done(page).click();
  const release = gate();
  const held = gate();
  const released = gate();
  await page.route(path, async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("search") !== "Invoice" || url.searchParams.get("window") !== "groups") return route.continue();
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    released.resolve();
  });
  await search(page).fill("Invoice");
  await search(page).press("Enter");
  await held.promise;
  await shot(page, "loading");
  await search(page).fill("#" + f.ids.c);
  await search(page).press("Enter");
  await row(page, "worker:" + f.ids.c).waitFor();
  release.resolve();
  await released.promise;
  assert.equal(await group.count(), 0);
  await search(page).fill("G" + f.ids.group);
  await group.waitFor();
  await page.route(path, route => route.fulfill({ status: 403, json: {} }));
  await group.click();
  await page.getByText("Work isn’t available").waitFor();
  await shot(page, "revoked");
  assert.equal(await panel(page).getByText("Review CSV escaping").count(), 0);
  assert.equal(await done(page).count(), 0);
  await page.unroute(path);
  const calls: string[] = [];
  const feeds: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/task-groups")) calls.push(req.url());
    if (/\/completed(\?|$)/.test(req.url())) feeds.push(req.url());
  });
  const reload = async () => {
    calls.length = feeds.length = 0;
    await page.reload();
  };
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const state = await response.json();
    delete state.workCapabilities;
    await route.fulfill({ json: state });
  });
  await reload();
  await readOldHistory(page, f.ids, "legacy-service");
  assert.ok(feeds.length > 0);
  assert.equal(calls.length, 0);
  await page.unroute("**/api/state");
  for (const status of [501, 400]) {
    await page.route(path, route => route.fulfill({ status, json: {} }));
    const [recent] = await Promise.all([page.waitForResponse("**/task-groups?*window=recent*"), reload()]);
    assert.equal(recent.status(), status);
    assert.ok(calls.some(url => url.includes("window=recent")));
    if (status === 501) {
      const asked = [...calls];
      await readOldHistory(page, f.ids, "unsupported-service");
      assert.ok(feeds.length > 0);
      assert.deepEqual(calls, asked);
    } else {
      await panel(page).getByText("Can’t load work").waitFor();
      assert.equal(feeds.length, 0);
    }
    await page.unroute(path);
    if (status === 400) {
      await button(page, "Try again").click();
      await done(page).click();
      await search(page).waitFor();
    }
  }
}

/** Reads what a computer without task windows keeps, and ends on Work, where the next reload has to start. */
async function readOldHistory(page: Page, ids: Record<string, number>, name: string) {
  await row(page, "worker:" + ids.b).getByText("Export invoices").waitFor();
  await row(page, "worker:" + ids.c).getByText("Review CSV escaping").waitFor();
  assert.equal(await row(page, "group:" + ids.group).count(), 0);
  assert.equal(await search(page).count(), 0);
  await done(page).click();
  await button(page, "Back").waitFor();
  const old = row(page, "worker:" + ids.c);
  await old.getByText("Review CSV escaping").waitFor();
  await row(page, "worker:" + ids.a).getByText("Investigate export").waitFor();
  assert.equal(await row(page, "worker:" + ids.b).count(), 0);
  assert.equal(await search(page).count(), 0);
  await shot(page, name);
  await old.click();
  await page.waitForURL("**/#/w/" + ids.worker);
  await workTab(page).click();
  await focused(old);
  await back(page);
  await focused(done(page));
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
  await active.getByRole("listitem").nth(23).waitFor();
  assert.equal(await active.getByRole("listitem").count(), 24);
  const review = button(page, /Review failed/);
  const events = panel(page).getByRole("listitem");
  const cursors: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.get("window") === "activity" && url.searchParams.has("cursor")) cursors.push(request.url());
  });
  await page.route("**/task-groups?*cursor=*", route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await button(page, "Group activity").click();
  await events.nth(19).waitFor();
  assert.equal(await review.count(), 0);
  await body(page).hover();
  if (input === "mouse") await page.mouse.wheel(0, await body(page).evaluate(el => el.scrollHeight));
  else await page.keyboard.press("End");
  const retry = button(page, /Try again/);
  await retry.waitFor();
  assert.equal(await events.count(), 20);
  await shot(page, "next-error-" + input);
  if (input === "mouse") await retry.click();
  else await retry.press("Enter");
  await review.click();
  assert.equal(cursors.length, 2);
  assert.equal(cursors[0], cursors[1]);
  const originalId = (await field(page, "Original message").innerText()).match(/M(\d+)/)![1];
  await field(page, "Original message").click();
  await inChat(page, Number(originalId));
  await page.goBack();
  await field(page, "Original message").waitFor();
}
async function scan(page: Page, name: string) {
  const result = await panel(page).evaluate(el => {
    const body = el.querySelector(".t-panel-body")!;
    const header = el.closest('[role="tabpanel"]')!.parentElement!.querySelector(".t-tabs-head")!;
    const button = header.querySelector('button[aria-label="Hide side panel"]')!;
    const rect = button.getBoundingClientRect();
    const root = parseFloat(el.ownerDocument.defaultView.getComputedStyle(el.ownerDocument.documentElement).fontSize);
    const visible = [button, ...Array.from(el.querySelectorAll("header button, li button") as ArrayLike<typeof el>)].filter(b => {
      const box = b.getBoundingClientRect();
      return b.closest("header") || box.top >= body.getBoundingClientRect().top && box.bottom <= body.getBoundingClientRect().bottom;
    });
    return {
      root, header: header.getBoundingClientRect().height,
      width: el.clientWidth, overflow: Math.max(el.scrollWidth - el.clientWidth, body.scrollWidth - body.clientWidth),
      size: rect.width, visible: visible.length,
      missingIds: Array.from(el.querySelectorAll(".t-row-name") as ArrayLike<typeof el>).filter(id =>
        / G\d+$/.test(id.textContent ?? "") && !id.getClientRects().length).length,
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
    await done(page).click();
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
    const scroll = panel(page).locator(".t-panel-body");
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const review = row(page, "worker:" + ids.c);
    await review.waitFor();
    await review.scrollIntoViewIfNeeded();
    const before = await offset(page, "worker:" + ids.c);
    await mark(review, "error");
    await scan(page, "deep-" + suffix);
    await review.click();
    await panel(page).getByRole("button", { name: "View reports" }).waitFor();
    await scan(page, "worker-" + suffix);
    await groupTab(page, ids.group!).click();
    await review.waitFor();
    const after = await offset(page, "worker:" + ids.c);
    assert.ok(Math.abs(before - after) <= 1, JSON.stringify({ suffix, before, after }));
    await button(page, "Group activity").click();
    await panel(page).getByText("Renamed to " + long).waitFor();
    await scan(page, "activity-" + suffix);
    await page.close();
  }
}
async function inject(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f);
  await row(page, "group:" + f.ids.group).waitFor();
  await scan(page, "clean");
  const style = await page.addStyleTag({ content: "[data-place=side] li { width: 200vw }" });
  await assert.rejects(scan(page, "broken"), assert.AssertionError);
  await style.evaluate(el => el.remove());
  const hide = await page.addStyleTag({ content: "[data-place=side] .t-row-name { display: none }" });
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
  ledger.hubCall(session, "ask", { text: "Which delimiter?" });
  const page = await open(t, browser, f);
  await mark(button(page, /Which delimiter/), "needsYou");
  assert.equal(await panel(page).getByRole("region", { name: "Needs you" }).getByRole("button").count(), 1);
  await details(page, ids.group!).click();
  await row(page, "worker:" + ids.c).waitFor();
  await workTab(page).click();
  await done(page).click();
  const prior = panel(page).locator('[data-work-row="graph:' + graphId + '"] button');
  await mark(prior, "done");
  await prior.click();
  await panel(page).getByText("Ship changes").waitFor();
  await back(page);
  await focused(prior);
  await search(page).fill("release");
  await panel(page).getByText("No matches").waitFor();
  await search(page).press("Escape");
  await prior.waitFor();
  assert.deepEqual(graph(), before);
}

async function longHistory(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir, { laterTurns: 20 });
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
  await done(page).click();
  for (let end = 20; end <= 420; end += 20) {
    await row(page, "worker:" + order[end - 1]).waitFor();
    await body(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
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
  await workTab(page).click();
  await focused(a);
  assert.ok(Math.abs(await offset(page, target) - before) <= 1);
  await shot(page, "row-423");
  await body(page).evaluate(el => { el.scrollTop = 0; });
  await row(page, "worker:" + order[399]).waitFor();
  await a.click();
  await pressStrip(reports(page));
  await panel(page).getByRole("region", { name: /Before joining/ }).getByRole("button").click();
  const source = page.locator('[data-place="chat"] [data-message-id="' + report.messageId + '"]');
  await page.locator('[data-place="chat"] [role="log"]').evaluate(el => { el.scrollTop = 0; });
  await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
  assert.equal(await source.evaluateAll(nodes => nodes.some(node => {
    const area = node.closest('[role="log"]')!.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return box.top >= area.top && box.bottom <= area.bottom;
  })), false);
  await field(page, "Original message").click();
  await inChat(page, report.messageId);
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
  await panel(page).getByText(/Older messages were cleared/).waitFor();
  await shot(page, "purged");
  await pressStrip(view);
  await panel(page).getByRole("button", { name: /#\d+ Reported/ }).click();
  await panel(page).getByText("M" + messageId, { exact: true }).waitFor();
  assert.match(await panel(page).innerText(), /Old invoice record/);
  ledger.hubCall(ids.session!, "group.set", { groupId, remove: [workerId, ids.b!, ids.c!] });
  await panel(page).getByText("This report is gone").waitFor();
  assert.equal(await panel(page).getByText(/Old invoice record/).count(), 0);
  await back(page);
  await panel(page).getByText("This Worker left the group").waitFor();
  await back(page);
  await panel(page).getByText(/Older messages were cleared/).waitFor();
  await groupTab(page, groupId).click();
  await panel(page).getByText("No members").waitFor();
  await page.getByRole("tab", { name: /Invoice export/ }).waitFor();
  await shot(page, "empty");
  await panel(page).getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByRole("listitem").filter({ hasText: new RegExp("#" + workerId + ".*Left") }).waitFor();
  await panel(page).getByRole("button", { name: /Review failed/ }).click();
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
  await panel(page).getByText(/Foreign group G/).waitFor();
  assert.equal(await group.count(), 0);
  assert.equal(await row(page, "worker:" + ids.b).count(), 0);
  await visit(prefix + "/c/" + ids["c.primary"]);
  await group.getByText(/Remote invoices/).waitFor();
  assert.equal(await row(page, "worker:" + ids.b).count(), 0);
  await group.click();
  await row(page, "worker:" + ids.c).waitFor();
  assert.ok(reads.filter(p => p === prefix + "/api/pms/" + ids["pm.primary"] + "/task-groups").length >= 2);
  await shot(page, "remote");
  assert.ok(disconnect);
  offline = true;
  await disconnect();
  await panel(page).getByRole("button", { name: "Group activity" }).click();
  await panel(page).getByText("Can’t load work from Laptop").waitFor();
  await shot(page, "offline-unread");
  await back(page);
  await row(page, "worker:" + ids.c).waitFor();
  assert.equal(await panel(page).getByRole("alert").count(), 0);
  await shot(page, "offline");
  offline = false;
  await page.getByRole("tab", { name: /Remote invoices/ }).waitFor({ timeout: 10000 });
  await visit(prefix + "/w/" + ids.worker);
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
  old = true;
  reads.length = 0;
  await page.reload();
  await panel(page).getByText(/Quotes missing/).first().waitFor();
  assert.deepEqual(reads, []);
  assert.equal(await panel(page).getByRole("button", { name: "View reports" }).count(), 0);
  await visit("/c/" + ids["c.primary"]);
  await page.getByRole("tab", { name: /Invoice export/ }).waitFor();
  assert.equal(await panel(page).getByText(/Remote invoices/).count(), 0);
}

async function coldWorker(t: TestContext, browser: Browser, dir: string) {
  const { ids, server } = await seed(t, dir);
  const page = await browser.newPage({ serviceWorkers: "block", deviceScaleFactor: 2 });
  t.after(() => page.close());
  page.setDefaultTimeout(4500);
  await page.request.get(server.loginUrl);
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
  const summary = panel(page).getByText(/Quotes missing/).first();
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
  await pressStrip(button(page, "Try again"));
  await panel(page).getByRole("button", { name: "View reports" }).waitFor();
}

const textOf = (page: Page) => panel(page).locator(".t-prose");
async function readMore(page: Page) {
  await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
  const loaded = page.waitForResponse("**/task-groups?*cursor=*");
  await body(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await loaded;
}

async function originalReturn(t: TestContext, browser: Browser, dir: string, touch = false) {
  const f = await seed(t, dir, { reportSize: 8025 });
  const page = await open(t, browser, f, 960, touch ? "xl" : "md", touch ? "dark" : "light", touch);
  const activate = (target: Locator) => touch ? target.tap() : target.press("Enter");
  await activate(details(page, f.ids.group!));
  await activate(button(page, "Group activity"));
  await activate(button(page, new RegExp("#" + f.ids.c + ".*Reported")));
  const worker = field(page, "Worker");
  const source = field(page, "Original message");
  const read = () => textOf(page).evaluate(el => ({ text: el.textContent, scroll: el.closest(".t-panel-body")!.scrollTop }));
  await textOf(page).waitFor();
  const first = await read();
  assert.match(first.text!, /^Quoted field/);
  assert.ok(first.text!.length < 4000);
  for (const length of [8000, 8025]) {
    await readMore(page);
    await page.waitForFunction("document.querySelector('[data-place=side] .t-prose')?.textContent?.length > 7700");
    if (length === 8025) await panel(page).getByText(/All rows checked/).waitFor();
    await worker.focus();
    await body(page).evaluate((el, top) => { el.scrollTop = top; }, touch ? 10 : 40);
    const before = await read();
    if (touch) {
      const box = (await worker.boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    } else await activate(worker);
    await reports(page).waitFor();
    await activate(groupTab(page, f.ids.group!));
    await focused(worker);
    await shot(page, (touch ? "touch-report-" : "report-") + length);
    assert.deepEqual(await read(), before);
  }
  await page.setViewportSize({ width: 600, height: 800 });
  const originalId = (await source.innerText()).match(/M(\d+)/)![1];
  await activate(source);
  await inChat(page, Number(originalId));
  await page.goBack();
  await focused(source);
  const full = await read();
  await worker.click();
  await pressStrip(reports(page));
  const same = button(page, new RegExp("#" + f.ids.c + ".*Reported"));
  await same.click();
  assert.equal((await read()).text, first.text);
  await back(page);
  await focused(same);
  await back(page);
  await reports(page).waitFor();
  await groupTab(page, f.ids.group!).click();
  await focused(worker);
  assert.equal((await read()).text, full.text);
  for (const status of [404, 403]) {
    await worker.click();
    await reports(page).waitFor();
    await page.route("**/task-groups?*messageId=*", route => route.fulfill({ status, json: {} }), { times: 1 });
    await groupTab(page, f.ids.group!).click();
    await panel(page).getByText(status === 404 ? "This report is gone" : "Work isn’t available").waitFor();
    assert.equal(await textOf(page).count(), 0);
    if (status === 404) {
      assert.equal(await button(page, "Try again").count(), 0);
      await back(page);
      await button(page, new RegExp("#" + f.ids.c + ".*Reported")).click();
    }
  }
}

async function legacyEvidence(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir, { legacyReports: true });
  const chat = f.server.ledger.startSideChat({ pmId: f.ids["pm.primary"]!, clientId: "discussion", title: "Side discussion", initialText: "Export" });
  f.server.ledger.endWorkerConversation(chat.conversationId);
  const page = await open(t, browser, f);
  const legacy = (index: number) => row(page, "worker:" + (f.ids.legacy! - 2 + index));
  const check = async () => {
    await mark(legacy(0), "error");
    assert.match(await legacy(0).ariaSnapshot(), /Review failed/);
    for (const i of [0, 1, 2]) {
      await legacy(i).waitFor();
      assert.equal(await legacy(i).locator("[data-mark=done]").count(), i === 1 ? 1 : 0);
      assert.equal(await legacy(i).locator("[data-mark=error]").count(), i === 0 ? 1 : 0);
    }
  };
  assert.equal(await button(page, /Side discussion/).count(), 0);
  await done(page).click();
  await check();
  assert.match(await legacy(2).innerText(), /Cancelled/);
  const side = button(page, /Side discussion/);
  await side.waitFor();
  assert.equal(await side.locator("[data-mark]").count(), 0);
  await shot(page, "legacy");
  await page.setViewportSize({ width: 320, height: 800 });
  await check();
  await shot(page, "legacy-narrow");
  await page.setViewportSize({ width: 960, height: 560 });
  await legacy(0).click();
  await panel(page).getByText(/Quotes missing/).first().waitFor();
  await workTab(page).click();
  await focused(legacy(0));
  await search(page).fill("Validate totals");
  await panel(page).getByRole("region", { name: "Workers" }).waitFor();
  await check();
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
  await pressStrip(reports);
  await button(page, /Reported/).click();
  await textOf(page).waitFor();
  for (let i = 1; i < 10; i++) await readMore(page);
  await body(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await panel(page).getByText(/All rows checked/).waitFor();
  const length = (await textOf(page).textContent())!.length;
  assert.ok(length > 27900 && length <= 28025, String(length));
  const expected = await textOf(page).textContent();
  const lastWindow = cursors.slice(-8);
  assert.equal(cursors.length, 10);
  const worker = field(page, "Worker");
  await worker.press("Enter");
  await reports.waitFor();
  cursors.length = 0;
  await groupTab(page, f.ids.group!).click();
  await focused(worker);
  assert.deepEqual(cursors.slice(0, 8), lastWindow);
  await page.waitForFunction("document.querySelector('[data-place=side] .t-prose')?.textContent?.startsWith('Quoted field')");
  assert.equal(cursors.length, 10);
  assert.ok((await textOf(page).textContent())!.startsWith("Quoted field"));
  await readMore(page);
  await readMore(page);
  await page.waitForFunction("document.querySelector('[data-place=side] .t-prose')?.textContent?.length === " + length);
  assert.equal(await textOf(page).textContent(), expected);
  await worker.evaluate(el => el.focus({ preventScroll: true }));
  await body(page).evaluate(el => { el.scrollTop = el.clientHeight; });
  await page.keyboard.press("Enter");
  await reports.waitFor();
  await page.route("**/task-groups?*cursor=*", route => route.fulfill({ status: 400, json: {} }), { times: 1 });
  cursors.length = 0;
  await groupTab(page, f.ids.group!).click();
  await textOf(page).waitFor();
  assert.deepEqual(cursors, [lastWindow[0], null]);
  assert.match((await textOf(page).textContent())!, /^Quoted field/);
}

async function finalEnd(t: TestContext, browser: Browser, dir: string) {
  const f = await seed(t, dir);
  const page = await open(t, browser, f, 1440);
  const group = details(page, f.ids.group!);
  const other = details(page, f.ids.second!);
  await other.waitFor();
  await group.focus();
  const original = await group.elementHandle();
  const held = gate();
  const release = gate();
  const match = "**/task-groups?*window=idle*";
  await page.route(match, async route => {
    held.resolve();
    await release.promise;
    await route.fulfill({ status: 503, json: {} });
  });
  const check = async () => {
    assert.ok(await original.evaluate(el => el.isConnected && el.matches(":focus")));
    assert.equal(await group.count(), 1);
    assert.equal(await other.count(), 1);
    assert.doesNotMatch(await group.innerText(), /working/i);
  };
  try {
    f.server.ledger.hubCall(f.ids.session!, "worker.end", { workerId: f.ids.b! });
    await held.promise;
    await group.getByText("0 active").waitFor();
    await check();
  } finally { release.resolve(); }
  await panel(page).getByText("Couldn’t refresh Work").waitFor();
  await check();
  await page.unroute(match);
  await page.keyboard.press("Enter");
  await row(page, "worker:" + f.ids.b).waitFor();
  await workTab(page).click();
  await focused(group);
}

async function idleCases(t: TestContext, browser: Browser, dir: string, count: number) {
  const f = await seed(t, dir);
  const { ids, server: { ledger } } = f;
  for (let i = 0; i < count; i++) {
    const worker = ledger.hubCall(ids.session!, "worker.start", {
      newGroup: "New group " + i, title: "Case " + i, task: "Check", noWorktree: true, requestId: "idle" + i,
    }).data.worker;
    ledger.hubCall(ids.session!, "worker.end", { workerId: worker.id });
  }
  const page = await open(t, browser, f, 1280);
  await page.setViewportSize({ width: 1280, height: 590 });
  await details(page, ids.second! + count).waitFor();
  return { page, ledger, ids };
}

async function retryGroup(t: TestContext, browser: Browser, dir: string, input: "pointer" | "keyboard") {
  const { page, ledger, ids } = await idleCases(t, browser, dir, 41);
  const target = details(page, ids.group!);
  const original = await target.elementHandle();
  const retry = button(page, "Try again");
  const idle = "**/task-groups?*window=idle*";
  await target.focus();
  await page.route(idle, route => route.fulfill({ status: 503, json: {} }));
  ledger.hubCall(ids.session!, "worker.end", { workerId: ids.b! });
  await retry.waitFor();
  await focused(target);
  assert.equal(await body(page).evaluate(el => el.scrollTop), 0);
  await page.unroute(idle);
  const refreshed = page.waitForResponse(idle);
  if (input === "pointer") await pressStrip(retry);
  else {
    await page.waitForTimeout(SETTLE_MS);
    for (let i = 0; i < 12 && !await retry.evaluate(el => el.matches(":focus")); i++) await page.keyboard.press("Shift+Tab");
    await focused(retry);
    await page.keyboard.press("Enter");
  }
  assert.ok((await refreshed).ok());
  await retry.waitFor({ state: "detached" });
  assert.ok(await original.evaluate(el => el.isConnected && el.matches(":focus")));
  await checkReturn(target);
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: new RegExp("G" + ids.group + "$") }).waitFor();
}

async function fullWindow(t: TestContext, browser: Browser, dir: string) {
  const { page, ledger, ids } = await idleCases(t, browser, dir, 160);
  const last = ids.second! + 160;
  for (let i = 2; i <= 8; i++) {
    if (!await details(page, last - 20 * i + 1).count()) await readMore(page);
    await details(page, last - 20 * i + 1).waitFor();
  }
  const id = last - 19;
  const target = details(page, id);
  await target.focus();
  const original = await target.elementHandle();
  const held = gate();
  const release = gate();
  await page.route("**/task-groups?*window=idle*", async route => {
    held.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    ledger.hubCall(ids.session!, "group.set", { groupId: ids.group!, name: "Renamed" });
    await held.promise;
    await details(page, ids.group!).getByText(/Renamed/).waitFor();
    assert.ok(await original.evaluate(el => el.isConnected && el.matches(":focus")));
    await checkReturn(target);
    await page.keyboard.press("Enter");
    await page.getByRole("tab", { name: new RegExp("G" + id + "$") }).waitFor();
  } finally { release.resolve(); }
}

async function focusedEnd(t: TestContext, browser: Browser, dir: string, count: number, mode: "group" | "worker" | "visible" = "group") {
  const { page, ledger, ids } = await idleCases(t, browser, dir, count);
  const group = mode === "worker" ? button(page, /Translate column names/) : details(page, ids.group!);
  const keyboard = mode !== "visible";
  if (keyboard) {
    await group.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
  }
  const original = await group.elementHandle();
  const check = async () => {
    assert.ok(await original.evaluate((el, focused) => {
      const body = el.closest(".t-panel-body")?.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return el.isConnected && (!focused || el.matches(":focus")) && body && rect.top >= body.top && rect.bottom <= body.bottom;
    }, keyboard));
    assert.equal(await group.count(), 1);
  };
  await check();
  const located = page.waitForResponse(r => {
    const params = new URL(r.url()).searchParams;
    return params.get("window") === "idle" && r.ok();
  });
  ledger.hubCall(ids.session!, "worker.end", { workerId: ids.b! });
  const result = await (await located).json();
  assert.equal(result.items.length, 20);
  assert.equal(result.total, count + 1);
  await page.waitForLoadState("networkidle");
  if (mode !== "worker") await group.getByText("0 active").waitFor();
  await check();
  if (!keyboard) return;
  await page.keyboard.press("Enter");
  if (mode === "worker") return panel(page).getByRole("heading", { name: /Translate column names/ }).waitFor();
  await row(page, "worker:" + ids.b).waitFor();
  await workTab(page).click();
  await focused(group);
  await checkReturn(group);
}

async function checkReturn(group: Locator) {
  assert.ok(await group.evaluate(el => {
    const panel = el.closest(".t-panel-body")!.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return rect.top >= panel.top && rect.bottom <= panel.bottom;
  }));
}
