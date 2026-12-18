import {
  askOf,
  extractAskCard,
  splitCardTitle,
  type CompletedWorkItem,
  type Message,
  type MessageId,
  type PendingCard,
  type TaskGraph,
  type TaskGraphId,
  type TaskNode,
  type TaskNodeKey,
} from "../shared/index.ts";
import { stripMarkdown } from "./plainText.ts";
import type { WorkerEntry } from "./selectors.ts";
import { activeWorkOf, showStepUserCard, stepTargetOf, type CompletedDay } from "./work-panel-model.ts";
import { graphDeliveryOf, nodeWorkStatusOf, stepStatusDetailLabelOf, workerWorkStatusOf, type WorkStatus } from "./work-status.ts";
import { workerGroupOf } from "./worker-group.ts";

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

export type DecisionTarget =
  | { kind: "ask"; messageId: MessageId }
  | { kind: "step"; graphId: TaskGraphId; nodeKey: TaskNodeKey };

export interface DecisionItem {
  /** `ask:<message id>` whenever a chat card exists, so a step and its card never list twice. */
  key: string;
  title: string;
  /** The task graph the decision belongs to, or null for a plain PM question. */
  context: string | null;
  target: DecisionTarget;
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
  status: WorkStatus;
}

export interface GroupWorkItem {
  kind: "group";
  key: string;
  name: string;
  workers: readonly WorkerEntry[];
  status: WorkStatus;
}

export type WorkItem = GraphWorkItem | WorkerWorkItem | GroupWorkItem;

export type CompletedEntry =
  | { kind: "item"; key: string; item: CompletedWorkItem }
  | { kind: "group"; key: string; name: string; items: readonly CompletedWorkItem[]; finishedAt: number };

const decisionsCache = new WeakMap<readonly Message[], WeakMap<readonly TaskGraph[], WeakMap<readonly PendingCard[], readonly DecisionItem[]>>>();
const NO_STORED: readonly PendingCard[] = [];
const workItemsCache = new WeakMap<readonly TaskGraph[], WeakMap<readonly WorkerEntry[], readonly WorkItem[]>>();
const completedEntriesCache = new WeakMap<readonly CompletedWorkItem[], readonly CompletedEntry[]>();
const recentCache = new WeakMap<readonly CompletedDay[], Map<number, readonly CompletedEntry[]>>();

function firstLine(text: string): string {
  const { title } = splitCardTitle(text);
  const line = title.split(/\r?\n/, 1)[0] ?? "";
  return stripMarkdown(line);
}

export function askTitleOf(message: Pick<Message, "sender" | "meta" | "text">): string {
  const card = extractAskCard(message);
  const title = firstLine(card?.question ?? message.text);
  if (title !== "") return title;
  const app = askOf(message)?.appApprovalRef;
  return app !== undefined ? `Allow ${app.appName}` : "Question from the PM";
}

function stepTitleOf(node: TaskNode): string {
  const question = node.gateQuestion === null ? "" : firstLine(node.gateQuestion);
  return question !== "" ? question : node.title;
}

/** Pending PM questions plus task steps waiting on the user, oldest first, one row per card. Steps waiting on the PM never appear. */
export function decisionsOf(
  asks: readonly Message[],
  graphs: readonly TaskGraph[],
  stored: readonly PendingCard[] = NO_STORED,
): readonly DecisionItem[] {
  let byGraphs = decisionsCache.get(asks);
  if (byGraphs === undefined) {
    byGraphs = new WeakMap();
    decisionsCache.set(asks, byGraphs);
  }
  let byStored = byGraphs.get(graphs);
  if (byStored === undefined) {
    byStored = new WeakMap();
    byGraphs.set(graphs, byStored);
  }
  const hit = byStored.get(stored);
  if (hit !== undefined) return hit;

  const stepByAsk = new Map<MessageId, { graph: TaskGraph; node: TaskNode }>();
  const bySandbox = new Map(stored.filter(card => card.sandboxApprovalId !== undefined).map(card => [card.sandboxApprovalId, card.askMessageId]));
  const storedIds = new Set(stored.map(card => card.askMessageId));
  const steps: { at: number; item: DecisionItem }[] = [];
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      if (!showStepUserCard(node, graph.status)) continue;
      const target = stepTargetOf(node, [], asks, graph.id);
      if (target.kind === "ask") {
        stepByAsk.set(target.messageId, { graph, node });
        continue;
      }
      const messageId = node.sandboxApproval ? bySandbox.get(node.sandboxApproval.id) : node.gateAskMessageId;
      if (messageId != null && storedIds.has(messageId)) {
        stepByAsk.set(messageId, { graph, node });
        continue;
      }
      steps.push({
        at: node.updatedAt,
        item: { key: `step:${graph.id}:${node.key}`, title: stepTitleOf(node), context: graph.title, target: { kind: "step", graphId: graph.id, nodeKey: node.key } },
      });
    }
  }
  const fromAsks = asks.map((message) => {
    const step = stepByAsk.get(message.id);
    return {
      at: message.createdAt,
      item: {
        key: `ask:${message.id}`,
        title: askTitleOf(message),
        context: step?.graph.title ?? null,
        target: { kind: "ask", messageId: message.id },
      } satisfies DecisionItem,
    };
  });
  const listed = new Set<MessageId>(asks.map((m) => m.id));
  const fromStored = stored.flatMap((item) => {
    const messageId = item.askMessageId;
    if (listed.has(messageId)) return [];
    listed.add(messageId);
    const step = stepByAsk.get(messageId);
    const title = step ? stepTitleOf(step.node) : firstLine(item.question);
    return [{
      at: item.createdAt,
      item: { key: `ask:${messageId}`, title: title === "" ? "Question from the PM" : title, context: step?.graph.title ?? null, target: { kind: "ask", messageId } } satisfies DecisionItem,
    }];
  });
  const result = [...fromStored, ...fromAsks, ...steps].toSorted((a, b) => a.at - b.at).map((entry) => entry.item);
  byStored.set(stored, result);
  return result;
}

function graphItemOf(graph: TaskGraph): GraphWorkItem {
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

function groupStatusOf(workers: readonly WorkerEntry[]): WorkStatus {
  let status: WorkStatus = "waiting_pm";
  for (const worker of workers) {
    const next = workerWorkStatusOf(worker);
    if (STATUS_RANK[next] < STATUS_RANK[status]) status = next;
  }
  return status;
}

/**
 * Live work as one row per thing: each active graph, each explicit Worker group with two or more live members, and each
 * remaining Worker. Side chats and graph-bound Workers stay out. Groups match on the exact name only, never on titles.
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
  const groups = new Map<string, WorkerEntry[]>();
  for (const worker of live) {
    const name = workerGroupOf(worker);
    if (name === undefined) continue;
    const members = groups.get(name);
    if (members === undefined) groups.set(name, [worker]);
    else members.push(worker);
  }
  const items: WorkItem[] = active.graphs.map(graphItemOf);
  for (const worker of live) {
    const name = workerGroupOf(worker);
    const members = name === undefined ? undefined : groups.get(name);
    if (name === undefined || members === undefined || members.length < 2) {
      items.push({ kind: "worker", key: `worker:${worker.conversationId}`, worker, status: workerWorkStatusOf(worker) });
    } else if (members[0] === worker) {
      items.push({ kind: "group", key: `group:${name}`, name, workers: members, status: groupStatusOf(members) });
    }
  }
  const order = new Map(items.map((item, index) => [item, index]));
  const result = items.toSorted((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || order.get(a)! - order.get(b)!);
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
