// Invariant: SideChatActionBar collocates Send to PM and Close without sending directly under an active side-chat header,
// and expanding Send to PM renders SideChatReturnPanel inline inside the right pane with zero centered modal dialog or dimmed scrim.
import type * as React from "react";
import type { ConversationId } from "../../shared/index.ts";

export interface SideChatReturnSubmitInput {
  clientId: string;
  summary: string;
  endAfterSend: boolean;
}

export interface SideChatReturnPanelProps {
  conversationId: ConversationId;
  pmName: string;
  initialSummary?: string;
  draftError?: string;
  drafting?: boolean;
  onCancel: () => void;
  onSubmit: (input: SideChatReturnSubmitInput) => Promise<void>;
}

export interface SideChatActionBarProps {
  conversationId: ConversationId;
  pmName: string;
  closing?: boolean;
  disabled?: boolean;
  onCloseWithoutSending: () => void | Promise<void>;
  onExited?: () => void;
}

/**
 * Precondition: mounted inline inside the right side-chat pane when the user expands Send to PM.
 * Postcondition: renders an inline non-modal panel (never role="dialog" and never a dimmed scrim) with an editable summary,
 * Close side chat after sending switch (default true), Cancel, and Send to PM & close / Send to PM submit button.
 */
export function SideChatReturnPanel(_props: SideChatReturnPanelProps): React.ReactElement {
  throw new Error("Not implemented");
}

/**
 * Precondition: rendered only for an open, created, non-read-only side_chat conversation.
 * Postcondition: renders a compact single-row hairline bar placing Send to PM and Close without sending side by side,
 * expanding SideChatReturnPanel inline directly below on click (never opening a modal dialog) and calling onExited after closing.
 */
export function SideChatActionBar(_props: SideChatActionBarProps): React.ReactElement {
  throw new Error("Not implemented");
}
