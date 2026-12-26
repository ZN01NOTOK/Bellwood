import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Locator, type Page, type Response, type Route } from "playwright";
import { API_PATHS, workerEventOf, type ConversationsLookup } from "../../src/shared/index.ts";
import { seedScenario, startIsolatedDaemon, type IsolatedDaemon } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";
import { SETTLE_MS } from "../../src/web/limits.ts";
import { fileVisitPaths, type Action } from "./side-chat-paths.ts";

const PROJECT_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const panel = (page: Page) => page.locator('[data-place="side"]');
const chatMenu = (page: Page) => panel(page).getByRole("heading", { level: 2 }).getByRole("button").click();
async function newChat(page: Page) {
  await chatMenu(page);
  await page.getByRole("menuitem", { name: "New side chat" }).click();
}

async function startSideChat(page: Page, message: string, cleanup: AsyncDisposableStack, fromMenu = false): Promise<number> {
  if (fromMenu) await newChat(page);
  else await page.getByRole("button", { name: "Side chat", exact: true }).click();
  const draft = page.getByRole("region", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill(message);
  return sendFirstMessage(page, draft, cleanup);
}

async function sendFirstMessage(page: Page, draft: Locator, cleanup: AsyncDisposableStack): Promise<number> {
  const created = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url().endsWith("/side-chats"));
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  const conversationId = await createdChat(page, await created, cleanup);
  await page.waitForURL(url => url.hash === `#/w/${conversationId}`);
  await panel(page).getByRole("group", { name: "Permission" }).getByRole("button", { name: "Send" }).waitFor();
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

function stagedImage(composer: Locator, name: string, mobile = false) {
  return composer.getByRole("list", { name: "Files to send" }).getByRole("button", { name: mobile ? "Preview " + name : name, exact: true });
}

async function stageImage(composer: Locator, name: string, mobile = false) {
  const buffer = readFileSync(new URL(name === "main.png" ? "../../src/web/public/icons/icon-512.png" : "../../src/web/public/icons/icon-192.png", import.meta.url));
  await composer.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer });
  return stagedImage(composer, name, mobile);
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
  const editor = page.getByRole("textbox", { name: "MEMORY.md" });
  if (memory) {
    await page.getByRole("button", { name: "MEMORY.md" }).click();
    await editor.fill("- [rule] Keep editing");
    await page.getByRole("button", { name: "Side chat", exact: true }).click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    assert.equal(await editor.inputValue(), "- [rule] Keep editing");
    assert.deepEqual(writes, []);
  }
  const main = page.locator('[data-place="chat"]').getByRole("textbox", { name: "Message", exact: true });
  await main.fill("PM only");
  await page.getByRole("button", { name: "Side chat", exact: true }).click();
  if (memory) await page.getByRole("button", { name: "Discard" }).click();
  const draft = page.getByRole("region", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill("Side only");
  const image = await stageImage(draft, "side.png");
  await image.waitFor();
  for (const back of [false, true]) {
    const dialog = await openSettings(page);
    await dialog.getByRole("button", { name: "Providers" }).click();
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
    await draft.getByRole("button", { name: "Back", exact: true }).click();
    await page.getByRole("button", { name: "MEMORY.md" }).waitFor();
    assert.equal(await main.inputValue(), "PM only");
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
  const browse = page.getByRole("button", { name: "Files", exact: true });
  const files = page.getByRole("region", { name: "Files", exact: true });
  const folder = files.getByRole("button", { name: "docs", expanded: true });
  const row = files.getByRole("button", { name, exact: true });
  const reader = page.getByRole("region", { name, exact: true });
  const draft = page.getByRole("region", { name: "Side chat", exact: true });
  const shot = (step: string) => screenshot(page, `${name}-${actions.join("-")}-${step}`);
  const atFiles = () => page.waitForURL(url => url.hash === `#/pm/${pm}/files`);
  const isDocument = name.endsWith(".md");
  let deleted = false;
  let message = `Discuss ${name}`;
  let chat: number | undefined;
  let source: string | undefined;

  async function checkDirectory() {
    await folder.waitFor();
    assert.equal(await folder.getAttribute("aria-expanded"), "true");
    await files.getByRole("button", { name: /^plan\.md/ }).waitFor();
    await row.waitFor({ state: deleted ? "detached" : "visible" });
    if (deleted) assert.equal(await row.count(), 0);
  }

  async function checkPreview() {
    if (isDocument) {
      await reader.getByText(body, { exact: true }).waitFor();
      return;
    }
    await reader.getByRole("img", { name, exact: true }).click();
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
    await reader.waitFor();
  }

  await browse.click();
  await files.getByRole("button", { name: "docs", exact: true }).click();
  await checkDirectory();
  await row.click();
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
        await panel(page).getByRole("button", { name: "Back", exact: true }).click();
        await atFiles();
        if (deleted) {
          await reader.getByText("This file was moved or deleted").waitFor();
          await reader.getByRole("button", { name: "Back to files" }).click();
          await checkDirectory();
        } else await checkPreview();
        break;
      case "finish":
        await reader.getByRole("button", { name: "Back to files" }).click();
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
    assert.equal(await page.locator("html").getAttribute("data-start-shell"), "mobile");
    await page.getByRole("button", { name: "Side chat", exact: true }).tap();
    const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
    await draft.getByRole("textbox").fill("Check touch targets");
    const created = page.waitForResponse(r => r.url().endsWith("/side-chats"));
    await draft.getByRole("button", { name: "Send", exact: true }).tap();
    const id = await createdChat(page, await created, cleanup);
    await page.waitForURL(url => url.hash === "#/w/" + id);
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
    const worker = page.getByRole("region", { name: "按厂商配置换会话阈值" });
    await worker.waitFor();
    await screenshot(page, "01-worker");
    await page.getByRole("button", { name: /^Side chat(?:$| \()/ }).click();
    const draft = page.getByRole("region", { name: "Side chat", exact: true });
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
    await draft.getByRole("button", { name: "Back", exact: true }).click();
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
      const worker = page.getByRole("region", { name: "按厂商配置换会话阈值" });
      await worker.waitFor();
      const main = page.locator('[data-place="chat"]').filter({ has: page.getByRole("button", { name: /^Side chat/ }) });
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
      const draft = page.getByRole("region", { name: "Side chat", exact: true });
      await draft.getByRole("textbox").fill("Discuss this picture");
      await screenshot(page, scenario + "-03-draft");
      assert.equal(creations(), 0);
      await using cleanup = new AsyncDisposableStack();
      if (send) {
        await sendFirstMessage(page, draft, cleanup);
        const back = page.getByRole("button", { name: "Back", exact: true });
        await back.waitFor();
        await screenshot(page, scenario + "-04-created");
        if (scenario === "removed-attachment") await main.getByRole("button", { name: "Remove main.png" }).click();
        await back.click();
      } else {
        await draft.getByRole("button", { name: "Back", exact: true }).click();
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
    await page.getByRole("button", { name: "MEMORY.md" }).click();
    const memory = page.getByRole("textbox", { name: "MEMORY.md" });
    await memory.fill("- [rule] Keep this edit");
    const main = page.locator('[data-place="chat"]');
    const input = main.getByRole("textbox");
    const fold = main.getByRole("group", { name: "Question" }).getByRole("button", { name: "Not now" });
    await fold.waitFor();
    await page.waitForTimeout(SETTLE_MS);
    await fold.click();
    await input.fill("Main text");
    const mainImage = await stageImage(main, "main.png");
    await mainImage.waitFor();
    const header = page.getByRole("button", { name: "Side chat", exact: true });
    await header.click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    assert.equal(await memory.inputValue(), "- [rule] Keep this edit");
    await header.click();
    await page.getByRole("button", { name: "Discard" }).click();
    const draft = page.getByRole("region", { name: "Side chat" });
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
    await draft.getByRole("button", { name: "Back", exact: true }).click();
    assert.equal(page.url(), source);
    await page.getByRole("button", { name: "MEMORY.md" }).waitFor();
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
    const main = page.locator('[data-place="chat"]');
    await main.getByRole("button", { name: "checklist.md" }).click();
    const original = page.getByRole("region", { name: "checklist.md" });
    await original.waitFor();
    await main.getByRole("button", { name: "Side chat", exact: true }).click();
    const draft = page.getByRole("region", { name: "Side chat", exact: true });
    const message = "Confirm renewal";
    await draft.getByRole("textbox").fill(message);
    let hold!: (request: Route) => void;
    const pending = new Promise<Route>(resolve => { hold = resolve; });
    await page.route("**/side-chats", hold, { times: 1 });
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    const route = await pending;
    await main.getByRole("button", { name: "cert-plan.md" }).click();
    const reader = page.getByRole("region", { name: "cert-plan.md" });
    const backToDraft = reader.getByRole("button", { name: "Back", exact: true });
    await backToDraft.waitFor();
    await reader.getByRole("button", { name: "Source", pressed: false }).click();
    const sourceMode = reader.getByRole("button", { name: "Source", pressed: true });
    await sourceMode.waitFor();
    await screenshot(page, "reader-pending");
    const response = page.waitForResponse(r => r.request() === route.request());
    await route.continue();
    const id = await createdChat(page, await response, cleanup);
    await checkFirstMessage(page, id, ids["pm.you"]!, message);
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    assert.equal(creations(), 1);
    await screenshot(page, "reader-created");
    assert.ok(await sourceMode.isVisible());
    assert.ok(await reader.getByRole("button", { name: "Back", exact: true }).isVisible());
    assert.equal(page.url(), source);
    await reader.getByRole("button", { name: "Back", exact: true }).click();
    await original.waitFor();
    await screenshot(page, "reader-closed");
    assert.equal(await draft.count(), 0);
    await main.getByRole("button", { name: "Side chat", exact: true }).click();
    await page.waitForURL(url => url.hash === "#/w/" + id);
    assert.equal(creations(), 1);
  });

  const senders = process.env.SIDE_CHAT_LEDGER_ONLY === "1" ? ["mobile", "side"] : ["side"];
  for (const sender of senders) {
    const moving = sender === "mobile";
    const cases = ["covered", "returned", "replaced", "failed", "direct", "text only", ...(moving ? ["alone", "lost reply"] : [])];
    for (const when of cases) await it(`create from ${sender} ${when}`, { timeout: 30000 }, async t => {
      await using cleanup = new AsyncDisposableStack();
      const page = await browser.newPage({ hasTouch: moving, isMobile: moving, serviceWorkers: "block", viewport: moving ? { width: 390, height: 844 } : { width: 1440, height: 900 }, deviceScaleFactor: 2 });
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
      const main = moving ? page.getByRole("main") : page.locator('[data-place="chat"]');
      await page.locator(moving ? 'html[data-start-shell="mobile"]' : 'html[data-start-shell="desktop"]').waitFor();
      const input = main.getByRole("textbox", { name: "Message", exact: true });
      const open = page.getByRole("button", { name: "Side chat", exact: true });
      const draft = page.getByRole("region", { name: "Side chat", exact: true });
      const side = draft.getByRole("textbox");
      const sideText = when === "returned" ? "Main text" : "Side text";
      await input.fill("Main text");
      const hasImage = when !== "text only";
      if (hasImage || !moving) await (await stageImage(main, "main.png", moving)).waitFor();
      if (!moving) {
        assert.equal(await main.getByRole("button", { name: "Move draft to side chat" }).count(), 0);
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
        if (moving) await submit.tap();
        else await submit.click();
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
      if (moving) {
        assert.ok(await main.locator(".composer-dock").getByRole("button", { name: "Send", exact: true }).isDisabled());
        assert.ok(await open.isDisabled());
      }
      const settings = !["direct", "alone"].includes(when) && !(moving && when === "failed");
      const covered = when === "covered" || when === "text only";
      const dialog = settings && !moving ? await openSettings(page) : null;
      if (settings && moving) {
        await page.goto(daemon.origin + "/#/settings");
        await page.getByRole("heading", { name: "Settings" }).waitFor();
      }
      const lost = when === "lost reply";
      const accepted = lost ? await route.fetch() : null;
      if (accepted) {
        assert.ok(accepted.ok());
        await route.fulfill({ status: 503, json: { error: "Unavailable" } });
      }
      let sendLocked = true;
      if (settings && !covered) {
        await page.goBack();
        await page.waitForURL(source);
        if (dialog) await dialog.waitFor({ state: "hidden" });
        if (!moving) assert.ok(await draft.locator(".t-send").isDisabled());
        else if (!lost) {
          sendLocked = await main.locator(".composer-dock").getByRole("button", { name: "Send", exact: true }).isDisabled();
          assert.ok(await submit.isDisabled());
        }
        if (when === "replaced") {
          if (moving) {
            await input.fill("Temporary");
            await input.fill("Main text");
            await (await stageImage(main, "new.png", true)).waitFor();
          } else {
            await draft.getByRole("button", { name: "Close", exact: true }).click();
            await open.click();
            await side.fill("New draft");
            await (await stageImage(draft, "new.png")).waitFor();
          }
        }
      }
      const retry = when === "failed" || lost;
      if (retry) {
        if (!lost) await route.fulfill({ status: 503, json: { error: "Unavailable" } });
        await (moving ? main : draft).getByRole("alert").waitFor();
        assert.equal(await input.inputValue(), "Main text");
        assert.ok(await stagedImage(main, "main.png", moving).isVisible());
        if (!moving) {
          assert.equal(await side.inputValue(), sideText);
          assert.ok(await stagedImage(draft, "side.png").isVisible());
        }
        route = await start();
      }
      const response = page.waitForResponse(r => r.request() === route.request());
      await route.continue();
      const id = await createdChat(page, await response, cleanup);
      if (accepted) assert.equal(id, (await accepted.json()).conversationId);
      await checkFirstMessage(page, id, pm, text);
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      if (dialog && covered) {
        assert.ok(await dialog.isVisible());
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
      }
      if (moving && covered) {
        await page.getByRole("heading", { name: "Settings" }).waitFor();
        await page.goBack();
        await page.waitForURL(source);
      }
      const navigate = !settings || retry;
      if (navigate) {
        await page.waitForURL(url => url.hash === "#/w/" + id);
        if (moving) {
          await page.goBack();
          await page.waitForURL(source);
        }
      } else assert.equal(page.url(), source);
      const replaced = when === "replaced";
      await input.waitFor();
      const original = stagedImage(main, "main.png", moving);
      if (moving) await original.waitFor({ state: "detached" });
      assert.equal(await input.inputValue(), moving && !replaced ? "" : "Main text");
      assert.equal(await original.count(), moving ? 0 : 1);
      if (moving && replaced) assert.ok(await stagedImage(main, "new.png", true).isVisible());
      if (moving) {
        assert.equal(await page.locator("html").getAttribute("data-start-shell"), "mobile");
        await page.getByRole("button", { name: "Side chats, 1 open" }).tap();
        await page.getByRole("list", { name: "Open side chats" }).getByRole("button").tap();
        await page.waitForURL(url => url.hash === "#/w/" + id);
      } else if (replaced) {
        assert.ok(await draft.isVisible(), "unsent side draft must stay open");
        assert.equal(await side.inputValue(), "New draft");
        assert.ok(await stagedImage(draft, "new.png").isVisible());
      } else {
        await draft.waitFor({ state: "hidden" });
        if (!navigate) await open.click();
        await page.waitForURL(url => url.hash === "#/w/" + id);
        assert.equal(await page.getByRole("button", { name: "Move draft to side chat" }).count(), 0);
        await newChat(page);
        assert.equal(await side.inputValue(), "");
        assert.equal(await stagedImage(draft, "side.png").count(), 0);
      }
      const attempt = [daemon.origin + API_PATHS.pmSideChats(pm)];
      if (hasImage) attempt.unshift(daemon.origin + API_PATHS.uploads);
      assert.deepEqual(writes, retry ? [...attempt, ...attempt] : attempt);
      assert.ok(sendLocked, "A pending move must still disable Send after returning from Settings");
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
    const end = action.startsWith("end") || action === "late";
    const cover = action === "end-draft" || action === "end-cancel";
    const path = end ? API_PATHS.endWorker(id) : API_PATHS.returnSideChat(id);
    const draft = page.getByRole("region", { name: "Side chat", exact: true });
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
    const editor = page.getByRole("dialog", { name: /^Send to / });
    const send = editor.getByRole("button", { name: "Send", exact: true });
    const summary = editor.getByRole("textbox", { name: "Summary" });
    const offer = panel(page).getByRole("group", { name: "Permission" }).getByRole("button", { name: "Send" });
    const request = () => page.waitForRequest(r => r.url().endsWith(path) && r.method() === "POST");
    const sent = page.waitForResponse(r => r.url().endsWith(path) && r.ok());
    try {
      if (end) {
        await panel(page).getByRole("button", { name: "More", exact: true }).click();
        await page.getByRole("menuitem", { name: "Close without sending" }).click();
      } else {
        await page.waitForTimeout(SETTLE_MS);
        await offer.click();
        assert.equal(await editor.getByRole("switch").getAttribute("aria-checked"), "true");
        await summary.fill("Only this summary");
        if (action === "send-draft") {
          await editor.getByRole("button", { name: "Close" }).click();
          await page.getByRole("button", { name: "Keep editing" }).click();
          assert.equal(await summary.inputValue(), "Only this summary");
          assert.equal(writes, 0);
        }
        const first = request();
        await send.click();
        const body = (await first).postDataJSON();
        assert.equal(body.summary, "Only this summary");
        assert.equal(body.endAfterSend, true);
        assert.ok(body.clientId);
        if (action === "retry") {
          await editor.getByRole("alert").waitFor();
          assert.equal(await summary.inputValue(), "Only this summary");
          const second = request();
          await send.click();
          assert.deepEqual((await second).postDataJSON(), body);
        }
      }
      await started;
      assert.equal(new URL(page.url()).hash, "#/w/" + id);
      if (!end) {
        assert.ok(await editor.getByRole("button", { name: "Close" }).isDisabled());
        assert.ok(await summary.isDisabled());
        const target = action === "send-settings" ? "Settings" : "Files";
        const box = await page.getByRole("button", { name: target, exact: true, includeHidden: true }).boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.keyboard.press("Escape");
        assert.ok(await editor.isVisible());
        assert.equal(await page.getByRole("dialog", { name: "Settings" }).count(), 0);
        assert.deepEqual(await page.evaluate("history.state"), visit);
        assert.equal(await summary.inputValue(), "Only this summary");
      } else if (action === "end-settings") {
        const dialog = await openSettings(page);
        await page.goBack();
        await dialog.waitFor({ state: "hidden" });
      } else if (cover) {
        await newChat(page);
        await draft.getByRole("textbox").fill("Keep this draft");
        await (await stageImage(draft, "new.png")).waitFor();
        if (action === "end-cancel") await draft.getByRole("button", { name: "Back", exact: true }).click();
        assert.deepEqual(await page.evaluate("history.state"), visit);
      } else if (action === "late") {
        await page.getByRole("button", { name: "Files", exact: true }).click();
        await page.getByRole("region", { name: "Files", exact: true }).waitFor();
      }
    } finally {
      release();
    }
    await (await sent).finished();
    if (action === "late") {
      await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
      assert.ok(await page.getByRole("region", { name: "Files", exact: true }).isVisible());
    } else {
      await editor.waitFor({ state: "hidden" });
      if (action === "end") {
        await page.waitForURL(source);
        await page.getByRole("region", { name: "按厂商配置换会话阈值" }).waitFor();
        await page.goForward();
      }
      await page.waitForURL(url => url.hash === "#/w/" + id);
      if (action === "end-draft") {
        assert.equal(await draft.getByRole("textbox").inputValue(), "Keep this draft");
        assert.ok(await stagedImage(draft, "new.png").isVisible());
        await draft.getByRole("button", { name: "Back" }).click();
      }
      await panel(page).getByText(/^Ended/).waitFor();
      assert.equal(await offer.count(), 0);
      await panel(page).getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Details" }).waitFor();
      assert.equal(await page.getByRole("menuitem", { name: "Close without sending" }).count(), 0);
      await page.keyboard.press("Escape");
      await panel(page).getByRole("button", { name: "Back" }).click();
      await page.waitForURL(source);
      if (cover) {
        await page.getByRole("button", { name: "Side chat", exact: true }).click();
        assert.equal(await draft.getByRole("textbox").inputValue(), "");
        assert.equal(await stagedImage(draft, "new.png").count(), 0);
        await draft.getByRole("button", { name: "Close", exact: true }).click();
        await page.waitForURL(url => url.hash === "#/c/" + ids["c.lin"]);
        assert.equal(await draft.count(), 0);
      }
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
    await chatMenu(page);
    const menu = page.getByRole("menu");
    const action = menu.getByRole("menuitem", { name: "New side chat" });
    await action.hover();
    const measure = (target: Locator) => target.evaluate(el => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      const { borderTopLeftRadius, borderBottomLeftRadius, backgroundColor } = el.ownerDocument.defaultView.getComputedStyle(el);
      return { left, right, top, bottom, borderTopLeftRadius, borderBottomLeftRadius, backgroundColor };
    });
    const checkFill = async (panel: Locator, item: Locator) => {
      const [box, row] = await Promise.all([measure(panel), measure(item)]);
      assert.equal(row.left - box.left, 6);
      assert.equal(box.right - row.right, 6);
      assert.equal(row.borderTopLeftRadius, "8px");
      assert.equal(row.borderBottomLeftRadius, "8px");
      assert.notEqual(row.backgroundColor, "rgba(0, 0, 0, 0)");
      assert.notEqual(row.backgroundColor, box.backgroundColor);
    };
    await checkFill(menu, action);
    const chat = menu.getByRole("menuitemradio");
    const { bottom, left, right, backgroundColor: resting } = await measure(chat);
    assert.equal(resting, "rgba(0, 0, 0, 0)");
    assert.equal(await chat.getAttribute("aria-checked"), "true");
    const actionTop = (await measure(action)).top;
    assert.ok(bottom < actionTop);
    await page.mouse.move(left + 1, bottom - 8);
    await checkFill(menu, chat);
    await page.mouse.move(right - 1, actionTop + 8);
    await checkFill(menu, action);
    await page.mouse.move(left + 1, bottom - 8);
    await checkFill(menu, chat);
    await page.keyboard.press("ArrowDown");
    await checkFill(menu, action.and(page.locator(":focus-visible")));
    assert.ok(await chat.evaluate(el => el.matches(":hover")));
    assert.equal((await measure(chat)).backgroundColor, resting);
    assert.equal(await chat.getAttribute("aria-checked"), "true");
    assert.ok(await chat.locator("svg").isVisible());
    await page.mouse.move(left + 4, bottom - 8);
    await checkFill(menu, chat);
    assert.equal((await measure(action)).backgroundColor, resting);
    await action.hover();
    await page.keyboard.press("ArrowUp");
    await checkFill(menu, chat.and(page.locator(":focus-visible")));
    assert.ok(await action.evaluate(el => el.matches(":hover")));
    assert.equal((await measure(action)).backgroundColor, resting);
    await page.keyboard.press("Escape");
    await openSettings(page);
    await page.getByRole("combobox", { name: "Theme" }).click();
    const list = page.getByRole("listbox");
    const light = list.getByRole("option", { name: "Light", exact: true });
    const dark = list.getByRole("option", { name: "Dark", exact: true });
    const system = list.getByRole("option", { name: "System", exact: true });
    await light.hover();
    await checkFill(list, light);
    await page.keyboard.press("Home");
    await checkFill(list, dark.and(page.locator(":focus-visible")));
    assert.ok(await light.evaluate(el => el.matches(":hover")));
    assert.equal((await measure(light)).backgroundColor, "rgba(0, 0, 0, 0)");
    assert.ok(await system.locator("svg").isVisible());
    await light.hover({ position: { x: 6, y: 8 } });
    await checkFill(list, light);
    assert.equal((await measure(dark)).backgroundColor, resting);
    assert.ok(await system.locator("svg").isVisible());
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
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.waitForURL(url => url.hash !== from);
      assert.equal(new URL(page.url()).hash, to);
    }
    await page.getByRole("region", { name: "按厂商配置换会话阈值" }).waitFor();
    const response = await page.request.get(daemon.origin + API_PATHS.conversationsLookup({ ids: [first, second] }));
    const { conversations }: ConversationsLookup = await response.json();
    assert.equal(conversations.length, 2);
    assert.ok(conversations.every(row => row.workerKind === "side_chat" && row.workerLine?.endedAt == null));
  });
});
