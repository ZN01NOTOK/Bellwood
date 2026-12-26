import type { WorkerId } from "../../../shared/domain.ts";
import { DEFAULT_WORKER_MAX_TIME_MS } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { checkWorkerMaxTimeMs } from "../../../shared/schedule.ts";
import { buildWorkerFirstMessage } from "../../prompt.ts";
import type { Db } from "../../store/index.ts";
import type { Pending } from "../context.ts";
import { toWorkerRecord, type WorkerDbRow } from "../rows.ts";
import { enqueueSystemWakeupIn } from "../system-wakeups.ts";
import { kickOffWorkerIn } from "./create.ts";
import { stageResourceWork } from "./manual-resume.ts";
import { projectRow, workerRow, workerSession } from "./ctx.ts";
import { pendingStartOf, queueBlockedReason, queueEntryOf, queueHeadOf, type QueueEntry, type QueueScope } from "./queue-state.ts";
import type { WorkersCtx } from "./types.ts";

export function enqueueWorkerIn(db: Db, worker: WorkerDbRow, name: string, maxTimeMs: number, explicitGroupStart?: boolean): void {
  if (worker.project_id === null) throw new Error(`queued worker #${worker.id} is missing project_id`);
  db.run(
    "INSERT INTO worker_queue_entries (worker_id, project_id, pm_id, name, pending_start) VALUES (?, ?, ?, ?, ?)",
    worker.id, worker.project_id, worker.pm_id, name, JSON.stringify({ maxTimeMs, explicitGroupStart }),
  );
}

/** The same refusal a fresh queued request gets; checked again when a persisted entry reaches the front. */
export const queueStartRefusal = (w: WorkersCtx): string | null =>
  w.ctx.workerExit?.enroll ? "本机已启用受保护启动，暂不支持排队派工" : null;

/** Release the earliest open Worker of the queue once; returns the id handed to the normal start path. */
export function admitQueueHeadIn(w: WorkersCtx, p: Pending, scope: QueueScope): WorkerId | null {
  const head = queueHeadOf(w.db, scope);
  // A blocked head waits for the PM; retrying it on an unrelated end would repeat the failure and the notice.
  if (head === undefined || head.pending_start === null || queueBlockedReason(head) !== null) return null;
  const refusal = queueStartRefusal(w);
  if (refusal !== null) throw new Error(refusal);
  if (w.db.run("UPDATE worker_queue_entries SET pending_start = NULL WHERE worker_id = ? AND pending_start IS NOT NULL", head.worker_id).changes !== 1) return null;
  const worker = workerRow(w, head.worker_id)!;
  const firstMessageText = buildWorkerFirstMessage({
    project: w.projects.projectCard(projectRow(w, head.project_id)),
    worker: toWorkerRecord(worker),
    task: worker.task,
  });
  const { maxTimeMs: value, explicitGroupStart } = pendingStartOf(head.pending_start);
  const maxTimeMs = checkWorkerMaxTimeMs(value) === null ? (value as number) : DEFAULT_WORKER_MAX_TIME_MS;
  kickOffWorkerIn(w, p, { worker, session: workerSession(w, worker), firstMessageText, maxTimeMs, explicitGroupStart, deferTimer: true });
  return worker.id;
}

export type QueueHandoff = { workerId: WorkerId; error: string | null };

function blockHeadIn(w: WorkersCtx, p: Pending, head: QueueEntry, reason: string): void {
  w.db.run("UPDATE worker_queue_entries SET pending_start = json_set(pending_start, '$.blocked', ?) WHERE worker_id = ? AND pending_start IS NOT NULL",
    reason, head.worker_id);
  const worker = workerRow(w, head.worker_id)!;
  const text = `【队列 ${head.name}：Worker #${worker.id}（${worker.title}）开工受阻，需要处理】轮到它时没能开工：${reason}。` +
    `它仍在排队、没有开工，同队后面的 Worker 会一直等着。请处理原因后用 ${HUB_COMMAND} worker end ${worker.id} 取消它（同队下一个会接着开工），需要的话重新派。`;
  const pmSession = w.sessions.currentSession(worker.pm_conversation_id);
  if (pmSession === null) {
    w.messages.insertSystemMessage(p, worker.pm_conversation_id, { event: "pm.wakeup", source: "worker_queue", ref: String(worker.id) }, text);
    return;
  }
  enqueueSystemWakeupIn(w.ctx, p, pmSession, { conversationId: worker.pm_conversation_id, source: "worker_queue", ref: String(worker.id), text });
}

/** Runs in the transaction that records the Worker as ended; a failing hand-off rolls back alone so the end still commits. */
export function advanceQueueIn(w: WorkersCtx, p: Pending, ended: Pick<WorkerDbRow, "id">): QueueHandoff | null {
  const entry = queueEntryOf(w.db, ended.id);
  if (entry === undefined) return null;
  try {
    const workerId = stageResourceWork(w.db, p, staged => admitQueueHeadIn(w, staged, entry));
    return workerId === null ? null : { workerId, error: null };
  } catch (error) {
    const head = queueHeadOf(w.db, entry);
    if (head === undefined) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    blockHeadIn(w, p, head, reason);
    return { workerId: head.worker_id, error: reason };
  }
}
