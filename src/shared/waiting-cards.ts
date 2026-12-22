import type { AppApprovalId, AppApprovalSummary } from "./app-approval.ts";
import type { MessageId, RouterItemId, TaskGraphId, TaskNodeKey } from "./domain.ts";
import type { RouterDecisionItem } from "./router.ts";
import type { SandboxApprovalId, SandboxApprovalSummary } from "./sandbox-approval.ts";
import type { UserBlockerId } from "./user-blockers.ts";

/** Page order. The cursor stores an index into this list, so it is only stable within one daemon process. */
export const WAITING_CARD_ORIGINS = ["decision", "legacy", "gate", "blocker", "sandbox", "app"] as const;
export type WaitingCardOrigin = (typeof WAITING_CARD_ORIGINS)[number];

export interface WaitingGateRef {
  graphId: TaskGraphId;
  nodeKey: TaskNodeKey;
}

/** Response row of the plain pending-cards request. Older daemons omit origin and the ids that follow it. */
export interface PendingCard {
  askMessageId: MessageId;
  question: string;
  createdAt: number;
  sandboxApprovalId?: SandboxApprovalId;
  blockerId?: UserBlockerId;
  expiresAt?: number;
  readonly origin?: WaitingCardOrigin;
  readonly itemId?: RouterItemId;
  /** Sandbox and app approvals are numbered separately, so read this together with origin. */
  readonly approvalId?: number;
  readonly gate?: WaitingGateRef;
}

interface WaitingCardText {
  /** First WAITING_ASK_QUESTION_CHARS + 1 characters, so a longer text is recognizable as cut. */
  question: string;
  createdAt: number;
}

export type WaitingCardRow = WaitingCardText & (
  | { origin: "decision"; itemId: RouterItemId; askMessageId: MessageId }
  /** The chat message is gone and /api/router/items lists only settled items, so the row carries the whole item. */
  | { origin: "decision"; itemId: RouterItemId; askMessageId: null; item: RouterDecisionItem }
  /** Asked before Router existed. No command can answer it. */
  | { origin: "legacy"; askMessageId: MessageId }
  | { origin: "gate"; askMessageId: MessageId; gate: WaitingGateRef }
  | { origin: "blocker"; askMessageId: MessageId; blockerId: UserBlockerId }
  | { origin: "sandbox"; approvalId: SandboxApprovalId; askMessageId: MessageId | null; approval: SandboxApprovalSummary }
  | { origin: "app"; approvalId: AppApprovalId; askMessageId: MessageId | null; expiresAt: number; approval: AppApprovalSummary }
);

export interface WaitingCardsPage {
  cards: WaitingCardRow[];
  /** Null only on the page that ends the list. */
  next: string | null;
  /** Change sequence when the first page was read. Later pages repeat it. A newer change to this PM's cards makes the batch stale. */
  seq: number;
  serverNow: number;
}

/** Present when the daemon serves pending-cards?view=waiting. The flags cover the three pending lists of the same snapshot. */
export interface WaitingCoverage {
  version: 1;
  decisionsTruncated: boolean;
  sandboxTruncated: boolean;
  appTruncated: boolean;
  serverNow: number;
}
