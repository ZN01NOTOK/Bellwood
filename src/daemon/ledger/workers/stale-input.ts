import type { Db } from "../../store/index.ts";
import { toMessage, type MessageDbRow } from "../rows.ts";
import { requiresWorkerResources } from "./resource-schema.ts";
import { isChecklistReminder } from "../../../shared/domain.ts";
import type { AnyActionRow } from "../../../shared/actions.ts";
import type { LedgerContext, Pending } from "../context.ts";
import type { LedgerMessages } from "../messages.ts";
import { taskDedupeKey } from "./text.ts";

export function retireObsolete(ctx: LedgerContext, p: Pending, messages: LedgerMessages, action: AnyActionRow) {
  const { db, workerExit } = ctx;
  if (!workerExit || workerExit.gate.checkAction(action)) return false;
  const retire = (sessionId: number, id: number, expected?: string) => {
    const input = workerExit.gate.inputId(sessionId, id);
    if (input && input !== expected && workerExit.gate.original(sessionId, input) && (expected || db.get(
      "SELECT 1 FROM actions WHERE type='session.send' AND dedupe_key=? AND json_extract(params,'$.executionId')=?",
      `${sessionId}:${id}:${input}`, input))) return;
    const message = messages.getMessage(id);
    if (message?.sessionId === sessionId && ["queued", "delivered", "processing"].includes(message.status ?? "")) {
      messages.projectInputStatus(p, id, "stopped", "原执行已失效，请手动续发");
    }
  };
  if (action.type === "session.send") {
    retire(action.params.sessionId, action.params.messageId, action.params.executionId);
  } else if (action.type === "worktree.create" || action.type === "worktree.sync") {
    const brief = db.get<{ id: number; session_id: number }>("SELECT id, session_id FROM messages WHERE dedupe_key=?", taskDedupeKey(action.params.workerId));
    if (brief) retire(brief.session_id, brief.id, action.params.executionId);
  }
  return true;
}

// A rider can still be queued after its execution closes. Never attach it to a later turn.
export function retirePreviousInputs(db: Db, p: Pending, previous: { sessionId: number; workerId: number }, restart = false) {
  for (const row of db.all<MessageDbRow>(
    `UPDATE messages SET status='stopped', failure_reason=NULL WHERE session_id=?
       AND status IN ('queued','delivered','processing') RETURNING *`, previous.sessionId)) {
    const message = toMessage(row);
    if (!isChecklistReminder(message)) p.changes.push({ type: "message.updated", data: { message } });
  }
  retireActions(db, previous, restart);
}

export function retireActions(db: Db, previous: { sessionId: number; workerId: number }, restart = false) {
  db.run(`UPDATE actions SET status='done',last_error='Original execution closed'
    WHERE (status='pending' OR (status='running' AND ?)) AND json_valid(params) AND
      ((type IN ('session.send','session.start') AND json_extract(params,'$.sessionId')=?)
        OR (type IN ('worktree.create','worktree.sync') AND json_extract(params,'$.workerId')=?))`,
    Number(restart), previous.sessionId, previous.workerId);
}

export function retireInterrupted({ db, workerExit }: LedgerContext, p: Pending) {
  if (!workerExit || !requiresWorkerResources(db)) return;
  for (const row of db.all<{ sessionId: number; workerId: number; executionId: string | null }>(
    `SELECT s.id AS sessionId,r.worker_id AS workerId,h.execution_id AS executionId
       FROM (SELECT worker_id FROM worker_resource_requests UNION SELECT worker_id FROM worker_launch_guards WHERE unavailable=1) r JOIN agent_sessions s ON s.worker_id=r.worker_id
       LEFT JOIN worker_resource_holds h ON h.worker_id=r.worker_id`)) {
    if (!row.executionId || !workerExit.allowed(row.sessionId, undefined, row.executionId)) {
      retirePreviousInputs(db, p, row, true);
    }
  }
}
