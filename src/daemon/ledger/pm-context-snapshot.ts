// Invariant: context collection runs synchronous read-only SQLite queries and never touches or blocks live agent sessions.
import type { AgentSessionRow, ConversationId, MessageId, PmId, SessionId } from "../../shared/domain.ts";
import type { SessionPreambleOptions } from "../../shared/driver.ts";
import type { Db } from "../store/index.ts";
import type { GenerationAnchor, PriorSessionTranscriptRef, TranscriptLookup } from "./vendor-switch-context.ts";

export interface RunningTurnSummary {
  turnId: number;
  inputPreview: string;
  lastToolName: string | null;
}

export interface PmContextSnapshotInput {
  pmId: PmId;
  pmConversationId: ConversationId;
  upToMessageId?: MessageId | null;
  targetSessionId: SessionId;
  sourceSessionId?: SessionId | null;
  maxHistoryBytes: number;
  findTranscript: TranscriptLookup;
  at: number;
}

export interface PmContextSnapshotResult {
  anchor: GenerationAnchor;
  historyEntriesNewestFirst: string[];
  historyTruncated: boolean;
  priorSessions: PriorSessionTranscriptRef[];
  pendingAsksText: string;
  agendaText: string | null;
  runningTurn: RunningTurnSummary | null;
}

export interface SideChatPreambleInput {
  session: AgentSessionRow;
  pmId: PmId;
  pmConversationId: ConversationId;
  sourceSessionId: SessionId | null;
  forkCutMessageId: MessageId;
  findTranscript: TranscriptLookup;
  at: number;
  options?: SessionPreambleOptions;
}

/**
 * Precondition: sessionId identifies an agent session in db.
 * Postcondition: returns a bounded preview of the currently running turn and latest tool call when one is active, or null when idle.
 */
export function runningTurnSummaryOf(db: Db, sessionId: SessionId): RunningTurnSummary | null {
  void db;
  void sessionId;
  throw new Error("Not implemented");
}

/**
 * Precondition: pmConversationId belongs to pmId in db and maxHistoryBytes is non-negative.
 * Postcondition: synchronously collects the generation anchor, bounded newest-first history up to upToMessageId,
 * live agenda, pending asks, prior transcripts, and optional running-turn summary without modifying db.
 */
export function collectPmContextSnapshot(db: Db, input: PmContextSnapshotInput): PmContextSnapshotResult {
  void db;
  void input;
  throw new Error("Not implemented");
}

/**
 * Precondition: input.session is a side_chat Worker session whose preamble has not yet been consumed.
 * Postcondition: returns a vendor-budgeted Chinese preamble string for turn 1, or null when no context is available.
 */
export function buildSideChatPreamble(db: Db, input: SideChatPreambleInput): string | null {
  void db;
  void input;
  throw new Error("Not implemented");
}
