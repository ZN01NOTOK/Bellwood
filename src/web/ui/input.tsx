import type * as React from "react";
import { cn } from "../lib/utils.ts";

const FIELD =
  "w-full rounded-pill border border-border-strong bg-background px-3 type-row text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground focus:field-focus aria-invalid:border-danger disabled:cursor-default disabled:border-disabled-border disabled:bg-disabled disabled:text-disabled-foreground";

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return <input data-slot="input" className={cn(FIELD, "h-8 pointer-coarse:h-11", className)} {...props} />;
}

const BARE_FIELD =
  "info-field resize-none bg-transparent type-row text-foreground field-sizing-content placeholder:font-sans placeholder:type-row placeholder:text-muted-foreground disabled:cursor-default disabled:text-disabled-foreground";

/** variant "bare": a borderless editor that lines up with Info rows and shows the row focus outline. */
export function Textarea({ className, variant = "field", ...props }: React.ComponentProps<"textarea"> & { variant?: "field" | "bare" }) {
  const base = variant === "bare" ? BARE_FIELD : cn(FIELD, "min-h-24 resize-y rounded-panel py-2 leading-relaxed");
  return <textarea data-slot="textarea" className={cn(base, className)} {...props} />;
}
