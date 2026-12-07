import * as PopoverPrimitive from "@radix-ui/react-popover";
import type * as React from "react";
import { cn } from "../lib/utils.ts";

export const Popover = PopoverPrimitive.Root;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverTrigger = PopoverPrimitive.Trigger;

export function PopoverContent({
  className,
  variant = "default",
  sideOffset = 8,
  collisionPadding = 12,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { variant?: "default" | "menu" | "card" }) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        data-variant={variant}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 w-max max-w-[min(22.5rem,var(--radix-popover-content-available-width))] max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain border border-border bg-background shadow-[var(--shadow-overlay)] outline-none",
          variant === "menu"
            ? "min-w-44 rounded-sm p-1"
            : variant === "card"
              ? "min-w-70 rounded-panel p-0"
              : "min-w-70 rounded-sm p-4",
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
