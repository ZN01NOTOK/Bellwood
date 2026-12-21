import type { WorkerId } from "../../../shared/domain.ts";
import { DEFAULT_WORKER_MAX_TIME_MS } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { checkWorkerMaxTimeMs } from "../../../shared/schedule.ts";
import { buildWorkerFirstMessage } from "../../prompt.ts";
import type { Db } from "../../store/index.ts";
import type { Pending } from "../context.ts";
import { toWorkerRecord, type WorkerDbRow } from "../rows.ts";
import { kickOffWorkerIn } from "./create.ts";
import { stageResourceWork } from "./manual-resume.ts";
import { projectRow, workerRow, workerSession } from "./ctx.ts";
import { queueEntryOf, queueHeadOf, type QueueScope } from "./queue-state.ts";
import type { WorkersCtx } from "./types.ts";

export function enqueueWorkerIn(db: Db, worker: WorkerDbRow, name: string, maxTimeMs: number): void {
  if (worker.project_id === null) throw new Error(`queued worker #${worker.id} is missing project_id`);
  db.run(
    "INSERT INTO worker_queue_entries (worker_id, project_id, pm_id, name, pending_start) VALUES (?, ?, ?, ?, json_object('maxTimeMs', ?))",
    worker.id, worker.project_id, worker.pm_id, name, maxTimeMs,
  );
}

function pendingMaxTime(raw: string): number {
  const value = (JSON.parse(raw) as { maxTimeMs?: unknown }).maxTimeMs;
  return checkWorkerMaxTimeMs(value) === null ? (value as number) : DEFAULT_WORKER_MAX_TIME_MS;
}

/** Release the earliest open Worker of the queue once; returns the id handed to the normal start path. */
export function admitQueueHeadIn(w: WorkersCtx, p: Pending, scope: QueueScope): WorkerId | null {
  const head = queueHeadOf(w.db, scope);
  if (head === undefined || head.pending_start === null) return null;
  if (w.db.run("UPDATE worker_queue_entries SET pending_start = NULL WHERE worker_id = ? AND pending_start IS NOT NULL", head.worker_id).changes !== 1) return null;
  const worker = workerRow(w, head.worker_id)!;
  const firstMessageText = buildWorkerFirstMessage({
    project: w.projects.projectCard(projectRow(w, head.project_id)),
    worker: toWorkerRecord(worker),
    task: worker.task,
  });
  kickOffWorkerIn(w, p, { worker, session: workerSession(w, worker), firstMessageText, maxTimeMs: pendingMaxTime(head.pending_start), deferTimer: true });
  return worker.id;
}

export type QueueHandoff = { workerId: WorkerId; error: string | null };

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
    const worker = workerRow(w, head.worker_id)!;
    w.messages.insertSystemMessage(p, worker.pm_conversation_id, { event: "driver.warning", sessionId: workerSession(w, worker).id, uuid: `queue-handoff:${worker.id}:${ended.id}` },
      `队列 ${entry.name}：轮到 Worker #${worker.id} 开工时出错（${reason}），它仍在排队、没有开工。处理后可用 ${HUB_COMMAND} worker end ${worker.id} 取消并重派。`);
    return { workerId: worker.id, error: reason };
  }
}
