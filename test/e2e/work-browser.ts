import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createMachine } from "xstate";
import { getSimplePaths } from "xstate/graph";
import { API_PATHS, bundledModelCatalog, MESSAGE_PAGE_SIZE, type StateSnapshot } from "../../src/shared/index.ts";
import type { AnyActionRow } from "../../src/shared/actions.ts";
import { RADII_PX, TYPE_SCALE_REM, UI_SCALE_ROOT_PX } from "../../src/shared/ui-tokens.ts";
import { readFocus } from "../../scripts/verify-settings-keyboard.ts";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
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
let worker: number;
let nested: number;
let blocker: number;
let blockedWorker: number;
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
      }
    }
    for (let i = 0; i < 109; i++) s.turn(pm, "Update " + i, ["Done"]);
    s.turn(pm, "Show the change", ["Done\n\n- Set `ready`\n\n```ts\nconst ready = true\n```"]);
    assert.ok(!s.ledger.snapshot().conversations.find(row => row.conversation.id === conversation)?.messages.some(message => message.id === blocker));
    assert.equal(s.ledger.snapshot().router.items.filter(item => item.pmId === pm.pmId).length, 29);
    nested = s.worker(pm, undefined, "Inspect logs", "Inspect", workerReport("做完了", "Logged")).workerConversationId;
    worker = s.worker(pm, undefined, "Review plan", "Review", workerReport("做完了", "Checked")).workerConversationId;
    s.ledger.startSideChat({ pmId: pm.pmId, clientId: "existing", title: "Existing discussion", initialText: "Review details" });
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

