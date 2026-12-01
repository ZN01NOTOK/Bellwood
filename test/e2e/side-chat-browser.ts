import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { API_PATHS, workerEventOf, type ConversationsLookup } from "../../src/shared/index.ts";
import { seedScenario, startIsolatedDaemon, type IsolatedDaemon } from "../ui-polish/seed.ts";

async function startSideChat(page: Page, message: string): Promise<number> {
  await page.getByRole("button", { name: /^Side chat(?:$| \()/ }).click();
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill(message);
  return sendFirstMessage(page, draft);
}

async function sendFirstMessage(page: Page, draft: Locator): Promise<number> {
  const created = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url().endsWith("/side-chats"));
  await draft.getByRole("button", { name: "Send", exact: true }).click();
  const response = await created;
  assert.ok(response.ok(), await response.text());
  const { conversationId } = await response.json();
  await page.waitForURL(url => url.hash === `#/w/${conversationId}`);
  await page.getByRole("button", { name: "Send to PM", exact: true }).waitFor();
  return conversationId;
}

async function stageImage(composer: Locator, name: string) {
  const buffer = readFileSync(new URL("../../src/web/public/icons/icon-192.png", import.meta.url));
  await composer.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer });
  return composer.getByRole("button", { name: `Preview ${name}` });
}

async function imageReader(page: Page, name: string) {
  const reader = page.getByRole("complementary", { name, exact: true });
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

async function screenshot(page: Page, step: string) {
  if (process.env.SIDE_CHAT_SCREENSHOTS) await page.screenshot({ path: join(process.env.SIDE_CHAT_SCREENSHOTS, step + ".png") });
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
    daemon = await startIsolatedDaemon({ home, repoRoot: process.cwd() });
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
    const id = await startSideChat(page, "Check touch targets");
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
    await reader.getByRole("button", { name: /^Back/ }).click();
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
    await it(`restores the main conversation image or its Worker (${scenario})`, async t => {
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
      await main.getByRole("button", { name: /^Side chat/ }).click();
      const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
      await draft.getByRole("textbox").fill("Discuss this picture");
      await screenshot(page, scenario + "-03-draft");
      assert.equal(creations(), 0);
      if (send) {
        await sendFirstMessage(page, draft);
        const back = page.getByRole("button", { name: "Back to previous panel" });
        await back.waitFor();
        await screenshot(page, scenario + "-04-created");
        if (scenario === "removed-attachment") await main.getByRole("button", { name: "Remove main.png" }).click();
        await back.click();
      } else {
        await draft.getByRole("button", { name: "Back to preview" }).click();
      }
      await page.waitForURL(url => url.hash === origin);
      await reader.or(worker).waitFor();
      await screenshot(page, scenario + "-05-first-back");
      t.diagnostic(`First Back at ${origin}: ${await reader.or(worker).getAttribute("aria-label")}, side-chat creation requests: ${creations()}`);
      assert.equal(creations(), send ? 1 : 0);
      if (scenario !== "removed-attachment") {
        await imageReader(page, "main.png");
        assert.equal(await image.getAttribute("src"), source);
        await reader.getByRole("button", { name: "Back to Worker" }).click();
      }
      await worker.waitFor();
      if (scenario !== "removed-attachment") await screenshot(page, scenario + "-06-second-back");
      assert.equal(new URL(page.url()).hash, origin);
      assert.equal(await composer.inputValue(), message);
      await thumbnail.waitFor({ state: scenario === "removed-attachment" ? "hidden" : "visible" });
      assert.equal(creations(), send ? 1 : 0);
    });
  }

  for (const scenario of ["unsent", "first-send", "deleted", "browse-again"] as const) {
    await it(`restores the project file browser (${scenario})`, async t => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      t.after(() => page.close());
      const creations = countCreations(page);
      const name = `project-${scenario}.png`;
      const file = join(root, "projects", "crawler", "docs", name);
      copyFileSync(new URL("../../src/web/public/icons/icon-192.png", import.meta.url), file);
      await page.goto(daemon.loginUrl);
      await page.goto(`${daemon.origin}/#/c/${ids["c.qing"]}`);
      await page.getByRole("button", { name: "Browse project files" }).click();
      const files = page.getByRole("complementary", { name: "Files", exact: true });
      await files.getByRole("button", { name: "docs", exact: true }).click();
      const folder = files.getByRole("navigation", { name: "Folder path" }).getByRole("button", { name: "docs" });
      await folder.waitFor();
      const row = files.getByRole("button").and(page.locator(`[title="${name}"]`));
      await row.click();
      const reader = await imageReader(page, name);
      const source = await reader.getByRole("img", { name }).getAttribute("src");
      assert.ok(source);
      await screenshot(page, `project-${scenario}-01-reader`);
      await page.getByRole("button", { name: /^Side chat/ }).click();
      const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
      await draft.getByRole("textbox").fill("Discuss the project image");
      await screenshot(page, `project-${scenario}-02-draft`);
      assert.equal(creations(), 0);
      if (scenario === "unsent") {
        await draft.getByRole("button", { name: /^Back/ }).click();
      } else {
        await sendFirstMessage(page, draft);
        await screenshot(page, `project-${scenario}-03-created`);
        if (scenario === "browse-again") {
          await page.getByRole("button", { name: "Browse project files" }).click();
          await files.getByRole("button", { name: "src", exact: true }).waitFor();
          assert.equal(creations(), 1);
          return;
        }
        if (scenario === "deleted") rmSync(file);
        await page.getByRole("button", { name: "Back to previous panel" }).click();
      }
      await page.waitForURL(url => url.hash === `#/pm/${ids["pm.qing"]}/files`);
      if (scenario !== "deleted") {
        await imageReader(page, name);
        assert.equal(await reader.getByRole("img", { name }).getAttribute("src"), source);
        await screenshot(page, `project-${scenario}-04-first-back`);
        await reader.getByRole("button", { name: "Back to files" }).click();
        await row.waitFor();
      }
      await folder.waitFor({ timeout: 5000 });
      assert.ok(await folder.isDisabled());
      await files.getByRole("button", { name: /^plan\.md/ }).waitFor();
      if (scenario === "deleted") assert.equal(await row.count(), 0);
      assert.equal(creations(), scenario === "unsent" ? 0 : 1);
      await screenshot(page, `project-${scenario}-05-directory`);
    });
  }

  await it("returns from two nested side chats to the original Worker one panel at a time", async t => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    t.after(() => page.close());
    const origin = `#/w/${ids["w.threshold"]}`;
    await page.goto(daemon.loginUrl);
    await page.goto(daemon.origin + "/" + origin);
    const first = await startSideChat(page, "First side chat");
    const second = await startSideChat(page, "Nested side chat");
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
