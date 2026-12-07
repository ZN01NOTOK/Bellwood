import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils.ts";

export const buttonVariants = cva(
  "touch-target inline-flex cursor-pointer items-center justify-center gap-2 rounded-sm whitespace-nowrap type-control transition-colors focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1 disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "btn-pastel",
        destructive:
          "border border-danger-line bg-danger-soft text-danger hover:bg-danger-hover active:bg-danger-press disabled:border-disabled-border disabled:bg-disabled disabled:text-disabled-foreground",
        outline: "btn-raised",
        ghost:
          "text-foreground-soft hover:bg-hover hover:text-foreground active:bg-hover-strong aria-expanded:bg-hover aria-expanded:text-foreground disabled:bg-disabled disabled:text-disabled-foreground",
        slot: "btn-honey",
        send: "send-button",
      },
      size: {
        default: "h-9 px-4",
        sm: "h-8 px-3",
        icon: "size-8",
        "icon-xs": "size-6 rounded-xs [&_svg:not([class*='size-'])]:size-3",
      },
      embedded: {
        false: "",
        true: "rounded-xs",
      },
    },
    compoundVariants: [
      { variant: "ghost", size: ["default", "sm"], class: "text-foreground" },
      { variant: "slot", size: "default", class: "h-8 px-3" },
    ],
    defaultVariants: { variant: "default", size: "default", embedded: false },
  },
);

export function Button({
  className,
  variant,
  size,
  embedded,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "button";
  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size, embedded, className }))} {...props} />;
}
