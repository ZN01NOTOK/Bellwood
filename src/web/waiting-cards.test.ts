import { describe, expect, it } from "vitest";
import {
  PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX, emptyRouterSlice, type AppApprovalSummary, type Message, type RouterDecisionItem, type SandboxApprovalSummary, type StateSnapshot,
  type TaskGraph, type WaitingCardRow, type WaitingCoverage,
} from "../shared/index.ts";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import { workersOf } from "./selectors.ts";
import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import { changeOf, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, messageChange } from "./test-utils.ts";
import { deviceWaitingOf } from "./waiting-cards.ts";
import type { WaitingAction } from "./waiting-state.ts";

const NOW = Date.now();
const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: NOW };
const CUT: WaitingCoverage = { ...LISTED, decisionsTruncated: true };

const item = (id: number, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
  id, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: `Question ${id}`, context: "", options: ["Yes", "No"], askMessageId: id,
  resolution: null, createdAt: id, updatedAt: id, ...over,
});
const ask = (id: number, meta: Message["meta"] = {}, over: Partial<Message> = {}): Message =>
  makeMessage({ id, text: `Question ${id}`, createdAt: id, meta: { needsUser: true, options: ["Yes", "No"], ...meta }, ...over });
const row = (id: number): WaitingCardRow => ({ origin: "decision", itemId: id, askMessageId: id, question: `Question ${id}`, createdAt: id });
const sandbox = (id: number, over: Partial<SandboxApprovalSummary> = {}): SandboxApprovalSummary =>
  ({ ...SANDBOX_APPROVAL, id, workerId: 70, pmId: 1, conversationId: 1, messageId: null, status: "pending", createdAt: id, ...over });
const app = (id: number, over: Partial<AppApprovalSummary> = {}): AppApprovalSummary => ({
  id, workerId: 70, workerTitle: "Check the totals", pmId: 1, conversationId: 1, messageId: null, vendor: "codex", appId: "com.example.calculator", appName: "Calculator",
  riskLevel: "low", warning: null, status: "pending", createdAt: id, expiresAt: NOW + 600_000, decisions: ["deny"], ...over,
});
const router = (...items: RouterDecisionItem[]) => ({ ...emptyRouterSlice(), items });
const gateGraph = (gateAskMessageId: number | null, pmId = 1): TaskGraph => ({
  id: pmId + 4, projectId: pmId, pmId, conversationId: pmId, title: "Release", status: "active", originMsgId: null, edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
  nodes: [{
    key: "ship", title: "Ship", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null, decision: null,
    gateQuestion: "Ship it?", gateOptions: ["Yes"], gateSummaryMd: null, gateRecommended: null, gateAskMessageId, createdAt: 1, updatedAt: 1,
  }],
});

function snapshotOf(over: Partial<StateSnapshot> = {}): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1 }), makePm({ id: 2 })], projects: [1, 2].map((id) => makeProject({ id, pmId: id, conversationId: id })),
    conversations: [1, 2].map((id) => makeConvSnapshot([], { conversation: { id, pmId: id, projectId: id } })), router: router(),
    pendingSandboxApprovals: [], pendingAppApprovals: [], waitingCoverage: LISTED, ...over,
  });
}
const load = (over: Partial<StateSnapshot> = {}, from: HubState = initialState) => reducer(from, { type: "loaded", snapshot: snapshotOf(over) });
const read = (state: HubState, rows: readonly WaitingCardRow[], over: Partial<Extract<WaitingAction, { type: "waitingRead" }>> = {}) =>
  reducer(state, { type: "waitingRead", pmId: 1, rows, seq: state.seq, partial: false, serverNow: NOW, ...over });
const waiting = (state: HubState, device = "") => deviceWaitingOf(state, device);
const questions = (state: HubState) => waiting(state).cards.map(({ question }) => question);
const pmOf = (state: HubState, pmId = 1) => waiting(state).pms.get(pmId)!;

