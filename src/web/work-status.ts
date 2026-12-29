import type { CompletedWorkItem, SessionState, TaskGraph, TaskNode, WorkerId } from "../shared/index.ts";
import type { SOLID_COLOR_TOKENS } from "../shared/ui-tokens.ts";
import type { WorkerEntry } from "./selectors.ts";

// Invariant: every status icon and status pill in the workbench comes from one of these nine values.

export type WorkStatus = "done" | "skipped" | "running" | "waiting" | "flagged" | "waiting_pm" | "failed" | "pending" | "cancelled";

export interface WorkStatusMeta {
  readonly ariaLabel: string;
  readonly pillLabel: string | null;
  readonly detailLabel: string;
  readonly minimapToken: keyof typeof SOLID_COLOR_TOKENS;
}

export const WORK_STATUS_META: Readonly<Record<WorkStatus, WorkStatusMeta>> = {
  done: { ariaLabel: "done", pillLabel: null, detailLabel: "Done", minimapToken: "--overview-done" },
  skipped: { ariaLabel: "skipped", pillLabel: "Skipped", detailLabel: "Skipped", minimapToken: "--overview-skipped" },
  running: { ariaLabel: "running", pillLabel: "Working", detailLabel: "Working", minimapToken: "--overview-running" },
  waiting: { ariaLabel: "waiting on you", pillLabel: "You", detailLabel: "Waiting on you", minimapToken: "--overview-waiting" },
  flagged: { ariaLabel: "flagged for PM", pillLabel: "Flagged", detailLabel: "Flagged for PM", minimapToken: "--graph-flagged-ink" },
  waiting_pm: { ariaLabel: "waiting on PM", pillLabel: "PM", detailLabel: "Waiting on PM", minimapToken: "--overview-pm" },
  failed: { ariaLabel: "failed", pillLabel: "Failed", detailLabel: "Failed", minimapToken: "--graph-failed-ink" },
  pending: { ariaLabel: "not started", pillLabel: null, detailLabel: "Not started", minimapToken: "--overview-pending" },
  cancelled: { ariaLabel: "cancelled", pillLabel: "Cancelled", detailLabel: "Cancelled", minimapToken: "--overview-cancelled" },
};

export const WORK_STATUS_LABEL: Readonly<Record<WorkStatus, string>> = {
  done: WORK_STATUS_META.done.ariaLabel,
  skipped: WORK_STATUS_META.skipped.ariaLabel,
  running: WORK_STATUS_META.running.ariaLabel,
  waiting: WORK_STATUS_META.waiting.ariaLabel,
  flagged: WORK_STATUS_META.flagged.ariaLabel,
  waiting_pm: WORK_STATUS_META.waiting_pm.ariaLabel,
  failed: WORK_STATUS_META.failed.ariaLabel,
  pending: WORK_STATUS_META.pending.ariaLabel,
  cancelled: WORK_STATUS_META.cancelled.ariaLabel,
};

export interface GraphProgress {
  done: number;
  total: number;
}

export function nodeWorkStatusOf(
  node: Pick<TaskNode, "status" | "waitingFor"> & {
    skipped?: boolean;
    gateAskPending?: boolean;
    waitReason?: TaskNode["waitReason"];
    artifact?: Pick<NonNullable<TaskNode["artifact"]>, "reviewVerdict"> | null;
  },
  graphStatus: TaskGraph["status"] = "active",
): WorkStatus {
  if (node.status === "done" && !node.skipped && node.artifact?.reviewVerdict === "FAIL") return "failed";
  if (node.status === "cancelled" || graphStatus === "cancelled") {
    return node.status === "done" ? (node.skipped === true ? "skipped" : "done") : "cancelled";
  }
  if (node.gateAskPending === true) return "waiting";
  switch (node.status) {
    case "done":
      return node.skipped === true ? "skipped" : "done";
    case "running":
      return "running";
    case "waiting":
      if (node.waitingFor === "user") return "waiting";
      if (node.waitReason === "flagged") return "flagged";
      if (node.waitReason === "review_failed" || node.waitReason === "failed") return "failed";
      if (node.waitReason === undefined && node.artifact?.reviewVerdict === "FAIL") return "failed";
      return "waiting_pm";
    case "pending":
      return "pending";
  }
}

export function stepStatusDetailLabelOf(
  node: Pick<TaskNode, "status" | "waitingFor" | "skipped" | "waitReason" | "artifact" | "slot" | "slotQueue"> & {
    gateAskPending?: boolean;
  },
  graphStatus: TaskGraph["status"] = "active",
): string {
  const status = nodeWorkStatusOf(node, graphStatus);
  switch (status) {
    case "done":
      return "Done";
    case "skipped":
      return "Skipped";
    case "failed":
      return node.waitReason === "review_failed" || (node.waitReason === undefined && node.artifact?.reviewVerdict === "FAIL")
        ? "Review failed"
        : "Failed";
    case "waiting_pm":
      return node.waitReason === "stopped" ? "Stopped" : "Waiting on PM";
    case "pending":
      return slotQueueTextOf(node) === null ? "Not started" : "Queued";
    default:
      return WORK_STATUS_META[status].detailLabel;
  }
}

export type WorkerStatusInput = Partial<Pick<WorkerEntry, "ended" | "tone" | "activity" | "workerKind" | "preparing" | "sandboxApprovalPending" | "reviewFailed">>;

// The one derivation every surface uses. Null means the Worker makes no status claim: its activity is
// unknown (no session), or it is an idle side chat that no one is waiting on.
export function workerWorkStatusOf(worker: WorkerStatusInput): WorkStatus | null {
  if (worker.ended) return "done";
  if (worker.sandboxApprovalPending) return "waiting";
  const unstarted = worker.activity === undefined || worker.activity === "idle";
  if (worker.preparing && unstarted) return "running";
  if (worker.activity === undefined) return null;
  if (worker.activity !== "idle") return "running";
  if (worker.reviewFailed || worker.tone === "danger") return "failed";
  if (worker.tone === "flagged") return "flagged";
  return worker.workerKind === "side_chat" ? null : "waiting_pm";
}