for (const scale of ["md", "xl"] as const) void it("matches both desktop conversation columns at " + scale, async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 } });
  t.after(() => page.close());
  await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "${scale}")`);
  await page.goto(daemon.loginUrl);
  await page.goto(daemon.origin + "/#/w/" + worker);
  await page.locator(".work-panel [data-worker-report] .markdown p").first().waitFor();
  const frames = page.locator(".composer-frame");
  await frames.nth(1).waitFor();
  const root = UI_SCALE_ROOT_PX[scale];
  const action = [`${RADII_PX.pill}px`, 2 * root, 2 * root];
  assert.deepEqual(await frames.evaluateAll(nodes => nodes.map(el => {
    const style = (node: typeof el) => el.ownerDocument.defaultView.getComputedStyle(node);
    return [style(el).borderRadius, ...["Add files", "Send"].map(label => {
      const button = el.querySelector(`button[aria-label="${label}"]`)!;
      const { width, height } = button.getBoundingClientRect();
      return [style(button).borderRadius, width, height];
    })];
  })), Array(2).fill([`${RADII_PX.shell}px`, action, action]));
  for (const [selector, tier, leading] of [
    [".rounded-bubble", "body", 1.625],
    [".messages .markdown p", "body", 1.65],
    [".markdown li", "body", 1.65],
    ["[data-worker-report] .markdown p", "body", 1.65],
    [".composer-frame textarea", "body", 1.6],
    [".markdown li code", "nav", 1.65],
    [".md-code-body code", "nav", 1.6],
  ] as const) {
    const sizes = await page.locator(selector).evaluateAll(nodes => nodes.map(el => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      return { size: parseFloat(style.fontSize), height: parseFloat(style.lineHeight), weight: style.fontWeight };
    }));
    const expected = root * TYPE_SCALE_REM[tier];
    assert.ok(sizes.length > 0 && sizes.every(s => s.size === expected && s.weight === "400" && Math.abs(s.height - expected * leading) < 0.01), selector);
  }
});

void it("shows keyboard focus without an automatic ring in desktop New PM", async t => {
  const page = await browser.newPage({ viewport: { width: 960, height: 560 } });
  t.after(() => page.close());
  await page.goto(daemon.loginUrl);
  await page.getByRole("button", { name: "New project manager" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New project manager" });
  const name = dialog.getByRole("textbox", { name: "Name" });
  await name.and(page.locator(":focus")).waitFor();
  assert.equal((await readFocus(page)).ring, false);
  await page.keyboard.press("Tab");
  assert.ok((await readFocus(page)).ring);
  await page.keyboard.press("Shift+Tab");
  assert.ok(await name.and(page.locator(":focus")).isVisible());
  assert.ok((await readFocus(page)).ring);
  await name.click();
  assert.equal((await readFocus(page)).ring, false);
  await page.keyboard.type("Atlas");
  assert.equal((await readFocus(page)).ring, false);
  await dialog.getByRole("button", { name: "More settings" }).click();
  const memory = dialog.getByRole("textbox", { name: "Memory" });
  await memory.fill("First line\nSecond line\nLast line");
  assert.deepEqual(await memory.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return [style.borderRadius, el.scrollHeight <= el.clientHeight];
  }), [`${RADII_PX.panel}px`, true]);
  const selects = await dialog.getByRole("combobox").evaluateAll(nodes => nodes.map(el => {
    const { x, width, height } = el.getBoundingClientRect();
    return { x, width, height };
  }));
  assert.ok(selects.length >= 3 && selects.every(s => s.width === 16 * UI_SCALE_ROOT_PX.md && s.height === 2 * UI_SCALE_ROOT_PX.md && s.x === selects[0]?.x));
  await dialog.getByRole("button", { name: "Create" }).focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await memory.and(page.locator(":focus")).isVisible());
  assert.ok((await readFocus(page)).ring);
  assert.ok(await memory.evaluate(el => {
    const area = el.getBoundingClientRect();
    const scroll = el.closest('[data-slot="dialog-body"]')!;
    const body = scroll.getBoundingClientRect();
    return area.top >= body.top && area.bottom <= body.bottom && scroll.scrollWidth <= scroll.clientWidth;
  }));
});

for (const scale of ["md", "sm"]) void it("keeps adjacent profile touch targets separate at " + scale, async t => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 900, height: 800 } });
  t.after(() => page.close());
  await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "${scale}")`);
  await page.goto(daemon.loginUrl);
  await page.goto(daemon.origin + "/#/c/" + conversation);
  await page.locator(`html[data-ui-scale="${scale}"]`).waitFor();
  await page.getByRole("button", { name: "View Bravo's profile" }).click();
  const nav = page.getByRole("navigation", { name: "Project manager settings pages" });
  for (const name of ["Model", "Folders"]) {
    const row = nav.getByRole("button", { name: new RegExp("^" + name) });
    for (const bottom of [true, false]) {
      const box = await row.boundingBox();
      assert.ok(box);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + (bottom ? box.height - 3 : 3));
      const back = page.getByRole("button", { name: "Back to profile" });
      await back.waitFor();
      assert.equal(new URL(page.url()).hash.split("/").at(-1), name.toLowerCase());
      assert.ok(box.height >= 44);
      await back.click();
    }
  }
});

