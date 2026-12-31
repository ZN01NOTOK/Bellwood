import type { WorkerMessageMeta } from "../../../../shared/index.ts";
import type { WorkerNow } from "../../../data-view.ts";
import { formatTime } from "../../../format.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { formatDuration } from "../../../step-labels.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";

export interface WorkerLine {
  readonly state: TargetState;
  readonly end: string;
}

const elapsed = (ms: number): string => formatDuration(ms < MINUTE_TICK_MS ? ms : Math.floor(ms / MINUTE_TICK_MS) * MINUTE_TICK_MS);

/** What the Worker does now, and not what it did when the message came. While its conversation is not loaded, only a failure that the message itself is about is certain. */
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
    case "ended":
      return { state: "ended", end: formatTime(at) };
    case "open":
      return { state: "notDone", end: formatTime(at) };
    case "unknown":
      return { state: line.event === "turn_failed" || line.event === "worktree_failed" ? "error" : "notDone", end: formatTime(at) };
  }
}