describe("one entry per card", () => {
  it.each(["message first", "item first"])("keeps one card with one key when both events name it, %s", (order) => {
    const events = [messageChange(11, "message.created", ask(5)), changeOf(11, "router.item.created", { item: item(50, { askMessageId: 5 }) })];
    if (order === "item first") events.reverse();
    const first = applyChange(load(), events[0]!);
    const second = applyChange(first, { ...events[1]!, seq: 12 });
    expect(waiting(second).cards).toHaveLength(1);
    expect(waiting(second).cards[0]).toMatchObject({ key: waiting(first).cards[0]!.key, askMessageId: 5, ready: true, arrived: true });
  });

  it("tells approvals of both kinds, questions and computers with the same number apart", () => {
    const state = load({ router: router(item(4), item(9, { id: 4, askMessageId: null })), pendingSandboxApprovals: [sandbox(4)], pendingAppApprovals: [app(4)] });
    const { cards } = waiting(state);
    expect(cards.map(({ kind }) => kind).toSorted()).toEqual(["app", "question", "question", "sandbox"]);
    const keys = [...cards, ...waiting(state, "tokyo").cards].map(({ key }) => key);
    expect(new Set(keys).size).toBe(8);
  });

  it("counts an approval and its chat message once", () => {
    const message = ask(8, { sandboxApprovalRef: { approvalId: 4, workerId: 70 } } as Message["meta"]);
    const snap = { pendingSandboxApprovals: [sandbox(4, { messageId: 8 })], conversations: [makeConvSnapshot([message], { conversation: { id: 1, pmId: 1, projectId: 1 } })] };
    expect(waiting(load(snap)).cards).toHaveLength(1);
    expect(waiting(applyChange(load({ pendingSandboxApprovals: [sandbox(4, { messageId: 8 })] }), messageChange(11, "message.created", message))).cards).toHaveLength(1);
  });

  it("counts a graph step and its chat question once, and a step that asked nothing not at all", () => {
    const conversations = [makeConvSnapshot([ask(5, { gateRef: { graphId: 5, nodeKey: "ship" } } as Message["meta"])], { conversation: { id: 1, pmId: 1, projectId: 1 } })];
    const asked = read(load({ activeTaskGraphs: [gateGraph(5)], conversations }), [{ origin: "gate", askMessageId: 5, question: "Ship it?", createdAt: 5, gate: { graphId: 5, nodeKey: "ship" } }]);
    expect(waiting(asked).cards).toMatchObject([{ kind: "gate", question: "Ship it?", createdAt: 5 }]);
    expect(waiting(load({ activeTaskGraphs: [gateGraph(null)] })).cards).toEqual([]);
    const settled = applyChange(asked, messageChange(11, "message.updated", ask(5, { gateRef: { graphId: 5, nodeKey: "ship" }, answered: true } as Message["meta"])));
    expect(waiting(settled).cards).toEqual([]);
  });

  it("keeps Done steps out of the count, and counts an approval beside one", () => {
    const blocker = ask(6, { blockerRef: { blockerId: 3 } } as Message["meta"], { text: "Sign in to the store" });
    const step = applyChange(load(), messageChange(11, "message.created", blocker));
    expect(pmOf(step)).toMatchObject({ cards: [], steps: [{ askMessageId: 6, blockerId: 3, text: "Sign in to the store" }] });
    const both = read(step, [{ origin: "blocker", blockerId: 3, askMessageId: 6, question: "Sign in to the store", createdAt: 6 }, { origin: "sandbox", approvalId: 4, askMessageId: null, question: "Allow it", createdAt: 7, approval: sandbox(4) }]);
    expect([pmOf(both).cards.length, pmOf(both).steps.length]).toEqual([1, 1]);
    const done = applyChange(both, messageChange(12, "message.updated", { ...blocker, meta: { ...blocker.meta, closed: true } as Message["meta"] }));
    expect([pmOf(done).cards.length, pmOf(done).steps.length]).toEqual([1, 0]);
  });

  it("does not offer an old question that no Router item stands for", () => {
    const state = read(load(), [{ origin: "legacy", askMessageId: 3, question: "Old one", createdAt: 3 }, row(5)]);
    expect(questions(state)).toEqual(["Question 5"]);
  });
});

