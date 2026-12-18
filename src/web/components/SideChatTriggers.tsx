import { Button } from "../ui/button.tsx";
import { MessageSquare } from "../ui/icons.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "../limits.ts";

export interface SideChatHeaderButtonProps {
  disabled: boolean;
  busy?: boolean;
  active?: boolean;
  onStartSideChat: () => void;
}

export function SideChatHeaderButton({ disabled, busy, active, onStartSideChat }: SideChatHeaderButtonProps) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={HEADER_TOOL_CLASS}
      aria-label="Side chat"
      aria-expanded={active}
      disabled={disabled || busy}
      onClick={onStartSideChat}
    >
      <MessageSquare {...HEADER_ICON} aria-hidden="true" />
    </Button>
  );
}
