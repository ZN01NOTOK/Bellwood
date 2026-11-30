// Invariant: SideChatActionBar collocates Send to PM and Close without sending directly under an active side-chat header with plain, unambiguous copy.
import type * as React from "react";
import type { ConversationId } from "../../shared/index.ts";

export interface SideChatActionBarProps {
  conversationId: ConversationId;
  pmName: string;
  closing?: boolean;
  disabled?: boolean;
  onCloseWithoutSending: () => void | Promise<void>;
  onExited?: () => void;
}

/**
 * Precondition: rendered only for an open, created, non-read-only side_chat conversation.
 * Postcondition: renders a compact single-row hairline bar placing Send to PM and Close without sending side by side, calling onExited after a close or Send to PM & close completes.
 */
export function SideChatActionBar(_props: SideChatActionBarProps): React.ReactElement {
  throw new Error("Not implemented");
}
