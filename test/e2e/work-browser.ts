import { registerGraphTests } from "./work-graphs-browser.ts";
import { registerGroupTests } from "./work-groups-browser.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import { API_PATHS, askOf, MESSAGE_PAGE_SIZE, type StateSnapshot } from "../../src/shared/index.ts";
import type { AnyActionRow } from "../../src/shared/actions.ts";
import { UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";
import { SETTLE_MS } from "../../src/web/limits.ts";
import { checkNewPmLayout, checkNewPmModelFocus } from "./new-pm-browser.ts";
import { SEED_DEVICES, seedScenario, workerReport } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const visits = createMachine({
  initial: "start",
  states: {
    start: { on: { router: "worker", files: "fromFile", project: "worker", profile: "worker", direct: "loading", reload: "pending", root: "rootWorker" } },
    rootWorker: { on: { repeatRoot: "returnedRoot" } },
    returnedRoot: { on: { forward: "worker" } },
    fromFile: { on: { close: "done", repeat: "worker", nested: "inner", back: "returned", memo: "second", same: "second", existing: "chat", create: "chat" } },
    chat: { on: { chatBack: "report", browserBack: "replay", collapse: "done" } },
    replay: { on: { chatForward: "reopened", fileBack: "restored" } },
    reopened: { on: { doubleBack: "report" } },
    report: { on: { back: "restored" } },
    restored: { on: { forward: "middle" } },
    middle: { on: { chatForward: "done" } },
    second: { on: { browserBack: "originalWorker" } },
    originalWorker: { on: { back: "original" } },
    original: { on: { forward: "revisited" } },
    revisited: { on: { nextFile: "again" } },
    again: { on: { browserBack: "worker" } },
    returned: { on: { forward: "worker", lateSuccess: "released", lateError: "released", memo: "fresh", same: "fresh", changeSource: "routerWorker" } },
    fresh: { on: { noForward: "branch" } },
    branch: { on: { originalFile: "plan" } },
    plan: { on: { nextFile: "done" } },
    routerWorker: { on: { toRouter: "home" } },
    home: { on: { originalFile: "done" } },
    inner: { on: { returnWorker: "worker" } },
    released: { on: { forward: "worker" } },
    loading: { on: { success: "worker", failure: "done" } },
    worker: { on: { back: "done" } },
    pending: { on: { answer: "done" } },
    done: { type: "final" },
  },
});
const paths = getSimplePaths(visits, { toState: state => state.status === "done" })
  .map(path => path.steps.slice(1).map(step => step.event.type));
for (const outcome of ["lateSuccess", "lateError"]) {
  assert.ok(paths.some(path => path.join(" ") === `files back ${outcome} forward back`));
}

const dir = mkdtempSync(join(tmpdir(), "work-browser-"));
let daemon: Awaited<ReturnType<typeof startSideChatServer>>;
let ownerSession: number;
let otherSession: number;
let browser: Browser;
let conversation: number;
let ownerPm: number;
let worker: number;
let nested: number;
let blocker: number;
let blockedWorker: number;
let firstDecision: number;
const decisions: number[] = [];
function blockWorker(ledger: typeof daemon.ledger) {
  const actions: AnyActionRow[] = [];
  const unsubscribe = ledger.onActionEnqueued(action => actions.push(action));
  const { worker } = ledger.hubCall(ownerSession, "worker.start", { title: "Sign in", task: "Inspect", vendor: "codex", noWorktree: true }).data;
  unsubscribe();
  const send = actions.find(action => action.type === "session.send");
  assert.ok(send);
  ledger.onActionFailed(send, "spawn_failed: codex exited before thread ready (exit 1): Error: authentication required. Run codex login to log in");
  return worker.id;
}

before(async () => {
  const home = join(dir, "home");
  await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const other = s.pm("other", "Alpha", s.repo("other"));
    const pm = s.pm("owner", "Bravo", s.repo("owner"));
    ownerSession = pm.sessionId;
    ownerPm = pm.pmId;
    otherSession = other.sessionId;
    s.ledger.hubCall(pm.sessionId, "project.attach", { folder: s.repo("annex") });
    writeFileSync(join(dir, "projects", "annex", "docs", "plan.md"), "# Annex\n\n" + "Check this line.\n\n".repeat(150));
    writeFileSync(join(dir, "projects", "owner", "memo.md"), "# Main memo\n\nMemo body.");
    conversation = pm.conversationId;
    blockedWorker = blockWorker(s.ledger);
    const card = s.ledger.snapshot().conversations.find(row => row.conversation.id === conversation)?.messages.find(message => message.meta?.blockerRef);
    assert.ok(card);
    blocker = card.id;
    for (const [owner, count] of [[pm, 30], [other, 21]] as const) {
      for (let i = 0; i < count; i++) {
        const response = s.ledger.hubCall(owner.sessionId, "ask", { text: `${owner === pm ? "Decision" : "Foreign"} ${i}?`, options: ["Accept", "Reject"] });
        if (owner === pm) decisions.push(response.data.messageId);
        if (owner === pm && i === 0) firstDecision = response.data.item!.id;
      }
    }
    for (let i = 0; i < 109; i++) s.turn(pm, "Update " + i, ["Done"]);
    s.turn(pm, "Show the change", ["Done\n\n- Set `ready`\n\n```ts\nconst ready = true\n```"]);
    assert.ok(!s.ledger.snapshot().conversations.find(row => row.conversation.id === conversation)?.messages.some(message => message.id === blocker));
    assert.equal(s.ledger.snapshot().router.items.filter(item => item.pmId === pm.pmId).length, 29);
    nested = s.worker(pm, undefined, "Inspect logs for duplicate charges after a delayed payment callback and retry", "Inspect", workerReport("做完了", "Logged")).workerConversationId;
    worker = s.worker(pm, undefined, "Review plan", "Review", workerReport("做完了", "Checked")).workerConversationId;
    s.ledger.hubCall(pm.sessionId, "router.report", { summary: "Checked", links: [{ label: "Inspect report", target: "worker:" + worker }] });
  } });
  daemon = await startSideChatServer(home, undefined, undefined, () => SEED_DEVICES[0].name);
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await daemon?.stop();
  rmSync(dir, { recursive: true, force: true });
});

