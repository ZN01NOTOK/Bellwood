import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser } from "playwright";

export async function verifyReadmeDiagrams(browser: Browser, directory: string): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const collisions: string[] = [];
  try {
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".svg"))) {
      await page.goto(pathToFileURL(join(directory, file)).href);
      const issues = await page.locator("svg:root text").evaluateAll((texts) => {
        if (!texts.length) return ["expected an SVG document with text labels"];
        const labels = texts.map((text) => {
          const bounds = text.getBoundingClientRect();
          const centerY = (bounds.top + bounds.bottom) / 2;
          const previous = text.previousElementSibling;
          const rect = previous?.tagName === "rect" ? previous.getBoundingClientRect() : undefined;
          const hasBadge = rect && rect.height <= bounds.height * 2 && rect.top <= centerY &&
            centerY <= rect.bottom && rect.left <= bounds.left && bounds.right <= rect.right;
          return {
            name: text.textContent, centerY, height: bounds.height,
            left: hasBadge ? rect.left : bounds.left,
            right: hasBadge ? rect.right : bounds.right,
          };
        }).sort((a, b) => a.left - b.left);
        const overlaps: string[] = [];
        for (const [index, label] of labels.entries()) {
          for (const other of labels.slice(index + 1)) {
            const gap = other.left - label.right;
            if (gap > 0) break;
            if (Math.abs(label.centerY - other.centerY) < Math.min(label.height, other.height) / 2) {
              overlaps.push(`${label.name} / ${other.name} (${gap.toFixed(1)}px)`);
            }
          }
        }
        return overlaps;
      });
      collisions.push(...issues.map((issue) => `${file}: ${issue}`));
    }
  } finally {
    await page.close();
  }
  if (collisions.length) throw new Error(collisions.join("\n"));
}
