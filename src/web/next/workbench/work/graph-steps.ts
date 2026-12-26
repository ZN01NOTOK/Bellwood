import { useEffect, useMemo } from "react";
import type { TaskGraph, TaskNode, WorkerId } from "../../../../shared/index.ts";
import { workersByWorkerId } from "../../../selectors.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { usePendingWorkerNavigation } from "../../../usePendingWorkerNavigation.ts";
import type { NeedWorkersFn } from "../../../usePendingWorkerNavigation.ts";
import { graphItemOf } from "../../../work-overview-model.ts";
import { isStepSkippable } from "../../../work-panel-model.ts";
import { graphDeliveryOf, nodeWorkStatusOf, stepStatusDetailLabelOf, WORK_STATUS_META } from "../../../work-status.ts";
import type { WorkStatus } from "../../../work-status.ts";
import type { RowFact } from "./work-rows.ts";

const STATES: Readonly<Record<WorkStatus, TargetState | undefined>> = {
  waiting: "needsYou", running: "working", flagged: "waiting", waiting_pm: "waiting", failed: "error", done: "done",
  pending: undefined, skipped: undefined, cancelled: undefined,
};
/** Their mark says it all. */
const PLAIN: ReadonlySet<WorkStatus> = new Set(["waiting", "running", "done"]);

export function stepLabel(node: TaskNode, graph: TaskGraph): string {
  const label = stepStatusDetailLabelOf(node, graph.status);
  return label === WORK_STATUS_META.waiting_pm.detailLabel ? "Waiting for PM" : label;
}

export function stepFact(node: TaskNode, graph: TaskGraph): RowFact {
  const status = nodeWorkStatusOf(node, graph.status);
  return { state: STATES[status], end: PLAIN.has(status) ? "" : stepLabel(node, graph) };
}

/** A running graph in one row: the state of the step that needs attention first, and how far it has come. */
export function graphFact(graph: TaskGraph): RowFact {
  const { status, progress } = graphItemOf(graph);
  return { state: STATES[status], end: graphDeliveryOf(graph).status ?? progress };
}

export const stepsOf = (graph: TaskGraph): TaskNode[] => graph.nodes.toSorted((a, b) => a.sortOrder - b.sortOrder);

/** Only a step that waits for the PM without a Worker of its own. The ones that have not started leave with the graph. */
export const canSkip = (node: TaskNode, graph: TaskGraph): boolean => node.status !== "pending" && isStepSkippable(node, graph.status);

export const currentWorkerOf = (node: TaskNode): WorkerId | undefined => node.activeWorkerId ?? node.workerIds.at(-1);

/** Opens the Workers of a graph by number. Those that the project has not loaded are asked for, and again when they are pressed. */
export function useStepWorkers({ ids, workers, lookup, scopeKey, onOpenWorker }: {
  ids: readonly WorkerId[];
  workers: readonly WorkerEntry[];
  /** Left out while the computer cannot be asked. */
  lookup: NeedWorkersFn | undefined;
  scopeKey: string | undefined;
  onOpenWorker: (conversationId: number) => void;
}) {
  const workerByKey = useMemo(() => workersByWorkerId(workers), [workers]);
  const { requestWorker } = usePendingWorkerNavigation({ workerByKey, onOpenWorker, onNeedWorkers: lookup, scopeKey });
  const missing = JSON.stringify(ids.filter((id) => !workerByKey.has(id)));
  useEffect(() => {
    const wanted = JSON.parse(missing) as WorkerId[];
    if (wanted.length > 0 && lookup) void lookup(wanted);
  }, [lookup, missing]);
  return {
    workerByKey,
    openerOf: (id: WorkerId | undefined) => (id !== undefined && (workerByKey.has(id) || lookup) ? () => void requestWorker(id) : undefined),
  };
}
