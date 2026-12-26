import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { API_PATHS, type CreatePmResponse } from "../src/shared/api.ts";
import type { StateSnapshot } from "../src/shared/index.ts";
import { waitUntil } from "../test/e2e/harness.ts";
import { verifyMessagePaint } from "../test/e2e/message-paint.ts";
import { VERIFY_SMOKE_STEP_TIMEOUT_MS } from "../src/shared/limits.ts";
import { withVerifyTimeout, type VerifyStepContext } from "./verify-diagnostics.ts";

const CHAT_COMPOSER_FRAME_SELECTOR = "#workbench #chat .t-box";
export const COMPOSER_CHAT_TEXTAREA_SELECTOR = `${CHAT_COMPOSER_FRAME_SELECTOR} textarea[aria-label="Message"]`;
const ACTION_TIMEOUT = { timeout: VERIFY_SMOKE_STEP_TIMEOUT_MS };

interface BrowserTextarea {
  value: string;
  clientHeight: number;
  clientWidth: number;
  scrollHeight: number;
  scrollWidth: number;
  selectionStart: number;
  selectionEnd: number;
  ownerDocument: {
    activeElement: unknown;
    defaultView: { getComputedStyle(el: unknown): { getPropertyValue(name: string): string } };
    createElement(tag: "canvas"): { getContext(type: "2d"): { font: string; measureText(text: string): { width: number } } };
  };
}

const geometry = (box: Locator) => box.evaluate((node) => {
  const el = node as unknown as BrowserTextarea;
  const style = el.ownerDocument.defaultView.getComputedStyle(el);
  return {
    multiline: el.clientHeight > Math.ceil(Number.parseFloat(style.getPropertyValue("line-height"))),
    focused: el.ownerDocument.activeElement === el,
    caret: [el.selectionStart, el.selectionEnd],
    height: el.clientHeight,
    sizing: style.getPropertyValue("field-sizing"),
    fontSize: Number.parseFloat(style.getPropertyValue("font-size")),
    width: el.clientWidth,
    scrollHeight: el.scrollHeight,
    scrollWidth: el.scrollWidth,
  };
}, undefined, ACTION_TIMEOUT);

function assertSingleRow(size: Awaited<ReturnType<typeof geometry>>, height: number): void {
  assert.equal(size.multiline, false, "The draft did not return to one row");
  assert.equal(size.height, height, "Single row changed height");
  assert.notEqual(size.sizing, "content", "The single row uses intrinsic text sizing");
  assert(size.scrollHeight <= size.height && size.scrollWidth <= size.width,
    `Text overflowed the single row: ${size.scrollWidth}×${size.scrollHeight}px in ${size.width}×${size.height}px`);
}

// Aim the last W across the edge, clear of the composer's single-row safety margin on either side.
async function wrapPrefix(box: Locator): Promise<string> {
  return box.evaluate((node) => {
    const el = node as unknown as BrowserTextarea;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const context = el.ownerDocument.createElement("canvas").getContext("2d");
    context.font = ["font-style", "font-weight", "font-size", "font-family"].map((key) => style.getPropertyValue(key)).join(" ");
    const width = context.measureText("W").width;
    const distance = (prefix: string) => Math.abs((el.clientWidth - context.measureText(prefix).width) % width - width / 2);
    return ["", "i", "ii", "iii", "界", "界界"].sort((a, b) => distance(a) - distance(b))[0]!;
  }, undefined, ACTION_TIMEOUT);
}

async function verifySoftWrap(page: Page, box: Locator, singleHeight: number, engine: string, outDir: string): Promise<void> {
  const frame = page.locator(CHAT_COMPOSER_FRAME_SELECTOR);
  const prefix = await wrapPrefix(box);
  await box.fill(prefix + "W".repeat(Math.floor((await geometry(box)).width / 24)), ACTION_TIMEOUT);
  let length = (await box.inputValue(ACTION_TIMEOUT)).length;
  for (; length < 180; length++) {
    assertSingleRow(await geometry(box), singleHeight);
    await box.press("W", ACTION_TIMEOUT);
    if ((await geometry(box)).multiline) break;
  }
  assert(length < 180, "Typing never crossed the soft wrap boundary");
  const single = prefix + "W".repeat(length - prefix.length);
  assert.equal(await box.inputValue(ACTION_TIMEOUT), single + "W");
  const wrapped = await geometry(box);
  assert(wrapped.multiline && wrapped.height > singleHeight, "The draft did not wrap");
  assert(wrapped.scrollHeight <= wrapped.height && wrapped.scrollWidth <= wrapped.width, "Text overflowed after the composer switched rows");
  assert(wrapped.focused);
  assert.deepEqual(wrapped.caret, [length + 1, length + 1]);
  await frame.screenshot({ path: join(outDir, `composer-${engine}-wrapped.png`), ...ACTION_TIMEOUT });
  await box.press("Backspace", ACTION_TIMEOUT);
  assertSingleRow(await geometry(box), singleHeight);
  assert.equal(await box.inputValue(ACTION_TIMEOUT), single);
  const after = await geometry(box);
  assert(after.focused);
  assert.deepEqual(after.caret, [length, length]);
  await frame.screenshot({ path: join(outDir, `composer-${engine}-single.png`), ...ACTION_TIMEOUT });
  console.log(`PASS ${engine}: typing wraps at ${length + 1} characters and Backspace restores one row and the caret`);
}

