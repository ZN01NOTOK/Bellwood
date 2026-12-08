import { LIGHTBOX_ZOOM } from "./limits.ts";

export interface Size {
  w: number;
  h: number;
}

/** scale is image pixels to screen pixels; x and y offset the image center from the stage center. */
export interface ZoomView {
  scale: number;
  x: number;
  y: number;
}

export function clampScale(scale: number): number {
  return Math.min(LIGHTBOX_ZOOM.max, Math.max(LIGHTBOX_ZOOM.min, scale));
}

/** The largest scale that shows the whole image inside the stage, never enlarging a small image past its own size. */
export function fitScaleOf(image: Size, stage: Size): number {
  if (image.w <= 0 || image.h <= 0 || stage.w <= 0 || stage.h <= 0) return 1;
  return clampScale(Math.min(stage.w / image.w, stage.h / image.h, 1));
}

function clampAxis(offset: number, imageSpan: number, stageSpan: number): number {
  const slack = (imageSpan - stageSpan) / 2;
  return slack <= 0 ? 0 : Math.min(slack, Math.max(-slack, offset));
}

/** Keeps a zoomed image covering the stage edge to edge, and centers it on any axis where it fits. */
export function clampView(view: ZoomView, image: Size, stage: Size): ZoomView {
  return {
    scale: view.scale,
    x: clampAxis(view.x, image.w * view.scale, stage.w),
    y: clampAxis(view.y, image.h * view.scale, stage.h),
  };
}

/** Rescales around a point given relative to the stage center, so the pixel under that point stays put. */
export function zoomAt(view: ZoomView, nextScale: number, point: { x: number; y: number }, image: Size, stage: Size): ZoomView {
  const scale = clampScale(nextScale);
  const ratio = scale / view.scale;
  return clampView({ scale, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio }, image, stage);
}

export function steppedScale(scale: number, direction: 1 | -1): number {
  return clampScale(direction === 1 ? scale * LIGHTBOX_ZOOM.step : scale / LIGHTBOX_ZOOM.step);
}

export function wheelFactorOf(deltaY: number, deltaMode: number, pinch: boolean): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-px * (pinch ? LIGHTBOX_ZOOM.pinchPerPx : LIGHTBOX_ZOOM.wheelPerPx));
}

export function isPannable(view: ZoomView, image: Size, stage: Size): boolean {
  return image.w * view.scale > stage.w + 0.5 || image.h * view.scale > stage.h + 0.5;
}

export function zoomPercentOf(scale: number): string {
  return `${Math.round(scale * 100)}%`;
}
