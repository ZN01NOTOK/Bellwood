import { Button } from "../ui/button.tsx";
import { MessageSquare } from "../ui/icons.ts";
import { cn } from "../lib/utils.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "../limits.ts";

export interface SideChatHeaderButtonProps {
  disabled: boolean;
  busy?: boolean;
  active?: boolean;
  onStartSideChat: () => void;
}

export interface BusyDraftSideChatButtonProps {
  visible: boolean;
  disabled?: boolean;
  onMoveDraftToSideChat: () => void;
}

export function SideChatHeaderButton({ disabled, busy, active, onStartSideChat }: SideChatHeaderButtonProps) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn(HEADER_TOOL_CLASS, "side-chat-trigger w-auto min-w-7 gap-0 pointer-coarse:min-w-8", active && "bg-hover text-foreground")}
      aria-label="Side chat"
      aria-expanded={active}
      disabled={disabled || busy}
      onClick={onStartSideChat}
    >
      <MessageSquare {...HEADER_ICON} aria-hidden="true" />
      <span className="side-chat-trigger-label" aria-hidden="true">
        <span className="side-chat-trigger-text">Side chat</span>
      </span>
    </Button>
  );
}

export function BusyDraftSideChatButton({ visible, disabled, onMoveDraftToSideChat }: BusyDraftSideChatButtonProps) {
  if (!visible) return null;
  return <Button variant="ghost" size="icon-sm" className="size-7.5" aria-label="Move draft to side chat" title="Move draft to side chat" disabled={disabled} onClick={onMoveDraftToSideChat}>
    <MessageSquare className="size-4" />
  </Button>;
}
