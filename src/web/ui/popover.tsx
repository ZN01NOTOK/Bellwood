import * as PopoverPrimitive from "@radix-ui/react-popover";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { useAreaMark } from "./area.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { ChevronDown } from "./target-icons.ts";
import { TruncatedText } from "./truncated-text.tsx";

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;

export function PopoverContent({
  className,
  variant = "default",
  sideOffset = 8,
  collisionPadding = 12,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { variant?: "default" | "menu" | "card" }) {
  const mobile = useMobileShell();
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        data-variant={variant}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 w-max max-w-[min(22.5rem,var(--radix-popover-content-available-width))] max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain bg-[var(--popover)] shadow-[var(--shadow-overlay)] outline-none",
          variant === "menu"
            ? "min-w-44 rounded-menu bg-[var(--menu)] p-1"
            : variant === "card"
              ? "min-w-70 rounded-shell p-0"
              : "min-w-70 rounded-menu p-4",
          variant === "menu" && !mobile && "desktop-menu",
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

/** Target look: a floating window without padding of its own. */
export function TargetPopoverContent({ className, children, sideOffset = 8, collisionPadding = 12, ...props }: React.ComponentProps<typeof PopoverPrimitive.Content>) {
  const mark = useAreaMark();
  const scroll = useScrollArea<HTMLDivElement>();
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content data-slot="popover-content" sideOffset={sideOffset} collisionPadding={collisionPadding} className={cn("t-float", className)} {...props} {...mark}>
        <div ref={scroll}>{children}</div>
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  );
}

/** Target look: the name at the top of a floating window, which opens a list in its place. */
export function TargetFloatTitle({ expanded, children, ...props }: Omit<React.ComponentProps<"button">, "type"> & { expanded: boolean }) {
  return (
    <button aria-haspopup="menu" aria-expanded={expanded} className="t-menu-row t-float-title" {...props} type="button">
      <TruncatedText>{children}</TruncatedText>
      <span className="t-float-turn"><ChevronDown /></span>
    </button>
  );
}
