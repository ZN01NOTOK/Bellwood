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

export async function outlinePaint(page: Page, box: Box, color: string) {
  const clip = crop(page, box, 4);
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
  // Sample the middle of the 2px stroke and the 2px gap, clear of rounded corners.
  const sides = {
    top: (d: number) => pixel(cx, top - d),
    right: (d: number) => pixel(left + width + d, cy),
    bottom: (d: number) => pixel(cx, top + height + d),
    left: (d: number) => pixel(left - d, cy),
  };
  const missing = Object.entries(sides).filter(([, sample]) => sample(3) !== color || sample(1) === color);
  return missing.length ? "missing " + missing.map(([side]) => side).join(", ") : "visible";
}

export async function spinnerPaint(track: Locator, box: Box) {
  const spinner = track.locator(".loading-ring");
  if (await spinner.count() !== 1) return "missing or ambiguous";
  const bounds = await spinner.boundingBox();
  if (!bounds?.width || !bounds.height) return "empty";
  const page = track.page();
  const clip = crop(page, box, 0);
  if (!clip) return "outside viewport";
  // Only pixels contributed by this indicator count, even over a contrasting thumb.
  const pixels = async (style?: string) => sharp(await page.screenshot({ clip, style })).removeAlpha().raw().toBuffer();
  const actual = await pixels();
  const hidden = await pixels("[role=switch] .loading-ring { opacity: 0 !important }");
  let changed = 0;
  for (let i = 0; i < actual.length; i += 3) {
    if ([0, 1, 2].some(c => Math.abs(actual[i + c]! - hidden[i + c]!) > 16)) changed++;
  }
  return changed >= 4 * dpr ** 2 ? "visible" : "no visible stroke";
}
