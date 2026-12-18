import { useState } from "react";
import { MAX_OPEN_SIDE_CHATS_PER_PM, type ConversationId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import type { WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { MessageSquare, Plus } from "../ui/icons.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { cn } from "../lib/utils.ts";
import { HEADER_ICON, HEADER_TOOL_CLASS } from "../limits.ts";
import { workerWorkStatusOf } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export type OpenSideChat = Pick<WorkerEntry, "conversationId" | "title" | "ended" | "tone" | "activity">;

const NO_OPEN_CHATS: readonly OpenSideChat[] = [];

export interface SideChatHeaderButtonProps {
  disabled: boolean;
  busy?: boolean;
  active?: boolean;
  onStartSideChat: () => void;
  /** Side chats still open for this PM; with `onOpenChat`, the button lists them above New side chat. */
  openChats?: readonly OpenSideChat[];
  onOpenChat?: (id: ConversationId) => void;
}

export interface BusyDraftSideChatButtonProps {
  visible: boolean;
  disabled?: boolean;
  onMoveDraftToSideChat: () => void;
}

export function SideChatHeaderButton({ disabled, busy, active, onStartSideChat, openChats = NO_OPEN_CHATS, onOpenChat }: SideChatHeaderButtonProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const listed = onOpenChat !== undefined && openChats.length > 0;
  const trigger = (
    <Button
      variant="ghost"
      size="icon"
      className={cn(HEADER_TOOL_CLASS, "side-chat-trigger relative w-auto min-w-7 gap-0 pointer-coarse:min-w-8", active && "bg-hover text-foreground")}
      aria-label={listed ? `Side chats, ${openChats.length} open` : "Side chat"}
      aria-expanded={listed ? menuOpen : active}
      {...(listed ? { "aria-haspopup": "menu" as const } : {})}
      disabled={listed ? false : disabled || busy}
      onClick={listed ? undefined : onStartSideChat}
    >
      <MessageSquare {...HEADER_ICON} aria-hidden="true" />
      {listed && <span data-testid="side-chat-open-dot" aria-hidden="true" className="side-chat-open-dot" />}
      <span className="side-chat-trigger-label" aria-hidden="true">
        <span className="side-chat-trigger-text">Side chat</span>
      </span>
    </Button>
  );
  if (!listed) return trigger;
  const canStart = !disabled && !busy && openChats.length < MAX_OPEN_SIDE_CHATS_PER_PM;
  return (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent variant="menu" align="end" className="w-64" aria-label="Side chats"
        onCloseAutoFocus={event => { if (document.activeElement instanceof HTMLTextAreaElement) event.preventDefault(); }}>
        <ul aria-label="Open side chats">
          {openChats.map((chat) => (
            <li key={chat.conversationId}>
              <button
                type="button"
                className="side-chat-menu-row"
                title={chat.title}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenChat(chat.conversationId);
                }}
              >
                <WorkStatusIcon status={workerWorkStatusOf(chat)} statusSource="popover" />
                <span className="min-w-0 flex-1 truncate">{cleanWorkerTitle(chat.title)}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="side-chat-menu-sep" />
        <button
          type="button"
          className="side-chat-menu-row"
          disabled={!canStart}
          onClick={() => {
            setMenuOpen(false);
            onStartSideChat();
          }}
        >
          <Plus className="size-4 shrink-0" aria-hidden="true" />
          <span>New side chat</span>
        </button>
      </PopoverContent>
    </Popover>
  );
}

export function BusyDraftSideChatButton({ visible, disabled, onMoveDraftToSideChat }: BusyDraftSideChatButtonProps) {
  if (!visible) return null;
  return <Button variant="ghost" size="icon" className="size-7.5" aria-label="Move draft to side chat" title="Move draft to side chat" disabled={disabled} onClick={onMoveDraftToSideChat}>
    <MessageSquare className="size-4" />
  </Button>;
}
