// Invariant: side_chat Workers are always workspace='main', readonly=true, excluded from task timers and PM agenda, and never write host state.
import type { Attachment } from "../../../shared/attachments.ts";
import type { AgentSessionRow, ConversationId, PmId, SessionId, WorkerId } from "../../../shared/domain.ts";
import type { HubResult } from "../../../shared/hub.ts";
import type {
  DraftSideChatSummaryResponse,
  RenameSideChatRequest,
  RenameSideChatResponse,
  ReturnSideChatRequest,
  ReturnSideChatResponse,
  StartSideChatRequest,
  StartSideChatResponse,
  WorkerKind,
} from "../../../shared/side-chat.ts";
import type { Db } from "../../store/index.ts";
import type { Pending } from "../context.ts";
import type { WorkersCtx } from "./types.ts";

export interface StartSideChatLedgerInput extends Omit<StartSideChatRequest, "attachmentIds"> {
  pmId: PmId;
  attachments?: Attachment[];
}

export interface ReturnSideChatLedgerInput extends ReturnSideChatRequest {
  conversationId: ConversationId;
}

/**
 * Precondition: called inside a write transaction; pmId names an unarchived PM with an active project and available read-only OS sandbox.
 * Postcondition: idempotently creates (or returns existing for the same pmId and clientId) a side_chat Worker with workspace='main' and readonly=true,
 * optionally enqueuing initialText/attachments as turn 1 without interrupting the main PM. Throws invalid/conflict when preconditions fail.
 */
export function startSideChatIn(w: WorkersCtx, p: Pending, input: StartSideChatLedgerInput): StartSideChatResponse {
  void w;
  void p;
  void input;
  throw new Error("Not implemented");
}

/**
 * Precondition: conversationId names an existing side_chat conversation.
 * Postcondition: extracts a concise editable summary draft covering messages after the latest return watermark.
 */
export function draftSideChatSummary(w: WorkersCtx, conversationId: ConversationId): DraftSideChatSummaryResponse {
  void w;
  void conversationId;
  throw new Error("Not implemented");
}

/**
 * Precondition: called inside a write transaction for an unarchived PM's side_chat conversation with non-empty validated summary.
 * Postcondition: idempotently records a worker_side_chat_returns row by (worker_id, client_id), queues one side_chat_returned ThreadCard message
 * to the main PM's current session without interrupting an active turn, and ends the side chat when endAfterSend !== false.
 */
export function returnSideChatToPmIn(w: WorkersCtx, p: Pending, input: ReturnSideChatLedgerInput): ReturnSideChatResponse {
  void w;
  void p;
  void input;
  throw new Error("Not implemented");
}

/**
 * Precondition: called inside a write transaction; conversationId names an unarchived side_chat conversation.
 * Postcondition: updates both conversations.title and workers.title with the normalized title and emits updated metadata.
 */
export function renameSideChatIn(
  w: WorkersCtx,
  p: Pending,
  conversationId: ConversationId,
  title: RenameSideChatRequest["title"],
): RenameSideChatResponse {
  void w;
  void p;
  void conversationId;
  void title;
  throw new Error("Not implemented");
}

/**
 * Precondition: called inside the transaction that records the user's first message in conversationId.
 * Postcondition: when conversationId is a side_chat still carrying SIDE_CHAT_DEFAULT_TITLE, derives and stores a title from firstUserText.
 */
export function maybeAutoTitleSideChatIn(w: WorkersCtx, p: Pending, conversationId: ConversationId, firstUserText: string): void {
  void w;
  void p;
  void conversationId;
  void firstUserText;
  throw new Error("Not implemented");
}

/**
 * Precondition: workerId is a Worker primary key in db.
 * Postcondition: returns true if and only if a matching row exists in worker_side_chats.
 */
export function isSideChatWorkerRow(db: Db, workerId: WorkerId): boolean {
  void db;
  void workerId;
  throw new Error("Not implemented");
}

/**
 * Precondition: sessionId is an agent_sessions primary key in db.
 * Postcondition: returns "side_chat" when the session belongs to a side_chat Worker, otherwise "task".
 */
export function sideChatKindOfSession(db: Db, sessionId: SessionId): WorkerKind {
  void db;
  void sessionId;
  throw new Error("Not implemented");
}

/**
 * Precondition: caller is a side_chat Worker session.
 * Postcondition: returns a hub status payload describing the side chat's read-only identity, owning PM, and active project.
 */
export function sideChatHubStatus(w: WorkersCtx, caller: AgentSessionRow): HubResult<"status"> {
  void w;
  void caller;
  throw new Error("Not implemented");
}