for (const scale of ["md", "xl"] as const) void it("matches both desktop conversation columns at " + scale, async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 } });
  t.after(() => page.close());
  await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "${scale}")`);
  await page.goto(daemon.loginUrl);
  await page.goto(daemon.origin + "/#/w/" + worker);
  await page.locator(".nc-panel .t-prose").getByText("Checked", { exact: true }).waitFor();
  const root = UI_SCALE_ROOT_PX[scale];
  for (const [selector, size, leading] of [
    [".t-own", 0.875, 1.3125],
    [".nc-main .t-prose p", 0.875, 1.3125],
    [".t-prose li", 0.875, 1.3125],
    [".nc-panel .t-prose p", 0.875, 1.3125],
    [".t-prose li code", 0.8125, 1.25],
    [".t-code-body code", 0.8125, 1.25],
  ] as const) {
    const sizes = await page.locator(selector).evaluateAll(nodes => nodes.map(el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      return [parseFloat(style.fontSize), parseFloat(style.lineHeight), style.fontWeight];
    }));
    assert.ok(sizes.length > 0, selector);
    for (const actual of sizes) assert.deepEqual(actual, [root * size, root * leading, "500"], selector);
  }
  await page.getByRole("button", { name: "Side chat" }).click();
  const frames = page.locator(".t-box");
  await frames.nth(1).waitFor();
  const action = ["9999px", 2.25 * root, 2.25 * root];
  assert.deepEqual(await frames.evaluateAll(nodes => nodes.map(el => {
    const style = (node: typeof el) => el.ownerDocument.defaultView.getComputedStyle(node);
    const text = style(el.querySelector("textarea")!);
    return [style(el).borderRadius, text.fontSize, text.lineHeight, text.fontWeight, ...['button[aria-label="Add files"]', ".t-send"].map(selector => {
      const button = el.querySelector(selector)!;
      const { width, height } = button.getBoundingClientRect();
      return [style(button).borderRadius, width, height];
    })];
  })), Array(2).fill(["26px", `${root * 0.875}px`, `${root * 1.3125}px`, "500", action, action]));
});

const newPmCases = [
  { input: "mouse", hasTouch: false, folderPicker: false },
  { input: "mouse with picker", hasTouch: false, folderPicker: true },
  { input: "touch with picker", hasTouch: true, folderPicker: true },
];
for (const { input, hasTouch, folderPicker } of newPmCases) void it("checks desktop New PM layout and keyboard focus for " + input, async t => {
  const page = await browser.newPage({ hasTouch, viewport: { width: 960, height: hasTouch ? 800 : 560 } });
  t.after(() => page.close());
  await checkNewPmLayout(page, daemon.loginUrl, hasTouch, folderPicker);
});

void it("shows the full name of a disabled offline device in the desktop New PM menu", async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 } });
  t.after(() => page.close());
  const name = "DevelopmentMachine".repeat(4) + "-West";
  const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
  await page.route("**/api/devices", route => route.fulfill({ json: { devices: [
    { id, name, self: false, platform: "linux", online: false, link: null, fingerprint: null },
  ] } }));
  await page.goto(daemon.loginUrl);
  await page.getByRole("button", { name: "New project manager" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "This computer" }).click();
  const option = page.getByRole("menuitemradio", { name });
  assert.ok(await option.isDisabled());
  const label = option.getByText(name);
  await label.hover();
  assert.equal(await label.getAttribute("title"), name);
});

void it("tracks keyboard and pointer focus through the desktop New PM model menu", async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 }, colorScheme: "light" });
  t.after(() => page.close());
  await checkNewPmModelFocus(page, daemon.loginUrl);
});

for (const scale of ["md", "sm"] as const) void it("keeps adjacent profile touch targets separate at " + scale, async t => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 900, height: 800 } });
  t.after(() => page.close());
  await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "${scale}")`);
  await page.goto(daemon.loginUrl);
  await page.goto(daemon.origin + "/#/c/" + conversation);
  await page.locator(`html[data-ui-scale="${scale}"]`).waitFor();
  const nav = page.getByRole("menu", { name: "Project" });
  for (const name of ["Folders", "Triggers"]) {
    const row = nav.getByRole("menuitem", { name: new RegExp("^" + name) });
    for (const bottom of [true, false]) {
      await page.locator('[data-place="chat"]').getByRole("button", { name: "Bravo", exact: true }).click();
      await row.tap({ trial: true });
      const box = await row.boundingBox();
      assert.ok(box);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + (bottom ? box.height - 3 : 3));
      await page.getByRole("tab", { name, selected: true }).waitFor();
      assert.equal(new URL(page.url()).hash.split("/").at(-1), name.toLowerCase());
      assert.ok(box.height >= 2 * UI_SCALE_ROOT_PX[scale]);
    }
  }
});