async function verifyTextPaste(page: Page, box: Locator, singleHeight: number, engine: string): Promise<void> {
  const text = "Paste keeps the complete draft and wraps it. ".repeat(60);
  await box.fill("", ACTION_TIMEOUT);
  if (engine === "Chromium") {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate((value) => {
      const { navigator } = globalThis as unknown as { navigator: { clipboard: { writeText(text: string): Promise<void> } } };
      return navigator.clipboard.writeText(value);
    }, text);
    await box.press("ControlOrMeta+V", ACTION_TIMEOUT);
    await page.waitForFunction(({ selector, expected }) => {
      const { document } = globalThis as unknown as { document: { querySelector(s: string): BrowserTextarea | null } };
      return document.querySelector(selector)?.value === expected;
    }, { selector: COMPOSER_CHAT_TEXTAREA_SELECTOR, expected: text }, ACTION_TIMEOUT);
  } else {
    const pasteAllowed = await box.evaluate((node, value) => {
      interface Transfer { setData(type: string, value: string): void }
      const { DataTransfer, ClipboardEvent } = globalThis as unknown as {
        DataTransfer: new () => Transfer;
        ClipboardEvent: new (type: string, init: { clipboardData: Transfer; bubbles: boolean; cancelable: boolean }) => unknown;
      };
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      const el = node as unknown as { dispatchEvent(event: unknown): boolean };
      return el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, text, ACTION_TIMEOUT);
    assert(pasteAllowed, "The composer canceled a text paste");
    await page.keyboard.insertText(text);
  }
  assert.equal(await box.inputValue(ACTION_TIMEOUT), text);
  const tall = await geometry(box);
  const maxHeight = Math.round(page.viewportSize()!.height * 0.4);
  assert(tall.multiline && tall.height === maxHeight && tall.scrollHeight > tall.height, "Pasted draft did not grow to the scrollable height limit");
  await box.press("ControlOrMeta+A", ACTION_TIMEOUT);
  await box.press("Backspace", ACTION_TIMEOUT);
  assert.equal(await box.inputValue(ACTION_TIMEOUT), "");
  assertSingleRow(await geometry(box), singleHeight);
  console.log(`PASS ${engine}: paste reaches the height cap, scrolls, and clears back to one row`);
}

export async function verifyPlaceholderRepaint(page: Page, engine: "Chromium" | "WebKit"): Promise<void> {
  // Each engine posts a real message. A separate project keeps the smoke round trip and restart digest independent.
  using folder = mkdtempDisposableSync(join(tmpdir(), "bellwood-paint-"));
  const origin = new URL(page.url()).origin;
  const response = await page.request.post(origin + API_PATHS.pms, {
    headers: { origin }, data: { name: engine + " paint", persona: "", folder: folder.path },
  });
  assert.equal(response.status(), 201);
  const { conversationId } = await response.json() as CreatePmResponse;
  await page.goto(origin + "/#/c/" + conversationId, ACTION_TIMEOUT);
  const box = page.locator(COMPOSER_CHAT_TEXTAREA_SELECTOR).and(page.getByPlaceholder("Message " + engine + " paint", { exact: true }));
  await box.fill("History", ACTION_TIMEOUT);
  await box.press("Enter", ACTION_TIMEOUT);
  await page.locator("#chat [data-message-id]:has(.t-message-foot) .t-code").getByText("verified", { exact: true }).waitFor(ACTION_TIMEOUT);
  await box.waitFor(ACTION_TIMEOUT);
  await verifyMessagePaint(page);
  await waitUntil(engine + " paint reply", async () => {
    const state = await page.request.get(origin + API_PATHS.state, ACTION_TIMEOUT);
    assert.equal(state.status(), 200);
    const { conversations } = await state.json() as StateSnapshot;
    const sent = conversations.find(c => c.conversation.id === conversationId)?.messages.filter(m => m.sender === "user");
    if (!sent || sent.length < 2) return undefined;
    assert.deepEqual(sent.map(m => m.text), ["History", "hi"]);
    return sent.every(m => m.status === "replied") ? true : undefined;
  }, VERIFY_SMOKE_STEP_TIMEOUT_MS);
  console.log(`PASS ${engine}: full placeholder and stable caret after sending hi`);
}

async function verifyComposition(page: Page, box: Locator, singleHeight: number, engine: string, outDir: string): Promise<void> {
  const frame = page.locator(CHAT_COMPOSER_FRAME_SELECTOR);
  await box.fill("草稿：", ACTION_TIMEOUT);
  const before = await geometry(box);
  const marked = "组字期间保留原来的输入框位置。".repeat(10);
  await box.dispatchEvent("compositionstart", { bubbles: true, data: "" }, ACTION_TIMEOUT);
  await page.keyboard.insertText(marked);
  await box.dispatchEvent("compositionupdate", { bubbles: true, data: marked }, ACTION_TIMEOUT);
  assert.equal(await box.inputValue(ACTION_TIMEOUT), `草稿：${marked}`);
  const during = await geometry(box);
  assert.equal(during.multiline, false, "Marked text moved the controls before composition ended");
  assert.equal(during.height, singleHeight);
  assert.equal(during.width, before.width);
  assert(during.focused);
  await box.dispatchEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }, ACTION_TIMEOUT);
  assert.equal(await box.inputValue(ACTION_TIMEOUT), `草稿：${marked}`, "Candidate confirmation sent the draft");
  await frame.screenshot({ path: join(outDir, `composer-${engine}-composing.png`), ...ACTION_TIMEOUT });
  await box.dispatchEvent("compositionend", { bubbles: true, data: marked }, ACTION_TIMEOUT);
  const after = await geometry(box);
  assert(after.multiline && after.focused);
  assert(after.height > during.height && after.scrollHeight <= after.height, "The confirmed text did not wrap or was clipped");
  assert.equal(await box.inputValue(ACTION_TIMEOUT), `草稿：${marked}`);
  assert.deepEqual(after.caret, [marked.length + 3, marked.length + 3]);
  await frame.screenshot({ path: join(outDir, `composer-${engine}-committed.png`), ...ACTION_TIMEOUT });
  console.log(`PASS ${engine}: marked text holds the row in place, and commit wraps without losing text or focus`);
}

