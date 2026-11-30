// Isolated per-conversation live streaming text store outside HubState.
// Invariants: bounded by STREAM_STORE_MAX_CONVERSATIONS, preserves === snapshot reference stability
// for unaffected conversations, rejects stale streamSeq frames, and clears atomically on commit or rewind.
import type { SessionStreamDeltaMessage } from "../shared/api.ts";
import type { ConversationId, SessionId, SessionState } from "../shared/domain.ts";

export interface LiveStreamEntry {
  readonly sessionId: SessionId | null;
  readonly streamSeq: number;
  readonly text: string;
  readonly active: boolean;
}

export interface LiveStreamStoreOptions {
  readonly maxConversations?: number;
  readonly maxTextChars?: number;
}

export interface LiveStreamStore {
  /**
   * Precondition: event is a validated SessionStreamDeltaMessage.
   * Postcondition: ignores frames with streamSeq <= current seq for the same sessionId, applies reset/append/clear
   * up to maxTextChars, evicts the oldest entry when exceeding maxConversations, and notifies only listeners for event.conversationId.
   */
  applyStreamEvent(event: SessionStreamDeltaMessage): void;

  /**
   * Precondition: sessions comes from a fresh StateSnapshot or legacy session.status compatibility frame.
   * Postcondition: hydrates active streamingText previews without regressing a newer streamSeq for the same session.
   */
  hydrateFromSnapshot(sessions: readonly SessionState[]): void;

  /**
   * Precondition: session comes from a legacy remote daemon emitting streamingText on session.status.
   * Postcondition: updates the conversation stream only when no native session.stream frame owns the active turn.
   */
  applyLegacySessionStatus(session: SessionState): void;

  /**
   * Precondition: conversationId identifies the target conversation.
   * Postcondition: clears the conversation preview atomically when sessionId matches (or is omitted) and notifies its listeners.
   */
  clearConversation(conversationId: ConversationId, sessionId?: SessionId | null): void;

  /**
   * Precondition: conversationId is any ConversationId.
   * Postcondition: returns the same LiveStreamEntry reference while that conversation's stream is unchanged.
   */
  getSnapshot(conversationId: ConversationId): LiveStreamEntry;

  /**
   * Precondition: listener is a callback compatible with useSyncExternalStore.
   * Postcondition: registers a per-conversation listener and returns an unsubscribe cleanup function.
   */
  subscribe(conversationId: ConversationId, listener: () => void): () => void;

  /**
   * Precondition: none.
   * Postcondition: returns the number of currently tracked conversation buffers, never exceeding maxConversations.
   */
  size(): number;

  /**
   * Precondition: none.
   * Postcondition: clears all buffered previews and listeners.
   */
  clearAll(): void;
}

/**
 * Precondition: options caps, when provided, are positive integers.
 * Postcondition: returns a bounded empty LiveStreamStore.
 */
export function createLiveStreamStore(_options?: LiveStreamStoreOptions): LiveStreamStore {
  throw new Error("Not implemented");
}