async function checkFocus(page: Page, foreignUpdate: Promise<void>) {
  const button = page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: /^Decision 0\?/ });
  await button.focus();
  const node = await button.elementHandle();
  await node.evaluate(el => el.addEventListener("blur", () => el.setAttribute("data-blurred", "true")));
  const check = async () => {
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    assert.equal(await page.locator("[data-decision-key]").count(), 31);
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
  await page.route("**/pending-cards", async route => {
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
    graph(ownerSession, "Local refresh");
    await started;
    await check();
    const done = page.waitForResponse(r => r.url().endsWith("/pending-cards"));
    release();
    await (await done).finished();
    await check();
  } finally {
    release();
    await page.unroute("**/pending-cards");
  }
}

async function answer(page: Page, foreignUpdate: Promise<void>) {
  const keys = async (ids: number[]) => {
    const rows = page.locator("[data-decision-key]");
    await rows.nth(ids.length - 1).waitFor();
    const actual = await rows.evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("data-decision-key")?.slice(4))));
    assert.deepEqual(actual.sort((a, b) => a - b), ids.toSorted((a, b) => a - b));
  };
  const region = page.getByRole("region", { name: "Needs you" });
  const rows = region.getByRole("button");
  await rows.first().waitFor();
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "pending.png") });
  await keys([blocker, ...decisions]);
  await checkFocus(page, foreignUpdate);
  const row = page.locator('[data-decision-key="ask:' + blocker + '"]');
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
  await row.getByRole("button").click();
  const login = page.getByTestId("user-blocker-card");
  await login.waitFor();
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
  await region.getByRole("button", { name: /^Decision 0\?/ }).click();
  const main = page.getByRole("main");
  await main.getByText("Decision 0?", { exact: true }).waitFor();
  const card = main.locator("[data-ask-card]").filter({ hasText: "Decision 0?" });
  await page.waitForFunction(option => {
    const box = option.getBoundingClientRect();
    return option.contains(option.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }, await card.locator("[data-ask-option]").first().elementHandle());
  assert.equal(historyRequests.length, 1, historyRequests.join(", "));
  const answered = page.waitForResponse(response => response.url().endsWith("/answer"));
  await card.locator("[data-ask-option]").first().click();
  assert.ok((await answered).ok());
  await region.getByRole("button", { name: /^Decision 0\?/ }).waitFor({ state: "detached" });
  await rows.nth(28).waitFor();
  assert.equal(await rows.count(), 29);
  await keys(decisions.slice(1));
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

async function checkDocument(page: Page, memo: boolean, top: number) {
  const title = memo ? "memo.md" : "plan.md";
  const reader = page.getByRole("complementary", { name: title, exact: true });
  await reader.getByRole("heading", { name: title, exact: true }).waitFor();
  await reader.getByRole("heading", { name: memo ? "Main memo" : "Annex", exact: true }).waitFor();
  const scroll = reader.locator("[data-file-scroll]");
  assert.ok((await scroll.innerText()).includes(memo ? "Memo body." : "Check this line."));
  assert.equal(await scroll.evaluate(node => node.scrollTop), top);
  assert.equal(await page.locator("textarea:focus").count(), 0);
}

async function assertLookupFailure(page: Page) {
  await page.getByText("Couldn't load this Worker", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.equal(await page.getByText("Worker not found", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("main").getByRole("textbox", { name: "Message", exact: true }).count(), 0);
}

async function run(page: Page, path: string[]) {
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
  const main = page.getByRole("main");
  const report = main.getByRole("button", { name: /Review plan/ }).last();
  const plan = page.getByRole("heading", { name: "Annex", exact: true });
  const panel = page.getByRole("complementary", { name: "Review plan" });
  const scroll = page.locator("[data-file-scroll]");
  const chat = page.getByRole("button", { name: "Send to PM", exact: true });
  const browse = page.getByRole("button", { name: "Browse project files" });
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/(messages|end|side-chats|return-to-pm)$/.test(req.url())) writes.push(new URL(req.url()).pathname);
  });
  let chatUrl = "";
  let source = cold ? project : page.url();
  for (const [index, action] of path.entries()) {
    switch (action) {
      case "root":
        await browse.click();
        await page.getByRole("combobox", { name: "Project folder" }).waitFor();
        source = page.url();
        await report.click();
        await panel.waitFor();
        break;
      case "repeatRoot":
        await page.goBack();
        assert.equal(await page.getByRole("combobox", { name: "Project folder" }).innerText(), "owner");
        await browse.click();
        assert.equal(page.url(), source);
        break;
      case "existing":
      case "create":
        await panel.waitFor();
        await main.getByRole("button", { name: /^Side chats,/ }).click();
        if (action === "existing") {
          await page.getByRole("list", { name: "Open side chats" }).getByText("Existing discussion").click();
        } else {
          await page.getByRole("button", { name: "New side chat" }).click();
          const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
          await draft.getByRole("textbox").fill("New discussion");
          await draft.getByRole("button", { name: "Send", exact: true }).click();
        }
        await chat.waitFor();
        chatUrl = page.url();
        await page.getByRole("complementary").getByText(action === "existing" ? "Review details" : "New discussion", { exact: true }).last().waitFor();
        if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, action + ".png") });
        break;
      case "collapse":
        await page.getByRole("complementary").getByRole("button", { name: "Hide work panel" }).click();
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
        await page.getByRole("complementary").getByRole("button", { name: /^Back/ }).click();
        await panel.waitFor();
        break;
      case "doubleBack":
        await page.getByRole("complementary").getByRole("button", { name: /^Back/ }).evaluate((button: { click(): void }) => {
          button.click();
          button.click();
        });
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
        await page.getByRole("button", { name: "Browse project files" }).click();
        const files = page.getByRole("complementary", { name: "Files", exact: true });
        assert.equal(await files.getByRole("combobox", { name: "Project folder" }).innerText(), "owner");
        if (action === "memo") {
          await files.locator('button[title="memo.md"]').click();
          await checkDocument(page, true, 0);
          break;
        }
        await files.getByRole("combobox", { name: "Project folder" }).click();
        await page.getByRole("option", { name: "annex" }).click();
        await files.getByRole("button", { name: "docs" }).click();
        await files.locator('button[title="plan.md"]').click();
        await plan.waitFor();
        const top = action === "same" ? 100 : 400;
        await scroll.evaluate((node, y) => { node.scrollTop = y; }, top);
        await checkDocument(page, false, top);
        if (action === "same") break;
        source = page.url();
        await report.click();
        if (late) await lookup!.started;
        break;
      }
      case "noForward":
        await page.goForward();
        if (new URL(page.url()).hash === "#/w/" + worker) {
          await panel.getByRole("button", { name: /^Back/ }).click();
          await scroll.waitFor();
          assert.fail("Stale Worker reopened and returned to " + (await scroll.innerText()).slice(0, 25));
        }
        await checkDocument(page, path.includes("memo"), path.includes("memo") ? 0 : 100);
        break;
      case "originalFile":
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
        await panel.getByRole("button", { name: "Back to Router" }).click();
        await page.getByRole("button", { name: "Inspect report" }).waitFor();
        break;
      case "profile":
        await page.getByRole("button", { name: "View Bravo's profile" }).click();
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
        await page.getByRole("complementary", { name: "Inspect logs" }).getByRole("button", { name: /^Back/ }).click();
        await panel.waitFor();
        break;
      case "close":
        await panel.getByRole("button", { name: "Close work panel" }).click();
        await page.waitForURL(project);
        await page.getByRole("button", { name: "Browse project files" }).click();
        assert.equal(await page.getByRole("combobox", { name: "Project folder" }).innerText(), "owner");
        assert.equal(await plan.count(), 0);
        break;
      case "repeat":
      case "project":
        await report.click();
        break;
      case "nextFile": {
        await page.goForward();
        assert.equal(page.url(), source);
        const memo = path.includes("memo");
        await checkDocument(page, memo, memo ? 0 : 100);
        await page.getByRole("button", { name: "Back to files" }).click();
        assert.equal(await page.getByRole("combobox", { name: "Project folder" }).innerText(), memo ? "owner" : "annex");
        if (memo) assert.equal(await page.getByRole("navigation", { name: "Folder path" }).count(), 0);
        else await page.getByRole("navigation", { name: "Folder path" }).getByText("docs").waitFor();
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
        await page.locator('[data-decision-key="ask:' + blocker + '"]').waitFor();
        await page.reload();
        break;
      case "answer":
        await answer(page, foreignUpdate);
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
        await assertLookupFailure(page);
        await page.getByRole("button", { name: /^Back/ }).first().click();
        await page.getByRole("log", { name: "Router timeline" }).waitFor();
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
        await (late ? page.getByRole("button", { name: "Back to files" }) : panel.getByRole("button", { name: /^Back/ })).click();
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
            assert.equal(await page.getByRole("combobox", { name: "Project folder" }).innerText(), "annex");
            await page.getByRole("navigation", { name: "Folder path" }).getByText("docs").waitFor();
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
    const input = page.getByRole("complementary").getByRole("textbox", { name: "Message", exact: true });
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
    s.ledger.startSideChat({ pmId: history.pmId, clientId: "history", title: "Release discussion", initialText: "Review" });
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
  const trigger = page.getByRole("button", { name: "Side chats, 1 open" });
  await trigger.waitFor();
  const show = page.getByRole("button", { name: "Show work panel" });
  if (await show.isVisible()) await show.click();
  await page.getByRole("button", { name: "View all history" }).click();
  const history = page.getByRole("heading", { name: "History", exact: true });
  const release = page.getByRole("button", { name: "Release 25, done" });
  await release.click();
  const scroll = page.locator('[data-panel-body="virtual"]');
  await scroll.evaluate(el => { el.scrollTop = 120; });
  const visit = () => page.evaluate("[location.href, history.length, history.state]");
  const before = await visit();
  const writes: string[] = [];
  await page.route(/\/(messages|end|side-chats|return-to-pm)$/, route => {
    if (route.request().method() !== "POST") return route.continue();
    writes.push(route.request().url());
    return route.abort();
  });
  await trigger.click();
  await page.getByRole("button", { name: "New side chat" }).click();
  const draft = page.getByRole("complementary", { name: "Side chat" });
  await draft.getByRole("textbox").and(page.locator(":focus")).waitFor();
  await draft.getByRole("textbox").fill("Discard this");
  assert.ok(!await history.isVisible());
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "draft-" + width + ".png") });
  await draft.getByRole("button", { name: "Back to work" }).click();
  await history.waitFor();
  if (process.env.WORK_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORK_SCREENSHOTS, "history-" + width + ".png") });
  assert.deepEqual(await visit(), before);
  assert.deepEqual(writes, []);
  assert.equal(await release.getAttribute("aria-expanded"), "true");
  assert.equal(await scroll.evaluate(el => el.scrollTop), 120);
  assert.ok(await trigger.and(page.locator(":focus")).isVisible());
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

