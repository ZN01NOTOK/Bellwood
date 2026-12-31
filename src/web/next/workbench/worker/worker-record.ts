import type { ConversationId, WorkerId } from "../../../../shared/index.ts";
import { useWorkPage } from "../../../data-view.ts";
import type { WorkerNow } from "../../../data-view.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import type { WorkAccess } from "../../../work-visit.ts";
import { overFact } from "../work/work-rows.ts";
import { headerStateOf } from "./subject.ts";

/** What the ledger has on one Worker, read by its number. */
export function useWorkerRecord(access: WorkAccess | null, id: ConversationId | null, workerId: WorkerId | null) {
  const list = useWorkPage(access, workerId === null ? null : { window: "workers", search: `#${workerId}` });
  const record = workerId !== null && list.first?.kind === "workers" ? list.first.items.find((item) => item.conversationId === id && item.workerId === workerId) : undefined;
  return { list, record };
}

type WorkerRecord = NonNullable<ReturnType<typeof useWorkerRecord>["record"]>;

/** The record knows how a Worker ended when its last report is not loaded. */
export const workerMarkOf = (now: WorkerNow, record: WorkerRecord | undefined): TargetState | null =>
  now.guess && record?.status === "ended" ? overFact(record.latestReport, record.failure, record.outcome, "").state : headerStateOf(now);
