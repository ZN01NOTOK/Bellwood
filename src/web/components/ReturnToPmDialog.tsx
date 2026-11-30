// Invariant: uses the Info-style dialog layout (max-w-110, borderless textarea, single Switch row) with zero explanatory subtext.
import type * as React from "react";
import type { ConversationId } from "../../shared/index.ts";

export interface ReturnToPmDialogProps {
  open: boolean;
  pmName: string;
  conversationId: ConversationId;
  initialSummary?: string;
  drafting?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: { clientId: string; summary: string; endAfterSend: boolean }) => Promise<void>;
}

/**
 * Precondition: open controls dialog visibility for an active side-chat conversation.
 * Postcondition: renders the editable summary textarea, the End side chat switch (default on), inline validation errors,
 * and idempotent clientId-backed submission to POST /api/conversations/:id/return-to-pm.
 */
export function ReturnToPmDialog(props: ReturnToPmDialogProps): React.ReactElement {
  void props;
  throw new Error("Not implemented");
}
