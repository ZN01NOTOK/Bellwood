import {
  splitCardTitle,
  type CompletedWorkItem,
  type MessageId,
  type TaskGraph,
  type TaskNode,
} from "../shared/index.ts";
import type { StepCard, StepForYou, WaitingCard } from "./waiting-cards.ts";
import { stripMarkdown } from "./plainText.ts";
import type { WorkerEntry } from "./selectors.ts";
import { activeWorkOf, showStepUserCard, type CompletedDay } from "./work-panel-model.ts";
import { graphDeliveryOf, nodeWorkStatusOf, stepStatusDetailLabelOf, type WorkStatus } from "./work-status.ts";
import { workerGroupOf } from "./worker-group.ts";
import { activityFact } from "./worker-facts.ts";

// Invariant: every selector here returns the same object for the same input objects so memoized rows skip rerenders.

/** Lower ranks sort first: what needs the user, then what is stuck, then what moves, then what waits on the PM. */
const STATUS_RANK: Readonly<Record<WorkStatus, number>> = {
  waiting: 0,
  failed: 1,
  flagged: 2,
  running: 3,
  waiting_pm: 4,
  pending: 5,
  done: 6,
  skipped: 7,
  cancelled: 8,
};

/** What waits for the user in the project on screen. */
export interface WorkWaiting {
  cards: readonly WaitingCard[];
  /** Listed with the cards but not counted: Done confirms them, nothing is asked. */
  steps: readonly StepCard[];
  loading: boolean;
  retry: (() => void) | null;
}

export interface DecisionItem {
  key: string;
  title: string;
  /** The task graph the decision belongs to, or null for a plain PM question. */
  context: string | null;
  /** Null for a card without a chat message, which only Router can show. */
  messageId: MessageId | null;
}

export interface GraphWorkItem {
  kind: "graph";
  key: string;
  graph: TaskGraph;
  status: WorkStatus;
  /** The step that explains the status, such as the one waiting on the PM; null when nothing stands out. */
  focus: { title: string; label: string } | null;
  progress: string;
}

export interface WorkerWorkItem {
  kind: "worker";
  key: string;
  worker: WorkerEntry;
  /** Null when the Worker makes no status claim (unknown activity, or an idle side chat). */
  status: WorkStatus | null;
}

export interface GroupWorkItem {
  kind: "group";
  key: string;
  name: string;
  groupId?: number;
  workers: readonly WorkerEntry[];
  status: WorkStatus | null;
}

export type WorkItem = GraphWorkItem | WorkerWorkItem | GroupWorkItem;

export type CompletedEntry =
  | { kind: "item"; key: string; item: CompletedWorkItem }
  | { kind: "group"; key: string; name: string; items: readonly CompletedWorkItem[]; finishedAt: number };

const decisionsCache = new WeakMap<Pick<WorkWaiting, "cards" | "steps">,WeakMap<readonly TaskGraph[], readonly DecisionItem[]>>();
const workItemsCache = new WeakMap<readonly TaskGraph[], WeakMap<readonly WorkerEntry[], readonly WorkItem[]>>();
const completedEntriesCache = new WeakMap<readonly CompletedWorkItem[], readonly CompletedEntry[]>();
const recentCache = new WeakMap<readonly CompletedDay[], Map<number, readonly CompletedEntry[]>>();

function firstLine(text: string): string {
  const { title } = splitCardTitle(text);
  const line = title.split(/\r?\n/, 1)[0] ?? "";
  return stripMarkdown(line);
}

type WaitingRows = Pick<WorkWaiting, "cards" | "steps">;

export function waitingRowOf({ cards, steps }: { cards: readonly WaitingCard[]; steps: readonly StepForYou[] }, node: TaskNode): WaitingCard | StepForYou | undefined {
  const { sandboxApproval, userBlocker, gateAskMessageId } = node;
  if (sandboxApproval) return cards.find(card => card.sandbox?.approvalId === sandboxApproval.id);
  if (userBlocker) return steps.find(step => step.blockerId === userBlocker.id);
  return gateAskMessageId === null ? undefined : cards.find(card => card.askMessageId === gateAskMessageId);
}

