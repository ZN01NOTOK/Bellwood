import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Locator, type Page, type Response, type Route } from "playwright";
import { API_PATHS, workerEventOf, type ConversationsLookup } from "../../src/shared/index.ts";
import { seedScenario, startIsolatedDaemon, type IsolatedDaemon } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";
import { fileVisitPaths, type Action } from "./side-chat-paths.ts";

const PROJECT_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function startSideChat(page: Page, message: string, cleanup: AsyncDisposableStack, fromMenu = false): Promise<number> {
  if (fromMenu) await page.getByRole("button", { name: "Side chats, 1 open", exact: true }).click();
  await page.getByRole("button", { name: fromMenu ? "New side chat" : "Side chat", exact: true }).click();
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill(message);
  return sendFirstMessage(page, draft, cleanup);
}

async function sendFirstMessage(page: Page, draft: Locator, cleanup: AsyncDisposableStack): Promise<number> {
  const created = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url().endsWith("/side-chats"));
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  const conversationId = await createdChat(page, await created, cleanup);
  await page.waitForURL(url => url.hash === `#/w/${conversationId}`);
  await page.getByRole("button", { name: "Send to PM", exact: true }).waitFor();
  return conversationId;
}

async function createdChat(page: Page, response: Response, cleanup: AsyncDisposableStack) {
  assert.ok(response.ok(), await response.text());
  const { conversationId } = await response.json();
  cleanup.defer(async () => {
    const origin = new URL(response.url()).origin;
    const ended = await page.request.post(origin + API_PATHS.endWorker(conversationId), { headers: { origin } });
    assert.ok(ended.ok(), await ended.text());
  });
  return conversationId;
}

async function stageImage(composer: Locator, name: string) {
  const buffer = readFileSync(new URL(name === "main.png" ? "../../src/web/public/icons/icon-512.png" : "../../src/web/public/icons/icon-192.png", import.meta.url));
  await composer.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer });
  return composer.getByRole("button", { name: `Preview ${name}` });
}

async function imageReader(page: Page, name: string) {
  const reader = page.getByRole("dialog", { name, exact: true });
  const image = reader.getByRole("img", { name, exact: true });
  await image.waitFor({ timeout: 5000 });
  await image.evaluate(node => (node as { decode(): Promise<void> }).decode());
  return reader;
}

function countCreations(page: Page) {
  let count = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/side-chats")) count++;
  });
  return () => count;
}

async function openSettings(page: Page) {
  await page.getByRole("button", { name: /^Settings/ }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor();
  return dialog;
}

async function checkSettingsDraft(page: Page, pm: number, memory: boolean) {
  const source = page.url();
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
  });
  const editor = page.getByRole("textbox", { name: "Memory", exact: true });
  if (memory) await editor.fill("- [rule] Keep editing");
  const main = page.getByRole("main").getByRole("textbox", { name: "Message", exact: true });
  await main.fill("PM only");
  await page.getByRole("button", { name: "Side chat", exact: true }).click();
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill("Side only");
  const image = await stageImage(draft, "side.png");
  await image.waitFor();
  for (const back of [false, true]) {
    const dialog = await openSettings(page);
    await dialog.getByRole("tab", { name: "Providers" }).click();
    await page.waitForURL(url => url.hash === "#/settings/providers");
    await page.keyboard.press("Tab");
    assert.ok(await dialog.locator(":focus").count());
    // Space would activate Close or Refresh when Tab lands on a button.
    await page.keyboard.type("settings");
    assert.ok(await dialog.locator(":focus").count());
    if (back) await page.goBack();
    else await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.waitForURL(source);
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await draft.isVisible());
    assert.equal(await draft.getByRole("textbox").inputValue(), "Side only");
    assert.ok(await image.isVisible());
    assert.equal(await main.inputValue(), "PM only");
    assert.deepEqual(writes, []);
  }
  if (memory) {
    await draft.getByRole("button", { name: "Back to profile" }).click();
    await page.getByRole("button", { name: "Close profile" }).click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    assert.equal(await editor.inputValue(), "- [rule] Keep editing");
    assert.deepEqual(writes, []);
  } else {
    await using cleanup = new AsyncDisposableStack();
    const id = await sendFirstMessage(page, draft, cleanup);
    assert.deepEqual(writes, [API_PATHS.uploads, API_PATHS.pmSideChats(pm)]);
    await checkFirstMessage(page, id, pm, "Side only");
  }
}

async function screenshot(page: Page, step: string) {
  if (process.env.SIDE_CHAT_SCREENSHOTS) await page.screenshot({ path: join(process.env.SIDE_CHAT_SCREENSHOTS, step + ".png") });
}

