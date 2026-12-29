import type { MessageId } from "../../../shared/domain.ts";
import type { Pending } from "../context.ts";
import { workerResult } from "../notice-currency.ts";
import { cancelAttachedRemindersIn } from "../trigger-delivery.ts";
import type { WorkerDbRow } from "../rows.ts";
import type { WorkersCtx } from "./types.ts";

export interface CancelWorkerPmNoticesOptions {
  excludeMessageIds?: ReadonlySet<MessageId>;
}

export function cancelQueuedWorkerPmNoticesIn(
  w: WorkersCtx,
  p: Pending,
  worker: Pick<WorkerDbRow, "id" | "pm_conversation_id">,
  options?: CancelWorkerPmNoticesOptions,
): MessageId[] {
  const rows = w.db.all<{ id: MessageId; review: string | null; event: string | null }>(
    `SELECT id, CASE WHEN json_valid(meta) THEN meta->>'$.reviewFact.verification' END review,
       CASE WHEN json_valid(meta) THEN meta->>'$.event' END event
     FROM messages WHERE conversation_id=? AND worker_id=? AND sender='system' AND status='queued'`,
    worker.pm_conversation_id, worker.id,
  );
  return rows.flatMap(({ id, review, event }) => {
    if (event === "side_chat_returned" || options?.excludeMessageIds?.has(id)) return [];
    const result = event === "report" || event === "turn_failed" ? workerResult(w.db, id) : undefined;
    if (result?.independent) {
      if (result.reminders) cancelAttachedRemindersIn(w.db, p, w.messages.getMessage(id)!, w.now());
      return [];
    }
    if (review && w.db.get("SELECT 1 FROM workers WHERE id=? AND status='ended'", worker.id)) return [];
    w.messages.transition(p, id, "stopped");
    return [id];
  });
}
