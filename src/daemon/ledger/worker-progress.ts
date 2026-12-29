import { CHECKLIST_MESSAGE_KIND, checklistOf, type WorkerProgress } from "../../shared/checklist.ts";
import type { ConversationId } from "../../shared/domain.ts";
import type { Db } from "../store/index.ts";
import { parseMessageMeta } from "./rows.ts";
import { storedStepSummary } from "./steps.ts";

interface ProgressRow {
  conversationId: ConversationId;
  meta: string | null;
  updatedAt: number;
  fromTurn: WorkerProgress["fromTurn"];
}

interface ProgressView {
  progress: WorkerProgress;
  ratio: string;
  detail: string;
}

export function workerProgress(db: Db, conversations: readonly ConversationId[]): Map<ConversationId, ProgressView> {
  const result = new Map<ConversationId, ProgressView>();
  if (!conversations.length) return result;
  const rows = db.all<ProgressRow>(
    `SELECT ids.value AS conversationId, m.meta, m.updated_at AS updatedAt,
            CASE WHEN m.session_id = t.session_id AND m.id BETWEEN t.first_output_id AND t.last_output_id THEN 'current' ELSE 'previous' END AS fromTurn
       FROM json_each(?) ids
       JOIN workers w ON w.worker_conversation_id = ids.value AND w.kind = 'task'
       JOIN messages m ON m.id = (SELECT id FROM messages WHERE conversation_id = ids.value AND kind = '${CHECKLIST_MESSAGE_KIND}' ORDER BY id DESC LIMIT 1)
       LEFT JOIN turns t ON t.id = (SELECT id FROM turns WHERE conversation_id = ids.value ORDER BY id DESC LIMIT 1)`,
    JSON.stringify(conversations),
  );
  for (const { conversationId, meta, updatedAt, fromTurn } of rows) {
    const items = checklistOf({ kind: CHECKLIST_MESSAGE_KIND, meta: parseMessageMeta(CHECKLIST_MESSAGE_KIND, meta) });
    if (!items?.length) continue;
    const index = items.findIndex(item => item.status === "in_progress");
    const active = items[index];
    const current = active ? storedStepSummary(active.title) : null;
    const done = items.filter(item => item.status === "completed").length;
    const ratio = `${active ? index + 1 : done}/${items.length}`;
    const detail = active ? `第 ${ratio} 项「${current}」` : `已完成 ${ratio} 项`;
    result.set(conversationId, { progress: { current, done, total: items.length, updatedAt, fromTurn }, ratio, detail });
  }
  return result;
}
