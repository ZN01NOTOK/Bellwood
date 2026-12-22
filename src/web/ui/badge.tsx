import type * as React from "react";
import { cn } from "../lib/utils.ts";

const MOST = 99;

/** How many things need you. Nothing shows at zero. */
export function Badge({ count, className, ...props }: Omit<React.ComponentProps<"span">, "children"> & { count: number }) {
  if (count <= 0) return null;
  return <span className={cn("t-badge", className)} {...props}>{count > MOST ? `${MOST}+` : count}</span>;
}