async function runFileVisit(page: Page, pm: number, file: string, name: string, body: string, actions: Action[]) {
  await using cleanup = new AsyncDisposableStack();
  const creations = countCreations(page);
  const browse = page.getByRole("button", { name: "Browse project files" });
  const files = page.getByRole("complementary", { name: "Files", exact: true });
  const folder = files.getByRole("navigation", { name: "Folder path" }).getByRole("button", { name: "docs" });
  const row = files.getByRole("button").and(page.locator(`[title="${name}"]`));
  const reader = page.getByRole("complementary", { name, exact: true });
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  const shot = (step: string) => screenshot(page, `${name}-${actions.join("-")}-${step}`);
  const atFiles = () => page.waitForURL(url => url.hash === `#/pm/${pm}/files`);
  const isDocument = name.endsWith(".md");
  let deleted = false;
  let message = `Discuss ${name}`;
  let chat: number | undefined;
  let source: string | undefined;

  async function checkDirectory() {
    await folder.waitFor();
    assert.ok(await folder.isDisabled());
    await files.getByRole("button", { name: /^plan\.md/ }).waitFor();
    await row.waitFor({ state: deleted ? "detached" : "visible" });
    if (deleted) assert.equal(await row.count(), 0);
  }

  async function checkPreview() {
    if (isDocument) {
      await reader.getByText(body, { exact: true }).waitFor();
      return;
    }
    // A modal image must be closed before the Side chat button is accessible.
    await checkDirectory();
    await row.click();
    const dialog = await imageReader(page, name);
    const src = await dialog.getByRole("img", { name }).getAttribute("src");
    assert.ok(src);
    source ??= src;
    assert.equal(src, source);
    const image = await page.request.get(new URL(src, page.url()).href);
    assert.ok(image.ok());
    assert.deepEqual(await image.body(), readFileSync(file));
    await shot("image");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await checkDirectory();
  }

  await browse.click();
  await files.getByRole("button", { name: "docs", exact: true }).click();
  await checkDirectory();
  if (isDocument) await row.click();
  await checkPreview();
  await shot("reader");
  for (const action of actions) {
    switch (action) {
      case "open":
      case "reopen":
        await page.getByRole("button", { name: /^Side chat/ }).click();
        assert.equal(await draft.getByRole("textbox").inputValue(), "");
        if (action === "reopen") message = `Revisit ${name}`;
        await draft.getByRole("textbox").fill(message);
        break;
      case "send":
        chat = await sendFirstMessage(page, draft, cleanup);
        await checkFirstMessage(page, chat, pm, message);
        break;
      case "delete":
        rmSync(file);
        deleted = true;
        break;
      case "back":
      case "discard":
        if (action === "back") await page.getByRole("button", { name: "Back to files" }).click();
        else await draft.getByRole("button", { name: "Back to files" }).click();
        await atFiles();
        if (deleted) await checkDirectory();
        else await checkPreview();
        break;
      case "finish":
        if (isDocument) await reader.getByRole("button", { name: "Back to files" }).click();
        await checkDirectory();
        break;
      case "browse":
        await browse.click();
        await atFiles();
        await files.getByRole("button", { name: "src", exact: true }).waitFor();
        break;
      default:
        assert.fail(`Unhandled file action: ${action satisfies never}`);
    }
    assert.equal(creations(), chat === undefined ? 0 : 1, action);
    await shot(action);
  }
}

async function checkFirstMessage(page: Page, chat: number, pm: number, text: string) {
  const response = await page.request.get(new URL(page.url()).origin + API_PATHS.conversationsLookup({ ids: [chat] }));
  assert.ok(response.ok());
  const { conversations }: ConversationsLookup = await response.json();
  const [created] = conversations;
  assert.ok(created?.workerKind === "side_chat");
  assert.equal(created.conversation.id, chat);
  assert.equal(created.conversation.pmId, pm);
  assert.deepEqual(created.messages.filter(m => m.sender === "user").map(m => m.text), [text]);
}

