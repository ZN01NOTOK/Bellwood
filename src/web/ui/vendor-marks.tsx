import type { ReactNode } from "react";
import { isAgentVendor, type AgentVendor } from "../../shared/index.ts";
import { VENDOR_MARK_COLORS, VENDOR_MARK_SHAPE_INDEX, type VendorMarkColor } from "../../shared/ui-tokens.ts";
import { cn } from "../lib/utils.ts";

type MarkShape = (colors: VendorMarkColor) => ReactNode;

const MARK_SHAPES = [
  (c) => (
    <g fill={c.primary}>
      {Array.from({ length: 8 }, (_, i) => <path key={i} transform={`rotate(${i * 45} 12 12)`} d="M12 2.2c1.1 0 1.8.8 1.8 1.8 0 2.2-.8 5.7-1.3 8h-1c-.5-2.3-1.3-5.8-1.3-8 0-1 .7-1.8 1.8-1.8Z" />)}
    </g>
  ),
  (c) => (
    <g>
      <path fill={c.secondary} d="M12 12 7.4 9.4C9.2 7.1 10.8 4.2 12 1.3c1.2 2.9 2.8 5.8 4.6 8.1L12 12Z" />
      <path fill={c.primary} transform="rotate(90 12 12)" d="M12 12 7.4 9.4C9.2 7.1 10.8 4.2 12 1.3c1.2 2.9 2.8 5.8 4.6 8.1L12 12Z" />
      <path fill={c.quaternary} transform="rotate(180 12 12)" d="M12 12 7.4 9.4C9.2 7.1 10.8 4.2 12 1.3c1.2 2.9 2.8 5.8 4.6 8.1L12 12Z" />
      <path fill={c.tertiary} transform="rotate(270 12 12)" d="M12 12 7.4 9.4C9.2 7.1 10.8 4.2 12 1.3c1.2 2.9 2.8 5.8 4.6 8.1L12 12Z" />
    </g>
  ),
  (c) => (
    <g fill="none" stroke={c.primary} strokeWidth="1.4">
      {Array.from({ length: 6 }, (_, i) => <path key={i} transform={`rotate(${i * 60} 12 12)`} d="M12 12c-1.6-1.8-3-3.8-3-6.1a3 3 0 0 1 6 0c0 2.3-1.4 4.3-3 6.1Z" />)}
    </g>
  ),
  (c) => (
    <g fill={c.primary}>
      <path d="M3 4.5h18v3H3z" />
      <path d="M5.2 6.5h3.2v13H5.2zM15.6 6.5h3.2v13h-3.2z" />
    </g>
  ),
  (c) => (
    <g fill={c.primary}>
      <path d="M5.7 9.3 2.3 7.8c.3 1.4.6 2.5 1.5 3.3-1 .7-1.6 1.5-1.9 2.5l3.5-.5c1.5 3.5 5.1 5.7 9.7 5.7 4.2 0 6.8-2.1 6.8-5.4 0-4-3.5-7-8.8-7-3.1 0-5.7 1-7.4 2.9Z" />
      <path d="M9.4 6.8C8.2 5.3 8 4.1 8.3 2.8c1.8.6 3 1.7 3.4 3.4l-2.3.6Z" />
      <circle cx="17.1" cy="10.8" r=".75" fill="var(--background)" />
    </g>
  ),
  (c) => (
    <g>
      <path fill={c.tertiary} d="m12 2.5 8.5 4.9v9.2L12 21.5l-8.5-4.9V7.4L12 2.5Z" />
      <path fill={c.secondary} d="m3.5 7.4 8.5 4.9v9.2l-8.5-4.9V7.4Z" />
      <path fill={c.primary} d="m20.5 7.4-8.5 4.9v9.2l8.5-4.9V7.4Z" />
      <path fill="none" stroke={c.primary} strokeLinejoin="round" strokeWidth=".8" d="m3.5 7.4 8.5-4.9 8.5 4.9v9.2L12 21.5l-8.5-4.9V7.4Zm8.5 4.9v9.2m0-9.2 8.5-4.9" />
    </g>
  ),
  (c) => (
    <g fill="none" strokeLinecap="square" strokeLinejoin="miter">
      <path stroke={c.primary} strokeWidth="2.4" d="M18.5 5H5.5v14h13" />
      <path stroke={c.secondary} strokeWidth="2" d="M15.5 8.5h-7v7h7" />
    </g>
  ),
  (c) => (
    <g>
      <path fill={c.primary} d="M4.5 3.5h3.2v17H4.5zM7.7 10.6l7.5-6.2h4.6l-8.5 7.2 8.9 8.9h-4.5l-8-8.3Z" />
      <circle cx="20" cy="4" r="2" fill={c.secondary} />
    </g>
  ),
] satisfies readonly [MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape];

const MARK_SHAPES_BY_VENDOR = Object.fromEntries(
  (Object.keys(VENDOR_MARK_SHAPE_INDEX) as AgentVendor[]).map((vendor) => [vendor, MARK_SHAPES[VENDOR_MARK_SHAPE_INDEX[vendor]]]),
) as Record<AgentVendor, MarkShape> satisfies Record<AgentVendor, MarkShape>;

export function VendorMark({ vendor, className }: { vendor: AgentVendor | string; className?: string }) {
  if (!isAgentVendor(vendor)) {
    return (
      <span className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded-xs bg-foreground text-xs font-semibold text-background", className)} aria-hidden="true">
        {vendor.slice(0, 1).toUpperCase() || "?"}
      </span>
    );
  }
  const colors = VENDOR_MARK_COLORS[vendor];
  return (
    <svg className={cn("size-4 shrink-0", className)} viewBox="0 0 24 24" aria-hidden="true">
      {MARK_SHAPES_BY_VENDOR[vendor](colors)}
    </svg>
  );
}