async function coveredPanel(t: TestContext, width: number, section?: "model" | "memory", hasTouch = false) {
  const home = mkdtempSync(join(dir, "cover-"));
  let chatA = 0;
  const { ids } = await seedScenario({ home, projectsDir: home + "-projects", scenario(s) {
    const pm = s.pm("owner", "Owner", s.repo("owner"), { vendor: "claude" });
    s.pm("other", "Other", s.repo("other"), { vendor: "claude" });
    if (!section) s.withAttachments(pm, "Plan", [{ name: "notes.md", mime: "text/markdown", body: Buffer.from("Check notes") }]);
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
  if (section === "model") {
    const catalog = { ...bundledModelCatalog("claude"), availability: "available", source: "vendor", probing: false,
      models: ["opus", "haiku"].map(id => ({ id, label: id, description: null, efforts: ["high"] })), defaultModel: "opus" };
    await page.route("**/api/models*", route => route.fulfill({ json: { catalogs: [catalog] } }));
  }
  await page.goto(server.loginUrl);
  await page.goto(section ? server.origin + "/#/pm/" + pm + "/" + section : project);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const choose = async (name: string) => {
    await button("Side chats, 2 open").click();
    await button(name).click();
  };
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  const cover = async () => {
    await choose("New side chat");
    if (!hasTouch) await draft.getByRole("textbox").and(page.locator(":focus")).waitFor();
    await draft.getByRole("textbox").fill("New draft");
  };
  const other = async () => {
    const show = button("Show project list");
    if (await show.isVisible()) await show.click();
    await page.getByText("Other", { exact: true }).first().click();
  };
  return { page, server, pm, project, chatA, writes, draft, choose, cover, button, other, otherUrl: server.origin + "/#/c/" + ids["c.other"] };
}

for (const width of [1440, 960]) void it("select covered chat at " + width, async t => {
  const { page, server, project, chatA, writes, draft, choose, cover } = await coveredPanel(t, width);
  const a = page.getByRole("complementary", { name: "Chat A" });
  const input = a.getByRole("textbox");
  const visit = () => page.evaluate("[location.href, history.length, history.state]");
  await choose("Chat A");
  await input.fill("Only A");
  const url = server.origin + "/#/w/" + chatA;
  assert.equal(page.url(), url);
  const first = await visit();
  await cover();
  await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
  await draft.getByRole("button", { name: "Preview icon-192.png" }).click();
  await page.getByRole("dialog", { name: "icon-192.png" }).getByRole("button", { name: "Close", exact: true }).click();
  if (width === 1440) {
    await page.getByText("notes.md", { exact: true }).click();
    await page.getByText("Check notes").waitFor();
  }
  await choose("Chat A");
  await input.and(page.locator(":focus")).waitFor();
  assert.equal(await input.inputValue(), "Only A");
  assert.equal(await a.getByRole("list", { name: "Files to send" }).count(), 0);
  await choose("Chat A");
  assert.deepEqual(await visit(), first);
  await cover();
  assert.equal(await draft.getByRole("list", { name: "Files to send" }).count(), 0);
  await choose("Chat B");
  const b = page.getByRole("complementary", { name: "Chat B" });
  await b.getByRole("textbox").and(page.locator(":focus")).waitFor();
  assert.equal(await b.getByRole("textbox").inputValue(), "");
  await page.goBack();
  await input.waitFor();
  assert.equal(page.url(), url);
  await cover();
  await choose("Chat A");
  await input.and(page.locator(":focus")).waitFor();
  await page.goForward();
  await b.waitFor();
  await page.goBack();
  await input.waitFor();
  await page.goBack();
  await page.waitForURL(project);
  await page.goForward();
  await input.waitFor();
  assert.equal(await input.inputValue(), "Only A");
  assert.deepEqual(writes, []);
  const target = server.origin + API_PATHS.messages(chatA);
  const request = page.waitForRequest(target);
  await a.getByRole("button", { name: "Send", exact: true }).click();
  assert.equal((await request).postDataJSON().text, "Only A");
  assert.deepEqual(writes, [target]);
});

for (const outcome of ["success", "retry", "leave"]) void it("covered model " + outcome, async t => {
  const { page, server, pm, cover, button, other, otherUrl, draft } = await coveredPanel(t, outcome === "retry" ? 960 : 1440, "model");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const path = server.origin + API_PATHS.persona(pm);
  await page.route(path, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    count++;
    await gate;
    if (outcome === "retry" && count === 1) return route.fulfill({ status: 400, json: { error: "invalid" } });
    return route.continue();
  });
  const model = page.getByRole("combobox", { name: "Model", exact: true });
  await model.click();
  await page.getByRole("option", { name: "haiku" }).click();
  const response = page.waitForResponse(r => r.url() === path && r.request().method() === "PUT");
  await button("Save").click();
  await cover();
  let otherModel = "";
  if (outcome === "leave") {
    await other();
    await page.waitForURL(otherUrl);
    await button("View Other's profile").click();
    await page.getByText("Model", { exact: true }).click();
    otherModel = await model.innerText();
  }
  release();
  await (await response).finished();
  await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  if (outcome === "leave") {
    assert.equal(await model.innerText(), otherModel);
    assert.ok(await model.isEnabled());
    assert.ok(await page.getByRole("complementary", { name: "Other's settings" }).isVisible());
    assert.equal(await draft.count(), 0);
    return;
  }
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await page.getByRole("listbox").count(), 0);
  assert.ok(await draft.getByRole("textbox").and(page.locator(":focus")).isVisible());
  await button("Back to profile").click();
  await model.waitFor();
  assert.ok(await model.isEnabled());
  assert.equal(count, 1);
  if (outcome === "retry") {
    await page.getByRole("region", { name: "Model" }).getByRole("alert").waitFor();
    await button("Save").click();
  }
  await button("Save").waitFor({ state: "detached" });
  assert.equal(await model.innerText(), "haiku");
  assert.equal(count, outcome === "retry" ? 2 : 1);
});

void it("keeps multiline Memory text inside the rendered corners", async t => {
  const { page } = await coveredPanel(t, 960, "memory");
  const memory = page.getByRole("textbox", { name: "Memory" });
  await memory.fill(Array.from({ length: 8 }, (_, i) => `- [rule] Line ${i + 1}`).join("\n"));
  const corners = await memory.evaluate(el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return [style.borderTopLeftRadius, style.borderBottomLeftRadius];
  });
  assert.deepEqual(corners, Array(2).fill(`${RADII_PX.panel}px`));
});

