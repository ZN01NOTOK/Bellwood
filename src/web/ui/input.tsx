import { useId } from "react";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useScrollArea } from "./scroll-area.ts";

const FIELD =
  "w-full border border-transparent bg-slot-bg px-3 type-row text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground focus:field-focus aria-invalid:border-danger disabled:cursor-default disabled:bg-disabled disabled:text-disabled-foreground";

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return <input data-slot="input" className={cn(FIELD, "rounded-pill h-8 pointer-coarse:h-11", className)} {...props} />;
}

const BARE_FIELD =
  "info-field resize-none bg-transparent type-row text-foreground field-sizing-content placeholder:font-sans placeholder:type-row placeholder:text-muted-foreground disabled:cursor-default disabled:text-disabled-foreground";

/** variant "bare": a borderless editor that lines up with Info rows and shows the row focus outline. */
export function Textarea({ className, variant = "field", ...props }: React.ComponentProps<"textarea"> & { variant?: "field" | "bare" }) {
  const base = variant === "bare" ? BARE_FIELD : cn(FIELD, "min-h-24 resize-y rounded-panel py-2 leading-relaxed");
  return <textarea data-slot="textarea" className={cn(base, className)} {...props} />;
}

/** Target look: a pill on its own line. An error is an ink line around it and one sentence below. */
export function TargetField({ icon, end, error, code, className, ...props }: React.ComponentProps<"input"> & {
  code?: boolean;
  icon?: React.ReactNode;
  end?: React.ReactNode;
  error?: string | null;
}) {
  const note = useId();
  const failed = error != null && error !== "";
  return (
    <div>
      <label className="t-field" data-error={failed || undefined}>
        {icon}
        <TargetInput data-code={code || undefined} aria-invalid={failed || undefined} aria-describedby={failed ? note : undefined} className={className} {...props} />
        {end}
      </label>
      {failed && <p id={note} role="alert" className="t-field-note">{error}</p>}
    </div>
  );
}

/** Target look: only the text, for a line that already has its label. */
export function TargetInput({ className, ...props }: React.ComponentProps<"input">) {
  return <input autoComplete="off" className={cn("t-input", className)} {...props} />;
}

export function TargetTextarea({ ref, className, fullHeight, singleLine, ...props }: React.ComponentProps<"textarea"> & {
  fullHeight?: boolean;
  singleLine?: boolean;
}) {
  return <textarea data-full={fullHeight || undefined} data-single={singleLine || undefined} ref={useScrollArea(ref)} className={cn("t-input", className)} {...props} />;
}