async function checkFocus(page: Page, foreignUpdate: Promise<void>) {
  const button = page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: /Decision 0\?/ });
  await button.focus();
  const node = await button.elementHandle();
  await node.evaluate(el => el.addEventListener("blur", () => el.setAttribute("data-blurred", "true")));
  const check = async () => {
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    assert.equal(await page.getByRole("region", { name: "Needs you" }).getByRole("button").count(), 31);
    assert.ok(await node.evaluate(el => el.matches(":focus:enabled") && !el.hasAttribute("data-blurred")));
  };
  const graph = (session: number, title: string) => daemon.ledger.hubCall(session, "graph.create", {
    specJson: JSON.stringify({ title, steps: [{ key: "inspect", title: "Inspect", brief: "Inspect" }] }),
  });
  let release!: () => void;
  let begin!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { begin = resolve; });
  let reads = 0;
  const waiting = daemon.origin + API_PATHS.waitingCards(ownerPm);
  await page.route(waiting, async route => {
    reads++;
    begin();
    await gate;
    await route.continue();
  });
  try {
    graph(otherSession, "Foreign refresh");
    await foreignUpdate;
    await check();
    assert.equal(reads, 0);
    const { worker } = daemon.ledger.hubCall(ownerSession, "worker.start", { title: "Local refresh", task: "Inspect", vendor: "codex", noWorktree: true }).data;
    daemon.ledger.hubCall(ownerSession, "worker.end", { workerId: worker.id });
    await started;
    await check();
    const done = page.waitForResponse(waiting);
    release();
    await (await done).finished();
    await check();
  } finally {
    release();
    await page.unroute(waiting);
  }
}

async function answer(page: Page, foreignUpdate: Promise<void>) {
  const keys = async (ids: number[]) => {
    await rows.nth(ids.length - 1).waitFor();
    const actual = await rows.allInnerTexts();
    const expected = ids.map(id => daemon.ledger.getMessage(id)!.text);
    assert.deepEqual(actual.sort(), expected.sort());
  };
  const region = page.getByRole("region", { name: "Needs you" });
  const rows = region.getByRole("button");
  await rows.first().waitFor();
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "pending.png") });
  await keys([blocker, ...decisions]);
  await checkFocus(page, foreignUpdate);
  const row = rows.filter({ hasText: daemon.ledger.getMessage(blocker)!.text });
  const second = blockWorker(daemon.ledger);
  const history = daemon.ledger.getMessage(blocker);
  daemon.ledger.hubCall(ownerSession, "worker.end", { workerId: blockedWorker });
  await page.reload();
  await keys([blocker, ...decisions]);
  daemon.ledger.hubCall(ownerSession, "worker.end", { workerId: second });
  await row.waitFor({ state: "detached" });
  await keys(decisions);
  await page.reload();
  await keys(decisions);
  assert.deepEqual(daemon.ledger.getMessage(blocker), history);
  blockWorker(daemon.ledger);
  await keys([blocker, ...decisions]);
  await row.click();
  const login = page.getByRole("group", { name: "Permission" }).filter({ hasText: "Tell me when you’re done" });
  await login.waitFor();
  await page.waitForTimeout(SETTLE_MS);
  await keys([blocker, ...decisions]);
  const recheck = page.waitForResponse(response => response.url().endsWith("/recheck"));
  await login.getByRole("button", { name: "Done" }).click();
  assert.ok((await (await recheck).json()).resolved);
  await row.waitFor({ state: "detached" });
  await keys(decisions);
  await page.reload();
  await keys(decisions);
  const historyRequests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/messages?before=")) historyRequests.push(request.url());
  });
  await region.getByRole("button", { name: /Decision 0\?/ }).click();
  const main = page.getByRole("main");
  const card = main.getByRole("group", { name: "Question" }).filter({ hasText: "Decision 0?" });
  const accept = card.getByRole("button", { name: "A Accept" });
  await accept.waitFor();
  await page.waitForTimeout(SETTLE_MS);
  await page.waitForFunction(option => {
    const box = option.getBoundingClientRect();
    return option.contains(option.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }, await accept.elementHandle());
  assert.equal(historyRequests.length, 1, historyRequests.join(", "));
  const answered = page.waitForResponse(daemon.origin + API_PATHS.routerItemResolve(firstDecision));
  await accept.click();
  assert.ok((await answered).ok());
  assert.equal(askOf(daemon.ledger.getMessage(decisions[0]!)!)?.chosenOption, "Accept");
  await region.getByRole("button", { name: /Decision 0\?/ }).waitFor({ state: "detached" });
  await rows.nth(28).waitFor();
  assert.equal(await rows.count(), 29);
  await keys(decisions.slice(1));
  assert.equal(await rows.filter({ hasText: "Foreign" }).count(), 0);
}