export function pendingMessageOf(waiting: WaitingRows, node: TaskNode): MessageId | null {
  return waitingRowOf(waiting, node)?.askMessageId ?? null;
}

/** Whether a graph step leads to something that waits. The phone lists no other question in Work, only in Router. */
export function graphsAsk(waiting: WaitingRows, graphs: readonly TaskGraph[]): boolean {
  return graphs.some(graph => graph.nodes.some(node => showStepUserCard(node, graph.status) && waitingRowOf(waiting, node) !== undefined));
}

export function decisionsOf(waiting: WaitingRows, graphs: readonly TaskGraph[]): readonly DecisionItem[] {
  let byGraphs = decisionsCache.get(waiting);
  if (!byGraphs) {
    byGraphs = new WeakMap();
    decisionsCache.set(waiting, byGraphs);
  }
  const hit = byGraphs.get(graphs);
  if (hit) return hit;
  const context = new Map<MessageId, string>();
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      const id = showStepUserCard(node, graph.status) ? pendingMessageOf(waiting, node) : null;
      if (id !== null) context.set(id, graph.title);
    }
  }
  const rows = [
    ...waiting.cards.map(({ key, question, createdAt, askMessageId }) => ({ key, text: question, createdAt, messageId: askMessageId })),
    ...waiting.steps.map(({ key, text, createdAt, askMessageId }) => ({ key, text, createdAt, messageId: askMessageId })),
  ];
  const result = rows.sort((a, b) => a.createdAt - b.createdAt).map(({ key, text, messageId }) => ({
    key, title: firstLine(text) || "Question from the PM", context: messageId === null ? null : context.get(messageId) ?? null, messageId,
  }));
  byGraphs.set(graphs, result);
  return result;
}

export function graphItemOf(graph: TaskGraph): GraphWorkItem {
  let best: { node: TaskNode; status: WorkStatus } | null = null;
  for (const node of graph.nodes.toSorted((a, b) => a.sortOrder - b.sortOrder)) {
    const status = nodeWorkStatusOf(node, graph.status);
    if (status === "done" || status === "skipped" || status === "pending") continue;
    if (best === null || STATUS_RANK[status] < STATUS_RANK[best.status]) best = { node, status };
  }
  const delivery = graphDeliveryOf(graph, graph.deliveryTrigger ?? null);
  const progress = delivery.progress.replace(/ steps$/, "");
  if (best === null) {
    return {
      kind: "graph",
      key: `graph:${graph.id}`,
      graph,
      status: delivery.status !== null ? "waiting_pm" : "pending",
      focus: delivery.status !== null ? { title: "", label: delivery.status } : null,
      progress,
    };
  }
  return {
    kind: "graph",
    key: `graph:${graph.id}`,
    graph,
    status: best.status,
    focus: { title: best.node.title, label: stepStatusDetailLabelOf(best.node, graph.status) },
    progress,
  };
}

// The most urgent status among members that make a claim; null when none does.
function groupStatusOf(workers: readonly WorkerEntry[]): WorkStatus | null {
  let status: WorkStatus | null = null;
  for (const worker of workers) {
    const next = activityFact(worker).status;
    if (next !== null && (status === null || STATUS_RANK[next] < STATUS_RANK[status])) status = next;
  }
  return status;
}

/**
 * Live work as one row per thing: each active graph, stable group, legacy label with two or more live members, and each
 * remaining Worker. Side chats and graph-bound Workers stay out. Legacy labels match by name, stable groups by ID.
 */
