import { describe, expect, it } from "vitest";
import { clampView, fitScaleOf, isPannable, steppedScale, wheelFactorOf, zoomAt, zoomPercentOf } from "./image-zoom.ts";
import { LIGHTBOX_ZOOM } from "./limits.ts";

const image = { w: 2000, h: 1000 };
const stage = { w: 1000, h: 800 };

describe("image lightbox zoom math", () => {
  it("fits the whole image inside the stage and never enlarges a small image", () => {
    expect(fitScaleOf(image, stage)).toBe(0.5);
    expect(fitScaleOf({ w: 200, h: 100 }, stage)).toBe(1);
    expect(fitScaleOf({ w: 0, h: 0 }, stage)).toBe(1);
  });

  it("keeps the pixel under the pointer in place while zooming", () => {
    const start = { scale: 1, x: 0, y: 0 };
    const point = { x: 200, y: -100 };
    const next = zoomAt(start, 2, point, image, stage);
    expect(next.scale).toBe(2);
    expect((point.x - next.x) / next.scale).toBeCloseTo((point.x - start.x) / start.scale);
    expect((point.y - next.y) / next.scale).toBeCloseTo((point.y - start.y) / start.scale);
  });

  it("centers an axis that fits and stops panning at the image edge", () => {
    expect(clampView({ scale: 0.5, x: 120, y: 80 }, image, stage)).toEqual({ scale: 0.5, x: 0, y: 0 });
    expect(clampView({ scale: 1, x: 9_000, y: -9_000 }, image, stage)).toEqual({ scale: 1, x: 500, y: -100 });
    expect(isPannable({ scale: 0.5, x: 0, y: 0 }, image, stage)).toBe(false);
    expect(isPannable({ scale: 1, x: 0, y: 0 }, image, stage)).toBe(true);
  });

  it("steps zoom by a fixed factor inside the allowed range and maps wheel direction to zoom direction", () => {
    expect(steppedScale(1, 1)).toBe(LIGHTBOX_ZOOM.step);
    expect(steppedScale(LIGHTBOX_ZOOM.max, 1)).toBe(LIGHTBOX_ZOOM.max);
    expect(steppedScale(LIGHTBOX_ZOOM.min, -1)).toBe(LIGHTBOX_ZOOM.min);
    expect(wheelFactorOf(-100, 0, false)).toBeGreaterThan(1);
    expect(wheelFactorOf(100, 0, false)).toBeLessThan(1);
    expect(wheelFactorOf(-3, 1, false)).toBeCloseTo(wheelFactorOf(-48, 0, false));
    expect(wheelFactorOf(-10, 0, true)).toBeGreaterThan(wheelFactorOf(-10, 0, false));
    expect(zoomPercentOf(0.625)).toBe("63%");
  });
});