export type BoundTaskNode = Pick<TaskNode, "status" | "waitingFor" | "skipped" | "waitReason" | "artifact"> & {
  gateAskPending?: boolean;
};

// Single source of truth for Worker detail header status: bound graph steps always delegate to nodeWorkStatusOf.
export function resolveWorkerHeaderStatus(input: {
  worker: Pick<WorkerEntry, "ended" | "tone" | "activity"> | undefined;
  boundNode?: BoundTaskNode | undefined;
  graphStatus?: TaskGraph["status"] | undefined;
  session: Pick<SessionState, "activity"> | null;
  ended: boolean;
}): WorkStatus | null {
  if (input.boundNode !== undefined) {
    return nodeWorkStatusOf(input.boundNode, input.graphStatus ?? "active");
  }
  if (input.worker !== undefined) return workerWorkStatusOf(input.worker);
  if (input.ended) return "done";
  // No session means the activity is unknown, so the header makes no status claim.
  if (!input.session) return null;
  return input.session.activity === "idle" ? "waiting_pm" : "running";
}

export function findBoundTaskNode(
  graphs: readonly TaskGraph[],
  workerId: WorkerId | null | undefined,
): { node: TaskNode; graphStatus: TaskGraph["status"] } | null {
  if (workerId == null) return null;
  let fallback: { node: TaskNode; graphStatus: TaskGraph["status"] } | null = null;
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      if (node.activeWorkerId === workerId) {
        return { node, graphStatus: graph.status };
      }
      if (node.activeWorkerId === null && node.workerIds.at(-1) === workerId) {
        fallback = { node, graphStatus: graph.status };
      }
    }
  }
  return fallback;
}

export function completedWorkStatusOf(item: Pick<CompletedWorkItem, "outcome">): WorkStatus | null {
  return item.outcome === "ended" ? null : item.outcome;
}

export function graphProgressOf(graph: Pick<TaskGraph, "nodes">): GraphProgress {
  let done = 0;
  for (const node of graph.nodes) {
    if (node.status === "done") done += 1;
  }
  return { done, total: graph.nodes.length };
}

export type GraphDeliveryWait = { kind: "pm" } | { kind: "trigger"; triggerId: number; name: string };

export function triggerWaitLabel(trigger: DeliveryTrigger): string {
  return `Waiting for trigger #${trigger.triggerId}: ${trigger.name}`;
}

export interface GraphDelivery {
  progress: string;
  status: string | null;
  /** The last row under the steps while the graph waits for delivery; null otherwise. The leaf renders its age from `since`. */
  row: { wait: GraphDeliveryWait; since: number } | null;
}

type DeliveryGraph = Pick<TaskGraph, "status" | "nodes" | "readySince">;
type DeliveryTrigger = NonNullable<TaskGraph["deliveryTrigger"]>;
const deliveryByGraph = new WeakMap<DeliveryGraph, { trigger: DeliveryTrigger | null; delivery: GraphDelivery }>();

export function graphDeliveryOf(graph: DeliveryGraph, trigger: DeliveryTrigger | null = null): GraphDelivery {
  const cached = deliveryByGraph.get(graph);
  if (cached !== undefined && cached.trigger?.triggerId === trigger?.triggerId && cached.trigger?.name === trigger?.name) return cached.delivery;
  const { done, total } = graphProgressOf(graph);
  const ready = graph.status === "active" && total > 0 && done === total;
  const delivery: GraphDelivery = {
    progress: `${done}/${total} steps`,
    status: ready ? "Awaiting delivery" : null,
    row: ready && graph.readySince !== null ? {
      wait: trigger === null ? { kind: "pm" } : { kind: "trigger", triggerId: trigger.triggerId, name: trigger.name },
      since: graph.readySince,
    } : null,
  };
  deliveryByGraph.set(graph, { trigger, delivery });
  return delivery;
}

export interface SlotQueueRow {
  key: TaskNode["key"];
  title: string;
  text: string;
}

type SlotQueueGraph = Pick<TaskGraph, "status" | "nodes">;
const NO_SLOT_QUEUE: readonly SlotQueueRow[] = [];
const slotQueueByGraph = new WeakMap<SlotQueueGraph, readonly SlotQueueRow[]>();

export function slotQueueTextOf(node: Pick<TaskNode, "slot" | "slotQueue">): string | null {
  if (node.slotQueue === undefined || node.slot == null) return null;
  const { position, holder } = node.slotQueue;
  if ("busy" in holder) return `Queued for ${node.slot} (position ${position})`;
  const more = position > 1 ? ` and ${position - 1} more` : "";
  return `Queued for ${node.slot}, behind #${holder.graphId} ${holder.nodeKey}${more}`;
}

/** Steps of an active graph that wait for a slot held elsewhere, in step order. */
export function graphSlotQueueOf(graph: SlotQueueGraph): readonly SlotQueueRow[] {
  const cached = slotQueueByGraph.get(graph);
  if (cached !== undefined) return cached;
  const rows: SlotQueueRow[] = [];
  if (graph.status === "active") {
    for (const node of graph.nodes) {
      const text = node.status === "pending" ? slotQueueTextOf(node) : null;
      if (text !== null) rows.push({ key: node.key, title: node.title, text });
    }
  }
  const result = rows.length === 0 ? NO_SLOT_QUEUE : rows;
  slotQueueByGraph.set(graph, result);
  return result;
}