export function workItemsOf(graphs: readonly TaskGraph[], workers: readonly WorkerEntry[]): readonly WorkItem[] {
  let byWorkers = workItemsCache.get(graphs);
  if (byWorkers === undefined) {
    byWorkers = new WeakMap();
    workItemsCache.set(graphs, byWorkers);
  }
  const hit = byWorkers.get(workers);
  if (hit !== undefined) return hit;

  const active = activeWorkOf(graphs, workers);
  const live = active.workers.filter((worker) => worker.workerKind !== "side_chat");
  const groups = new Map<string | number, WorkerEntry[]>();
  for (const worker of live) {
    const name = worker.taskGroup?.id ?? workerGroupOf(worker);
    if (name === undefined) continue;
    const members = groups.get(name);
    if (members === undefined) groups.set(name, [worker]);
    else members.push(worker);
  }
  const items: WorkItem[] = active.graphs.map(graphItemOf);
  for (const worker of live) {
    const name = worker.taskGroup?.id ?? workerGroupOf(worker);
    const members = name === undefined ? undefined : groups.get(name);
    if (name === undefined || members === undefined || (!worker.taskGroup && members.length < 2)) {
      items.push({ kind: "worker", key: `worker:${worker.conversationId}`, worker, status: activityFact(worker).status });
    } else if (members[0] === worker) {
      const identity = worker.taskGroup ? { key: "task:" + name, groupId: worker.taskGroup.id, name: worker.taskGroup.name } : { key: "group:" + name, name: String(name) };
      items.push({ kind: "group", ...identity, workers: members, status: groupStatusOf(members) });
    }
  }
  const order = new Map(items.map((item, index) => [item, index]));
  // Items that make no status claim sort after every claimed status.
  const rankOf = (status: WorkStatus | null) => (status === null ? Number.MAX_SAFE_INTEGER : STATUS_RANK[status]);
  const result = items.toSorted((a, b) => rankOf(a.status) - rankOf(b.status) || order.get(a)! - order.get(b)!);
  byWorkers.set(workers, result);
  return result;
}

/** Folds finished Workers that share an explicit group into one entry at the position of the newest member. */
export function completedEntriesOf(items: readonly CompletedWorkItem[]): readonly CompletedEntry[] {
  const hit = completedEntriesCache.get(items);
  if (hit !== undefined) return hit;
  const entries: CompletedEntry[] = [];
  const groupIndex = new Map<string, number>();
  for (const item of items) {
    const name = item.kind === "worker" ? workerGroupOf(item) : undefined;
    const key = item.kind === "graph" ? `graph:${item.graphId}` : `worker:${item.conversationId}`;
    if (name === undefined) {
      entries.push({ kind: "item", key, item });
      continue;
    }
    const at = groupIndex.get(name);
    const existing = at === undefined ? undefined : entries[at];
    if (existing?.kind === "group") {
      entries[at!] = { ...existing, items: [...existing.items, item], finishedAt: Math.max(existing.finishedAt, item.finishedAt) };
      continue;
    }
    groupIndex.set(name, entries.length);
    entries.push({ kind: "group", key: `group:${name}`, name, items: [item], finishedAt: item.finishedAt });
  }
  const result = entries.map((entry) => (entry.kind === "group" && entry.items.length === 1
    ? { kind: "item" as const, key: entry.items[0]!.kind === "worker" ? `worker:${entry.items[0]!.conversationId}` : entry.key, item: entry.items[0]! }
    : entry));
  completedEntriesCache.set(items, result);
  return result;
}

/** The newest few finished deliveries across the loaded days, groups folded, for the Recent section. */
export function recentEntriesOf(days: readonly CompletedDay[], limit: number): readonly CompletedEntry[] {
  let byLimit = recentCache.get(days);
  if (byLimit === undefined) {
    byLimit = new Map();
    recentCache.set(days, byLimit);
  }
  const hit = byLimit.get(limit);
  if (hit !== undefined) return hit;
  // Closed side chats deliver nothing, so Recent skips them and backfills; full history still lists them.
  const items = days.flatMap((day) => day.items.filter((item) => !(item.kind === "worker" && item.workerKind === "side_chat")));
  const result = completedEntriesOf(items).slice(0, limit);
  byLimit.set(limit, result);
  return result;
}