export async function verifyComposerInteractions(
  page: Page,
  engine: "Chromium" | "WebKit",
  outDir: string,
  steps?: VerifyStepContext,
): Promise<void> {
  const inStep = <T>(name: string, fn: () => Promise<T>): Promise<T> => (steps ? steps.step(name, fn) : fn());
  const box = page.locator(COMPOSER_CHAT_TEXTAREA_SELECTOR);
  await box.fill("One short line", ACTION_TIMEOUT);
  const { height } = await geometry(box);
  await inStep(`${engine} soft wrap`, () => verifySoftWrap(page, box, height, engine, outDir));
  await inStep(`${engine} text paste`, () => verifyTextPaste(page, box, height, engine));
  await inStep(`${engine} composition`, () => verifyComposition(page, box, height, engine, outDir));
}

export async function verifyTouchSoftWrap(
  page: Page,
  scale: "sm" | "md",
  outDir: string,
  steps?: VerifyStepContext,
): Promise<void> {
  const inStep = <T>(name: string, fn: () => Promise<T>): Promise<T> => (steps ? steps.step(name, fn) : fn());
  const { coarse, bodyFontSize } = await inStep("settle touch scale", () =>
    withVerifyTimeout("Waiting for two animation frames after setting the touch scale", page.evaluate(async (uiScale) => {
      const browser = globalThis as unknown as {
        document: { documentElement: { dataset: { uiScale: string } }; body: unknown };
        requestAnimationFrame(callback: () => void): void;
        matchMedia(query: string): { matches: boolean };
        getComputedStyle(el: unknown): { fontSize: string };
      };
      browser.document.documentElement.dataset.uiScale = uiScale;
      await new Promise<void>((resolve) => browser.requestAnimationFrame(() => browser.requestAnimationFrame(resolve)));
      return {
        coarse: browser.matchMedia("(pointer: coarse)").matches,
        bodyFontSize: Number.parseFloat(browser.getComputedStyle(browser.document.body).fontSize),
      };
    }, scale)),
  );
  assert(coarse && bodyFontSize < 16, "Composer touch check requires a coarse pointer and body text under 16px");
  const box = page.locator(COMPOSER_CHAT_TEXTAREA_SELECTOR);
  await box.fill("One short line", ACTION_TIMEOUT);
  const { height, fontSize } = await geometry(box);
  assert.equal(fontSize, 16, "Composer touch check requires the textarea font floor");
  await inStep(`WebKit-touch-${scale} soft wrap`, () => verifySoftWrap(page, box, height, `WebKit-touch-${scale}`, outDir));
}
