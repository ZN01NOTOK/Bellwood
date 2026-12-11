import type { RefObject } from "react";
import { cn } from "../lib/utils.ts";

const COMMAND_MIRROR_BASE =
  "composer-text-measure pointer-events-none select-none absolute inset-0 overflow-hidden whitespace-pre-wrap [overflow-wrap:break-word] text-foreground";

export function ComposerCommandMirror({
  mirrorRef,
  value,
  commandEnd,
  className,
}: {
  mirrorRef: RefObject<HTMLDivElement | null>;
  value: string;
  commandEnd: number;
  className: string;
}) {
  return (
    <div ref={mirrorRef} aria-hidden="true" data-composer-command-mirror="" className={cn(COMMAND_MIRROR_BASE, className)}>
      <span className="text-control-selected">{value.slice(0, commandEnd)}</span>
      {value.slice(commandEnd)}
      {"\u200b"}
    </div>
  );
}
