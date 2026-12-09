import { useCallback, useEffect, useRef, useState } from "react";
import type * as React from "react";
import { clampView, fitScaleOf, isPannable, steppedScale, wheelFactorOf, zoomAt, zoomPercentOf, type Size, type ZoomView } from "../image-zoom.ts";
import { HEADER_ICON, LIGHTBOX_CLICK_SLOP_PX, LIGHTBOX_FIT } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { Minus, Plus, X } from "../ui/icons.ts";
import { formatBytes } from "../upload.ts";
import { resolveInlinePreviewUrl, useFileActions } from "./FileActions.tsx";
import type { PreviewFile } from "./FilePreview.tsx";

type Zoom = { mode: "fit" } | { mode: "free"; view: ZoomView };
type Point = { x: number; y: number };
type Stage = { size: Size; fitBox: Size };
type Press = { pointer: number; blank: boolean; from: Point; origin: Point; down: boolean; dragged: boolean; panning: boolean };

function fitBoxOf(size: Size): Size {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return {
    w: Math.max(1, Math.min(size.w * LIGHTBOX_FIT.widthRatio, size.w - 2 * LIGHTBOX_FIT.gutterXRem * rem)),
    h: Math.max(1, Math.min(size.h * LIGHTBOX_FIT.heightRatio, size.h - 2 * LIGHTBOX_FIT.gutterYRem * rem)),
  };
}

function useStage(stage: HTMLDivElement | null): Stage | null {
  const [measured, setMeasured] = useState<Stage | null>(null);
  useEffect(() => {
    if (stage === null) return;
    const measure = () => {
      const size = { w: stage.clientWidth, h: stage.clientHeight };
      setMeasured({ size, fitBox: fitBoxOf(size) });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);
  return measured;
}

function useLightboxZoom(image: Size | null, stage: Stage | null) {
  const [zoom, setZoom] = useState<Zoom>({ mode: "fit" });
  const size = stage?.size ?? null;
  const fit = image !== null && stage !== null ? fitScaleOf(image, stage.fitBox) : 1;
  const view: ZoomView = zoom.mode === "fit" || image === null || size === null ? { scale: fit, x: 0, y: 0 } : clampView(zoom.view, image, size);
  const viewRef = useRef(view);
  viewRef.current = view;

  const scaleTo = useCallback(
    (scale: number, point: Point = { x: 0, y: 0 }) => {
      if (image === null || size === null) return;
      setZoom({ mode: "free", view: zoomAt(viewRef.current, scale, point, image, size) });
    },
    [image, size],
  );
  const panTo = useCallback(
    (x: number, y: number) => {
      if (image === null || size === null) return;
      setZoom({ mode: "free", view: clampView({ scale: viewRef.current.scale, x, y }, image, size) });
    },
    [image, size],
  );
  return {
    view,
    viewRef,
    fitted: zoom.mode === "fit",
    pannable: image !== null && size !== null && isPannable(view, image, size),
    scaleTo,
    panTo,
    fit: useCallback(() => setZoom({ mode: "fit" }), []),
  };
}

function LightboxControls({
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
    <>
      <div className="image-lightbox-title">
        <span className="flex min-w-0 items-baseline gap-2">
          <span title={file.name} className="type-panel-title min-w-0 truncate">{file.name}</span>
          {file.size !== null && <span className="image-lightbox-meta type-meta shrink-0 tabular-nums">{formatBytes(file.size)}</span>}
        </span>
      </div>
      {resultLine !== null && <div role="status" className="image-lightbox-status type-meta">{resultLine}</div>}
      <DialogClose asChild>
        <Button variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" className="lightbox-control image-lightbox-close">
          <X {...HEADER_ICON} aria-hidden="true" />
        </Button>
      </DialogClose>
      <div role="group" aria-label="Zoom" className="image-lightbox-dock image-lightbox-zoom">
        <Button variant="ghost" size="icon" aria-label="Zoom out" title="Zoom out (-)" className="lightbox-control" onClick={onZoomOut}>
          <Minus {...HEADER_ICON} aria-hidden="true" />
        </Button>
        <output aria-label="Zoom level" className="type-control w-14 text-center tabular-nums">{percent}</output>
        <Button variant="ghost" size="icon" aria-label="Zoom in" title="Zoom in (+)" className="lightbox-control" onClick={onZoomIn}>
          <Plus {...HEADER_ICON} aria-hidden="true" />
        </Button>
        <span aria-hidden="true" className="image-lightbox-divider" />
        <Button variant="ghost" size="sm" aria-pressed={fitted} title="Fit to window (0)" className="lightbox-control" onClick={onFit}>
          Fit
        </Button>
        <Button variant="ghost" size="sm" aria-pressed={actual} aria-label="Actual size" title="Actual size (1)" className="lightbox-control" onClick={onActual}>
          1:1
        </Button>
      </div>
      <div role="group" aria-label="File actions" className="image-lightbox-dock image-lightbox-actions">
        {render({ variant: "ghost", size: "sm", className: "lightbox-control" })}
      </div>
    </>
  );
}

/** Frameless image viewer on a deep scrim: wheel or pinch zooms at the pointer, drag pans a zoomed image, double-click swaps Fit and 100%, and a press on the blank scrim closes it. */
export function ImageLightbox({ file, open, onOpenChange }: { file: PreviewFile; open: boolean; onOpenChange: (open: boolean) => void }): React.ReactElement {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<Size | null>(null);
  const [failed, setFailed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const press = useRef<Press | null>(null);
  const zoom = useLightboxZoom(image, useStage(stage));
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
    if (event.button !== 0) return;
    const from = { x: event.clientX, y: event.clientY };
    press.current = { pointer: event.pointerId, blank: event.target === event.currentTarget, from, origin: { x: view.x, y: view.y }, down: true, dragged: false, panning: false };
  };
  // Capturing on press would retarget the release, click, and dblclick to the stage, so a still press leaves them on the image.
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = press.current;
    if (active === null || !active.down || active.pointer !== event.pointerId) return;
    const dx = event.clientX - active.from.x;
    const dy = event.clientY - active.from.y;
    if (!active.dragged) {
      if (Math.hypot(dx, dy) <= LIGHTBOX_CLICK_SLOP_PX) return;
      active.dragged = true;
      active.panning = zoom.pannable;
      event.currentTarget.setPointerCapture(event.pointerId);
      if (active.panning) setDragging(true);
    }
    if (active.panning) panTo(active.origin.x + dx, active.origin.y + dy);
  };
  const endPress = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = press.current;
    if (active?.pointer !== event.pointerId) return;
    active.down = false;
    if (active.panning) setDragging(false);
  };
  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const started = press.current;
    press.current = null;
    if (started === null || !started.blank || started.dragged || event.target !== event.currentTarget) return;
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={file.name} lightbox className="image-lightbox" onKeyDown={onKeyDown}>
        <div
          ref={setStage}
          data-image-stage
          data-pannable={zoom.pannable || undefined}
          data-dragging={dragging || undefined}
          className="image-lightbox-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPress}
          onPointerCancel={endPress}
          onClick={onClick}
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
              onDoubleClick={(event) => toggle(pointOf(event))}
            />
          )}
        </div>
        <LightboxControls
          file={file}
          percent={zoomPercentOf(view.scale)}
          fitted={zoom.fitted}
          actual={actual}
          onZoomOut={() => scaleTo(steppedScale(view.scale, -1))}
          onZoomIn={() => scaleTo(steppedScale(view.scale, 1))}
          onFit={fit}
          onActual={() => scaleTo(1)}
        />
      </DialogContent>
    </Dialog>
  );
}