describe("late and repeated news", () => {
  const answered = (state: HubState, seq: number) => applyChange(state, changeOf(seq, "router.item.updated", { item: item(5, { status: "resolved" }) }));

  it("never brings back a card another client answered, from a list, a repeated event or its message", () => {
    let state = answered(load({ router: router(item(5), item(6)) }), 11);
    expect(questions(state)).toEqual(["Question 6"]);
    state = read(state, [row(5), row(6)], { seq: 10 });
    expect(questions(state)).toEqual(["Question 6"]);
    state = applyChange(state, messageChange(12, "message.updated", ask(5)));
    expect(questions(state)).toEqual(["Question 6"]);
  });

  it("drops what a snapshot after a lost connection no longer lists", () => {
    const before = load({ router: router(item(5), item(6)) });
    expect(questions(load({ seq: 20, router: router(item(6)) }, before))).toEqual(["Question 6"]);
  });

  it("keeps cards a cut snapshot had no room for, without calling the list complete, until the project is read", () => {
    const before = read(load({ router: router(item(6)), waitingCoverage: CUT }), [row(5), row(6)]);
    expect(waiting(before).pms.get(1)!.complete).toBe(true);
    const again = load({ seq: 20, router: router(item(6)), waitingCoverage: CUT }, before);
    expect(questions(again)).toEqual(["Question 6", "Question 5"]);
    expect(pmOf(again).complete).toBe(false);
    expect(questions(read(again, [row(6)]))).toEqual(["Question 6"]);
  });

  it("shows a new card at once although the list was read before it", () => {
    const state = applyChange(read(load(), []), changeOf(11, "router.item.created", { item: item(5) }));
    expect(waiting(state).cards).toMatchObject([{ question: "Question 5", arrived: true }]);
  });

  it("ends the cards of a Worker with the Worker", () => {
    const state = load({ router: router(item(5)), pendingSandboxApprovals: [sandbox(4)], pendingAppApprovals: [app(4)] });
    expect(questions(applyChange(state, changeOf(11, "worker.ended", { conversationId: 90, workerId: 70, pmId: 1, endedAt: NOW })))).toEqual(["Question 5"]);
  });

  it("forgets the cards of an archived project and doubts the list when it returns", () => {
    const archived = applyChange(load({ router: router(item(5)) }), changeOf(11, "pm.updated", { pm: makePm({ id: 1, archivedAt: NOW }) }));
    expect(waiting(archived).cards).toEqual([]);
    const back = applyChange(archived, changeOf(12, "pm.updated", { pm: makePm({ id: 1 }) }));
    expect([pmOf(back).cards.length, pmOf(back).complete]).toEqual([0, false]);
    expect(waiting(read(back, [row(5)])).cards).toMatchObject([{ question: "Question 5", arrived: false }]);
  });

  it("asks only for the project whose approval changed without a message", () => {
    const start = load();
    const project = makeProject({ id: 1, pmId: 1, conversationId: 1 });
    const state = applyChange(start, changeOf(11, "project.updated", { project, waitingCardsChanged: { pmId: 1 } }));
    expect([pmOf(state).complete, pmOf(state, 2).complete]).toEqual([false, true]);
    expect(applyChange(start, changeOf(11, "project.updated", { project: { ...project, name: "Renamed" } })).waiting).toBe(start.waiting);
  });
});

