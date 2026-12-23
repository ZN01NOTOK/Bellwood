import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import { clampView, fitScaleOf, isPannable, steppedScale, wheelFactorOf, zoomAt, zoomPercentOf, type Size, type ZoomView } from "./image-zoom.ts";
import { LIGHTBOX_CLICK_SLOP_PX, LIGHTBOX_FIT, LIGHTBOX_PAN_STEP_PX } from "./limits.ts";
import { readRootRemPx } from "./shell-layout.ts";

type Point = { x: number; y: number };
type Press = { id: number; blank: boolean; from: Point; origin: Point; moved: boolean };

function useBounds(stage: HTMLDivElement | null) {
  const [bounds, setBounds] = useState<{ size: Size; fit: Size } | null>(null);
  useEffect(() => {
    if (!stage) return;
    const measure = () => {
      const { clientWidth: w, clientHeight: h } = stage;
      const rem = readRootRemPx();
      setBounds({ size: { w, h }, fit: {
        w: Math.max(1, Math.min(w * LIGHTBOX_FIT.widthRatio, w - 2 * LIGHTBOX_FIT.gutterXRem * rem)),
        h: Math.max(1, Math.min(h * LIGHTBOX_FIT.heightRatio, h - 2 * LIGHTBOX_FIT.gutterYRem * rem)),
      } });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);
  return bounds;
}

function pointOf(stage: HTMLElement, event: Pick<MouseEvent, "clientX" | "clientY">): Point {
  const rect = stage.getBoundingClientRect();
  return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
}

function usePress(view: ZoomView, pannable: boolean, pan: (x: number, y: number) => void, close: () => void) {
  const press = useRef<Press | null>(null);
  const releasedBlank = useRef(false);
  const [dragging, setDragging] = useState(false);
  return {
    "data-pannable": pannable || undefined,
    "data-dragging": dragging || undefined,
    onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
      releasedBlank.current = false;
      if (event.button !== 0) return;
      const from = { x: event.clientX, y: event.clientY };
      press.current = { id: event.pointerId, blank: event.target === event.currentTarget, from, origin: view, moved: false };
    },
    onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
      const active = press.current;
      if (!active || active.id !== event.pointerId) return;
      const dx = event.clientX - active.from.x;
      const dy = event.clientY - active.from.y;
      if (!active.moved) {
        if (Math.hypot(dx, dy) <= LIGHTBOX_CLICK_SLOP_PX) return;
        // Earlier capture would send a still double click to the stage instead of the image.
        event.currentTarget.setPointerCapture(event.pointerId);
        active.moved = true;
        setDragging(pannable);
      }
      if (pannable) pan(active.origin.x + dx, active.origin.y + dy);
    },
    onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
      const active = press.current;
      if (!active || active.id !== event.pointerId) return;
      press.current = null;
      setDragging(false);
      releasedBlank.current = active.blank && !active.moved && event.target === event.currentTarget;
    },
    onClick(event: React.MouseEvent<HTMLDivElement>) {
      const blank = releasedBlank.current;
      releasedBlank.current = false;
      if (blank && event.target === event.currentTarget) close();
    },
    onPointerCancel(event: React.PointerEvent<HTMLDivElement>) {
      if (press.current?.id !== event.pointerId) return;
      press.current = null;
      setDragging(false);
    },
  };
}

export function useImageStage(image: Size | null, close: () => void) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const bounds = useBounds(stage);
  const [free, setFree] = useState<ZoomView | null>(null);
  const fit = () => setFree(null);
  const scale = image && bounds ? fitScaleOf(image, bounds.fit) : 1;
  const view = free && image && bounds ? clampView(free, image, bounds.size) : { scale, x: 0, y: 0 };
  const pannable = !!image && !!bounds && isPannable(view, image, bounds.size);
  const pan = (x: number, y: number) => {
    if (!image || !bounds) return;
    const next = clampView({ scale: view.scale, x, y }, image, bounds.size);
    if (next.x !== view.x || next.y !== view.y) setFree(next);
  };
  const press = usePress(view, pannable, pan, close);
  const zoom = (next: number, point: Point = { x: 0, y: 0 }) => {
    if (image && bounds) setFree(zoomAt(view, next, point, image, bounds.size));
  };
  const step = (direction: 1 | -1) => zoom(steppedScale(view.scale, direction));

  useEffect(() => {
    if (!stage || !image || !bounds) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = pointOf(stage, event);
      const factor = wheelFactorOf(event.deltaY, event.deltaMode, event.ctrlKey);
      setFree((last) => {
        const current = last ? clampView(last, image, bounds.size) : { scale, x: 0, y: 0 };
        return zoomAt(current, current.scale * factor, point, image, bounds.size);
      });
    };
    stage.addEventListener("wheel", wheel, { passive: false });
    return () => stage.removeEventListener("wheel", wheel);
  }, [stage, image, bounds, scale]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!image || event.altKey || event.ctrlKey || event.metaKey) return;
    const { key } = event;
    if (key === "+" || key === "=") step(1);
    else if (key === "-" || key === "_") step(-1);
    else if (key === "0") fit();
    else if (key === "1") zoom(1);
    else if (!pannable || event.shiftKey) return;
    else if (key === "ArrowRight") pan(view.x - LIGHTBOX_PAN_STEP_PX, view.y);
    else if (key === "ArrowLeft") pan(view.x + LIGHTBOX_PAN_STEP_PX, view.y);
    else if (key === "ArrowDown") pan(view.x, view.y - LIGHTBOX_PAN_STEP_PX);
    else if (key === "ArrowUp") pan(view.x, view.y + LIGHTBOX_PAN_STEP_PX);
    else return;
    event.preventDefault();
  };
  const onDoubleClick = (event: React.MouseEvent) => {
    if (free && Math.abs(view.scale - 1) < 0.001) fit();
    else if (stage) zoom(1, pointOf(stage, event));
  };
  const style = image ? {
    width: image.w * view.scale,
    height: image.h * view.scale,
    transform: `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px))`,
  } : undefined;
  return { stage: { ref: setStage, ...press }, style, onDoubleClick, onKeyDown, step, fit, fitted: !free, actual: () => zoom(1), percent: zoomPercentOf(view.scale) };
}
