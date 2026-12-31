import type { WorkerMessageMeta } from "../../../../shared/index.ts";
import type { WorkerNow } from "../../../data-view.ts";
import { formatTime } from "../../../format.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { formatDuration } from "../../../step-labels.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { endStatus } from "../../../worker-facts.ts";

export interface WorkerLine {
  readonly state: TargetState;
  readonly end: string;
}

function recorded(line: WorkerMessageMeta, at: number): WorkerNow {
  const failure = line.event === "turn_failed" || line.event === "worktree_failed" ? line.event : undefined;
  return { state: endStatus(line, failure), at };
}

const elapsed = (ms: number): string => formatDuration(ms < MINUTE_TICK_MS ? ms : Math.floor(ms / MINUTE_TICK_MS) * MINUTE_TICK_MS);

/** What the Worker does now, and not what it did when the message came. The recorded result stands in while its conversation is not loaded, which only happens to one that is over. */
export function workerLineOf(line: WorkerMessageMeta, at: number, now: WorkerNow, clock: number): WorkerLine {
  switch (now.state) {
    case "working":
      return { state: "working", end: now.at === null ? "" : elapsed(clock - now.at) };
    case "waiting":
      return now.waitingFor === "you" ? { state: "needsYou", end: "Needs you" } : { state: "waiting", end: "Waiting" };
    case "failed":
      return { state: "error", end: formatTime(now.at ?? at) };
    case "done":
    case "cancelled":
      return { state: now.state, end: formatTime(now.at ?? at) };
    case "open":
      return { state: "notDone", end: formatTime(at) };
    case "unknown":
      return workerLineOf(line, at, recorded(line, at), clock);
  }
}