async function probeOwner(page: Page) {
  const input = page.locator('[data-place="chat"]').getByRole("textbox", { name: "Message", exact: true });
  const dismiss = page.getByRole("group", { name: "Question" }).getByRole("button", { name: "Not now" });
  if (await dismiss.isVisible()) await dismiss.click();
  await input.fill("Local routing probe");
  await page.waitForTimeout(SETTLE_MS);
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

async function checkDocument(page: Page, memo: boolean, top: number) {
  const title = memo ? "memo.md" : "plan.md";
  const reader = page.getByRole("region", { name: title, exact: true });
  await reader.getByRole("heading", { name: title, exact: true }).waitFor();
  await reader.getByRole("heading", { name: memo ? "Main memo" : "Annex", exact: true }).waitFor();
  const scroll = reader.locator(".t-panel-body[data-mode=scroll]");
  assert.ok((await scroll.innerText()).includes(memo ? "Memo body." : "Check this line."));
  assert.equal(await scroll.evaluate(node => node.scrollTop), top);
  assert.equal(await page.locator("textarea:focus").count(), 0);
}

async function assertLookupFailure(page: Page) {
  await page.getByText("Can’t load this Worker", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
  assert.equal(await page.getByText("Worker not found", { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-place="chat"]').getByRole("textbox", { name: "Message", exact: true }).count(), 0);
}

async function run(page: Page, path: string[]) {
  if (path.includes("existing")) {
    daemon.ledger.startSideChat({ pmId: ownerPm, clientId: crypto.randomUUID(), title: "Existing discussion", initialText: "Review details" });
  }
  await using cleanup = new AsyncDisposableStack();
  const foreignUpdate = new Promise<void>(resolve => page.on("websocket", socket => socket.on("framereceived", frame => {
    if (frame.payload.toString().includes("Foreign refresh")) resolve();
  })));
  const cold = path.includes("direct");
  const late = path.includes("lateSuccess") || path.includes("lateError");
  const lookup = cold || late ? await holdLookup(page) : null;
  await page.route("**/messages", route => route.request().method() === "POST"
    ? route.fulfill({ json: { messageId: 90000 } }) : route.continue());
  await page.goto(daemon.loginUrl);
  const project = daemon.origin + "/#/c/" + conversation;
  await page.goto(cold ? daemon.origin + "/#/w/" + worker : path[0] === "router" ? daemon.origin + "/#/router" : project);
  const main = page.locator('[data-place="chat"]');
  const report = main.getByRole("button", { name: /Review plan/ }).last();
  const plan = page.getByRole("heading", { name: "Annex", exact: true });
  const panel = page.getByRole("region", { name: "Review plan" });
  const scroll = page.locator(".t-panel-body[data-mode=scroll]");
  const chat = page.locator('[data-place="side"]').getByRole("button", { name: "Not now", exact: true });
  const browse = page.getByRole("button", { name: "Files", exact: true });
  const folder = (name: string) => page.getByRole("region", { name: "Files", exact: true }).getByRole("button", { name, expanded: true, exact: true });
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/(messages|end|side-chats|return-to-pm|router\/commands)$/.test(req.url())) writes.push(new URL(req.url()).pathname);
  });
  let chatUrl = "";
  let source = cold ? project : page.url();
  for (const [index, action] of path.entries()) {
    switch (action) {
      case "root":
        await browse.click();
        await folder("owner").waitFor();
        source = page.url();
        await report.click();
        await panel.waitFor();
        break;
      case "repeatRoot":
        await page.goBack();
        await folder("owner").waitFor();
        assert.equal(page.url(), source);
        assert.equal(await browse.getAttribute("aria-pressed"), "true");
        await browse.click();
        await page.waitForURL(project);
        await page.goBack();
        await folder("owner").waitFor();
        assert.equal(page.url(), source);
        await report.click();
        await panel.waitFor();
        await page.goBack();
        await folder("owner").waitFor();
        break;
      case "existing":
      case "create":
        await panel.waitFor();
        await main.getByRole("button", { name: "Side chat" }).click();
        if (action === "create") {
          const draft = page.getByRole("region", { name: "Side chat", exact: true });
          await draft.getByRole("textbox").fill("New discussion");
          await draft.getByRole("button", { name: "Send", exact: true }).click();
        }
        await chat.waitFor();
        chatUrl = page.url();
        await page.locator('[data-place="side"]').getByText(action === "existing" ? "Review details" : "New discussion", { exact: true }).last().waitFor();
        if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, action + ".png") });
        break;
      case "collapse":
        await page.getByRole("button", { name: "Hide side panel" }).click();
        await page.waitForURL(project);
        assert.equal(await chat.count(), 0);
        await page.goBack();
        await chat.waitFor();
        assert.equal(page.url(), chatUrl);
        break;
      case "chatForward":
        await page.goForward();
        await chat.waitFor();
        assert.equal(page.url(), chatUrl);
        break;
      case "chatBack":
        await page.goBack();
        await panel.waitFor();
        break;
      case "doubleBack":
        await page.goBack();
        await panel.waitFor();
        break;
      case "fileBack":
        await page.goBack();
        await checkDocument(page, false, 400);
        break;
      case "memo":
      case "same":
      case "files": {
        if (action !== "files" && !path.includes("noForward")) await panel.waitFor();
        if (action !== "files" && path.includes("noForward")) {
          await browse.click();
          await page.waitForURL(project);
        }
        await page.getByRole("button", { name: "Files", exact: true }).click();
        if (action !== "files") {
          await checkDocument(page, false, 400);
          if (action === "same") {
            await page.getByRole("button", { name: "Back to files" }).click();
            await page.getByRole("region", { name: "Files", exact: true }).getByRole("button", { name: "plan.md" }).click();
            await plan.waitFor();
            await scroll.evaluate(node => { node.scrollTop = 100; });
            await checkDocument(page, false, 100);
            break;
          }
          await page.getByRole("button", { name: "Back to files" }).click();
          const root = page.getByRole("region", { name: "Files", exact: true });
          await root.getByRole("button", { name: "annex", expanded: true }).click();
          await root.getByRole("button", { name: "owner" }).click();
        }
        const files = page.getByRole("region", { name: "Files", exact: true });
        await folder("owner").waitFor();
        if (action === "memo") {
          await files.getByRole("button", { name: "memo.md" }).click();
          await checkDocument(page, true, 0);
          break;
        }
        await folder("owner").click();
        await files.getByRole("button", { name: "annex" }).click();
        await files.getByRole("button", { name: "docs" }).click();
        await files.getByRole("button", { name: "plan.md" }).click();
        await plan.waitFor();
        const top = 400;
        await scroll.evaluate((node, y) => { node.scrollTop = y; }, top);
        await checkDocument(page, false, top);
        source = page.url();
        await report.click();
        if (late) await lookup!.started;
        break;
      }
      case "noForward":
        await page.goForward();
        if (new URL(page.url()).hash === "#/w/" + worker) {
          await scroll.waitFor();
          assert.fail("Stale Worker reopened and returned to " + (await scroll.innerText()).slice(0, 25));
        }
        await checkDocument(page, path.includes("memo"), path.includes("memo") ? 0 : 100);
        break;
      case "originalFile":
        if (path.includes("noForward")) {
          await page.goBack();
          await page.waitForURL(project);
        }
        await page.goBack();
        await checkDocument(page, false, 400);
        if (path.includes("changeSource")) {
          await page.getByRole("button", { name: /^Settings/ }).click();
          await page.waitForURL(url => url.hash.startsWith("#/settings"));
          await page.goBack();
          await checkDocument(page, false, 400);
        }
        break;
      case "changeSource":
        await page.getByRole("button", { name: /^Router/ }).first().click();
        await page.getByRole("button", { name: "Inspect report" }).click();
        await panel.waitFor();
        break;
      case "toRouter":
        await page.goBack();
        await page.getByRole("button", { name: "Inspect report" }).waitFor();
        break;
      case "profile":
        await page.getByRole("button", { name: "Bravo", exact: true }).click();
        await page.getByRole("menuitem", { name: /^History/ }).click();
        await page.waitForURL(url => url.hash.startsWith("#/pm/"));
        source = page.url();
        await report.click();
        break;
      case "router":
        await page.getByRole("button", { name: "Inspect report" }).click();
        break;
      case "nested":
        await panel.waitFor();
        await main.getByRole("button", { name: /Inspect logs/ }).last().click();
        await page.waitForURL(url => url.hash === "#/w/" + nested);
        break;
      case "returnWorker":
        await page.goBack();
        await panel.waitFor();
        break;
      case "close":
        await page.getByRole("button", { name: "Hide side panel" }).click();
        await page.waitForURL(project);
        await page.getByRole("button", { name: "Files", exact: true }).click();
        await checkDocument(page, false, 400);
        break;
      case "repeat":
      case "project":
        await report.click();
        break;
      case "nextFile": {
        if (path.includes("noForward")) {
          await page.goForward();
          await page.waitForURL(project);
        }
        await page.goForward();
        assert.equal(page.url(), source);
        const memo = path.includes("memo");
        await checkDocument(page, memo, memo ? 0 : 100);
        await page.getByRole("button", { name: "Back to files" }).click();
        await folder(memo ? "owner" : "annex").waitFor();
        if (memo) assert.equal(await folder("docs").count(), 0);
        else await folder("docs").waitFor();
        break;
      }
      case "browserBack":
        await page.goBack();
        await panel.waitFor();
        break;
      case "forward":
        await page.goForward();
        if (path.includes("lateError")) await assertLookupFailure(page);
        else await panel.waitFor();
        break;
      case "reload":
        await report.waitFor();
        await page.getByRole("region", { name: "Needs you" }).getByText(daemon.ledger.getMessage(blocker)!.text).waitFor();
        await page.reload();
        break;
      case "answer":
        await answer(page, foreignUpdate);
        break;
      case "direct":
        await lookup!.started;
        await page.getByRole("button", { name: "Hide side panel" }).waitFor();
        assert.equal(await main.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
        break;
      case "success":
        await lookup!.release(200);
        await panel.waitFor();
        await probeOwner(page);
        break;
      case "failure":
        await lookup!.release(503);
        await assertLookupFailure(page);
        await page.getByRole("button", { name: "Hide side panel" }).click();
        await page.waitForURL(url => url.hash === "#/router" || url.hash === "");
        await page.getByRole("region", { name: "Router", exact: true }).getByRole("log", { name: "Messages" }).waitFor();
        await main.getByRole("textbox", { name: "Message", exact: true }).waitFor();
        assert.equal(await page.locator("textarea:focus").count(), 0);
        assert.deepEqual(writes, []);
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
        if (cold) await page.getByRole("button", { name: "Hide side panel" }).click();
        else await page.goBack();
        await page.waitForURL(url => url.hash !== "#/w/" + worker);
        assert.equal(page.url(), source);
        if (path[0] === "files") {
          await checkDocument(page, false, 400);
          if (index === path.length - 1) {
            if (process.env.WORK_SCREENSHOTS && path.includes("lateError")) {
              await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "restored.png") });
            }
            await probeOwner(page);
            await page.getByRole("button", { name: "Back to files" }).click();
            await folder("annex").waitFor();
            await folder("docs").waitFor();
          }
        }
        break;
      default:
        assert.fail(action);
    }
    if (chatUrl) assert.deepEqual(writes.map(url => url.split("/").pop()), path.includes("create") ? ["side-chats"] : []);
  }
  if (chatUrl) {
    const id = Number(new URL(chatUrl).hash.split("/").pop());
    cleanup.defer(async () => {
      const ended = await page.request.post(daemon.origin + API_PATHS.endWorker(id), { headers: { origin: daemon.origin } });
      assert.ok(ended.ok(), await ended.text());
    });
    const input = page.locator('[data-place="side"]').getByRole("textbox", { name: "Message", exact: true });
    await input.fill("Side chat routing probe");
    const sent = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/messages"));
    await input.press("Enter");
    assert.equal(new URL((await sent).url()).pathname, "/api/conversations/" + id + "/messages");
    await probeOwner(page);
  }
}

