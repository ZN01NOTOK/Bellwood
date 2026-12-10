import type { ReactNode } from "react";
import { isAgentVendor, type AgentVendor } from "../../shared/index.ts";
import { VENDOR_MARK_COLORS, VENDOR_MARK_SHAPE_INDEX, type VendorMarkColor } from "../../shared/ui-tokens.ts";

type MarkShape = (colors: VendorMarkColor) => ReactNode;

const MARK_SHAPES = [
  (c) => (
    <path fill={c.primary} d="M12 1.4 14.3 8l6.3-3.5-3.4 6.3 6.6 2.2-6.7 2.2 3.5 6.3-6.3-3.4L12 24l-2.3-6.7-6.3 3.5 3.4-6.3L.2 12.3l6.7-2.2L3.4 3.8l6.3 3.4L12 1.4Z" />
  ),
  (c) => (
    <>
      <path fill={c.primary} d="M12 2.2a9.8 9.8 0 0 1 6.9 2.8l-2.8 2.8A5.8 5.8 0 0 0 7 9.4l-3.4-2A9.8 9.8 0 0 1 12 2.2Z" />
      <path fill={c.secondary} d="M21.8 12c0 1.2-.2 2.4-.6 3.5l-3.8-1.4a5.8 5.8 0 0 0-.6-5.3l2.8-2.8a9.8 9.8 0 0 1 2.2 6Z" />
      <path fill={c.tertiary} d="M4 12c0 1.5.6 2.9 1.6 4L3 19a9.8 9.8 0 0 1 .6-11.6l3.4 2A5.8 5.8 0 0 0 4 12Z" />
      <path fill={c.quaternary} d="M12 21.8a9.8 9.8 0 0 1-9-5.9l3.6-1.8a5.8 5.8 0 0 0 9.1 1.8l2.8 2.8a9.8 9.8 0 0 1-6.5 3.1Z" />
    </>
  ),
  (c) => (
    <g fill="none" stroke={c.primary} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8">
      <path d="M12 3.2c2.9 0 4.2 3.5 2.1 5.4L9.5 12l4.6 3.4c2.1 1.9.8 5.4-2.1 5.4s-4.2-3.5-2.1-5.4l4.6-3.4-4.6-3.4C7.8 6.7 9.1 3.2 12 3.2Z" />
      <path d="M4.4 7.6c1.5-2.5 5.2-1.5 5.6 1.3l.8 5.7 5.4-2.3c2.6-1 5.1 2 3.6 4.5s-5.2 1.5-5.6-1.3l-.8-5.7L8 12.1c-2.6 1-5.1-2-3.6-4.5Z" />
    </g>
  ),
  (c) => <path fill={c.primary} d="M3 5.2h18v3.1H3zM5.2 7h3.1v12.4H5.2zM15.7 7h3.1v12.4h-3.1z" />,
  (c) => (
    <g fill={c.primary}>
      <path d="M3.2 12.2c2.1-5 7.4-7.1 12.1-4.8 2.2 1.1 3.8 3 4.6 5.3-1.9-1.4-3.8-1.9-5.3-1.6 1.5.8 2.5 2 3.1 3.5-2.5-.8-4.8-.7-6.9.4-2.7 1.4-5.1 1.1-7.6-.5Z" />
      <path d="M2.4 16.2c2.5 1.4 5.2 1.8 7.8 1.1-1.2 1.8-3.7 2.8-6.5 2.5l-1.3-3.6Z" />
      <circle cx="16.2" cy="9.7" r=".9" fill="var(--background)" />
    </g>
  ),
  (c) => (
    <g fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2">
      <path stroke={c.primary} d="M5 4.5 19 12l-6 1.2-3 5.8L5 4.5Z" />
      <path stroke={c.secondary} d="m13 13.2 5.5 5.5" />
    </g>
  ),
  (c) => (
    <g fill="none" strokeLinecap="round" strokeWidth="3.2">
      <path stroke={c.primary} d="M18.3 6.3a8 8 0 1 0 0 11.4" />
      <path stroke={c.secondary} d="M15.8 8.5a5 5 0 1 0 0 7" />
    </g>
  ),
  (c) => (
    <g fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3.2">
      <path stroke={c.primary} d="M6 4v16M18 5 7 12l11 7" />
      <path stroke={c.secondary} d="m14.4 7.3 3.6-2.3M14.4 16.7 18 19" />
    </g>
  ),
] satisfies readonly [MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape, MarkShape];

const MARK_SHAPES_BY_VENDOR = Object.fromEntries(
  (Object.keys(VENDOR_MARK_SHAPE_INDEX) as AgentVendor[]).map((vendor) => [vendor, MARK_SHAPES[VENDOR_MARK_SHAPE_INDEX[vendor]]]),
) as Record<AgentVendor, MarkShape> satisfies Record<AgentVendor, MarkShape>;

export function VendorMark({ vendor, className }: { vendor: AgentVendor | string; className?: string }) {
  if (!isAgentVendor(vendor)) {
    return (
      <span className={`inline-flex size-4 shrink-0 items-center justify-center rounded-xs bg-foreground text-xs font-semibold text-background ${className ?? ""}`} aria-hidden="true">
      {vendor.slice(0, 1).toUpperCase() || "?"}
      </span>
    );
  }
  const colors = VENDOR_MARK_COLORS[vendor];
  return (
    <svg className={`size-4 shrink-0 ${className ?? ""}`} viewBox="0 0 24 24" aria-hidden="true">
      {MARK_SHAPES_BY_VENDOR[vendor](colors)}
    </svg>
  );
}
