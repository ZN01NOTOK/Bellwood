import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { useId } from "react";
import type * as React from "react";
import type { Icon } from "./icons.ts";
import { GroupTitle } from "./row.tsx";

export const Collapsible = CollapsiblePrimitive.Root;
export const CollapsibleTrigger = CollapsiblePrimitive.CollapsibleTrigger;
export const CollapsibleContent = CollapsiblePrimitive.CollapsibleContent;

/** Target look: a group that its gray title folds. The rows stay in the page and off the screen while it is shut. */
export function TargetCollapsible({ name, open, onOpenChange, icon, end, action, flush = false, children }: {
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  icon?: Icon;
  end?: string;
  action?: React.ReactNode;
  flush?: boolean;
  children: React.ReactNode;
}) {
  const content = useId();
  return (
    <CollapsiblePrimitive.Root open={open} onOpenChange={onOpenChange}>
      <GroupTitle name={name} open={open} onToggle={() => onOpenChange(!open)} controls={content} flush={flush} action={action} {...(icon ? { icon } : {})} {...(end === undefined ? {} : { end })} />
      <CollapsiblePrimitive.CollapsibleContent id={content}>{children}</CollapsiblePrimitive.CollapsibleContent>
    </CollapsiblePrimitive.Root>
  );
}
