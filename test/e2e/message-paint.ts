import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import sharp from "sharp";
import { waitUntil } from "./harness.ts";

const colors = (box: Locator) => box.evaluate((node) => {
  const { color, caretColor } = (globalThis as unknown as { getComputedStyle(el: unknown): { color: string; caretColor: string } }).getComputedStyle(node);
  return { color, caretColor };
});

async function ink(frame: Buffer, crop: { left: number; top: number; width: number; height: number }) {
  const pixels = await sharp(frame).extract(crop).greyscale().raw().toBuffer();
  const background = pixels[crop.width - 1]!;
  let end = 0;
  const marks = new Set<number>();
  for (const [index, value] of pixels.entries()) {
    const x = index % crop.width;
    // Ignore the blinking insertion point and compression noise on the solid surface.
    if (x < 3 || Math.abs(value - background) < 40) continue;
    end = Math.max(end, x);
    marks.add(index);
  }
  return { end, marks };
}

type Ink = Awaited<ReturnType<typeof ink>>;

// Compare only the visible prefix. A clipped placeholder and the old draft can end at the same pixel.
function overlap(frame: Ink, reference: Ink, width: number): number {
  let shared = 0;
  let union = frame.marks.size;
  for (const index of reference.marks) {
    if (index % width > frame.end) continue;
    if (frame.marks.has(index)) shared++;
    else union++;
  }
  return shared / union;
}

export function isPlaceholderFrame(frame: Ink, empty: Ink, draft: Ink, crop: { width: number; height: number }): boolean {
  if (frame.end >= crop.height) return true;
  // Require a strong glyph match and reject ambiguous fragments, including caret changes.
  return frame.marks.size >= 8 && overlap(frame, empty, crop.width) >= 0.8 && overlap(frame, draft, crop.width) < 0.5;
}

/** Send a short line in a settled, nonempty chat whose placeholder stays the same. */
export async function verifyMessagePaint(page: Page): Promise<void> {
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  assert.equal(await box.inputValue(), "");
  await page.evaluate("document.fonts.ready.then(() => true)");
  await box.blur();
  const bounds = await box.boundingBox();
  assert(bounds);
  const crop = { left: Math.round(bounds.x), top: Math.round(bounds.y), width: Math.floor(bounds.width), height: Math.floor(bounds.height) };
  const frames: Buffer[] = [];
  const next = (label: string, matches: (frame: Ink) => boolean) => waitUntil(label, async () => {
    while (frames.length) {
      const paint = await ink(frames.shift()!, crop);
      if (matches(paint)) return paint;
    }
    return undefined;
  });
  // A snapshot can request a fresh paint. Read the composited frames through the whole transition instead.
  await page.screencast.start({ size: page.viewportSize()!, quality: 100, onFrame: ({ data }) => {
    if (frames.length < 12) frames.push(data);
  } });
  try {
    await box.focus();
    const before = await next("initial placeholder", ({ end }) => end > 2 * crop.height);
    await box.fill("hi");
    const typed = await colors(box);
    const draft = await next("short draft", ({ end }) => end > 0 && end < crop.height);
    await page.keyboard.press("Enter");
    const after = await next("placeholder after sending hi", frame => isPlaceholderFrame(frame, before, draft, crop));
    const summary = (frame: Ink) => ({ end: frame.end, count: frame.marks.size });
    assert(Math.abs(before.end - after.end) <= 2 && after.marks.size >= before.marks.size * 0.9,
      `Placeholder paint changed after sending hi: ${JSON.stringify({ before: summary(before), after: summary(after) })}`);
    await page.locator(".t-own").getByText("hi", { exact: true }).last().waitFor({ timeout: 5000 });
    assert.equal(await box.inputValue(), "");
    const empty = await colors(box);
    assert.notEqual(empty.color, typed.color, "Clearing a single line must trigger a full WebKit repaint");
    assert.equal(empty.caretColor, typed.caretColor, "The caret must keep the draft color");
  } finally {
    await page.screencast.stop();
  }
}