for (const width of [1440, 960]) void it("draft over history at " + width, async t => {
  const home = join(dir, "history-" + width);
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects-" + width), scenario(s) {
    const history = s.pm("history", "History project", s.repo("history"));
    for (let i = 0; i < 32; i++) {
      const specJson = JSON.stringify({ title: "Release " + i, steps: [{ key: "ship", title: "Ship" }] });
      const graphId = s.ledger.hubCall(history.sessionId, "graph.create", { specJson }).data.graph.id;
      s.ledger.hubCall(history.sessionId, "graph.done", { graphId, nodeKey: "ship", summary: "Released" });
      s.ledger.hubCall(history.sessionId, "graph.finish", { graphId, summary: "Released", unmergedOk: true });
    }
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await browser.newPage({ viewport: { width, height: width === 960 ? 560 : 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  await page.goto(server.loginUrl);
  await page.goto(server.origin + "/#/c/" + ids["c.history"]);
  const trigger = page.getByRole("button", { name: "Side chat", exact: true });
  const work = page.getByRole("button", { name: /^(Hide|Show) side panel$/ });
  await work.waitFor();
  if (await work.getAttribute("aria-label") === "Show side panel") await work.click();
  await page.getByRole("region", { name: "Done" }).getByRole("button", { name: "Done", exact: true }).click();
  const history = page.getByRole("region", { name: "Done", exact: true });
  const release = history.getByRole("button", { name: /Release 25 / });
  await release.click();
  const graph = page.getByRole("region", { name: "Release 25" });
  await graph.getByText("Ship").waitFor();
  await graph.getByRole("button", { name: "Back" }).click();
  await release.and(page.locator(":focus")).waitFor();
  const scroll = history.locator(".t-panel-body");
  await scroll.evaluate(el => { el.scrollTop = 120; });
  await page.waitForFunction(el => el.scrollTop === 120, await scroll.elementHandle());
  const visit = () => page.evaluate("[location.href, history.length, history.state]");
  const before = await visit();
  const writes: string[] = [];
  await page.route(/\/(messages|end|side-chats|return-to-pm)$/, route => {
    if (route.request().method() !== "POST") return route.continue();
    writes.push(route.request().url());
    return route.abort();
  });
  await trigger.click();
  const draft = page.getByRole("region", { name: "Side chat" });
  await draft.getByRole("textbox").and(page.locator(":focus")).waitFor();
  await draft.getByRole("textbox").fill("Discard this");
  assert.ok(!await history.isVisible());
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "draft-" + width + ".png") });
  await page.getByRole("tab", { name: "Work" }).click();
  await history.waitFor();
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "history-" + width + ".png") });
  assert.notDeepEqual(await visit(), before);
  assert.deepEqual(writes, []);
  await release.waitFor();
  assert.equal(await scroll.evaluate(el => el.scrollTop), 120);
  await page.getByRole("tab", { name: "Work", selected: true }).waitFor();
});