describe("a list that is not everything", () => {
  it("keeps what is known when only part of the list could be read", () => {
    const state = read(load({ router: router(item(5)), waitingCoverage: CUT }), [row(6)], { partial: true });
    expect(questions(state)).toEqual(["Question 6", "Question 5"]);
    expect(waiting(state).complete).toBe(false);
  });

  it("keeps the last cards through a failed read, and an empty list only counts once it was read", () => {
    const failed = reducer(load({ router: router(item(5)) }), { type: "waitingFailed", pmId: 1, error: new Error("offline"), ended: false });
    expect([pmOf(failed).cards.length, pmOf(failed).error, pmOf(failed).complete, waiting(failed).complete]).toEqual([1, expect.any(Error), false, false]);
    const retried = reducer(failed, { type: "waitingRetry", pmId: 1 });
    expect([pmOf(retried).cards.length, pmOf(retried).error, pmOf(retried).complete]).toEqual([1, null, false]);
    const empty = read(failed, []);
    expect(pmOf(empty)).toMatchObject({ cards: [], complete: true, stepsRead: true, error: null });
    expect(pmOf(empty, 2).stepsRead).toBe(false);
  });

  it("does not call a list that was empty complete after a read of it failed", () => {
    const failed = reducer(read(load(), []), { type: "waitingFailed", pmId: 1, error: new Error("offline"), ended: false });
    expect([pmOf(failed).complete, pmOf(failed, 2).complete, waiting(failed).complete]).toEqual([false, true, false]);
    expect(waiting(read(failed, [])).complete).toBe(true);
  });

  it("takes any full list of an older computer for one that goes on", () => {
    const many = Array.from({ length: PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX }, (_, i) => sandbox(i + 1));
    const older = (list: SandboxApprovalSummary[]) => load({ waitingCoverage: undefined, pendingSandboxApprovals: list });
    expect(waiting(older(many.slice(1))).complete).toBe(true);
    expect(waiting(older(many)).complete).toBe(false);
    const state = reducer(older(many), { type: "waitingRead", pmId: 1, rows: [], seq: 10, partial: false });
    expect([waiting(state).cards.length, pmOf(state).complete]).toEqual([many.length, false]);
  });
});

describe("a project whose list is refused", () => {
  const refuse = (state: HubState, pmId = 1) => reducer(state, { type: "waitingFailed", pmId, error: new Error("gone"), ended: true });
  const everything = (over: Partial<StateSnapshot> = {}) => ({
    router: router(item(6)), pendingSandboxApprovals: [sandbox(4)], pendingAppApprovals: [app(4)], activeTaskGraphs: [gateGraph(5), gateGraph(2_005, 2)], ...over,
  });
  const nothing = { cards: [], steps: [], complete: false, stepsRead: false };

  it("shows nothing of it from any source, and leaves the other project alone", () => {
    const state = refuse(load(everything()));
    expect(pmOf(state)).toMatchObject(nothing);
    expect(waiting(state).cards).toMatchObject([{ pmId: 2, kind: "gate" }]);
    expect(pmOf(state, 2).complete).toBe(true);
  });

  it.each<[string, (state: HubState) => HubState]>([
    ["a new question", (state) => applyChange(state, changeOf(11, "router.item.created", { item: item(7) }))],
    ["a chat message", (state) => applyChange(state, messageChange(11, "message.created", ask(7)))],
    ["another graph step", (state) => applyChange(state, changeOf(11, "task_graph.updated", { graph: { ...gateGraph(8), updatedAt: 2 } }))],
    ["a snapshot", (state) => load({ seq: 20, ...everything() }, state)],
    ["asking again", (state) => reducer(state, { type: "waitingRetry", pmId: 1 })],
    ["another failure", (state) => reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("offline"), ended: false })],
  ])("stays hidden through %s until its list is read", (_name, news) => {
    const state = news(refuse(load(everything())));
    expect(pmOf(state)).toMatchObject(nothing);
    expect(waiting(state).complete).toBe(false);
    const back = read(state, [row(6), { origin: "gate", askMessageId: 5, question: "Ship it?", createdAt: 5, gate: { graphId: 5, nodeKey: "ship" } }]);
    expect(pmOf(back)).toMatchObject({ complete: true, error: null });
    expect(pmOf(back).cards.map(({ kind }) => kind).toSorted()).toEqual(["gate", "question"]);
  });

  it("does not take the cards that come back for new ones, except one asked in the meantime", () => {
    const state = applyChange(refuse(load({ router: router(item(6)) })), changeOf(11, "router.item.created", { item: item(7) }));
    expect(pmOf(read(state, [row(6), row(7)])).cards.map(({ arrived }) => arrived)).toEqual([false, true]);
    const reloaded = load({ seq: 20, router: router(item(6)) }, refuse(load({ router: router(item(6)) })));
    expect(pmOf(read(reloaded, [row(6)])).cards.map(({ arrived }) => arrived)).toEqual([false]);
  });

  it("does not let the plain list of an older computer stand for the cards without a message it leaves out", () => {
    const older = { waitingCoverage: undefined, pendingSandboxApprovals: [sandbox(4)] };
    const plain = (state: HubState) => reducer(state, { type: "waitingRead", pmId: 1, rows: [], seq: state.seq, partial: false });
    const back = plain(refuse(load(older)));
    expect([pmOf(back).cards.length, pmOf(back).complete]).toEqual([0, false]);
    const reloaded = plain(load({ seq: 20, ...older }, refuse(load(older))));
    expect([pmOf(reloaded).cards.length, pmOf(reloaded).complete]).toEqual([1, true]);
  });

  it("does not hold a later project with the same number to it", () => {
    const later = load({ seq: 20, router: router(item(9)), pms: [makePm({ id: 1, createdAt: 77 }), makePm({ id: 2 })] }, refuse(load(everything())));
    expect(pmOf(later)).toMatchObject({ cards: [{ question: "Question 9" }], complete: true });
  });

  it("stops marking its Worker as waiting for the user", () => {
    const conversations = [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 1 } }), makeConvSnapshot([], { workerId: 70, conversation: { id: 90, kind: "worker", pmId: 1, projectId: 1 } })];
    const state = load({ pendingSandboxApprovals: [sandbox(4)], conversations });
    expect(workersOf(state, 1)[0]!.sandboxApprovalPending).toBe(true);
    expect(workersOf(refuse(state), 1)[0]!.sandboxApprovalPending).toBe(false);
  });
});

