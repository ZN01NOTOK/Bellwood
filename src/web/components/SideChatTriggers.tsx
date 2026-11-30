// Invariant: side-chat triggers carry zero explanatory subtext and preserve composer-row vertical geometry.
import { Button } from "../ui/button.tsx";
import { MessageSquare } from "../ui/icons.ts";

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

export function SideChatHeaderButton({ openCount, disabled, busy, onStartSideChat }: SideChatHeaderButtonProps) {
  return <Button variant="ghost" size="icon-sm" className="relative shrink-0" aria-label="New side chat" title="New side chat" disabled={disabled || busy} onClick={onStartSideChat}>
    <MessageSquare className="size-4" />
    {openCount > 0 && <span aria-hidden="true" className="absolute top-1 right-1 size-2 rounded-full bg-brand-ink ring-2 ring-background" />}
  </Button>;
}

export function BusyDraftSideChatButton({ visible, disabled, onMoveDraftToSideChat }: BusyDraftSideChatButtonProps) {
  if (!visible) return null;
  return <Button variant="ghost" size="icon-sm" className="size-7.5" aria-label="Move draft to side chat" title="Move draft to side chat" disabled={disabled} onClick={onMoveDraftToSideChat}>
    <MessageSquare className="size-4" />
  </Button>;
}
