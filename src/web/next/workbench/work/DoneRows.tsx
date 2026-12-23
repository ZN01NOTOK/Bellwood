import { memo } from "react";
import type { GroupCandidate, HistoryItem, WorkerMatch } from "../../../../shared/task-groups.ts";
import { Row } from "../../../ui/row.tsx";
import type { WorkAccess } from "../../../work-visit.ts";
import { reportStatus } from "../../../worker-facts.ts";
import { clockOf, timeOrDay } from "./times.ts";
import { activeFact, failureOf, workerName } from "./work-rows.ts";

type Mark = (node: HTMLElement | null) => void;
type Actions = { markRow: Mark; open: WorkAccess["open"]; onOpenWorker: (id: number) => void };

export const doneKey = (item: HistoryItem) => item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.workerId}`;

export const DoneRow = memo(function DoneRow({ item, today, markRow, open, onOpenWorker }: Actions & {
  item: HistoryItem;
  today?: number;
}) {
  const time = today === undefined ? clockOf(item.finishedAt) : timeOrDay(item.finishedAt, today);
  const name = item.kind === "graph" ? item.title : workerName(item.workerId, item.title);
  const failed = item.kind === "worker" && reportStatus(item.latestReport, item.failure, item.outcome) === "failed";
  const end = failed ? failureOf(item.latestReport, item.failure) : item.kind === "worker" && item.outcome === "cancelled" ? "Cancelled" : time;
  return (
    <li ref={markRow}>
      <Row name={name} state={failed ? "error" : undefined} end={end}
        onClick={() => item.kind === "graph" ? open({ view: "graph", item }) : onOpenWorker(item.conversationId)} />
    </li>
  );
});

export const GroupMatch = memo(function GroupMatch({ group, markRow, open }: Pick<Actions, "markRow" | "open"> & { group: GroupCandidate }) {
  return (
    <li ref={markRow}>
      <Row name={`${group.name} G${group.id}`} end={group.matchedName ? `Was ${group.matchedName}` : undefined}
        onClick={() => open({ view: "group", groupId: group.id })} />
    </li>
  );
});

export const WorkerResult = memo(function WorkerResult({ worker, today, markRow, onOpenWorker }: Omit<Actions, "open"> & {
  worker: WorkerMatch;
  today: number;
}) {
  const failed = reportStatus(worker.latestReport, worker.failure, "ended") === "failed";
  const fact = worker.status !== "ended" ? activeFact(worker) : failed
    ? { state: "error" as const, end: failureOf(worker.latestReport, worker.failure) }
    : { state: undefined, end: worker.endedAt === null ? "" : timeOrDay(worker.endedAt, today) };
  return (
    <li ref={markRow}>
      <Row name={workerName(worker.workerId, worker.title)} state={fact.state} end={fact.end || undefined}
        onClick={() => onOpenWorker(worker.conversationId)} />
    </li>
  );
});
