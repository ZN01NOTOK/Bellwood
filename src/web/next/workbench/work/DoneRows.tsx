import { memo } from "react";
import type { GroupCandidate, HistoryItem, WorkerMatch } from "../../../../shared/task-groups.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Row } from "../../../ui/row.tsx";
import { WorkGroupIcon } from "../../../ui/target-icons.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { clockOf, timeOrDay } from "./times.ts";
import { activeFact, endedFact, overFact, workerName } from "./work-rows.ts";

type Mark = (node: HTMLElement | null) => void;
type Actions = { markRow: Mark; open: WorkAccess["open"]; onOpenWorker: (id: number) => void };

export const doneKey = (item: HistoryItem) => item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.workerId}`;

export const DoneRow = memo(function DoneRow({ item, today, markRow, open, onOpenWorker }: Actions & {
  item: HistoryItem;
  today?: number;
}) {
  const time = today === undefined ? clockOf(item.finishedAt) : timeOrDay(item.finishedAt, today);
  const name = item.kind === "graph" ? item.title : workerName(item.workerId, item.title);
  const { state, end } = item.kind === "worker" ? overFact(item.latestReport, item.failure, item.outcome, time)
    : { state: item.outcome === "done" ? "done" as const : "cancelled" as const, end: time };
  return (
    <li ref={markRow}>
      <Row name={name} state={state} end={end}
        onClick={() => item.kind === "graph" ? open({ view: "graph", item }) : onOpenWorker(item.conversationId)} />
    </li>
  );
});

export const GroupMatch = memo(function GroupMatch({ group, markRow, open }: Pick<Actions, "markRow" | "open"> & { group: GroupCandidate }) {
  return (
    <li ref={markRow}>
      <Row name={`${group.name} G${group.id}`} icon={WorkGroupIcon} end={group.matchedName ? `Was ${group.matchedName}` : undefined}
        onClick={() => open({ view: "group", groupId: group.id })} />
    </li>
  );
});

export const WorkerResult = memo(function WorkerResult({ worker, live, today, markRow, onOpenWorker }: Omit<Actions, "open"> & {
  worker: WorkerMatch;
  live: WorkerEntry | undefined;
  today: number;
}) {
  const fact = worker.status === "ended" ? endedFact(worker, today) : activeFact(worker, live);
  return (
    <li ref={markRow}>
      <Row name={workerName(worker.workerId, worker.title)} state={fact.state} end={fact.end || undefined}
        onClick={() => onOpenWorker(worker.conversationId)} />
    </li>
  );
});
