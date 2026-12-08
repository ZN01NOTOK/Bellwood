import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { Check } from "../ui/icons.ts";

/** Full-bleed decision option row; the chosen row takes the PM send-pastel fill and a check. */
export function OptionRow({
  index,
  recommended = false,
  chosen = false,
  compact = false,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"button">, "type"> & {
  index: number;
  recommended?: boolean;
  chosen?: boolean;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      data-chosen={chosen || undefined}
      className={cn(
        "group flex w-full cursor-pointer items-baseline gap-3 rounded-none px-4 py-2 text-left transition-colors duration-[var(--motion-press)] focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px] disabled:cursor-default motion-reduce:transition-none",
        compact ? "type-control min-h-10 pointer-coarse:min-h-11" : "min-h-11 text-body leading-6",
        chosen ? "bg-chat-chosen" : "hover:bg-hover active:bg-hover disabled:text-disabled-foreground disabled:hover:bg-transparent disabled:active:bg-transparent",
        className,
      )}
      {...props}
    >
      <span className={cn("w-4 shrink-0", compact ? "type-control" : "text-minor font-semibold", chosen ? "text-foreground" : "text-muted-foreground group-disabled:text-disabled-foreground")}>{String.fromCharCode(65 + index)}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="min-w-0 [overflow-wrap:anywhere] [&_p]:m-0">{children}</span>
        {recommended && <span className="tool-badge type-meta shrink-0 px-2 py-0.5 font-medium">Recommended</span>}
      </span>
      {chosen && <Check className="size-4 shrink-0 self-center text-foreground" aria-hidden="true" />}
    </button>
  );
}

/** The option list's frame: bleeds to the card's padded edges and draws the hairlines above and between rows. */
export const OPTION_LIST = "-mx-4 mt-3 divide-y divide-border border-t border-border";