for (const path of paths) void it(path.join(" "), { timeout: 30000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  try {
    await run(page, path);
  } finally {
    await page.close();
  }
});

async function coveredPanel(t: TestContext, width: number, section?: "memory", hasTouch = false) {
  const home = mkdtempSync(join(dir, "cover-"));
  let chatA = 0;
  const { ids } = await seedScenario({ home, projectsDir: home + "-projects", scenario(s) {
    const pm = s.pm("owner", "Owner", s.repo("owner"), { vendor: "claude" });
    s.pm("other", "Other", s.repo("other"), { vendor: "claude" });
    if (!section) s.withAttachments(pm, "Plan", [{ name: "notes.md", mime: "text/markdown", body: Buffer.from("Check notes") }]);
    if (section) return;
    chatA = s.ledger.startSideChat({ pmId: pm.pmId, clientId: "a", title: "Chat A", initialText: "Review A" }).conversationId;
    s.ledger.startSideChat({ pmId: pm.pmId, clientId: "b", title: "Chat B", initialText: "Review B" });
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await browser.newPage({ hasTouch, viewport: { width, height: width === 960 ? 560 : 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const pm = ids["pm.owner"];
  assert.ok(pm);
  const project = server.origin + "/#/c/" + ids["c.owner"];
  const writes: string[] = [];
  await page.route(url => /\/(messages|side-chats|uploads|end|return-to-pm)$/.test(url.pathname), route => {
    if (route.request().method() !== "POST") return route.continue();
    const url = route.request().url().split("?")[0]!;
    writes.push(url);
    return section === "memory" && [server.origin + API_PATHS.uploads, server.origin + API_PATHS.pmSideChats(pm)].includes(url)
      ? route.continue() : route.abort();
  });
  await page.goto(server.loginUrl);
  await page.goto(section === "memory" ? server.origin + "/#/pm/" + pm + "/memory" : project);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  if (section === "memory") await button("MEMORY.md").click();
  const panel = page.locator('[data-place="side"]');
  const choose = async (name: string) => {
    await panel.getByRole("heading").getByRole("button").click();
    await page.getByRole(name === "New side chat" ? "menuitem" : "menuitemradio", { name, exact: true }).click();
  };
  const draft = page.getByRole("region", { name: "Side chat", exact: true });
  const cover = async () => {
    if (section) await button("Side chat").click();
    else await choose("New side chat");
    const input = draft.getByRole("textbox");
    await input.fill("New draft");
  };
  const other = async () => {
    const show = button("Open projects");
    if (await show.isVisible()) await show.click();
    await page.getByText("Other", { exact: true }).first().click();
  };
  return { page, server, pm, project, chatA, writes, draft, choose, cover, button, other, otherUrl: server.origin + "/#/c/" + ids["c.other"] };
}

for (const width of [1440, 960]) void it("select covered chat at " + width, async t => {
  const { page, server, chatA, writes, draft, choose, cover } = await coveredPanel(t, width);
  const a = page.getByRole("region", { name: "Chat A" });
  const input = a.getByRole("textbox");
  const visit = () => page.evaluate("[location.href, history.length, history.state]");
  await page.getByRole("button", { name: "Side chat", exact: true }).click();
  await choose("Chat A");
  await input.fill("Only A");
  const url = server.origin + "/#/w/" + chatA;
  assert.equal(page.url(), url);
  const first = await visit();
  await cover();
  await page.getByRole("tab", { name: "Chat A" }).click();
  await a.getByRole("heading", { name: "Chat A" }).getByRole("button").waitFor();
  assert.equal(await input.inputValue(), "Only A");
  assert.notDeepEqual(await visit(), first);
  assert.deepEqual(writes, []);
  await cover();
  await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
  await draft.getByRole("button", { name: "icon-192.png", exact: true }).click();
  await page.getByRole("dialog", { name: "icon-192.png" }).getByRole("button", { name: "Close", exact: true }).click();
  if (width === 1440) {
    await page.getByText("notes.md", { exact: true }).click();
    await page.getByText("Check notes").waitFor();
    await page.getByRole("tab", { name: "Side chat" }).click();
    assert.equal(await draft.getByRole("textbox").inputValue(), "New draft");
  }
  await choose("Chat A");
  await a.getByRole("heading", { name: "Chat A" }).getByRole("button").waitFor();
  assert.equal(await input.inputValue(), "Only A");
  assert.equal(await a.getByRole("list", { name: "Files to send" }).count(), 0);
  await choose("Chat A");
  assert.notDeepEqual(await visit(), first);
  await cover();
  assert.equal(await draft.getByRole("list", { name: "Files to send" }).count(), 1);
  await choose("Chat B");
  const b = page.getByRole("region", { name: "Chat B" });
  await b.getByRole("heading", { name: "Chat B" }).getByRole("button").waitFor();
  assert.equal(await b.getByRole("textbox").inputValue(), "");
  await page.goBack();
  assert.equal(await draft.getByRole("textbox").inputValue(), "New draft");
  await page.goForward();
  await b.waitFor();
  await page.goBack();
  await draft.waitFor();
  await page.goBack();
  await input.waitFor();
  assert.equal(await input.inputValue(), "Only A");
  assert.deepEqual(writes, []);
  const target = server.origin + API_PATHS.messages(chatA);
  const request = page.waitForRequest(target);
  await a.locator(".t-box-actions").getByRole("button", { name: "Send", exact: true }).click();
  assert.equal((await request).postDataJSON().text, "Only A");
  assert.deepEqual(writes, [target]);
});


void it("keeps multiline Memory inside the editor", async t => {
  const { page } = await coveredPanel(t, 960, "memory");
  const memory = page.getByRole("textbox", { name: "MEMORY.md" });
  const lines = Array.from({ length: 8 }, (_, i) => "- [rule] Line " + (i + 1)).join("\n");
  await memory.fill(lines);
  assert.equal(await memory.inputValue(), lines);
  assert.ok(await memory.evaluate(el => {
    const box = el.getBoundingClientRect();
    const area = el.closest(".t-panel-body")!.getBoundingClientRect();
    return box.left >= area.left && box.right <= area.right && box.bottom <= area.bottom && box.top >= area.top &&
      el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth;
  }));
});

for (const exit of ["project", "chat", "close", "send"]) void it("protects Memory before " + exit, async t => {
  const { page, server, pm, writes, draft, button, other, otherUrl, project } = await coveredPanel(t, exit === "chat" ? 960 : 1440, "memory");
  const memory = page.getByRole("textbox", { name: "MEMORY.md" });
  const text = "- [rule] Keep this";
  await memory.fill(text);
  const url = page.url();
  const leave = async () => {
    if (exit === "project") return other();
    await button(exit === "close" ? "Hide side panel" : "Side chat").click();
  };
  await leave();
  const guard = page.getByRole("alertdialog", { name: "Discard" });
  await guard.waitFor();
  assert.equal(await draft.count(), 0);
  await button("Keep editing").click();
  assert.equal(page.url(), url);
  assert.equal(await memory.inputValue(), text);
  assert.deepEqual(writes, []);
  await leave();
  await guard.waitFor();
  assert.deepEqual(writes, []);
  await button("Discard").click();
  if (exit === "project" || exit === "close") {
    await page.waitForURL(exit === "project" ? otherUrl : project);
    await page.goBack();
  } else {
    await draft.getByRole("textbox").fill("New draft");
    assert.deepEqual(writes, []);
    if (exit === "send") {
      await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
      await draft.getByRole("button", { name: "icon-192.png", exact: true }).waitFor();
      await draft.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForURL(/#\/w\/\d+$/);
      await page.getByRole("tab", { name: "Memory" }).click();
    } else await page.getByRole("tab", { name: "Memory" }).click();
  }
  await page.waitForURL(url);
  if (exit === "close") await memory.waitFor();
  assert.equal(await memory.inputValue(), "");
  assert.deepEqual(writes, exit === "send" ? [server.origin + API_PATHS.uploads, server.origin + API_PATHS.pmSideChats(pm)] : []);
  assert.equal(await guard.count(), 0);
});

void it("a late creation cannot discard a later memory edit", async t => {
  const { page, server, pm, draft, button, writes } = await coveredPanel(t, 1440, "memory");
  const memory = page.getByRole("textbox", { name: "MEMORY.md" });
  await memory.fill("- [rule] Edit A");
  const url = page.url();
  await button("Side chat").click();
  await button("Discard").click();
  await draft.getByRole("textbox").fill("New draft");
  const path = server.origin + API_PATHS.pmSideChats(pm);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  await page.route(path, async route => {
    await gate;
    await route.fallback();
  });
  const sent = page.waitForRequest(path);
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await sent;
  const response = page.waitForResponse(path);
  await page.getByRole("tab", { name: "Memory" }).click();
  await memory.fill("- [rule] Edit B");
  release();
  assert.ok((await response).ok());
  await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
  assert.equal(page.url(), url);
  assert.equal(await memory.inputValue(), "- [rule] Edit B");
  assert.deepEqual(writes, [path]);
});

void it("keeps desktop Memory and side drafts through a touch resize", async t => {
  const { page, button, draft, writes } = await coveredPanel(t, 1440, "memory", true);
  const memory = page.getByRole("textbox", { name: "MEMORY.md" });
  const resize = async () => {
    const url = page.url();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.locator("html").getAttribute("data-start-shell"), "desktop");
      assert.equal(page.url(), url);
    }
  };
  await memory.fill("- [rule] Before resize");
  await resize();
  await button("Side chat").tap();
  await button("Keep editing").tap();
  assert.equal(await memory.inputValue(), "- [rule] Before resize");
  await button("Side chat").tap();
  await button("Discard").tap();
  await draft.getByRole("textbox").fill("New draft");
  await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
  await resize();
  assert.equal(await draft.getByRole("textbox").inputValue(), "New draft");
  await draft.getByRole("button", { name: "icon-192.png", exact: true }).waitFor();
  assert.deepEqual(writes, []);
});

void it("keeps the latest reading position inside a tall message when earlier history arrives", async t => {
  const home = join(dir, "reading");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "reading-projects"), scenario(s) {
    const pm = s.pm("reader", "Reader", s.repo("reader"));
    for (let i = 0; i < 180; i++) s.post(pm, "Earlier " + i);
    s.post(pm, Array.from({ length: 90 }, (_, i) => "Reading line " + i).join("\n"));
    for (let i = 1; i < MESSAGE_PAGE_SIZE / 2; i++) s.post(pm, "Context " + i);
    s.ledger.hubCall(pm.sessionId, "ask", { text: "Review changes?", options: ["Accept", "Reject"] });
    for (let i = 0; i < 300; i++) s.post(pm, "Later " + i);
  } });
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  for (const move of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.goto(server.loginUrl);
    await page.goto(server.origin + "/#/c/" + ids["c.reader"]);
    const work = page.getByRole("button", { name: /^(Hide|Show) side panel$/ });
    await work.waitFor();
    if (await work.getAttribute("aria-label") === "Show side panel") await work.click();
    await page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: /Review changes/ }).click();
    const log = page.locator("main [role=log]");
    await log.getByText("Review changes?", { exact: true }).waitFor();
    await page.waitForFunction(el => el.scrollTop > el.clientHeight, await log.elementHandle());
    await page.waitForTimeout(SETTLE_MS);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    await page.route(/messages\?before=/, async route => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await log.hover();
    await page.mouse.wheel(0, -50000);
    const loading = log.getByRole("img", { name: "Loading" });
    await loading.waitFor();
    const row = log.locator("[data-index]").filter({ hasText: "Reading line 0" });
    const top = () => row.evaluate(el => el.getBoundingClientRect().top - el.closest('[role="log"]')!.getBoundingClientRect().top);
    const range = () => log.locator("[data-index]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-index")));
    // Let scrolling go idle so the stationary prepend measures mounted rows synchronously.
    await page.waitForTimeout(300);
    const initial = await top();
    assert.ok(initial >= 0 && initial < await log.evaluate(el => el.clientHeight));
    const indexes = await range();
    if (move) {
      const element = await log.elementHandle();
      await page.mouse.wheel(0, 10);
      await page.waitForFunction(el => el.scrollTop > 0, element);
      await page.mouse.wheel(0, 500);
      await page.waitForFunction(el => el.scrollTop >= 500, element);
      assert.deepEqual(await range(), indexes);
    }
    const before = await top();
    if (move) assert.ok(before < 0 && before < initial - 450);
    release();
    await loading.waitFor({ state: "detached" });
    assert.notDeepEqual(await range(), indexes);
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    const after = await top();
    assert.ok(Math.abs(after - before) <= 1, JSON.stringify({ move, before, after }));
  }
});
registerGroupTests(() => browser, dir);
registerGraphTests(() => browser, dir);

