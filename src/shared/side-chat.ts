// Invariant: WorkerKind cleanly separates task-dispatched Workers from read-only PM side chats at the type boundary.
import type { ConversationId, MessageId, WorkerId, WorkerMessageMeta, WorkerRecord } from "./domain.ts";
import type { HubCommand } from "./hub.ts";

import { MAX_WORKER_TITLE_CHARS, SIDE_CHAT_RETURN_MAX_BYTES, SIDE_CHAT_RETURN_MAX_CHARS } from "./limits.ts";

export const WORKER_KINDS = ["task", "side_chat"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export const SIDE_CHAT_DEFAULT_TITLE = "Side chat";

export const SIDE_CHAT_HUB_COMMANDS: readonly HubCommand[] = [
  "status",
  "checklist",
  "memory.show",
  "role.list",
  "role.show",
  "worker.list",
  "worker.show",
  "worker.log",
  "worker.search",
  "graph.list",
  "graph.show",
  "ask.list",
  "ask.show",
  "schedule.list",
  "schedule.show",
  "watch.list",
  "models",
  "caps",
];

export interface StartSideChatRequest {
  clientId: string;
  title?: string;
  initialText?: string;
  attachmentIds?: string[];
}

export interface StartSideChatResponse {
  workerId: WorkerId;
  conversationId: ConversationId;
  initialMessageId?: MessageId;
}

export interface DraftSideChatSummaryResponse {
  summary: string;
  throughMessageId: MessageId;
}

export interface ReturnSideChatRequest {
  clientId: string;
  summary: string;
  throughMessageId?: MessageId;
  endAfterSend?: boolean;
}

export type SideChatMessageMeta = {
  workerKind?: WorkerKind;
  returnId?: number;
  endAfterSend?: boolean;
};

export interface ReturnSideChatResponse {
  returnId: number;
  pmMessageId: MessageId;
  ended: boolean;
}

export interface RenameSideChatRequest {
  title: string;
}

export interface RenameSideChatResponse {
  conversationId: ConversationId;
  title: string;
}

export type SideChatSummaryValidation = { ok: true; text: string } | { ok: false; error: string };

/**
 * Precondition: worker carries an optional kind field (absent in records from older daemons).
 * Postcondition: returns "side_chat" when explicitly marked, otherwise defaults to "task".
 */
export function workerKindOf(worker: Pick<WorkerRecord, "kind"> | { workerKind?: WorkerKind } | null | undefined): WorkerKind {
  if (worker === null || worker === undefined) return "task";
  if ("kind" in worker) return worker.kind ?? "task";
  if ("workerKind" in worker) return worker.workerKind ?? "task";
  return "task";
}

/**
 * Precondition: line is a WorkerMessageMeta from a PM conversation message.
 * Postcondition: returns true only when line represents an explicit side-chat return card.
 */
export function isSideChatReturnEvent(line: Pick<WorkerMessageMeta, "event"> | null | undefined): boolean {
  return line?.event === "side_chat_returned";
}

/**
 * Precondition: summary is user-supplied return text from the Send to PM dialog.
 * Postcondition: trims whitespace, rejects empty text or text exceeding SIDE_CHAT_RETURN_MAX_CHARS / SIDE_CHAT_RETURN_MAX_BYTES,
 * and returns the normalized text when valid.
 */
export function validateSideChatReturnSummary(summary: string): SideChatSummaryValidation {
  const text = summary.trim();
  if (!text) return { ok: false, error: "Enter a summary" };
  if ([...text].length > SIDE_CHAT_RETURN_MAX_CHARS || new TextEncoder().encode(text).length > SIDE_CHAT_RETURN_MAX_BYTES) return { ok: false, error: "Summary is too long" };
  return { ok: true, text };
}

/**
 * Precondition: text is the user's first message in a newly created side chat.
 * Postcondition: extracts a clean single-line title capped at MAX_WORKER_TITLE_CHARS, or SIDE_CHAT_DEFAULT_TITLE when blank.
 */
export function deriveSideChatTitleFromMessage(text: string): string {
  return [...(text.trim().split(/\r?\n/u)[0]?.trim() || SIDE_CHAT_DEFAULT_TITLE)].slice(0, MAX_WORKER_TITLE_CHARS).join("");
}

/**
 * Precondition: workerId is positive, title is non-empty, and summary is validated non-empty conclusion text.
 * Postcondition: formats the project-agnostic Chinese return message delivered to the main PM session without altering the PM system prompt.
 */
export function formatSideChatReturnText(input: { workerId: WorkerId; title: string; summary: string }): string {
  return `分身侧聊 #${input.workerId}「${input.title}」的讨论结论：\n\n${input.summary}`;
}

export function buildSideChatIntroMessage(pmName: string): string {
  return `${pmName.trim() || "项目经理"}的只读分身\n你可以在这里和我聊清问题，不会打断主项目经理的工作。发出第一条消息后才会创建侧聊。聊完可以把结论发回主项目经理，也可以直接关闭。`;
}

export function hasSideChatInitialInput(text: string, attachmentCount: number): boolean {
  return text.trim().length > 0 || attachmentCount > 0;
}
