// Ephemeral streaming text channel owned by the ledger.
// Invariants: never writes to SQLite, never appends to ChangeLog, enforces MAX_STREAMING_TEXT_CHARS,
// STREAMING_DELTA_MAX_CHARS_PER_FRAME, and MAX_ACTIVE_STREAM_BUFFERS, emits strictly monotonic streamSeq
// per session, and cancels every pending timer synchronously on clear or close.
import type { SessionStreamDeltaMessage } from "../../shared/api.ts";
import type { ConversationId, SessionId, Unsubscribe } from "../../shared/domain.ts";

export interface StreamDeltaInput {
  readonly sessionId: SessionId;
  readonly conversationId: ConversationId;
  readonly delta: string;
  readonly reset?: boolean;
}

export interface StreamChannelOptions {
  readonly now?: () => number;
  readonly coalesceMs?: number;
  readonly maxTextChars?: number;
  readonly maxFrameChars?: number;
  readonly maxBuffers?: number;
}

export interface StreamChannel {
  /**
   * Precondition: input identifies a live session and conversation; ignored when closed.
   * Postcondition: appends or resets the session preview up to maxTextChars, flushes the first chunk
   * immediately (0ms delay), coalesces subsequent deltas within coalesceMs, and chunks any frame
   * above maxFrameChars into ordered SessionStreamDeltaMessage emissions.
   */
  push(input: StreamDeltaInput): void;

  /**
   * Precondition: sessionId identifies a session whose preview is ending or committed.
   * Postcondition: cancels any pending coalescing timer, removes the session preview buffer, and emits
   * one mode "clear" message with an incremented streamSeq when a preview was active.
   */
  clear(sessionId: SessionId, conversationId?: ConversationId): void;

  /**
   * Precondition: sessionId is any SessionId.
   * Postcondition: returns the current accumulated preview string for snapshot hydration, or undefined when inactive.
   */
  previewOf(sessionId: SessionId): string | undefined;

  /**
   * Precondition: none.
   * Postcondition: returns the current number of active buffered sessions, never exceeding maxBuffers.
   */
  activeCount(): number;

  /**
   * Precondition: listener is a synchronous callback.
   * Postcondition: subscribes to ephemeral SessionStreamDeltaMessage emissions and returns an unsubscribe handle.
   */
  subscribe(listener: (event: SessionStreamDeltaMessage) => void): Unsubscribe;

  /**
   * Precondition: none.
   * Postcondition: cancels all timers, clears all buffers, marks the channel closed, and prevents any later emissions.
   */
  close(): void;
}

/**
 * Precondition: options values, when provided, are positive finite numbers.
 * Postcondition: returns an empty open StreamChannel bounded by shared limits.
 */
export function createStreamChannel(_options?: StreamChannelOptions): StreamChannel {
  throw new Error("Not implemented");
}