await describe("side chat in the workbench", async () => {
  let root: string;
  let daemon: IsolatedDaemon;
  let browser: Browser;
  let ids: Readonly<Record<string, number>>;

  before(async () => {
    root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "side-chat-"));
    const home = join(root, "data");
    ({ ids } = await seedScenario({ home, projectsDir: join(root, "projects"), scenario: "standard" }));
    if (process.env.SIDE_CHAT_LEDGER_ONLY === "1") {
      const server = await startSideChatServer(home);
      daemon = server;
      const conversationId = ids["c.lin"]!;
      const { messageId } = server.ledger.postUserMessage({ conversationId, clientId: "busy", text: "Working" });
      const { sessionId } = server.ledger.snapshot().sessions.find(s => s.conversationId === conversationId)!;
      for (const type of ["message.delivered", "message.processing"] as const) {
        server.ledger.applyDriverEvent(sessionId, { type, messageIds: [messageId], at: Date.now() });
      }
    } else daemon = await startIsolatedDaemon({ home, repoRoot: process.cwd() });
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    await daemon?.stop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  await it("tapping the edge of the close switch changes only the switch", async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    t.after(() => page.close());
    await page.goto(daemon.loginUrl);
    await page.goto(`${daemon.origin}/#/c/${ids["c.lin"]}`);
    await using cleanup = new AsyncDisposableStack();
    const id = await startSideChat(page, "Check touch targets", cleanup);
    await page.getByRole("button", { name: "Send to PM", exact: true }).tap();
    const editor = page.getByRole("region", { name: /^Send summary to / }).and(page.locator('[aria-busy="false"]'));
    const summary = "Keep this chat open";
    await editor.getByRole("textbox").fill(summary);
    await editor.getByRole("button", { name: "Send to PM & close" }).and(page.locator(":enabled")).waitFor();
    const toggle = editor.getByRole("switch", { name: "Close side chat after sending" });
    const box = await toggle.boundingBox();
    assert.ok(box);
    const pmConversation = ids["c.lin"]!;
    const persisted = async () => {
      const response = await page.request.get(daemon.origin + API_PATHS.conversationsLookup({ ids: [pmConversation, id] }));
      assert.ok(response.ok());
      const { conversations }: ConversationsLookup = await response.json();
      const worker = conversations.find(row => row.conversation.id === id);
      const pm = conversations.find(row => row.conversation.id === pmConversation);
      assert.ok(worker?.workerKind === "side_chat" && pm);
      const messages = pm.messages.filter(message => {
        const line = workerEventOf(message);
        return line?.event === "side_chat_returned" && line.workerConversationId === id;
      });
      return { messages: messages.length, open: worker.workerLine?.endedAt == null };
    };
    let submitted = 0;
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/return-to-pm")) submitted++;
    });
    let checked = true;
    for (const [dx, dy] of [[0, 21], [0, -21], [21, 0], [-21, 0], [0, 0]] as const) {
      checked = !checked;
      await page.touchscreen.tap(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
      const state = await persisted();
      assert.deepEqual({ submitted, ...state }, { submitted: 0, messages: 0, open: true });
      assert.equal(await toggle.getAttribute("aria-checked"), String(checked));
      assert.equal(await editor.getByRole("textbox").inputValue(), summary);
    }
    const sent = page.waitForResponse(response => response.url().endsWith("/return-to-pm"));
    await editor.getByRole("button", { name: "Send to PM", exact: true }).tap();
    assert.ok((await sent).ok());
    assert.deepEqual({ submitted, ...await persisted() }, { submitted: 1, messages: 1, open: true });
  });

  await it("previews a draft image and returns to the unsent text and attachment, then the Worker", async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    t.after(() => page.close());
    const creations = countCreations(page);
    await page.goto(daemon.loginUrl);
    await page.goto(`${daemon.origin}/#/w/${ids["w.threshold"]}`);
    const worker = page.getByRole("complementary", { name: "按厂商配置换会话阈值" });
    await worker.waitFor();
    await screenshot(page, "01-worker");
    await page.getByRole("button", { name: /^Side chat(?:$| \()/ }).click();
    const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
    const message = "Review this image before sending";
    await draft.getByRole("textbox").fill(message);
    const thumbnail = await stageImage(draft, "draft.png");
    await screenshot(page, "02-draft-image");
    await thumbnail.click();
    const reader = await imageReader(page, "draft.png");
    await screenshot(page, "03-draft-reader");
    await reader.getByRole("button", { name: "Close", exact: true }).click();
    assert.equal(await draft.getByRole("textbox").inputValue(), message);
    await thumbnail.waitFor();
    await screenshot(page, "04-returned-draft");
    await draft.getByRole("button", { name: "Back to Worker" }).click();
    await worker.waitFor();
    await screenshot(page, "05-returned-worker");
    await page.getByRole("button", { name: /^Side chat(?:$| \()/ }).click();
    assert.equal(await draft.getByRole("textbox").inputValue(), "");
    assert.equal(await thumbnail.count(), 0);
    assert.equal(creations(), 0);
  });

  for (const scenario of ["unsent", "first-send", "removed-attachment"] as const) {
    const send = scenario !== "unsent";
    await it(`returns to the Worker and checks the main conversation attachment (${scenario})`, async t => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      t.after(() => page.close());
      const creations = countCreations(page);
      const origin = `#/w/${ids["w.threshold"]}`;
      await page.goto(daemon.loginUrl);
      await page.goto(daemon.origin + "/" + origin);
      const worker = page.getByRole("complementary", { name: "按厂商配置换会话阈值" });
      await worker.waitFor();
      const main = page.getByRole("main").filter({ has: page.getByRole("button", { name: /^Side chat/ }) });
      const message = "Main conversation draft";
      const composer = main.getByRole("textbox", { name: "Message", exact: true });
      await composer.fill(message);
      const thumbnail = await stageImage(main, "main.png");
      await screenshot(page, scenario + "-01-worker");
      await thumbnail.click();
      const reader = await imageReader(page, "main.png");
      const image = reader.getByRole("img", { name: "main.png", exact: true });
      const source = await image.getAttribute("src");
      assert.ok(source);
      await screenshot(page, scenario + "-02-reader");
      await reader.getByRole("button", { name: "Close", exact: true }).click();
      await main.getByRole("button", { name: /^Side chat/ }).click();
      const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
      await draft.getByRole("textbox").fill("Discuss this picture");
      await screenshot(page, scenario + "-03-draft");
      assert.equal(creations(), 0);
      await using cleanup = new AsyncDisposableStack();
      if (send) {
        await sendFirstMessage(page, draft, cleanup);
        const back = page.getByRole("button", { name: "Back to previous panel" });
        await back.waitFor();
        await screenshot(page, scenario + "-04-created");
        if (scenario === "removed-attachment") await main.getByRole("button", { name: "Remove main.png" }).click();
        await back.click();
      } else {
        await draft.getByRole("button", { name: "Back to Worker" }).click();
      }
      await page.waitForURL(url => url.hash === origin);
      await worker.waitFor();
      await screenshot(page, scenario + "-05-first-back");
      assert.equal(creations(), send ? 1 : 0);
      if (scenario !== "removed-attachment") {
        await thumbnail.click();
        await imageReader(page, "main.png");
        assert.equal(await image.getAttribute("src"), source);
        await reader.getByRole("button", { name: "Close", exact: true }).click();
      }
      await worker.waitFor();
      if (scenario !== "removed-attachment") await screenshot(page, scenario + "-06-second-back");
      assert.equal(new URL(page.url()).hash, origin);
      assert.equal(await composer.inputValue(), message);
      await thumbnail.waitFor({ state: scenario === "removed-attachment" ? "hidden" : "visible" });
      assert.equal(creations(), send ? 1 : 0);
    });
  }

  for (const actions of fileVisitPaths()) {
    for (const kind of ["md", "png"] as const) {
      await it(`Files ${kind}: ${actions.join(" → ")}`, async t => {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        t.after(() => page.close());
        page.setDefaultTimeout(7000);
        const name = `project.${kind}`;
        const file = join(root, "projects", "crawler", "docs", name);
        const body = "Review crawler retry intervals";
        if (kind === "md") writeFileSync(file, `# ${body}\n`);
        else writeFileSync(file, PROJECT_PNG);
        await page.goto(daemon.loginUrl);
        await page.goto(`${daemon.origin}/#/c/${ids["c.qing"]}`);
        await runFileVisit(page, ids["pm.qing"]!, file, name, body, actions);
      });
    }
  }

  for (const memory of [false, true]) await it("Settings preserves a draft over " + (memory ? "Memory" : "PM"), async t => {
    const page = await browser.newPage({ serviceWorkers: "block" });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.goto(daemon.loginUrl);
    const pm = ids["pm.lin"]!;
    await page.goto(daemon.origin + (memory ? "/#/pm/" + pm + "/memory" : "/#/c/" + ids["c.lin"]));
    await checkSettingsDraft(page, pm, memory);
  });

  if (process.env.SIDE_CHAT_LEDGER_ONLY === "1") await it("main sends only to PM while a side draft covers Memory", async t => {
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.goto(daemon.loginUrl);
    const source = daemon.origin + "/#/pm/" + ids["pm.lin"] + "/memory";
    await page.goto(source);
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
    });
    const memory = page.getByRole("textbox", { name: "Memory" });
    await memory.fill("- [rule] Keep this edit");
    const main = page.getByRole("main").locator(".composer-dock");
    const input = main.getByRole("textbox");
    await input.fill("Main text");
    const mainImage = await stageImage(main, "main.png");
    await mainImage.waitFor();
    const header = page.getByRole("button", { name: "Side chat", exact: true });
    await header.click();
    const draft = page.getByRole("complementary", { name: "Side chat" });
    const side = draft.getByRole("textbox");
    await side.fill("Side text");
    const sideImage = await stageImage(draft, "side.png");
    await sideImage.waitFor();
    assert.deepEqual(writes, []);
    const path = API_PATHS.messages(ids["c.lin"]!);
    const send = main.getByRole("button", { name: "Send", exact: true });
    await page.route(url => url.pathname === API_PATHS.uploads, route => route.fulfill({ status: 500, json: { error: "internal_error" } }), { times: 1 });
    await send.click();
    await main.getByRole("alert").waitFor();
    assert.deepEqual(writes, [API_PATHS.uploads]);
    assert.equal(await input.inputValue(), "Main text");
    assert.ok(await mainImage.isVisible());
    assert.equal(await side.inputValue(), "Side text");
    assert.ok(await sideImage.isVisible());
    const upload = page.waitForResponse(r => new URL(r.url()).pathname === API_PATHS.uploads);
    const sent = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === path);
    await send.click();
    const file = await (await upload).json();
    assert.equal(file.name, "main.png");
    const response = await sent;
    assert.ok(response.ok());
    const body = response.request().postDataJSON();
    assert.ok(body.clientId);
    assert.deepEqual(body, { text: "Main text", attachmentIds: [file.id], clientId: body.clientId });
    await mainImage.waitFor({ state: "detached" });
    assert.equal(await input.inputValue(), "");
    assert.equal(await side.inputValue(), "Side text");
    assert.ok(await sideImage.isVisible());
    await screenshot(page, "main-sent");
    await draft.getByRole("button", { name: "Back to profile" }).click();
    assert.equal(page.url(), source);
    assert.equal(await memory.inputValue(), "- [rule] Keep this edit");
    assert.ok(await header.and(page.locator(":focus")).isVisible());
    assert.deepEqual(writes, [API_PATHS.uploads, API_PATHS.uploads, path]);
  });

  await it("keeps the attachment opened during side chat creation over the previous reader", { timeout: 30000 }, async t => {
    await using cleanup = new AsyncDisposableStack();
    const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.goto(daemon.loginUrl);
    const source = daemon.origin + "/#/c/" + ids["c.you"];
    await page.goto(source);
    const creations = countCreations(page);
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "回归核对清单" }).click();
    const original = page.getByRole("complementary", { name: "checklist.md" });
    await original.waitFor();
    await main.getByRole("button", { name: "Side chat", exact: true }).click();
    const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
    const message = "Confirm renewal";
    await draft.getByRole("textbox").fill(message);
    let hold!: (request: Route) => void;
    const pending = new Promise<Route>(resolve => { hold = resolve; });
    await page.route("**/side-chats", hold, { times: 1 });
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    const route = await pending;
    await main.getByRole("button", { name: "续期方案" }).click();
    const reader = page.getByRole("complementary", { name: "cert-plan.md" });
    const backToDraft = reader.getByRole("button", { name: "Back to side chat" });
    await backToDraft.waitFor();
    await reader.getByRole("button", { name: "Show source" }).click();
    const sourceMode = reader.getByRole("button", { name: "Show preview" });
    await sourceMode.waitFor();
    await screenshot(page, "reader-pending");
    const response = page.waitForResponse(r => r.request() === route.request());
    await route.continue();
    const id = await createdChat(page, await response, cleanup);
    await checkFirstMessage(page, id, ids["pm.you"]!, message);
    await backToDraft.waitFor({ state: "hidden" });
    assert.equal(creations(), 1);
    await screenshot(page, "reader-created");
    assert.ok(await sourceMode.isVisible());
    assert.ok(await reader.getByRole("button", { name: "Back to preview" }).isVisible());
    assert.equal(page.url(), source);
    await reader.getByRole("button", { name: "Close work panel" }).click();
    await original.waitFor();
    await screenshot(page, "reader-closed");
    assert.equal(await draft.count(), 0);
    await main.getByRole("button", { name: "Side chats, 1 open" }).click();
    await page.getByRole("list", { name: "Open side chats" }).getByRole("button").click();
    await page.waitForURL(url => url.hash === "#/w/" + id);
    assert.equal(creations(), 1);
  });

  const senders = process.env.SIDE_CHAT_LEDGER_ONLY === "1" ? ["mobile", "side"] : ["side"];
  for (const sender of senders) {
    const moving = sender === "mobile";
    const cases = ["covered", "returned", "replaced", "failed", "direct", "text only", ...(moving ? ["alone"] : [])];
    for (const when of cases) await it(`create from ${sender} ${when}`, { timeout: 30000 }, async t => {
      await using cleanup = new AsyncDisposableStack();
      const page = await browser.newPage({ hasTouch: moving, serviceWorkers: "block", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
      t.after(() => page.close());
      page.setDefaultTimeout(5000);
      await page.goto(daemon.loginUrl);
      const source = daemon.origin + "/#/c/" + ids["c.lin"];
      const pm = ids["pm.lin"]!;
      await page.goto(source);
      const writes: string[] = [];
      page.on("request", request => {
        if (request.method() === "POST") writes.push(request.url().split("?")[0]!);
      });
      const main = page.getByRole("main");
      const input = main.getByRole("textbox", { name: "Message", exact: true });
      const open = page.getByRole("button", { name: "Side chat", exact: true });
      const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
      const side = draft.getByRole("textbox");
      const sideText = when === "returned" ? "Main text" : "Side text";
      await input.fill("Main text");
      const hasImage = when !== "text only";
      if (hasImage || !moving) await (await stageImage(main, "main.png")).waitFor();
      assert.equal(await main.getByRole("button", { name: "Move draft to side chat" }).count(), 0);
      if (moving) {
        await page.setViewportSize({ width: 390, height: 844 });
      } else {
        if (when === "direct") await screenshot(page, "busy-main");
        await open.click();
        assert.equal(await side.inputValue(), "");
        await side.fill(sideText);
        if (hasImage) await (await stageImage(draft, "side.png")).waitFor();
        if (when === "direct") await screenshot(page, "dual");
      }
      assert.deepEqual(writes, []);
      const submit = moving ? main.getByRole("button", { name: "Move draft to side chat" })
        : draft.getByRole("button", { name: "Send", exact: true });
      const text = moving ? "Main text" : sideText;
      let clientId: string | undefined;
      async function start() {
        let hold!: (request: Route) => void;
        const pending = new Promise<Route>(resolve => { hold = resolve; });
        await page.route("**/side-chats", hold, { times: 1 });
        const uploaded = hasImage ? page.waitForResponse(r => new URL(r.url()).pathname === API_PATHS.uploads) : null;
        await submit.click();
        const attachmentIds: string[] = [];
        if (uploaded) {
          const file = await (await uploaded).json();
          assert.equal(file.name, moving ? "main.png" : "side.png");
          attachmentIds.push(file.id);
        }
        const route = await pending;
        const body = route.request().postDataJSON();
        clientId ??= body.clientId;
        assert.ok(clientId);
        assert.deepEqual(body, { initialText: text, attachmentIds, clientId });
        return route;
      }
      let route = await start();
      if (moving && when !== "alone") {
        await page.setViewportSize({ width: 1440, height: 900 });
        await open.click();
        await side.fill(sideText);
        await (await stageImage(draft, "side.png")).waitFor();
      }
      const dialog = ["direct", "alone"].includes(when) ? null : await openSettings(page);
      const covered = when === "covered" || when === "text only";
      if (dialog && !covered) {
        await page.goBack();
        await dialog.waitFor({ state: "hidden" });
        assert.ok(await (moving ? main.locator(".composer-dock").getByRole("button", { name: "Send", exact: true }) : submit).isDisabled());
        if (when === "replaced") {
          if (moving) {
            await input.fill("Temporary");
            await input.fill("Main text");
            await (await stageImage(main, "new.png")).waitFor();
          } else {
            await draft.getByRole("button", { name: /^Back/ }).click();
            await open.click();
            await side.fill("New draft");
            await (await stageImage(draft, "new.png")).waitFor();
          }
        }
      }
      if (when === "failed") {
        await route.fulfill({ status: 503, json: { error: "Unavailable" } });
        await (moving ? main : draft).getByRole("alert").waitFor();
        assert.equal(await input.inputValue(), "Main text");
        assert.equal(await side.inputValue(), sideText);
        assert.ok(await main.getByRole("button", { name: "Preview main.png" }).isVisible());
        assert.ok(await draft.getByRole("button", { name: "Preview side.png" }).isVisible());
        if (moving) {
          await draft.getByRole("button", { name: /^Back/ }).click();
          await page.setViewportSize({ width: 390, height: 844 });
        }
        route = await start();
      }
      const response = page.waitForResponse(r => r.request() === route.request());
      await route.continue();
      const id = await createdChat(page, await response, cleanup);
      await checkFirstMessage(page, id, pm, text);
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      if (dialog && covered) {
        assert.ok(await dialog.isVisible());
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
      }
      const navigate = moving ? ["alone", "failed"].includes(when) : when === "direct" || when === "failed";
      if (navigate) await page.waitForURL(url => url.hash === "#/w/" + id);
      else assert.equal(page.url(), source);
      if (moving && navigate) await page.setViewportSize({ width: 1440, height: 900 });
      const replaced = when === "replaced";
      if (moving) await main.getByRole("button", { name: "Preview main.png" }).waitFor({ state: "detached" });
      assert.equal(await input.inputValue(), moving && !replaced ? "" : "Main text");
      assert.equal(await main.getByRole("button", { name: "Preview main.png" }).count(), moving ? 0 : 1);
      if (moving && replaced) assert.ok(await main.getByRole("button", { name: "Preview new.png" }).isVisible());
      if (moving && !navigate || !moving && replaced) {
        assert.ok(await draft.isVisible(), "unsent side draft must stay open");
        assert.equal(await side.inputValue(), moving ? sideText : "New draft");
        assert.ok(await draft.getByRole("button", { name: moving ? "Preview side.png" : "Preview new.png" }).isVisible());
        if (moving && when === "direct") {
          await screenshot(page, "retained-side");
          await page.getByRole("button", { name: "Side chats, 1 open" }).click();
          await page.getByRole("list", { name: "Open side chats" }).getByRole("button").click();
          await page.waitForURL(url => url.hash === "#/w/" + id);
        }
      } else if (!moving) {
        await draft.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "Side chats, 1 open" }).click();
        assert.equal(await page.getByRole("button", { name: "Move draft to side chat" }).count(), 0);
        await page.getByRole("button", { name: "New side chat" }).click();
        assert.equal(await side.inputValue(), "");
        assert.equal(await draft.getByRole("button", { name: "Preview side.png" }).count(), 0);
      }
      const attempt = [daemon.origin + API_PATHS.pmSideChats(pm)];
      if (hasImage) attempt.unshift(daemon.origin + API_PATHS.uploads);
      assert.deepEqual(writes, when === "failed" ? [...attempt, ...attempt] : attempt);
    });
  }

  for (const action of ["end", "retry", "late", "end-draft", "send-draft", "end-cancel", "end-settings", "send-settings"]) await it("side chat exit " + action, async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.goto(daemon.loginUrl);
    const source = daemon.origin + "/#/w/" + ids["w.threshold"];
    await page.goto(source);
    await using cleanup = new AsyncDisposableStack();
    const id = await startSideChat(page, "Review details", cleanup);
    const end = action.startsWith("end");
    const cover = action.endsWith("-draft") || action === "end-cancel";
    const path = end ? API_PATHS.endWorker(id) : API_PATHS.returnSideChat(id);
    const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
    const visit = await page.evaluate("history.state");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let begin!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    let writes = 0;
    const unexpected: string[] = [];
    await page.route(/\/(messages|end|side-chats|return-to-pm)$/, route => {
      if (route.request().method() !== "POST") return route.continue();
      unexpected.push(route.request().url());
      return route.abort();
    });
    await page.route("**" + path, async route => {
      writes++;
      if (action === "retry" && writes === 1) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
      begin();
      await gate;
      await route.continue();
    });
    let done: Promise<unknown>;
    try {
      if (end) await page.getByRole("button", { name: "Close without sending" }).click();
      else {
        await page.getByRole("button", { name: "Send to PM", exact: true }).click();
        const editor = page.getByRole("region", { name: /^Send summary to / });
        const send = editor.getByRole("button", { name: "Send to PM & close" });
        await editor.getByRole("textbox").fill("Only this summary");
        await send.click();
        if (action === "retry") {
          await editor.getByRole("alert").waitFor();
          assert.equal(await editor.getByRole("textbox").inputValue(), "Only this summary");
          await send.click();
        }
      }
      await started;
      assert.equal(new URL(page.url()).hash, "#/w/" + id);
      if (action.endsWith("-settings")) {
        const dialog = await openSettings(page);
        if (end) {
          await page.goBack();
          await dialog.waitFor({ state: "hidden" });
        }
      } else if (cover) {
        await page.getByRole("button", { name: "Side chats, 1 open" }).click();
        await page.getByRole("button", { name: "New side chat" }).click();
        await draft.getByRole("textbox").and(page.locator(":focus")).waitFor();
        await draft.getByRole("textbox").fill("Keep this draft");
        await (await stageImage(draft, "new.png")).waitFor();
        if (action === "end-cancel") await draft.getByRole("button", { name: "Back to Worker" }).click();
        assert.deepEqual(await page.evaluate("history.state"), visit);
      } else if (action === "late") {
        await page.getByRole("button", { name: "Browse project files" }).click();
        await page.getByRole("complementary", { name: "Files", exact: true }).waitFor();
      }
      done = page.waitForResponse(r => r.url().endsWith(path) && r.ok()).then(response => response.finished());
    } finally {
      release();
    }
    await done;
    if (action.endsWith("-settings")) {
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      if (!end) await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: "Back to previous panel" }).waitFor();
      assert.equal(new URL(page.url()).hash, "#/w/" + id);
      assert.equal(await page.getByRole("button", { name: "Close without sending" }).count(), 0);
    } else if (cover) {
      await page.getByRole("button", { name: "Side chat", exact: true }).waitFor();
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      assert.equal(new URL(page.url()).hash, "#/w/" + id);
      if (action !== "end-cancel") {
        assert.equal(await draft.getByRole("textbox").inputValue(), "Keep this draft");
        assert.ok(await draft.getByRole("button", { name: "Preview new.png" }).isVisible());
        await draft.getByRole("button", { name: "Back to Worker" }).click();
      }
      await page.getByRole("button", { name: "Back to previous panel" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Close without sending" }).count(), 0);
      await page.getByRole("button", { name: "Side chat", exact: true }).click();
      assert.equal(await draft.getByRole("textbox").inputValue(), "");
      assert.equal(await draft.getByRole("button", { name: "Preview new.png" }).count(), 0);
      await draft.getByRole("button", { name: "Hide work panel" }).click();
      await page.waitForURL(url => url.hash === "#/c/" + ids["c.lin"]);
      assert.equal(await draft.count(), 0);
    } else if (action === "late") {
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      assert.ok(await page.getByRole("complementary", { name: "Files", exact: true }).isVisible());
    } else {
      await page.waitForURL(source);
      await page.getByRole("complementary", { name: "按厂商配置换会话阈值" }).waitFor();
      await page.goForward();
      await page.waitForURL(url => url.hash === "#/w/" + id);
      await page.getByRole("button", { name: "Back to previous panel" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Send to PM", exact: true }).count(), 0);
    }
    assert.equal(writes, action === "retry" ? 2 : 1);
    assert.deepEqual(unexpected, []);
  });

  await it("fills desktop menus to both edges on hover and keyboard focus", async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    t.after(() => page.close());
    await page.goto(daemon.loginUrl);
    await page.goto(daemon.origin + "/#/c/" + ids["c.lin"]);
    await using cleanup = new AsyncDisposableStack();
    await startSideChat(page, "A long title ".repeat(8), cleanup);
    await page.getByRole("button", { name: "Side chats, 1 open" }).click();
    const menu = page.getByRole("dialog", { name: "Side chats" });
    const action = menu.getByRole("button", { name: "New side chat" });
    await action.hover();
    const measure = (target: Locator) => target.evaluate(el => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      const { borderTopLeftRadius, borderBottomLeftRadius, backgroundColor } = el.ownerDocument.defaultView.getComputedStyle(el);
      return { left, right, top, bottom, borderTopLeftRadius, borderBottomLeftRadius, backgroundColor, keyboard: el.matches(":focus-visible") };
    });
    const checkFill = async (panel: Locator, item: Locator) => {
      const [box, row] = await Promise.all([measure(panel), measure(item)]);
      assert.equal(row.left, box.left);
      assert.equal(row.right, box.right);
      assert.equal(row.borderTopLeftRadius, row.keyboard && row.top === box.top ? box.borderTopLeftRadius : "0px");
      assert.equal(row.borderBottomLeftRadius, row.keyboard && row.bottom === box.bottom ? box.borderBottomLeftRadius : "0px");
      assert.notEqual(row.backgroundColor, "rgba(0, 0, 0, 0)");
      assert.notEqual(row.backgroundColor, box.backgroundColor);
    };
    await checkFill(menu, action);
    const chat = menu.getByRole("list").getByRole("button");
    const { bottom, left, backgroundColor: resting } = await measure(chat);
    assert.equal(bottom, (await measure(action)).top);
    await page.mouse.move(left + 1, bottom - 1);
    await checkFill(menu, chat);
    await page.mouse.move(left + 1, bottom);
    await checkFill(menu, action);
    await page.mouse.move(left + 1, bottom - 1);
    await checkFill(menu, chat);
    await page.keyboard.press("Tab");
    await checkFill(menu, action.and(page.locator(":focus-visible")));
    assert.ok(await chat.evaluate(el => el.matches(":hover")));
    assert.equal((await measure(chat)).backgroundColor, resting);
    await action.hover();
    await page.keyboard.press("Shift+Tab");
    await checkFill(menu, chat.and(page.locator(":focus-visible")));
    assert.ok(await action.evaluate(el => el.matches(":hover")));
    assert.equal((await measure(action)).backgroundColor, resting);
    await page.keyboard.press("Escape");
    await openSettings(page);
    await page.getByRole("combobox", { name: "Theme" }).click();
    const list = page.getByRole("listbox");
    const light = list.getByRole("option", { name: "Light", exact: true });
    await light.hover();
    await checkFill(list, light);
    await page.keyboard.press("Home");
    await checkFill(list, list.getByRole("option", { name: "Dark", exact: true }).and(page.locator(":focus-visible")));
    assert.equal((await measure(light)).backgroundColor, "rgba(0, 0, 0, 0)");
  });

  await it("returns from two nested side chats to the original Worker one panel at a time", async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    t.after(() => page.close());
    const origin = `#/w/${ids["w.threshold"]}`;
    await page.goto(daemon.loginUrl);
    await page.goto(daemon.origin + "/" + origin);
    await using cleanup = new AsyncDisposableStack();
    const first = await startSideChat(page, "First side chat", cleanup);
    const second = await startSideChat(page, "Nested side chat", cleanup, true);
    for (const [from, to] of [[`#/w/${second}`, `#/w/${first}`], [`#/w/${first}`, origin]] as const) {
      await page.getByRole("button", { name: "Back to previous panel" }).click();
      await page.waitForURL(url => url.hash !== from);
      assert.equal(new URL(page.url()).hash, to);
    }
    await page.getByRole("complementary", { name: "按厂商配置换会话阈值" }).waitFor();
    const response = await page.request.get(daemon.origin + API_PATHS.conversationsLookup({ ids: [first, second] }));
    const { conversations }: ConversationsLookup = await response.json();
    assert.equal(conversations.length, 2);
    assert.ok(conversations.every(row => row.workerKind === "side_chat" && row.workerLine?.endedAt == null));
  });
});
