import { expect, it } from "vitest";
import { isPlaceholderFrame } from "./message-paint.ts";

const crop = { width: 160, height: 21 };
function glyph(rows: string[]) {
  const marks = new Set<number>();
  let end = 0;
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== "#") continue;
      marks.add((y + 5) * crop.width + x + 3);
      end = Math.max(end, x + 3);
    }
  });
  return { end, marks };
}

// Both fragments reach column 12. Only the glyphs distinguish the clipped hint from hi.
const prefix = [
  ".....##...",
  "#....##...",
  "#...###...",
  "##..###...",
  "##.####..#",
  ".#.####..#",
  ".###.##..#",
  ".###.##..#",
  "..##.##..#",
  ".....##...",
];
const hi = [
  "......##.",
  ".........",
  "####...#.",
  "####..##.",
  "...##.##.",
  "...##.##.",
  "...##.##.",
  "...##.##.",
  "...##.##.",
  "...##.##.",
];
const full = glyph(prefix.map(row => row.repeat(12)));
const draft = glyph(hi.map(row => row + "#"));
const clipped = glyph(prefix);
const first = (frames: typeof full[]) => frames.find(frame => isPlaceholderFrame(frame, full, draft, crop));

it("catches a single draft-width placeholder frame even when the next frame is complete", () => {
  expect(draft.end).toBe(clipped.end);
  expect(first([draft, clipped, full])).toBe(clipped);
});

it("ignores residual draft frames with either caret phase and inconclusive fragments", () => {
  expect(first([draft, glyph(hi), glyph([]), glyph(["#"]), full])).toBe(full);
  expect(isPlaceholderFrame(clipped, full, clipped, crop)).toBe(false);
});

it("still catches persistent wider clipping and tolerates a noisy edge on a narrow prefix", () => {
  const wider = glyph(prefix.map(row => row.repeat(7)));
  const noisy = glyph(["#....##...", ...prefix.slice(1)]);
  expect(first([wider, wider])).toBe(wider);
  expect(first([noisy, full])).toBe(noisy);
});
