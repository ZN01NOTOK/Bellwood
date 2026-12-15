import { memo, type CSSProperties } from "react";
import { ROUTER_BELL_LIFT, ROUTER_BELL_PIVOT_ROW, routerBellPaths, SLIME_GRID } from "../../shared/slimes.ts";
import { cn } from "../lib/utils.ts";
import { useSyncedLoop } from "../useSyncedLoop.ts";
import { useUiTheme } from "../ui-theme.ts";
import { PixelPaths } from "./Avatar.tsx";

const PIVOT_STYLE = { "--bell-pivot": `${((ROUTER_BELL_PIVOT_ROW - ROUTER_BELL_LIFT) / SLIME_GRID) * 100}%` } as CSSProperties;

export const RouterAvatar = memo(function RouterAvatar({ size = 44, working = false, className, rail }: { rail?: boolean; size?: number; working?: boolean; className?: string }) {
  const glow = useUiTheme() === "carbon" && rail;
  const rem = glow ? "48px" : `${size / 16}rem`;
  const ref = useSyncedLoop<SVGSVGElement>(working);
  return (
    <span data-slot="router-avatar" aria-hidden="true" style={{ width: rem, height: rem }} className={cn("inline-flex shrink-0 select-none [contain:size_layout]", className)}>
      <svg
        ref={ref}
        data-glow={glow || undefined}
        viewBox={`0 ${glow ? 0 : ROUTER_BELL_LIFT} ${SLIME_GRID} ${SLIME_GRID}`}
        shapeRendering="crispEdges"
        data-working={working ? "true" : undefined}
        style={PIVOT_STYLE}
        className="bell-swing size-full overflow-visible"
      >
        <PixelPaths paths={routerBellPaths()} />
        {glow && <path className="bell-light" fill="var(--sand)" d="M6 4h1v1H6zM5 5h1v1H5zM3 8h1v1H3zM3 9h2v1H3zM5 11h2v1H5z" />}
      </svg>
    </span>
  );
});
