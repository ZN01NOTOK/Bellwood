import type { Db } from "../../store/index.ts";
import { LedgerRequestError } from "../../../shared/ledger.ts";
import type { Pending } from "../context.ts";
import type { WorkerDbRow } from "../rows.ts";
import { workerSession } from "./ctx.ts";
import type { WorkersCtx } from "./types.ts";

export function tryAutomatic(w: WorkersCtx, p: Pending, worker: WorkerDbRow, ref: string, ids: readonly number[], run: (pending: Pending) => void) {
  if (!w.ctx.workerExit?.gate.slotOf(worker.id)) return run(p);
  try {
    stageResourceWork(w.db, p, run);
  } catch (error) {
    if (!(error instanceof LedgerRequestError && error.code === "conflict")) throw error;
    manualResumeIn(w, p, worker, ref, error.message, ids);
  }
}

export function manualResumeIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, ref: string, reason: string | null, ids: readonly number[] = []) {
  const uuid = `manual-resume:${worker.id}:${ref}`;
  const meta = { event: "driver.warning", sessionId: workerSession(w, worker).id, uuid } as const;
  const original = ids.length ? `，原消息 #${ids.join("、#")}` : "";
  w.messages.insertSystemMessage(p, worker.pm_conversation_id, meta, reason === null
    ? `Worker #${worker.id}（${ref}）的应用许可无法核实是否送达，请项目经理核对后再决定是否手动续发。`
    : `Worker #${worker.id} 未恢复（${ref}${original}）。${reason}，请由项目经理手动续发。`);
}

export function stageResourceWork<T>(db: Db, p: Pending, run: (staged: Pending) => T): T {
  const staged: Pending = { changes: [], actions: [], stops: [], after: [], pushed: new Map() };
  const result = db.transaction(() => run(staged));
  p.changes.push(...staged.changes);
  p.actions.push(...staged.actions);
  p.stops.push(...staged.stops);
  p.after.push(...staged.after);
  for (const [id, key] of staged.pushed) p.pushed.set(id, key);
  return result;
}
