import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import type * as React from "react";
import { clampView, fitScaleOf, isPannable, steppedScale, wheelFactorOf, zoomAt, zoomPercentOf, type Size, type ZoomView } from "../image-zoom.ts";
import { HEADER_ICON } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent } from "../ui/dialog.tsx";
import { Minus, Plus, X } from "../ui/icons.ts";
import { formatBytes } from "../upload.ts";
import { resolveInlinePreviewUrl, useFileActions } from "./FileActions.tsx";
import type { PreviewFile } from "./FilePreview.tsx";

type Zoom = { mode: "fit" } | { mode: "free"; view: ZoomView };
type Point = { x: number; y: number };

function useStageSize(stage: HTMLDivElement | null): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    if (stage === null) return;
    const measure = () => setSize({ w: stage.clientWidth, h: stage.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);
  return size;
}

function useLightboxZoom(image: Size | null, stage: Size | null) {
  const [zoom, setZoom] = useState<Zoom>({ mode: "fit" });
  const fit = image !== null && stage !== null ? fitScaleOf(image, stage) : 1;
  const view: ZoomView = zoom.mode === "fit" || image === null || stage === null ? { scale: fit, x: 0, y: 0 } : clampView(zoom.view, image, stage);
  const viewRef = useRef(view);
  viewRef.current = view;

  const scaleTo = useCallback(
    (scale: number, point: Point = { x: 0, y: 0 }) => {
      if (image === null || stage === null) return;
      setZoom({ mode: "free", view: zoomAt(viewRef.current, scale, point, image, stage) });
    },
    [image, stage],
  );
  const panTo = useCallback(
    (x: number, y: number) => {
      if (image === null || stage === null) return;
      setZoom({ mode: "free", view: clampView({ scale: viewRef.current.scale, x, y }, image, stage) });
    },
    [image, stage],
  );
  return {
    view,
    viewRef,
    fitted: zoom.mode === "fit",
    pannable: image !== null && stage !== null && isPannable(view, image, stage),
    scaleTo,
    panTo,
    fit: useCallback(() => setZoom({ mode: "fit" }), []),
  };
}

function LightboxBar({
  file,
  percent,
  fitted,
  actual,
  onZoomOut,
  onZoomIn,
  onFit,
  onActual,
}: {
  file: PreviewFile;
  percent: string;
  fitted: boolean;
  actual: boolean;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  onActual: () => void;
}): React.ReactElement {
  const { render, resultLine } = useFileActions(file);
  return (
    <header className="image-lightbox-bar">
      <div className="flex min-w-0 flex-1 items-baseline gap-3">
        <span title={file.name} className="type-panel-title min-w-0 truncate text-foreground">{file.name}</span>
        {file.size !== null && <span className="type-meta shrink-0 text-muted-foreground tabular-nums">{formatBytes(file.size)}</span>}
        {resultLine !== null && <span role="status" className="type-meta min-w-0 truncate text-muted-foreground">{resultLine}</span>}
      </div>
      <div role="group" aria-label="Zoom" className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="icon" aria-label="Zoom out" title="Zoom out (-)" onClick={onZoomOut}>
          <Minus {...HEADER_ICON} aria-hidden="true" />
        </Button>
        <output aria-label="Zoom level" className="type-control w-14 text-center text-foreground tabular-nums">{percent}</output>
        <Button variant="ghost" size="icon" aria-label="Zoom in" title="Zoom in (+)" onClick={onZoomIn}>
          <Plus {...HEADER_ICON} aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="sm" aria-pressed={fitted} title="Fit to window (0)" onClick={onFit}>
          Fit
        </Button>
        <Button variant="ghost" size="sm" aria-pressed={actual} aria-label="Actual size" title="Actual size (1)" onClick={onActual}>
          1:1
        </Button>
      </div>
      <span aria-hidden="true" className="image-lightbox-divider" />
      <div className="image-lightbox-actions flex shrink-0 items-center gap-1">{render({ variant: "ghost", size: "sm" })}</div>
      <DialogPrimitive.Close asChild>
        <Button variant="ghost" size="icon" embedded aria-label="Close" title="Close (Esc)" className="shrink-0">
          <X {...HEADER_ICON} aria-hidden="true" />
        </Button>
      </DialogPrimitive.Close>
    </header>
  );
}

/** Floating image viewer smaller than the app window: wheel or pinch zooms at the pointer, drag pans a zoomed image, double-click swaps Fit and 100%. */
export function ImageLightbox({ file, open, onOpenChange }: { file: PreviewFile; open: boolean; onOpenChange: (open: boolean) => void }): React.ReactElement {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointer: number; from: Point; origin: Point } | null>(null);
  const stageSize = useStageSize(stage);
  const zoom = useLightboxZoom(image, stageSize);
  const { view, viewRef, scaleTo, panTo, fit } = zoom;

  const pointOf = useCallback(
    (event: { clientX: number; clientY: number }): Point => {
      const rect = stage?.getBoundingClientRect();
      if (rect === undefined) return { x: 0, y: 0 };
      return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
    },
    [stage],
  );

  useEffect(() => {
    if (stage === null) return;
    // A passive listener cannot cancel the page scroll or the browser's own pinch zoom.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      scaleTo(viewRef.current.scale * wheelFactorOf(event.deltaY, event.deltaMode, event.ctrlKey), pointOf(event));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stage, scaleTo, pointOf, viewRef]);

  const actual = Math.abs(view.scale - 1) < 0.001;
  const toggle = (point: Point) => (zoom.fitted || !actual ? scaleTo(1, point) : fit());
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") scaleTo(steppedScale(view.scale, 1));
    else if (event.key === "-" || event.key === "_") scaleTo(steppedScale(view.scale, -1));
    else if (event.key === "0") fit();
    else if (event.key === "1") scaleTo(1);
    else return;
    event.preventDefault();
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !zoom.pannable) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, from: { x: event.clientX, y: event.clientY }, origin: { x: view.x, y: view.y } };
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (active === null || active.pointer !== event.pointerId) return;
    panTo(active.origin.x + event.clientX - active.from.x, active.origin.y + event.clientY - active.from.y);
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={file.name}
        floating
        className="h-[min(82dvh,780px)] w-[min(84vw,1120px)]"
        onKeyDown={onKeyDown}
        header={
          <LightboxBar
            file={file}
            percent={zoomPercentOf(view.scale)}
            fitted={zoom.fitted}
            actual={actual}
            onZoomOut={() => scaleTo(steppedScale(view.scale, -1))}
            onZoomIn={() => scaleTo(steppedScale(view.scale, 1))}
            onFit={fit}
            onActual={() => scaleTo(1)}
          />
        }
      >
        <div
          ref={setStage}
          data-image-stage
          data-pannable={zoom.pannable || undefined}
          data-dragging={dragging || undefined}
          className="image-lightbox-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={(event) => toggle(pointOf(event))}
        >
          {failed ? (
            <span className="image-lightbox-note type-row">Can't preview this image</span>
          ) : (
            <img
              src={resolveInlinePreviewUrl(file.url)}
              alt={file.name}
              draggable={false}
              className="image-lightbox-img"
              data-loaded={image !== null || undefined}
              style={image === null ? undefined : {
                width: image.w * view.scale,
                height: image.h * view.scale,
                transform: `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px))`,
              }}
              onLoad={(event) => setImage({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
