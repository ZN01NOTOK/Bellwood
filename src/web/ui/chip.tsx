import type * as React from "react";
import { cn } from "../lib/utils.ts";
import type { Icon } from "./icons.ts";

/** One choice under a form. It opens a menu, a picker or a folder window, and says what is chosen now. */
export function Chip({ icon: ChipIcon, className, children, ...props }: Omit<React.ComponentProps<"button">, "type"> & { icon?: Icon }) {
  return (
    <button data-icon={ChipIcon ? "" : undefined} className={cn("t-chip", className)} {...props} type="button">
      {ChipIcon && <span className="t-slot"><ChipIcon /></span>}
      <span className="t-button-text" title={typeof children === "string" ? children : undefined}>{children}</span>
    </button>
  );
}