for (const exit of ["project", "chat", "close", "send"]) void it("covered memory " + exit, async t => {
  const { page, server, pm, writes, draft, choose, cover, button, other, otherUrl, project } = await coveredPanel(t, exit === "chat" ? 960 : 1440, "memory");
  const memory = page.getByRole("textbox", { name: "Memory" });
  const text = "- [rule] Keep this";
  await memory.fill(text);
  const url = page.url();
  const leave = async () => {
    if (exit === "project") return other();
    if (exit === "chat") return choose("Chat A");
    if (exit === "send") await draft.locator('input[type="file"]').setInputFiles("src/web/public/icons/icon-192.png");
    await draft.getByRole("button", { name: exit === "close" ? "Hide work panel" : "Send", exact: true }).click();
  };
  await cover();
  await leave();
  await button("Keep editing").click();
  assert.deepEqual(writes, []);
  assert.equal(await draft.getByRole("textbox").inputValue(), "New draft");
  if (exit === "send") assert.ok(await draft.getByRole("button", { name: "Preview icon-192.png" }).isVisible());
  await button("Back to profile").click();
  assert.equal(await memory.inputValue(), text);
  await cover();
  await leave();
  assert.deepEqual(writes, []);
  await page.getByRole("dialog").getByRole("button", { name: "Discard" }).click();
  await page.waitForURL(exit === "project" ? otherUrl : exit === "close" ? project : /#\/w\/\d+$/);
  assert.deepEqual(writes, exit === "send" ? [server.origin + API_PATHS.uploads, server.origin + API_PATHS.pmSideChats(pm)] : []);
  assert.equal(await button("Keep editing").count(), 0);
  await page.goBack();
  await page.waitForURL(url);
  assert.equal(await memory.inputValue(), "");
});

void it("a late creation cannot discard a later memory edit", async t => {
  const { page, server, pm, draft, cover, button } = await coveredPanel(t, 1440, "memory");
  const memory = page.getByRole("textbox", { name: "Memory" });
  await memory.fill("- [rule] Edit A");
  const url = page.url();
  await cover();
  const path = server.origin + API_PATHS.pmSideChats(pm);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(path, async route => {
    await gate;
    await route.fallback();
  });
  const sent = page.waitForRequest(path);
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Discard" }).click();
  await sent;
  const response = page.waitForResponse(path);
  await button("Back to profile").click();
  await memory.fill("- [rule] Edit B");
  release();
  assert.ok((await response).ok());
  await button("Side chats, 3 open").waitFor();
  assert.equal(page.url(), url);
  assert.equal(await memory.inputValue(), "- [rule] Edit B");
});

void it("keeps the covered memory guard across a shell switch", async t => {
  const { page, cover, button, draft, writes } = await coveredPanel(t, 1440, "memory", true);
  const memory = page.getByRole("textbox", { name: "Memory" });
  await memory.fill("- [rule] Before resize");
  await cover();
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Back to Info").waitFor();
  assert.equal(await draft.getByRole("textbox").inputValue(), "New draft");
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  await button("Keep editing").click();
  assert.deepEqual(writes, []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Back to profile").click();
  assert.equal(await memory.inputValue(), "- [rule] Before resize");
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
    await page.getByRole("button", { name: "Show work panel" }).click();
    await page.getByRole("region", { name: "Needs you" }).getByRole("button", { name: /Review changes/ }).click();
    const log = page.locator("main [role=log]");
    await log.locator("[data-highlighted]").waitFor();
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
    await log.getByText("Loading…", { exact: true }).waitFor();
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
    await log.getByText("Load earlier messages", { exact: true }).waitFor();
    assert.notDeepEqual(await range(), indexes);
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    const after = await top();
    assert.ok(Math.abs(after - before) <= 1, JSON.stringify({ move, before, after }));
  }
});
