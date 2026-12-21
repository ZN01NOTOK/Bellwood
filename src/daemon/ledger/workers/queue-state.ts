import { HUB_COMMAND } from "../../../shared/names.ts";
import type { WorkerQueueState } from "../../../shared/worker-queue.ts";
import type { Db } from "../../store/index.ts";

export type QueueEntry = { worker_id: number; project_id: number; pm_id: number; name: string; pending_start: string | null };
export type QueueScope = Pick<QueueEntry, "project_id" | "pm_id" | "name">;

const OPEN_IN_SCOPE = `FROM worker_queue_entries q JOIN workers w ON w.id = q.worker_id
  WHERE q.project_id = ? AND q.pm_id = ? AND q.name = ? AND w.status = 'open'`;

export const queueEntryOf = (db: Db, workerId: number) => db.get<QueueEntry>("SELECT * FROM worker_queue_entries WHERE worker_id = ?", workerId);

export const queueHeadOf = (db: Db, s: QueueScope) =>
  db.get<QueueEntry>(`SELECT q.* ${OPEN_IN_SCOPE} ORDER BY q.worker_id LIMIT 1`, s.project_id, s.pm_id, s.name);

/** An open queued Worker whose start has not been released yet: nothing may run for it. */
export function queueWaiting(db: Db, workerId: number): boolean {
  return db.get(
    `SELECT 1 AS x FROM worker_queue_entries q JOIN workers w ON w.id = q.worker_id
      WHERE q.worker_id = ? AND q.pending_start IS NOT NULL AND w.status = 'open'`,
    workerId,
  ) !== undefined;
}

export const QUEUE_WAITING_SQL = (worker: string) =>
  `EXISTS (SELECT 1 FROM worker_queue_entries q WHERE q.worker_id = ${worker} AND q.pending_start IS NOT NULL)`;

export function queueStateOf(db: Db, workerId: number): WorkerQueueState | null {
  const entry = queueEntryOf(db, workerId);
  if (entry === undefined) return null;
  const head = queueHeadOf(db, entry)?.worker_id ?? null;
  const ahead = db.get<{ n: number }>(`SELECT count(*) AS n ${OPEN_IN_SCOPE} AND q.worker_id < ?`, entry.project_id, entry.pm_id, entry.name, workerId)!.n;
  return { name: entry.name, waiting: queueWaiting(db, workerId), headWorkerId: head, ahead };
}

export function queueStatesOf(db: Db, workerIds: readonly number[]): Map<number, WorkerQueueState> {
  const queued = workerIds.length === 0 ? [] : db.all<{ worker_id: number }>(
    "SELECT worker_id FROM worker_queue_entries WHERE worker_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(workerIds),
  );
  return new Map(queued.flatMap(({ worker_id }) => {
    const state = queueStateOf(db, worker_id);
    return state === null ? [] : [[worker_id, state] as const];
  }));
}

export function queueWaitingConflict(db: Db, workerId: number): string | null {
  if (!queueWaiting(db, workerId)) return null;
  const head = queueStateOf(db, workerId)?.headWorkerId;
  const wait = head === null || head === undefined || head === workerId ? "" : `，等 #${head} 收工后才轮到它`;
  return `Worker #${workerId} 还在排队${wait}，尚未开工，现在不能发消息或改时限；不需要了用 ${HUB_COMMAND} worker end ${workerId} 取消`;
}

export function queueStateText(state: WorkerQueueState, workerId: number): string {
  if (!state.waiting) {
    return state.headWorkerId === workerId
      ? `队列 ${state.name}：它在队首，已按原流程开工；同队后派的 Worker 等它收工后依次开工。`
      : `队列 ${state.name}：已轮到它并按原流程开工。`;
  }
  const ahead = state.ahead > 1 ? `，前面还有 ${state.ahead} 个` : "";
  const head = state.headWorkerId === null ? "" : `，等 #${state.headWorkerId} 收工`;
  return `队列 ${state.name}：已排队${head}${ahead}，尚未开工（没建目录、没跑准备命令、没发任务、不计时）。` +
    `轮到它时自动开工，不需要了用 ${HUB_COMMAND} worker end ${workerId} 取消。`;
}
