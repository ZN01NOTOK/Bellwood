import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { API_PATHS, workerEventOf, type ConversationsLookup } from "../../src/shared/index.ts";
import { seedScenario, startIsolatedDaemon, type IsolatedDaemon } from "../ui-polish/seed.ts";

async function startSideChat(page: Page, message: string): Promise<number> {
  await page.getByRole("button", { name: /^Side chat(?:$| \()/ }).click();
  const draft = page.getByRole("complementary", { name: "Side chat", exact: true });
  await draft.getByRole("textbox").fill(message);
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
    const editor = page.getByRole("region", { name: /^Send summary to / });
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
