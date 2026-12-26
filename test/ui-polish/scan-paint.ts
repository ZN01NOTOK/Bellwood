import type { Locator, Page } from "playwright";
import sharp from "sharp";
import { DEVICE_SCALE_FACTOR as dpr } from "./limits.ts";

type Box = { left: number; top: number; width: number; height: number };

function crop(page: Page, box: Box, margin: number) {
  const x = Math.floor(box.left) - margin;
  const y = Math.floor(box.top) - margin;
  const right = Math.ceil(box.left + box.width) + margin;
  const bottom = Math.ceil(box.top + box.height) + margin;
  const viewport = page.viewportSize()!;
  if (x < 0 || y < 0 || right > viewport.width || bottom > viewport.height) return;
  return { x, y, width: right - x, height: bottom - y };
}

async function stableBox(target: Locator): Promise<Box | undefined> {
  // A resized popover can reposition after the initial focus and style checks.
  const element = await target.elementHandle();
  try {
    await element.waitForElementState("stable");
    const bounds = await element.boundingBox();
    if (bounds) return { left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height };
  } finally {
    await element.dispose();
  }
}

export async function outlinePaint(target: Locator, color: string, inside: boolean) {
  const box = await stableBox(target);
  if (!box) return "empty";
  const page = target.page();
  const clip = crop(page, box, inside ? 0 : 4);
  if (!clip) return "outside viewport";
  const png = await page.screenshot({ clip });
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => {
    const i = (Math.floor((y - clip.y) * dpr) * info.width + Math.floor((x - clip.x) * dpr)) * info.channels;
    return "rgb(" + data.subarray(i, i + 3).join(", ") + ")";
  };
  const { left, top, width, height } = box;
  const cx = left + width / 2;
  const cy = top + height / 2;
  // Inset outlines share the hairline. Outside outlines leave a clear gap.
  const sides = {
    top: (d: number) => pixel(cx, top - d),
    right: (d: number) => pixel(left + width + d, cy),
    bottom: (d: number) => pixel(cx, top + height + d),
    left: (d: number) => pixel(left - d, cy),
  };
  const missing = Object.entries(sides).filter(([, sample]) => inside ? sample(-1) !== color : sample(3) !== color || sample(1) === color);
  return missing.length ? "missing " + missing.map(([side]) => side).join(", ") : "visible";
}

export async function spinnerPaint(spinner: Locator, box: Box) {
  if (await spinner.count() !== 1) return "missing or ambiguous";
  const bounds = await spinner.boundingBox();
  if (!bounds?.width || !bounds.height) return "empty";
  const page = spinner.page();
  const clip = crop(page, box, 0);
  if (!clip) return "outside viewport";
  // Only pixels contributed by this indicator count, even over a contrasting thumb.
  const pixels = async (style?: string) => sharp(await page.screenshot({ clip, style })).removeAlpha().raw().toBuffer();
  const actual = await pixels();
  const hidden = await pixels(".t-box .t-loader { opacity: 0 !important }");
  let changed = 0;
  for (let i = 0; i < actual.length; i += 3) {
    if ([0, 1, 2].some(c => Math.abs(actual[i + c]! - hidden[i + c]!) > 16)) changed++;
  }
  return changed >= 4 * dpr ** 2 ? "visible" : "no visible stroke";
}