void it("keeps Worker information below a wrapped title", async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 }, reducedMotion: "reduce" });
  t.after(() => page.close());
  await page.goto(daemon.loginUrl);
  await page.goto(daemon.origin + "/#/w/" + nested);
  const pane = page.locator('[data-place="side"]');
  await pane.getByRole("button", { name: "More", exact: true }).click();
  const heading = await pane.getByRole("heading", { name: /Inspect logs/ }).boundingBox();
  const menu = await page.getByRole("dialog", { name: "Worker information" }).boundingBox();
  assert.ok(heading && menu && heading.height > 44);
  assert.ok(menu.y >= heading.y + heading.height, JSON.stringify({ heading, menu }));
});

void it("keeps the edited tab and the forward stack through repeated browser navigation", async t => {
  const { page, button } = await coveredPanel(t, 1440, "memory");
  const memory = page.getByRole("textbox", { name: "MEMORY.md" });
  const url = page.url();
  for (const name of ["Terminal", "Files"]) await button(name).click();
  await page.getByRole("tab", { name: "Memory" }).click();
  await memory.fill("- [rule] Keep me");
  await page.evaluate(`(async () => {
    for (let i = 0; i < 3; i++) {
      history.back();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  })()`);
  const question = page.getByRole("alertdialog", { name: "Discard" });
  await question.waitFor();
  assert.equal(page.url(), url);
  await page.goBack();
  await page.waitForURL(url);
  assert.equal(await question.count(), 1);
  await button("Keep editing").click();
  assert.equal(await memory.inputValue(), "- [rule] Keep me");
  await page.goBack();
  await button("Discard").click();
  await page.getByRole("tab", { name: "Files", selected: true }).waitFor();
  await page.goForward();
  await page.waitForURL(url);
  assert.equal(await memory.inputValue(), "");
  for (const delta of [-3, 3]) {
    const index = await page.evaluate<number>("history.state.panelIndex");
    await memory.fill("- [rule] Discard this edit");
    await page.evaluate("history.go(" + delta + ")");
    await question.waitFor();
    await button("Discard").click();
    await page.waitForFunction("history.state.panelIndex === " + (index + delta) + " && document.querySelector('textarea[aria-label=\"MEMORY.md\"]')?.value === ''");
    assert.equal(page.url(), url);
    assert.equal(await memory.inputValue(), "");
  }
});

void it("never retries a missing attachment as a text-only message after reload", async t => {
  const { page, button, draft, server, pm } = await coveredPanel(t, 1440, "memory");
  await button("Side chat").click();
  const box = draft.getByRole("textbox");
  await box.fill("Read the attached draft");
  await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
  const path = server.origin + API_PATHS.pmSideChats(pm);
  const posts: { clientId: string; attachmentIds: string[] }[] = [];
  await page.route(path, async route => {
    posts.push(route.request().postDataJSON());
    const result = await route.fetch();
    assert.ok(result.ok());
    await route.abort();
  });
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await draft.getByText(/Couldn’t confirm/).waitFor();
  assert.equal(posts[0]?.attachmentIds.length, 1);
  await page.reload();
  await draft.getByText(/Its files weren’t kept/).waitFor();
  assert.equal(await box.inputValue(), "Read the attached draft");
  assert.ok(!await box.isEditable());
  assert.equal(await draft.getByRole("button", { name: "Try again" }).count(), 0);
  await page.keyboard.press("Enter");
  assert.equal(posts.length, 1);
});
