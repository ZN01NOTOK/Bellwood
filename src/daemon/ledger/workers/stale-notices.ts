import type { MessageId } from "../../../shared/domain.ts";
import type { Pending } from "../context.ts";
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
  const rows = w.db.all<{ id: MessageId; review: string | null }>(
    "SELECT id,json_extract(CASE WHEN json_valid(meta) THEN meta END,'$.reviewFact.verification') review FROM messages WHERE conversation_id = ? AND worker_id = ? AND sender = 'system' AND status = 'queued' AND coalesce(json_extract(CASE WHEN json_valid(meta) THEN meta END, '$.event'), '') != 'side_chat_returned'",
    worker.pm_conversation_id, worker.id,
  );
  return rows.flatMap(({ id, review }) => {
    if (options?.excludeMessageIds?.has(id)) return [];
    if (review && w.db.get("SELECT 1 FROM workers WHERE id=? AND status='ended'", worker.id)) return [];
    w.messages.transition(p, id, "stopped");
    return [id];
  });
}
