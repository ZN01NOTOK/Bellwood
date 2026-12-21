import { z } from "zod";
import { WORKER_QUEUE_NAME_MAX_CHARS } from "./limits.ts";
import { requestId } from "./task-group-input.ts";

export const workerQueueName = z.string().max(WORKER_QUEUE_NAME_MAX_CHARS).regex(/^[a-z0-9][a-z0-9-]*$/);

export interface WorkerQueueState {
  name: string;
  waiting: boolean;
  headWorkerId: number | null;
  ahead: number;
  /** Why the start failed when this Worker reached the front; it stays unstarted until the PM ends it. */
  blocked: string | null;
}

const QUEUE_EXCLUSIVE = ["node", "graphId", "slot", "review", "takeover", "noOuterSandbox"] as const;

/** Null when the worker.start body has no queue or a valid one; otherwise the reason to refuse it before anything is written. */
export function workerQueueConflict(body: Record<string, unknown>): string | null {
  if (!Object.hasOwn(body, "queue")) return null;
  if (!workerQueueName.safeParse(body.queue).success) return `--queue 只能用 1～${WORKER_QUEUE_NAME_MAX_CHARS} 个小写字母、数字或 -，且不能以 - 开头`;
  const clash = QUEUE_EXCLUSIVE.find(key => Object.hasOwn(body, key) && body[key] !== false);
  if (clash !== undefined) return "--queue 只用于独立 Worker，不能与 --node、--graph、--slot、审查、接手或 --no-outer-sandbox 同用";
  if (!requestId.safeParse(body.requestId).success) return "排队派工需要有效的 --request-id";
  return null;
}
