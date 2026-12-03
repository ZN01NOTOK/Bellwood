import {
  COMPLETED_WORK_PAGE_SIZE,
  askOf,
  isTaskNodeUserBlocked,
  isTaskNodeAwaitingUserAction,
  isTaskNodeWaitingPm,
  type CompletedWorkItem,
  type CompletedWorkPage,
  type ConversationId,
  type Message,
  type MessageId,
  type TaskGraph,
  type TaskGraphId,
  type TaskNode,
  type TaskNodeKey,
  type WorkerId,
} from "../shared/index.ts";
import { COMPLETED_WORK_MAX_PAGES } from "./limits.ts";
import { boundWorkerIdsOf, isWorkerBound, sortActiveGraphs, workersByWorkerId, type WorkerEntry } from "./selectors.ts";

// Invariant: selectors here return the same object for the same input objects so memoized tab bodies skip rerenders.

export type WorkPanelTab = "active" | "completed" | "info";

export interface ActiveWork {
  /** Active graphs, those waiting on the user first, then by most recent update. */
  graphs: readonly TaskGraph[];
  /** Live Workers that no active graph step owns, running before idle. */
  workers: readonly WorkerEntry[];
  /** The `Active N` count: graphs plus standalone Workers. */
  count: number;
}

export interface CompletedDay {
  /** Local midnight of the day, used as the React key. */
  dayStart: number;
  items: readonly CompletedWorkItem[];
}

/** Where a click on an Active step goes. */
export type StepTarget =
  | { kind: "worker"; conversationId: ConversationId }
  | { kind: "ask"; messageId: MessageId }
  | { kind: "graph" }
  | { kind: "none" };

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MAX_COMPLETED_ITEMS = COMPLETED_WORK_MAX_PAGES * COMPLETED_WORK_PAGE_SIZE;
const IDLE_ACTIVITIES: ReadonlySet<string> = new Set(["idle", "stopping"]);

const activeWorkCache = new WeakMap<readonly TaskGraph[], WeakMap<readonly WorkerEntry[], ActiveWork>>();
const completedDaysCache = new WeakMap<readonly CompletedWorkPage[], readonly CompletedDay[]>();
const completedGraphCache = new WeakMap<Extract<CompletedWorkItem, { kind: "graph" }>, TaskGraph>();

function isRunningWorker(worker: WorkerEntry): boolean {
  return !worker.ended && !IDLE_ACTIVITIES.has(worker.activity);
}

export function activeWorkOf(graphs: readonly TaskGraph[], workers: readonly WorkerEntry[]): ActiveWork {
  let byWorkers = activeWorkCache.get(graphs);
  if (byWorkers === undefined) {
    byWorkers = new WeakMap();
    activeWorkCache.set(graphs, byWorkers);
  }
  const hit = byWorkers.get(workers);
  if (hit !== undefined) return hit;

  const sortedGraphs = sortActiveGraphs(graphs);
  const boundIds = sortedGraphs.length > 0 ? boundWorkerIdsOf(sortedGraphs) : null;
  const liveStandalone = workers
    .filter((w) => !w.ended && (boundIds === null || !isWorkerBound(w, boundIds)))
    .toSorted((a, b) => Number(isRunningWorker(b)) - Number(isRunningWorker(a)));

  const result: ActiveWork = {
    graphs: sortedGraphs,
    workers: liveStandalone,
    count: sortedGraphs.length + liveStandalone.length,
  };
  byWorkers.set(workers, result);
  return result;
}

function localMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** `Today`, `Yesterday`, or a short date such as `Nov 22`, in the viewer's time zone. */
export function completedDayLabel(dayStart: number, now: number): string {
  const today = new Date(now);
  if (dayStart === localMidnight(now)) return "Today";
  if (dayStart === new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime()) return "Yesterday";
  const d = new Date(dayStart);
  return `${SHORT_MONTHS[d.getMonth()]!} ${d.getDate()}`;
}

export function completedKeyOf(item: CompletedWorkItem): string {
  return item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.conversationId}`;
}

export function completedDaysOf(pages: readonly CompletedWorkPage[]): readonly CompletedDay[] {
  const hit = completedDaysCache.get(pages);
  if (hit !== undefined) return hit;

  const seen = new Set<string>();
  const groups = new Map<number, CompletedWorkItem[]>();
  let totalKept = 0;

  for (const page of pages) {
    for (const item of page.items) {
      if (totalKept >= MAX_COMPLETED_ITEMS) break;
      const key = completedKeyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      totalKept += 1;
      const dayStart = localMidnight(item.finishedAt);
      const list = groups.get(dayStart);
      if (list !== undefined) list.push(item);
      else groups.set(dayStart, [item]);
    }
    if (totalKept >= MAX_COMPLETED_ITEMS) break;
  }

  const days: CompletedDay[] = [...groups.entries()]
    .toSorted(([a], [b]) => b - a)
    .map(([dayStart, items]) => ({ dayStart, items }));

  completedDaysCache.set(pages, days);
  return days;
}

const TRAILING_PR_NUMBER = /\/(\d+)\/?$/;

export function prLabelOf(prUrl: string | null): string | null {
  if (prUrl === null) return null;
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const match = TRAILING_PR_NUMBER.exec(url.pathname);
  return match === null ? null : `#${match[1]!}`;
}

