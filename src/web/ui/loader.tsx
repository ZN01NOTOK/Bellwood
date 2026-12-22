import type * as React from "react";
import { cn } from "../lib/utils.ts";

/** The one thing that moves while something loads or saves. "page" centers it in the space it is given. */
export function Loader({ size = "mark", label = "Loading", className, ...props }: Omit<React.SVGProps<SVGSVGElement>, "ref"> & {
  size?: "page" | "button" | "mark";
  label?: string;
}) {
  const mark = (
    <svg viewBox="0 0 16 16" fill="currentColor" role="img" aria-label={label} data-size={size} className={cn("t-loader", className)} {...props}>
      <circle className="t-loader-head" cx={2.3} cy={8} r={1.9} />
      <circle className="t-loader-tail" cx={2.3} cy={8} r={1.9} />
      <rect className="t-loader-bar" x={2.3} y={6.1} width={11.4} height={3.8} />
    </svg>
  );
  return size === "page" ? <div className="t-loader-page">{mark}</div> : mark;
}
