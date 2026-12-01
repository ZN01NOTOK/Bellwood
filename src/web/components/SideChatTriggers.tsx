import { useId, useState } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover.tsx";
import { Button } from "../ui/button.tsx";
import { MessageSquare } from "../ui/icons.ts";
import { cn } from "../lib/utils.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "../limits.ts";

export interface SideChatHeaderButtonProps {
  openCount: number;
  disabled: boolean;
  busy?: boolean;
  pmName?: string;
  pmBusy?: boolean;
  active?: boolean;
  onStartSideChat: () => void;
}

export interface BusyDraftSideChatButtonProps {
  visible: boolean;
  disabled?: boolean;
  onMoveDraftToSideChat: () => void;
}

export function SideChatHeaderButton({ openCount, disabled, busy, pmName = "the PM", active, onStartSideChat }: SideChatHeaderButtonProps) {
  const [showTip, setShowTip] = useState(false);
  const tipId = useId();
  return <Popover open={showTip} onOpenChange={setShowTip}>
    <PopoverAnchor asChild>
      <Button variant="ghost" size="sm" className={cn(HEADER_TOOL_CLASS, "px-2.5",
          openCount === 0 ? "@max-[32rem]/chat:w-7 @max-[32rem]/chat:px-0 pointer-coarse:@max-[32rem]/chat:w-8" : "@max-[32rem]/chat:px-2")} aria-label={openCount > 0 ? `Side chat (${openCount} open)` : "Side chat"} aria-expanded={active} aria-describedby={showTip ? tipId : undefined}
        disabled={disabled || busy} onMouseEnter={() => setShowTip(true)} onMouseLeave={() => setShowTip(false)}
        onFocus={event => setShowTip(event.currentTarget.matches(":focus-visible"))} onBlur={() => setShowTip(false)}
        onClick={() => { setShowTip(false); onStartSideChat(); }}>
        <MessageSquare {...HEADER_ICON} /><span className="@max-[32rem]/chat:hidden">Side chat</span>
        {openCount > 0 && <span className="tabular-nums">{openCount}</span>}
      </Button>
    </PopoverAnchor>
    <PopoverContent role="tooltip" id={tipId} align="end" className="pointer-events-none min-w-0 max-w-[calc(100vw-2rem)] px-2.5 py-1.5 text-minor"
      onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}>
      Chat with a read-only copy of {pmName} without interrupting work
    </PopoverContent>
  </Popover>;
}

export function BusyDraftSideChatButton({ visible, disabled, onMoveDraftToSideChat }: BusyDraftSideChatButtonProps) {
  if (!visible) return null;
  return <Button variant="ghost" size="icon-sm" className="size-7.5" aria-label="Move draft to side chat" title="Move draft to side chat" disabled={disabled} onClick={onMoveDraftToSideChat}>
    <MessageSquare className="size-4" />
  </Button>;
}
