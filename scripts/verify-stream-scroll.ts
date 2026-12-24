import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, webkit, type Locator, type Page, type Route } from "playwright";
import { createLedger } from "../src/daemon/ledger/index.ts";
import { seedGraph } from "../src/daemon/ledger/task-graph-fixture.ts";
import { openDatabase } from "../src/daemon/store/index.ts";
import { makeEnv, waitUntil, type E2eEnv } from "../test/e2e/harness.ts";
import type { FakeStep } from "../test/fake-claude/fake-claude.ts";

function seed(env: E2eEnv) {
  const db = openDatabase(join(env.home, "state", "hub.sqlite"));
  const folder = join(env.dir, "project");
  mkdirSync(folder);
  let now = Date.now() - 60_000;
  const ledger = createLedger(db, { now: () => ++now, dataHome: env.home, userHome: env.dir, pmHomeRoot: join(env.home, "pm-home"), models: { current: () => null, availability: () => "available" } });
  try {
    const pm = ledger.createPm({ name: "Scroll review", persona: "", folder });
    const history = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const sender = i % 2 === 0 ? "user" : "agent";
        const text = sender === "user" ? `Review sample ${i}` : "The measured frame was stable.\n\n" + "Visible sample text for the virtual list. ".repeat(5 + i % 6);
        db.run("INSERT INTO messages(conversation_id,session_id,sender,kind,text,dedupe_key,created_at,updated_at) VALUES(?,?,?,'text',?,?,?,?)",
          pm.conversation.id, pm.sessionId, sender, text, `fixture-${i}`, ++now, now);
      }
    };
    history(0, 28);
    const { graph } = seedGraph(db, ledger, pm.sessionId, {
      specJson: JSON.stringify({ title: "Scroll acceptance", steps: [{ key: "plan", title: "Review checkpoint", brief: "Review the scroll position" }] }),
    }).data;
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: graph.nodes[0]!.activeWorkerId! });
    const { messageId } = ledger.hubCall(pm.sessionId, "ask", { graphId: graph.id, node: "plan", text: "Approve the scroll sample?", options: ["Approve", "Revise"] }).data;
    history(28, 54);
    return messageId;
  } finally {
    ledger.close();
    db.close();
  }
}

function streamCode(env: E2eEnv) {
  const lines = Array.from({ length: 1000 }, (_, i) => `const frame${i} = ${i};\n`);
  const parts = ["# Reading check\n\n```typescript\n" + lines.slice(0, 340).join(""), ...lines.slice(340), "```"];
  const steps: FakeStep[] = [];
  for (const text of parts) {
    steps.push({ raw: JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } }) }, { sleepMs: 35 });
  }
  env.setScript({ defaultTurn: { steps: [...steps, { text: parts.join("") }] } });
}

type Geometry = { scrollTop: number; scrollHeight: number; clientHeight: number };
const gap = (log: Locator) => log.evaluate(node => {
  const { scrollHeight, scrollTop, clientHeight } = node as unknown as Geometry;
  return scrollHeight - scrollTop - clientHeight;
});

async function expectVisibleCodeTail(log: Locator, line: string) {
  const code = log.locator("pre code").filter({ hasText: line });
  await code.waitFor({ state: "attached" });
  await waitUntil(`Visible code tail at ${line}`, async () => {
    const tail = await code.boundingBox();
    const viewport = await log.boundingBox();
    if (!tail || !viewport) return;
    const bottom = tail.y + tail.height;
    return bottom > viewport.y && bottom <= viewport.y + viewport.height && await gap(log) <= 2 || undefined;
  });
}

