import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { steppedScale, zoomPercentOf, type Size } from "../image-zoom.ts";
import { CHART_FIT_MAX_SCALE, HEADER_ICON, LIGHTBOX_ZOOM } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogBody, DialogClose, DialogContent, ZOOM_DIALOG } from "../ui/dialog.tsx";
import { X } from "../ui/icons.ts";
import { useMediaQuery } from "../useMediaQuery.ts";
import { LightboxZoomDock } from "./LightboxZoomDock.tsx";

function TouchChartSvg({ svg }: { svg: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (host === null) return;
    host.innerHTML = svg;
    const el = host.querySelector("svg");
    const box = el?.viewBox.baseVal;
    if (el === null || box === undefined || box.width === 0) return;
    el.setAttribute("width", String(box.width));
    el.setAttribute("height", String(box.height));
    el.style.maxHeight = "none";
    el.style.width = `${box.width * CHART_FIT_MAX_SCALE}px`;
    el.style.maxWidth = "100%";
    el.style.height = "auto";
    host.style.width = `${box.width * CHART_FIT_MAX_SCALE}px`;
  }, [svg]);
  return <div ref={ref} data-chart-zoomed className="mx-auto max-w-full" />;
}

interface ChartZoomProps {
  svg: string;
  opener: RefObject<HTMLButtonElement | null>;
  onOpenChange: (open: boolean) => void;
}

function DesktopChart({ svg, opener, onOpenChange }: ChartZoomProps) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<(Size & { fit: number }) | null>(null);
  const [manual, setManual] = useState<number | null>(null);
  const center = useRef<{ x: number; y: number } | null>(null);
  const blankPress = useRef(false);

  useLayoutEffect(() => {
    const panel = stage;
    const host = canvas.current;
    if (panel === null || host === null) return;
    host.innerHTML = svg;
    const root = host.querySelector("svg");
    if (!root) return;
    let box = root.viewBox.baseVal;
    if (!(box.width > 0 && box.height > 0)) {
      const content = root.getBBox?.();
      if (!content || !(content.width > 0 && content.height > 0)) return;
      box = content;
      root.setAttribute("viewBox", [box.x, box.y, box.width, box.height].join(" "));
    }
    root.style.width = "100%";
    root.style.height = "100%";
    root.style.maxWidth = "none";
    root.style.display = "block";
    const measure = () => {
      if (panel.clientWidth === 0 || panel.clientHeight === 0) return;
      setSheet({ w: box.width, h: box.height, fit: Math.min(panel.clientWidth / box.width, panel.clientHeight / box.height, CHART_FIT_MAX_SCALE) });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [stage, svg]);

  const scale = manual ?? sheet?.fit ?? 1;
  function scaleTo(next: number | null) {
    const panel = stage;
    const bounds = canvas.current?.getBoundingClientRect();
    if (next !== null && next !== scale && panel && bounds?.width && bounds.height) {
      const port = panel.getBoundingClientRect();
      center.current = {
        x: (port.left + panel.clientWidth / 2 - bounds.left) / bounds.width,
        y: (port.top + panel.clientHeight / 2 - bounds.top) / bounds.height,
      };
    } else center.current = null;
    setManual(next);
  }

  useLayoutEffect(() => {
    const panel = stage;
    const point = center.current;
    if (panel && sheet && point) {
      panel.scrollTo(point.x * sheet.w * scale - panel.clientWidth / 2, point.y * sheet.h * scale - panel.clientHeight / 2);
      center.current = null;
    }
  }, [manual, scale, sheet, stage]);

  const step = (direction: 1 | -1) => {
    if (direction === -1 && scale <= LIGHTBOX_ZOOM.min) return;
    scaleTo(steppedScale(scale, direction));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!sheet || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") step(1);
    else if (event.key === "-" || event.key === "_") step(-1);
    else if (event.key === "0") scaleTo(null);
    else if (event.key === "1") scaleTo(1);
    else return;
    event.preventDefault();
  };

  return (
    <DialogContent
      title="Chart"
      lightbox
      className="image-lightbox"
      onKeyDown={onKeyDown}
      onCloseAutoFocus={(event) => {
        if (opener.current === null) return;
        event.preventDefault();
        opener.current.focus({ preventScroll: true });
      }}
      onPointerDown={(event) => { blankPress.current = event.button === 0 && event.target === event.currentTarget; }}
      onClick={(event) => { if (blankPress.current && event.target === event.currentTarget) onOpenChange(false); }}
    >
      <div className="image-lightbox-title type-panel-title" aria-hidden="true">Chart</div>
      <DialogClose asChild>
        <Button variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" className="lightbox-control image-lightbox-close">
          <X {...HEADER_ICON} aria-hidden="true" />
        </Button>
      </DialogClose>
      <div ref={setStage} data-chart-stage data-fit={manual === null || undefined} role="region" aria-label="Chart canvas" tabIndex={0} className="chart-lightbox-stage">
        <div ref={canvas} data-chart-zoomed className="chart-lightbox-sheet" style={sheet ? { width: sheet.w * scale, height: sheet.h * scale } : undefined} />
      </div>
      {sheet && (
        <LightboxZoomDock
          percent={scale < 0.01 ? "<1%" : zoomPercentOf(scale)}
          actual={Math.abs(scale - 1) < 0.001}
          fitted={manual === null}
          onZoomIn={() => step(1)}
          onZoomOut={() => step(-1)}
          onFit={() => scaleTo(null)}
          onActual={() => scaleTo(1)}
        />
      )}
    </DialogContent>
  );
}

export function ChartZoomDialog(props: ChartZoomProps) {
  const touch = useMediaQuery("(pointer: coarse)");
  return (
    <Dialog open onOpenChange={props.onOpenChange}>
      {touch ? (
        <DialogContent title="Chart" className={`${ZOOM_DIALOG} w-[min(96vw,1400px)]`}>
          <DialogBody className="overflow-auto"><TouchChartSvg svg={props.svg} /></DialogBody>
        </DialogContent>
      ) : <DesktopChart {...props} />}
    </Dialog>
  );
}