export function stepTargetOf(
  node: Pick<TaskNode, "activeWorkerId" | "workerIds" | "gateAskMessageId" | "status" | "waitingFor"> & {
    gateAskPending?: boolean;
    userBlocker?: TaskNode["userBlocker"];
    sandboxApproval?: TaskNode["sandboxApproval"];
    key?: TaskNode["key"];
  },
  workers: readonly WorkerEntry[],
  asks?: readonly Message[],
  graphId?: TaskGraphId,
): StepTarget {
  if (isTaskNodeAwaitingUserAction(node)) {
    const match = asks?.find((message) => {
      const meta = askOf(message);
      if (node.sandboxApproval != null) return meta?.sandboxApprovalRef?.approvalId === node.sandboxApproval.id;
      if (isTaskNodeUserBlocked(node)) return meta?.blockerRef?.blockerId === node.userBlocker?.id;
      if (node.gateAskMessageId !== null) return message.id === node.gateAskMessageId;
      return graphId !== undefined && node.key !== undefined && meta?.gateRef?.graphId === graphId && meta.gateRef.nodeKey === node.key;
    });
    return match === undefined ? { kind: "graph" } : { kind: "ask", messageId: match.id };
  }
  const byId = workersByWorkerId(workers);
  if (node.activeWorkerId !== null) {
    const active = byId.get(node.activeWorkerId);
    if (active !== undefined) return { kind: "worker", conversationId: active.conversationId };
  }
  for (let i = node.workerIds.length - 1; i >= 0; i--) {
    const worker = byId.get(node.workerIds[i]!);
    if (worker !== undefined) return { kind: "worker", conversationId: worker.conversationId };
  }
  return { kind: "none" };
}

export function boundWorkerIdsOfNode(node: Pick<TaskNode, "activeWorkerId" | "workerIds">): readonly WorkerId[] {
  const ids: WorkerId[] = [];
  const seen = new Set<WorkerId>();
  for (const id of node.workerIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (node.activeWorkerId !== null && !seen.has(node.activeWorkerId)) {
    ids.push(node.activeWorkerId);
  }
  return ids;
}

const NO_WORKERS: readonly WorkerEntry[] = [];

export function showStepUserCard(node: TaskNode, status: TaskGraph["status"]): boolean {
  return status !== "cancelled" && (node.gateAskPending === true || (status === "active" && isTaskNodeAwaitingUserAction(node)));
}

export function chatCardIdOf(
  node: TaskNode,
  status: TaskGraph["status"],
  asks: readonly Message[] | undefined,
  graphId: TaskGraphId,
): MessageId | null {
  if (!showStepUserCard(node, status)) return null;
  const target = stepTargetOf(node, NO_WORKERS, asks, graphId);
  return target.kind === "ask" ? target.messageId : null;
}

export function isStepSkippable(node: TaskNode, status: TaskGraph["status"]): boolean {
  return status === "active" && (node.status === "pending" || (isTaskNodeWaitingPm(node) && node.activeWorkerId === null));
}

export type ExpandedStepAction =
  | { kind: "focus_user_card"; key: TaskNodeKey }
  | { kind: "open_worker"; workerId: WorkerId }
  | { kind: "toggle_select"; key: TaskNodeKey };

export function expandedStepActionOf(node: TaskNode, status: TaskGraph["status"]): ExpandedStepAction {
  if (showStepUserCard(node, status)) return { kind: "focus_user_card", key: node.key };
  const workerId = node.activeWorkerId ?? node.workerIds.at(-1) ?? null;
  if (workerId !== null) return { kind: "open_worker", workerId };
  return { kind: "toggle_select", key: node.key };
}

export function completedGraphToTaskGraph(item: Extract<CompletedWorkItem, { kind: "graph" }>): TaskGraph {
  const hit = completedGraphCache.get(item);
  if (hit !== undefined) return hit;
  const status: TaskGraph["status"] = item.outcome === "cancelled" ? "cancelled" : "completed";
  const nodes: TaskNode[] = item.steps.map((step, idx) => {
    const done = item.outcome === "done" || step.done === true;
    return {
      key: step.key,
      title: step.title,
      status: done ? "done" : "cancelled",
      waitingFor: null,
      skipped: done && step.skipped,
      sortOrder: idx,
      activeWorkerId: null,
      workerIds: step.workerIds ?? [],
      artifact: step.summary ? { summary: step.summary } : null,
      gateQuestion: null,
      gateOptions: [],
      gateSummaryMd: null,
      gateRecommended: null,
      gateAskMessageId: null,
      decision: null,
      createdAt: item.finishedAt,
      updatedAt: item.finishedAt,
    };
  });
  const graph: TaskGraph = {
    id: item.graphId,
    projectId: 0,
    pmId: 0,
    conversationId: 0,
    title: item.title,
    status,
    originMsgId: null,
    nodes,
    edges: item.edges,
    createdAt: item.finishedAt,
    updatedAt: item.finishedAt,
    completedAt: item.finishedAt,
    readySince: null,
  };
  completedGraphCache.set(item, graph);
  return graph;
}
