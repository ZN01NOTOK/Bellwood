import { plainReportOf } from "../../../../shared/worker.ts";
import { isReadOnly } from "../../../devices.ts";
import type { DeviceRead } from "../../../devices.ts";
import { archiveDaysLeft, formatAgo, formatTime } from "../../../format.ts";
import type { WorkerOutcome, WorkerPhase } from "../../../selectors.ts";
import type { WorkerNow } from "../../../data-view.ts";

/** Why nobody can write to a conversation now. */
export interface Closed {
  readonly kind: "offline" | "archived" | "reported" | "waiting" | "ended" | "no-worktree";
  readonly text: string;
}

export interface ClosedFacts {
  readonly computer: string;
  readonly device: Pick<DeviceRead, "status" | "lastOnlineAt">;
  /** The project that the conversation belongs to, by its name in the left column. */
  readonly project: string;
  readonly archivedAt: number | null;
  /** Set for a Worker. A side chat is one that never waits for the project manager. */
  readonly worker: { readonly now: WorkerNow; readonly phase: WorkerPhase; readonly outcome: Pick<WorkerOutcome, "at" | "line"> | null } | null;
  readonly now: number;
}

const at = (word: string, time: number | null, now: number): string => (time === null ? word : `${word} ${formatTime(time, new Date(now))}`);

function closedWorker({ now, phase, outcome }: NonNullable<ClosedFacts["worker"]>, project: string, time: number): Closed | null {
  if (phase !== "ended") return now.state === "waiting" && now.waitingFor === "pm" ? { kind: "waiting", text: `Waiting for ${project}` } : null;
  // A result that later work replaced is not what this Worker ended with.
  const event = now.state === "done" || now.state === "failed" ? outcome?.line.event : undefined;
  if (event === "worktree_failed") return { kind: "no-worktree", text: "Couldn’t create its worktree" };
  if (event === "report" && plainReportOf(outcome!.line) !== "empty") return { kind: "reported", text: at("Reported", outcome!.at, time) };
  return { kind: "ended", text: at("Ended", now.at, time) };
}

/** The first reason that applies. A computer that is reconnecting still takes what you type, so it is not one. */
export function closedOf({ computer, device, project, archivedAt, worker, now }: ClosedFacts): Closed | null {
  if (isReadOnly(device.status)) {
    const seen = device.lastOnlineAt === null ? "" : `, last seen ${formatAgo(device.lastOnlineAt, now)}`;
    return { kind: "offline", text: `${computer} is offline${seen}` };
  }
  if (archivedAt != null) {
    const left = archiveDaysLeft(archivedAt, now);
    return { kind: "archived", text: left ? `Archived, ${left}` : "Archived" };
  }
  return worker && closedWorker(worker, project, now);
}
