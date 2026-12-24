import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { Loader } from "./loader.tsx";
import { TruncatedText } from "./truncated-text.tsx";

export const buttonVariants = cva(
  "touch-target inline-flex cursor-pointer items-center justify-center gap-2 rounded-pill whitespace-nowrap type-control transition-colors focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1 disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "btn-primary",
        destructive:
          "btn-destructive bg-danger-soft text-foreground hover:bg-danger-hover active:bg-danger-press disabled:bg-disabled disabled:text-disabled-foreground",
        outline: "btn-raised",
        ghost:
          "text-foreground-soft hover:bg-hover hover:text-foreground active:bg-hover-strong aria-expanded:bg-hover aria-expanded:text-foreground disabled:bg-disabled disabled:text-disabled-foreground",
        slot: "btn-slot",
        send: "send-button",
      },
      size: {
        default: "h-9 px-4",
        sm: "h-8 px-3",
        icon: "size-8",
        "icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3",
      },
    },
    compoundVariants: [
      { variant: "ghost", size: ["default", "sm"], class: "text-foreground" },
      { variant: "slot", size: "default", class: "h-8 px-3" },
    ],
    defaultVariants: { variant: "default", size: "default" },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button";
  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}

export type TargetButtonProps = Omit<React.ComponentProps<"button">, "type"> & {
  /** main is the one blue action in view, stop is ink and ends or deletes something, line is everything else. */
  kind?: "main" | "stop" | "line";
  size?: "default" | "small" | "wide";
  busy?: boolean;
  /** Looks and acts disabled but keeps the focus. */
  off?: boolean;
};

/** Target look. A busy button keeps its width, its name and the focus. */
export function TargetButton({ kind = "line", size = "default", busy = false, off = false, className, children, onClick, ...props }: TargetButtonProps) {
  const still = busy || off;
  return (
    <button
      data-kind={kind}
      data-size={size}
      data-off={off || undefined}
      aria-busy={busy || undefined}
      aria-disabled={still || undefined}
      className={cn("t-button", className)}
      {...props}
      type="button"
      onClick={(event) => {
        if (still) event.preventDefault();
        else onClick?.(event);
      }}
    >
      <span className="t-button-label"><TruncatedText>{children}</TruncatedText></span>
      {busy && <span className="t-button-busy" aria-hidden="true"><Loader size="button" /></span>}
    </button>
  );
}

/** Target look. value is a short reading beside the icon. quiet is for the cross and other controls beside the main thing, and floating for a button that lies over text. */
export function TargetIconButton({ size = "default", value, quiet = false, floating = false, className, title, children, ...props }: Omit<React.ComponentProps<"button">, "type" | "value"> & {
  "aria-label": string;
  size?: "default" | "tiny" | "large";
  value?: string | undefined;
  quiet?: boolean;
  floating?: boolean;
}) {
  return (
    <button
      data-size={size}
      data-quiet={quiet || undefined}
      data-floating={floating || undefined}
      title={title ?? props["aria-label"]}
      className={cn("t-icon-button", className)}
      {...props}
      type="button"
    >
      {children}
      {value !== undefined && <span className="t-icon-button-value">{value}</span>}
    </button>
  );
}
