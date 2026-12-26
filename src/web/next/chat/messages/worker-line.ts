import type { WorkerMessageMeta } from "../../../../shared/index.ts";
import type { WorkerNow } from "../../../data-view.ts";
import { formatTime } from "../../../format.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { formatDuration } from "../../../step-labels.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { reportStatus } from "../../../worker-facts.ts";

export interface WorkerLine {
  readonly state?: TargetState;
  readonly end: string;
}

/** How a Worker's row looks from what the message itself recorded. */
function recordedWorkerLine(line: WorkerMessageMeta, at: number): WorkerLine {
  const failure = line.event === "turn_failed" || line.event === "worktree_failed" ? line.event : undefined;
  const status = reportStatus(line, failure, line.completedStep ? "done" : undefined);
  if (status === "failed") return { state: "error", end: formatTime(at) };
  if (status === "flagged") return { state: "waiting", end: "Waiting" };
  return { ...(status === "done" ? { state: "done" as const } : {}), end: formatTime(at) };
}

const elapsed = (ms: number): string => formatDuration(ms < MINUTE_TICK_MS ? ms : Math.floor(ms / MINUTE_TICK_MS) * MINUTE_TICK_MS);

/** What the Worker does now, and not what it did when the message came. The recorded result stands in while nothing is known. */
export function workerLineOf(line: WorkerMessageMeta, at: number, now: WorkerNow, clock: number): WorkerLine {
  switch (now.state) {
    case "working":
      return { state: "working", end: now.at === null ? "" : elapsed(clock - now.at) };
    case "waiting":
      return now.waitingFor === "you" ? { state: "needsYou", end: "Needs you" } : { state: "waiting", end: "Waiting" };
    case "failed":
      return { state: "error", end: formatTime(now.at ?? at) };
    case "done":
      return { state: "done", end: formatTime(now.at ?? at) };
    case "ended":
      return { end: formatTime(now.at ?? at) };
    default:
      return recordedWorkerLine(line, at);
  }
}
