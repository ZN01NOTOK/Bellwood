// Invariant: side-chat drafts stay purely client-side until first non-empty send, remain isolated per (deviceKey, pmId), and cap stored return targets.
import type { ConversationId, PmId, StartSideChatRequest, StartSideChatResponse } from "../shared/index.ts";
import type { SideChatDraftView, WorkPanelReturnTarget } from "./side-panel.ts";

export interface SideChatDraftScope {
  readonly deviceKey: string;
  readonly pmId: PmId;
  readonly pmConversationId: ConversationId;
}

export interface ReturnTargetStore {
  set(conversationId: ConversationId, target: WorkPanelReturnTarget): void;
  get(conversationId: ConversationId): WorkPanelReturnTarget | null;
  take(conversationId: ConversationId): WorkPanelReturnTarget | null;
  delete(conversationId: ConversationId): void;
  readonly size: number;
}

export interface SubmitSideChatDraftInput {
  readonly draft: SideChatDraftView;
  readonly text: string;
  readonly files: readonly File[];
  readonly clientId: string;
  readonly openSideChatCount: number;
  readonly upload: (files: readonly File[]) => Promise<readonly { id: string }[]>;
  readonly startSideChat: (pmId: PmId, input: StartSideChatRequest) => Promise<StartSideChatResponse>;
  readonly returnTargets: ReturnTargetStore;
}

/**
 * Precondition: deviceKey and pmId identify a PM on a local or remote computer.
 * Postcondition: returns a deterministic scoped draft slot key isolated from PM and Worker conversation draft keys.
 */
export function sideChatDraftKey(_deviceKey: string, _pmId: PmId): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: draft is the current client-only draft state (or null) and scope is the currently active PM conversation.
 * Postcondition: returns draft only when deviceKey, pmId, and pmConversationId all match; returns null on PM or device switch.
 */
export function activeSideChatDraftFor(_draft: SideChatDraftView | null, _scope: SideChatDraftScope | null): SideChatDraftView | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: maxEntries is a positive integer (defaults to MAX_SIDE_CHAT_RETURN_TARGETS).
 * Postcondition: returns a FIFO-bounded in-memory map storing each created side chat's entry WorkPanelReturnTarget.
 */
export function createReturnTargetStore(_maxEntries?: number): ReturnTargetStore {
  throw new Error("Not implemented");
}

/**
 * Precondition: called only when the user submits from side_chat_draft.
 * Postcondition: rejects empty text+files and open-count exhaustion without calling startSideChat; otherwise uploads files, calls startSideChat once with clientId, records draft.returnTarget in returnTargets, and returns the created response.
 */
export async function submitSideChatDraft(_input: SubmitSideChatDraftInput): Promise<StartSideChatResponse> {
  throw new Error("Not implemented");
}
