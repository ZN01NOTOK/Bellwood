import type { MessageId, WorkerEvent, WorkerId, WorkerMessageMeta } from "./domain.ts";

export function workerMessageDedupeKey(workerId: WorkerId, event: Exclude<WorkerEvent, "user_message">, turnMessageId: MessageId | null, turnId: number | null = null): string {
  if (event === "report" || event === "turn_failed" || event === "side_chat_returned") {
    if (turnMessageId !== null) {
      const key = `worker:${workerId}:${event}:${turnMessageId}`;
      return turnId === null || event === "side_chat_returned" ? key : `${key}:turn:${turnId}`;
    }
    if (event === "turn_failed" && turnId !== null) return `worker:${workerId}:turn_failed:turn:${turnId}`;
    throw new Error(`workerMessageDedupeKey: ${event} needs the turn's message id`);
  }
  return `worker:${workerId}:${event}`;
}

export function workerResultAnchor(
  workerId: WorkerId, event: "report" | "turn_failed", key: string | null,
  meta: { turnMessageId?: number | null; resultTurn?: number | null },
): MessageId | null {
  const anchor = Number(key?.split(":")[3]);
  if (!Number.isSafeInteger(anchor) || anchor <= 0) return null;
  if (meta.turnMessageId != null && meta.turnMessageId !== anchor) return null;
  const turn = meta.resultTurn;
  if (turn != null && (!Number.isSafeInteger(turn) || turn <= 0 || meta.turnMessageId !== anchor)) return null;
  return key === workerMessageDedupeKey(workerId, event, anchor, turn ?? null) ? anchor : null;
}

export function workerReportSource(
  row: { worker_id: number; worker_conversation_id: number; dedupe_key: string; ordinary: number },
  meta: WorkerMessageMeta,
): boolean {
  return meta.workerId === row.worker_id && meta.workerConversationId === row.worker_conversation_id &&
    meta.event === "report" && meta.workerKind !== "side_chat" &&
    (meta.resultTurn === undefined || (row.ordinary === 1 && !meta.reviewFact && !meta.completedStep && meta.resultTurn !== null)) &&
    workerResultAnchor(row.worker_id, "report", row.dedupe_key, meta) !== null;
}