async function reading(page: Page, log: Locator, key: boolean) {
  const pre = log.locator("[data-streaming] pre");
  await pre.locator('span[style]').first().waitFor({ state: "attached" });
  const box = (await log.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (key) await page.mouse.click(x, y);
  else await page.mouse.move(x, y);
  const start = await waitUntil("Pinned at the end of a long code block", async () => {
    const rect = await pre.boundingBox();
    return rect && rect.y < box.y - box.height && await gap(log) <= 2 ? rect : undefined;
  });
  if (key) await page.keyboard.press("ArrowUp");
  else await page.mouse.wheel(0, -4);
  await page.waitForTimeout(750);
  const end = (await pre.boundingBox())!;
  assert(end.height > start.height, "The code block must grow during the gesture");
  assert(Math.abs(end.y - start.y) < box.height / 2, `Reading position shifted by ${end.y - start.y}px`);
  assert.equal(await log.locator("[data-stream-follow]").count(), 0);
}

async function jump(page: Page, log: Locator, id: number, cancel: boolean) {
  const card = log.locator(`[data-message-id="${id}"]`);
  assert.equal(await card.count(), 0);
  const checkpoint = page.getByRole("button", { name: /Review checkpoint, waiting on you/ });
  if (!await checkpoint.isVisible()) await page.getByRole("button", { name: /Show work panel/ }).click();
  if (cancel) {
    const older = "**/messages?before=*";
    let held: Route | undefined;
    await page.route(older, route => { held = route; });
    await checkpoint.click();
    const route = await waitUntil("Earlier page requested", () => held);
    await page.getByRole("button", { name: "Scroll to bottom" }).click();
    const [response] = await Promise.all([page.waitForResponse(older), route.continue()]);
    await response.finished();
    await page.waitForTimeout(350);
    assert.equal(await log.locator("[data-stream-follow]").count(), 1);
    await waitUntil("Following after pagination", async () => await gap(log) <= 2 || undefined);
    return;
  }
  await checkpoint.click();
  const note = card.locator("textarea");
  await note.waitFor();
  await page.waitForTimeout(350);
  const viewport = (await log.boundingBox())!;
  const target = (await card.boundingBox({ timeout: 2000 }))!;
  assert(Math.abs(target.y + target.height / 2 - viewport.y - viewport.height / 2) <= 2, "The first jump must center the card");
  const field = (await note.boundingBox())!;
  await page.mouse.click(field.x + field.width / 2, field.y + field.height / 2);
  await page.keyboard.type("Review note");
  assert.equal(await note.inputValue(), "Review note");
}

async function expectPinned(page: Page, log: Locator, label: string, streaming: boolean) {
  await page.waitForTimeout(500);
  await waitUntil(`Pinned after ${label}`, async () => await gap(log) <= 2 || undefined);
  assert.equal(await page.locator("[data-back-to-bottom]").count(), 0, `No back-to-bottom after ${label}`);
  if (streaming) assert.equal(await log.locator("[data-stream-follow]").count(), 1, `Following after ${label}`);
}

type Root = { ownerDocument: { documentElement: { style: { fontSize: string } } } };
const textSize = (log: Locator, size: string) => log.evaluate((node, value) => {
  (node as unknown as Root).ownerDocument.documentElement.style.fontSize = value;
}, size);

async function changeLayout(page: Page, log: Locator, streaming: boolean) {
  const panel = page.getByRole("button", { name: /(Show|Hide) work panel/ }).first();
  const changes: [string, () => Promise<unknown>][] = [
    ["toggling the work panel", () => panel.click()],
    ["toggling the work panel back", () => panel.click()],
    ["enlarging the text", () => textSize(log, "18px")],
    ["shrinking the window", () => page.setViewportSize({ width: 960, height: 560 })],
    ["restoring the text size", () => textSize(log, "")],
    ["enlarging the window", () => page.setViewportSize({ width: 1440, height: 900 })],
  ];
  for (const [label, change] of changes) {
    await change();
    await expectPinned(page, log, `${label}${streaming ? " mid-stream" : ""}`, streaming);
  }
}

async function verifyScroll(scenario: string) {
  const env = makeEnv();
  const engine = ["first-send", "webkit-card", "wheel", "key", "resize-webkit"].includes(scenario) ? webkit : chromium;
  const resizing = scenario.startsWith("resize-");
  const startDaemon = () => env.start({ env: { HOME: env.dir, USERPROFILE: env.dir } });
  const browser = await engine.launch();
  try {
    await (await startDaemon()).terminate();
    const id = seed(env);
    streamCode(env);
    const daemon = await startDaemon();
    const compact = { width: 960, height: 560 };
    const page = await browser.newPage({ viewport: scenario === "first-send" ? compact : { width: 1440, height: 900 }, hasTouch: true, serviceWorkers: "block" });
    await page.goto(`http://127.0.0.1:${daemon.port}/auth?token=${daemon.token}`);
    const log = page.getByRole("log", { name: "Messages" });
    await page.getByText("Scroll review", { exact: true }).first().click();
    if (!await log.count()) await page.getByText("Scroll review", { exact: true }).first().click();
    await log.waitFor();
    if (scenario === "mobile") await page.setViewportSize({ width: 390, height: 844 });
    if (engine === webkit && scenario !== "first-send" && !resizing) await page.setViewportSize(compact);
    if (scenario === "first-send" || resizing) {
      await log.getByText("Review sample 52", { exact: true }).waitFor({ state: "attached" });
      await waitUntil("History pinned before sending", async () => await gap(log) <= 2 || undefined);
    }
    if (resizing) await changeLayout(page, log, false);
    const editor = page.locator("textarea:visible").last();
    await editor.fill("Stream the code");
    await page.locator(".composer-frame").getByRole("button", { name: "Send", exact: true }).click();
    const code = log.locator("[data-streaming] pre code").filter({ hasText: "frame320" });
    await code.waitFor({ state: "attached" });
    if (scenario === "first-send") {
      for (const line of ["frame320", "frame400", "frame700"]) {
        await expectVisibleCodeTail(log, line);
        assert.equal(await log.locator("[data-stream-follow]").count(), 1);
      }
      await log.locator("pre code").filter({ hasText: "frame999" }).waitFor({ state: "attached" });
      await log.locator("[data-streaming]").waitFor({ state: "detached" });
      await expectVisibleCodeTail(log, "frame999");
      return;
    }
    if (resizing) {
      await expectVisibleCodeTail(log, "frame320");
      await changeLayout(page, log, true);
      await log.locator("[data-streaming]").waitFor({ state: "detached", timeout: 60_000 });
      await expectVisibleCodeTail(log, "frame999");
      return;
    }
    if (scenario === "webkit-card") {
      await editor.fill("Draft before jumping\n");
      await page.route("**/messages?before=*", async route => {
        await page.waitForTimeout(180);
        await route.continue();
      });
    }
    if (["wheel", "key", "wide"].includes(scenario)) {
      await reading(page, log, scenario === "key");
      if (scenario === "wide") {
        await page.mouse.wheel(0, await gap(log) - 24);
        await log.locator("[data-stream-follow]").waitFor({ state: "attached" });
        await waitUntil("Following again", async () => await gap(log) <= 2 || undefined);
      }
    } else {
      await jump(page, log, id, scenario === "cancel");
    }
  } finally {
    await browser.close();
    await env.cleanup();
  }
}

for (const scenario of ["first-send", "resize-webkit", "resize-chromium", "mobile", "webkit-card", "wheel", "key", "cancel", "wide"]) {
  await test(scenario, () => verifyScroll(scenario));
}
