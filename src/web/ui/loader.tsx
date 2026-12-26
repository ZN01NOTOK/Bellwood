import type * as React from "react";
import { cn } from "../lib/utils.ts";

/** The one thing that moves while something loads or saves. "page" centers it in the space it is given. There, and with `late`, it comes in after a moment, so that what is read at once never flashes. */
export function Loader({ size, late = false, label = "Loading", className, ...props }: Omit<React.SVGProps<SVGSVGElement>, "ref"> & {
  size?: "page";
  late?: boolean;
  label?: string;
}) {
  const mark = (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" role="img" aria-label={label} data-size={size} data-late={late || undefined} className={cn("t-loader", className)} {...props}>
      <path vectorEffect="non-scaling-stroke" d="M8 2.5A5.5 5.5 0 1 1 2.5 8" />
    </svg>
  );
  return size === "page" ? <div className="t-loader-page">{mark}</div> : mark;
}
