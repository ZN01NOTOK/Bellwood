import { describe, expect, it } from "vitest";
import { EMPTY_TOKEN_USAGE, type CompletedWorkItem, type TaskGraph, type TaskNode } from "../shared/index.ts";
import type { WorkerEntry } from "./selectors.ts";
import { completedEntriesOf, decisionsOf, graphsAsk, recentEntriesOf, workItemsOf } from "./work-overview-model.ts";
import type { CompletedDay } from "./work-panel-model.ts";
import { makeWaitingCard } from "./test-utils.ts";
import type { StepCard, WaitingCard } from "./waiting-cards.ts";
import { workerGroupField, workerGroupOf } from "./worker-group.ts";

function makeWorker(overrides: Partial<WorkerEntry> & { conversationId: number }): WorkerEntry {
  return { title: `W${overrides.conversationId}`, activity: "working", ended: false, usage: EMPTY_TOKEN_USAGE, tone: "neutral", ...overrides };
}

function makeNode(overrides: Partial<TaskNode> & { key: string }): TaskNode {
  return {
    title: overrides.key,
    status: "pending",
    waitingFor: null,
    skipped: false,
    sortOrder: 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    decision: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeGraph(id: number, nodes: TaskNode[], over: Partial<TaskGraph> = {}): TaskGraph {
  return {
    id,
    projectId: 1,
    pmId: 1,
    conversationId: 1,
    title: `Graph ${id}`,
    status: "active",
    originMsgId: null,
    nodes,
    edges: [],
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    readySince: null,
    ...over,
  };
}

function finishedWorker(conversationId: number, finishedAt: number, group?: string): CompletedWorkItem {
  return {
    kind: "worker",
    conversationId,
    workerId: conversationId,
    title: `W${conversationId}`,
    outcome: "done",
    finishedAt,
    prUrl: null,
    ...(group !== undefined ? { workerGroup: group } : {}),
  } as CompletedWorkItem;
}

const ask = (askMessageId: number | null, question: string, createdAt: number, over: Partial<WaitingCard> = {}) =>
  makeWaitingCard({ key: `card-${askMessageId}`, askMessageId, question, createdAt, ...over });
const signIn = (askMessageId: number, blockerId: number, text: string, createdAt: number): StepCard =>
  ({ key: `step-${askMessageId}`, askMessageId, text, blockerId, pmId: 1, conversationId: 1, createdAt, ready: true, arrived: false });

describe("workerGroupOf", () => {
  it("reads only a non-empty string and treats a missing field as ungrouped", () => {
    expect(workerGroupOf({})).toBeUndefined();
    expect(workerGroupOf(null)).toBeUndefined();
    expect(workerGroupOf({ workerGroup: 7 })).toBeUndefined();
    expect(workerGroupOf({ workerGroup: "   " })).toBeUndefined();
    expect(workerGroupOf({ workerGroup: " Docs refresh " })).toBe("Docs refresh");
    expect(workerGroupField({ workerGroup: "" })).toEqual({});
    expect(workerGroupField({ workerGroup: "a" })).toEqual({ workerGroup: "a" });
  });
});

describe("decisionsOf", () => {
  it("lists a step and its chat card once, keeps plain asks, and never lists a step that has no card", () => {
    const graph = makeGraph(5, [
      makeNode({ key: "gate", title: "Ship gate", status: "waiting", waitingFor: "user", gateAskMessageId: 21, gateAskPending: true, updatedAt: 30 }),
      makeNode({ key: "pm", title: "PM review", status: "waiting", waitingFor: "pm", updatedAt: 5 }),
      makeNode({ key: "lonely", title: "Unlinked step", status: "waiting", waitingFor: "user", gateQuestion: "Merge now?\nDetails", updatedAt: 40 }),
    ], { title: "Release" });
    const waiting = { cards: [ask(21, "Ship it?", 20), ask(22, "Add **logs**?", 10), ask(null, "Let Computer Use control Calculator", 30)], steps: [] };
    const graphs = [graph];
    const items = decisionsOf(waiting, graphs);
    expect(items.map((item) => [item.messageId, item.title, item.context])).toEqual([
      [22, "Add logs?", null],
      [21, "Ship it?", "Release"],
      [null, "Let Computer Use control Calculator", null],
    ]);
    expect(decisionsOf(waiting, graphs)).toBe(items);
  });

  it("matches a sandbox step by approval id and jumps by message id even when another card shares the approval number", () => {
    const graph = makeGraph(1, [makeNode({
      key: "sandbox", status: "waiting", waitingFor: "user", sandboxApproval: { id: 5, text: "Review" },
    })]);
    const cards = [ask(5, "Allow Calculator", 1), ask(12, "Sandbox", 2, { sandbox: { approvalId: 5, text: "Sandbox" } })];
    expect(decisionsOf({ cards, steps: [] }, [graph]).map(item => [item.messageId, item.context])).toEqual([[5, null], [12, graph.title]]);
  });

  it("binds shared login steps to one card even when a sandbox has the same ID", () => {
    const userBlocker = { id: 5, kind: "vendor_signed_out", vendor: "codex", device: "Local", recheckedAs: null } as const;
    const graph = makeGraph(2, ["first", "second"].map(key => makeNode({ key, status: "waiting", waitingFor: "user", userBlocker })), { title: "Release" });
    const waiting = { cards: [ask(11, "Sandbox", 1, { sandbox: { approvalId: 5, text: "Sandbox" } })], steps: [signIn(12, 5, "Sign in", 2)] };
    expect(decisionsOf(waiting, [graph]).map(item => [item.messageId, item.context])).toEqual([[11, null], [12, "Release"]]);
  });

  it("finds the steps that lead to something waiting, and nothing that only Router shows", () => {
    const waits = { status: "waiting", waitingFor: "user" } as const;
    const gate = makeGraph(1, [makeNode({ key: "gate", ...waits, gateAskMessageId: 21 })]);
    const unasked = makeGraph(2, [makeNode({ key: "unasked", ...waits })]);
    const sandbox = makeGraph(3, [makeNode({ key: "sandbox", ...waits, sandboxApproval: { id: 5, text: "Review" } })]);
    const login = makeGraph(4, [makeNode({ key: "login", ...waits, userBlocker: { id: 5, kind: "vendor_signed_out", vendor: "codex", device: "Local", recheckedAs: null } })]);
    const alone = { cards: [ask(22, "Add logs?", 1), ask(null, "Let Computer Use control Calculator", 2)], steps: [] };
    expect(graphsAsk(alone, [gate, unasked, sandbox, login])).toBe(false);
    expect(graphsAsk({ cards: [ask(21, "Ship it?", 1)], steps: [] }, [gate])).toBe(true);
    expect(graphsAsk({ cards: [ask(null, "Sandbox", 1, { sandbox: { approvalId: 5, text: "Sandbox" } })], steps: [] }, [sandbox])).toBe(true);
    expect(graphsAsk({ cards: [], steps: [signIn(12, 5, "Sign in", 1)] }, [login])).toBe(true);
    expect(graphsAsk({ cards: [ask(21, "Ship it?", 1)], steps: [] }, [{ ...gate, status: "cancelled" }])).toBe(false);
  });

  it("falls back to a neutral title when the ask has no text", () => {
    expect(decisionsOf({ cards: [ask(1, "", 1)], steps: [] }, [])[0]?.title).toBe("Question from the PM");
  });
});

describe("workItemsOf", () => {
  it("folds Workers sharing an exact group name, keeps singletons and legacy Workers as rows, and drops side chats", () => {
    const workers = [
      makeWorker({ conversationId: 1, workerGroup: "Docs" }),
      makeWorker({ conversationId: 2, workerGroup: "Docs", activity: "idle" }),
      makeWorker({ conversationId: 3, workerGroup: "docs" }),
      makeWorker({ conversationId: 4 }),
      makeWorker({ conversationId: 5, workerKind: "side_chat" }),
      makeWorker({ conversationId: 6, title: "Docs" }),
    ];
    const noGraphs: TaskGraph[] = [];
    const items = workItemsOf(noGraphs, workers);
    expect(items.map((item) => item.key)).toEqual(["group:Docs", "worker:3", "worker:4", "worker:6"]);
    const group = items[0]!;
    expect(group.kind === "group" && group.workers.map((w) => w.conversationId)).toEqual([1, 2]);
    expect(workItemsOf(noGraphs, workers)).toBe(items);
  });

  it("puts work that needs the user or is stuck ahead of running work and keeps the waiting step as the focus", () => {
    const blocked = makeGraph(2, [
      makeNode({ key: "a", title: "Build", status: "done", sortOrder: 0 }),
      makeNode({ key: "b", title: "Approve", status: "waiting", waitingFor: "user", sortOrder: 1 }),
    ], { title: "Blocked" });
    const items = workItemsOf([blocked], [makeWorker({ conversationId: 9 })]);
    expect(items.map((item) => item.key)).toEqual(["graph:2", "worker:9"]);
    const first = items[0]!;
    expect(first.kind === "graph" && [first.status, first.focus?.title, first.progress]).toEqual(["waiting", "Approve", "1/2"]);
  });

  it("orders a failed Worker before a running group", () => {
    const items = workItemsOf([], [
      makeWorker({ conversationId: 1, workerGroup: "G" }),
      makeWorker({ conversationId: 2, workerGroup: "G" }),
      makeWorker({ conversationId: 3, tone: "danger", activity: "idle" }),
    ]);
    expect(items[0]!.key).toBe("worker:3");
  });
});

describe("completedEntriesOf", () => {
  it("folds finished Workers of one group at the newest member and leaves ungrouped or single members alone", () => {
    const items = [
      finishedWorker(1, 90, "Docs"),
      finishedWorker(2, 80),
      finishedWorker(3, 70, "Docs"),
      finishedWorker(4, 60, "Solo"),
    ];
    const entries = completedEntriesOf(items);
    expect(entries.map((entry) => entry.key)).toEqual(["group:Docs", "worker:2", "worker:4"]);
    const group = entries[0]!;
    expect(group.kind === "group" && [group.items.length, group.finishedAt]).toEqual([2, 90]);
    expect(completedEntriesOf(items)).toBe(entries);
  });

  it("caps Recent to the newest entries across days and keeps the reference for the same days", () => {
    const days: CompletedDay[] = [
      { dayStart: 2, items: [finishedWorker(1, 90), finishedWorker(2, 80)] },
      { dayStart: 1, items: [finishedWorker(3, 10), finishedWorker(4, 5)] },
    ] as unknown as CompletedDay[];
    const recent = recentEntriesOf(days, 3);
    expect(recent.map((entry) => entry.key)).toEqual(["worker:1", "worker:2", "worker:3"]);
    expect(recentEntriesOf(days, 3)).toBe(recent);
  });

  it("skips closed side chats and backfills Recent with deliveries, while full history keeps them", () => {
    const side = (conversationId: number, finishedAt: number): CompletedWorkItem =>
      ({ kind: "worker", conversationId, workerId: conversationId, workerKind: "side_chat", title: `S${conversationId}`, outcome: "done", finishedAt, prUrl: null });
    const items = [side(1, 99), side(2, 98), finishedWorker(3, 90), side(4, 80), finishedWorker(5, 70), finishedWorker(6, 60), finishedWorker(7, 50)];
    const days = [{ dayStart: 1, items }] as unknown as CompletedDay[];
    expect(recentEntriesOf(days, 3).map((entry) => entry.key)).toEqual(["worker:3", "worker:5", "worker:6"]);
    expect(completedEntriesOf(items).map((entry) => entry.key)).toContain("worker:1");
    const onlySide = [{ dayStart: 1, items: [side(1, 99), side(2, 98)] }] as unknown as CompletedDay[];
    expect(recentEntriesOf(onlySide, 3)).toEqual([]);
  });
});
