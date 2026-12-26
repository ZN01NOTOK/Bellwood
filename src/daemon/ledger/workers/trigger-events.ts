import type { Pending } from "../context.ts";
import type { MessageDbRow, WorkerDbRow } from "../rows.ts";
import { currentGroup } from "../task-groups.ts";
import { stageResourceWork } from "./manual-resume.ts";
import type { WorkersCtx, WorkerTriggerFact } from "./types.ts";

export type WorkerTriggerInput = Pick<WorkerTriggerFact, "kind" | "status" | "prUrl" | "reportedCommit" | "reportedVerdict" | "groupId">;
type SourceRow = Pick<MessageDbRow, "id" | "session_id">;

function triggerFact(w: WorkersCtx, worker: WorkerDbRow, row: SourceRow, input: WorkerTriggerInput): WorkerTriggerFact {
  const roleId = worker.role_id;
  const role = roleId === null ? undefined : w.db.get<{ name: string }>(
    "SELECT name FROM worker_roles WHERE project_id=? AND id=?", worker.project_id, roleId,
  )?.name;
  const report = input.kind === "report" || input.kind === "review-result";
  const groupId = report ? input.groupId : currentGroup(w.db, worker.id)?.id;
  let throughEventId: number | undefined;
  if (groupId !== undefined) {
    // A review can settle after a move or another group event.
    throughEventId = report
      ? w.db.get<{ id: number }>("SELECT id FROM task_group_events WHERE kind='report' AND message_id=? AND group_id=?", row.id, groupId)?.id
      : w.db.get<{ id: number }>("SELECT id FROM task_group_events WHERE group_id=? ORDER BY id DESC LIMIT 1", groupId)?.id;
  }
  return {
    ...input, pmId: worker.pm_id, workerId: worker.id, roleId, ...(role ? { role } : {}),
    sourceId: String(row.id), messageId: row.id, ...(row.session_id === null ? {} : { sourceMessageId: row.id }),
    ...(groupId === undefined ? {} : { groupId, throughEventId }),
  };
}

export function workerTriggerIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, row: SourceRow, input: WorkerTriggerInput) {
  const emit = w.options.onTriggerEventIn;
  if (!emit || worker.kind !== "task") return;
  // Releasing this guard must fail if SQLite discarded the entire business transaction.
  w.db.transaction(() => {
    try {
      const change = p.changes.findLast(c => (c.type === "message.created" || c.type === "message.updated") && c.data.message.id === row.id);
      const carrier = change?.type === "message.created" || change?.type === "message.updated" ? change : undefined;
      const copy = carrier ? { ...carrier.data.message, meta: structuredClone(carrier.data.message.meta) } : undefined;
      stageResourceWork(w.db, p, staged => {
        if (carrier && copy) staged.changes.push({ ...carrier, data: { ...carrier.data, message: copy } });
        emit(staged, triggerFact(w, worker, row, input));
        if (copy) staged.changes.shift();
      });
      if (carrier && copy) carrier.data.message.meta = copy.meta;
    } catch {
      p.after.push(() => w.options.log?.(`Worker trigger failed: ${input.kind}, worker #${worker.id}, message #${row.id}`));
    }
  });
}
