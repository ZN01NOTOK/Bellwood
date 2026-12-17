import { HEADER_ICON } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { Minus, Plus } from "../ui/icons.ts";

interface ZoomDockProps {
  percent: string;
  fitted: boolean;
  actual: boolean;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  onActual: () => void;
}

export function LightboxZoomDock({ percent, fitted, actual, onZoomOut, onZoomIn, onFit, onActual }: ZoomDockProps) {
  return (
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
  );
}