describe("what a card allows", () => {
  it("offers only the answers the computer names, and only Deny without a message on an older one", () => {
    const decisions = (over: Partial<AppApprovalSummary>) => waiting(load({ pendingAppApprovals: [app(4, over)] })).cards[0]!.app!.decisions;
    expect(decisions({})).toEqual(["deny"]);
    expect(decisions({ decisions: undefined })).toEqual(["deny"]);
    expect(decisions({ decisions: undefined, messageId: 8 })).toEqual(["allow", "deny"]);
  });

  it("holds back an answer while only the first words are known", () => {
    expect(waiting(read(load({ waitingCoverage: CUT }), [row(5)])).cards[0]).toMatchObject({ ready: false, question: "Question 5" });
  });

  it("runs out on the clock of the computer that asked", () => {
    const ahead = 3_600_000;
    const state = load({ waitingCoverage: { ...LISTED, serverNow: Date.now() + ahead }, pendingAppApprovals: [app(4, { expiresAt: NOW + ahead + 60_000 }), app(5, { expiresAt: NOW + ahead + 900_000 })] });
    expect(Math.abs(waiting(state).cards.find(({ app: own }) => own?.approvalId === 4)!.expiresAt! - NOW - 60_000)).toBeLessThan(5_000);
    expect(reducer(state, { type: "waitingExpired", now: NOW + 30_000 })).toBe(state);
    const later = reducer(state, { type: "waitingExpired", now: NOW + 70_000 });
    expect(waiting(later).cards.map(({ app: own }) => own!.approvalId)).toEqual([5]);
    expect(pmOf(later).complete).toBe(false);
  });
});

it("keeps every reference when nothing about the cards changed", () => {
  const state = load({ router: router(item(5)) });
  const before = waiting(state);
  const next = applyChange(state, messageChange(11, "message.created", makeMessage({ id: 900, conversationId: 2, text: "Done" })));
  expect(waiting(next)).toBe(before);
  const other = applyChange(next, changeOf(12, "router.item.created", { item: item(7, { pmId: 2, conversationId: 2, projectId: 2 }) }));
  expect(pmOf(other)).toBe(before.pms.get(1));
});
