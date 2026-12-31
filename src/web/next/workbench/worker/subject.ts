import type { ConversationId, PmId, SessionState, WorkerId } from "../../../../shared/index.ts";
import { ApiError } from "../../../client.ts";
import { formatWorkerDuration } from "../../../components/WorkerDetail.tsx";
import type { WorkerMenuFacts } from "../../../components/WorkerDetail.tsx";
import type { WorkerNow } from "../../../data-view.ts";
import { webErrorText } from "../../../format.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { workerName } from "../work/work-rows.ts";

export interface WorkerSubject {
  readonly key: string;
  readonly kind: "worker" | "side-chat" | "draft";
  readonly conversationId: ConversationId | null;
  readonly pmId: PmId | null;
  readonly title: string;
  readonly workerId: WorkerId | null;
  readonly state: TargetState | null;
  readonly session: SessionState | null;
  readonly isEnded: boolean;
  readonly isRunning: boolean;
  readonly role: string | null;
  readonly facts: WorkerMenuFacts;
}

export const headingOf = ({ kind, workerId, title }: Pick<WorkerSubject, "kind" | "workerId" | "title">): string =>
  kind === "worker" && workerId !== null ? workerName(workerId, title) : title;

/** Null only for a conversation that is not loaded, and for a side chat that waits for nobody. */
export function headerStateOf({ state, waitingFor }: WorkerNow): TargetState | null {
  switch (state) {
    case "working": return "working";
    case "waiting": return waitingFor === "you" ? "needsYou" : "waiting";
    case "failed": return "error";
    case "done":
    case "cancelled":
    case "ended": return state;
    case "open": return "notDone";
    case "unknown": return null;
  }
}

export interface FactRow {
  readonly label: "Role" | "Model" | "Duration" | "Branch" | "Access";
  readonly value: string;
}

export function factRowsOf({ role, facts }: Pick<WorkerSubject, "role" | "facts">, now: number): FactRow[] {
  const { model, duration, branch, readonly } = facts;
  const rows: readonly { readonly label: FactRow["label"]; readonly value: string | null }[] = [
    { label: "Role", value: role },
    { label: "Model", value: model },
    { label: "Duration", value: duration && formatWorkerDuration((duration.endedAt ?? now) - duration.startedAt) },
    { label: "Branch", value: branch },
    { label: "Access", value: readonly === true ? "Read-only" : null },
  ];
  return rows.filter((row): row is FactRow => row.value !== null);
}

const NO_ANSWER: ReadonlySet<string | null> = new Set(["network", "timeout", "device_offline"]);

export const failureOf = (what: string, error: unknown, computer: string): string =>
  error instanceof ApiError && NO_ANSWER.has(error.code) ? `${what}, ${computer} didn’t answer` : `${what}: ${webErrorText(error).text}`;
