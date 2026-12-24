import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX, WAITING_ASK_QUESTION_CHARS, emptyRouterSlice, formatSandboxApprovalCardText, type AppApprovalSummary, type Message, type PendingCard, type RouterDecisionItem, type SandboxApprovalSummary, type StateSnapshot,
  type TaskGraph, type WaitingCardRow, type WaitingCoverage,
} from "../shared/index.ts";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import { answerKey, cardAnswers, type AnswerHub } from "./card-answers.ts";
import { ApiError, localClient } from "./client.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { WAITING_ENTRIES_PER_DEVICE_MAX, WAITING_ENTRIES_PER_DEVICE_MAX_BYTES } from "./limits.ts";
import { workersOf } from "./selectors.ts";
import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import { OTHER_BOOT_ID, changeOf, makeConvSnapshot, makeMessage, makePm, makeProject, makeSnapshot, messageChange } from "./test-utils.ts";
import { deviceWaitingOf } from "./waiting-cards.ts";
import { MISSING_REASONS, type WaitingAction, type WaitingBucket } from "./waiting-state.ts";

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
const ARCHIVED = makePm({ id: 1, archivedAt: NOW });
const archive = (state: HubState, seq: number, archivedAt: number | null = NOW) => applyChange(state, changeOf(seq, "pm.updated", { pm: makePm({ id: 1, archivedAt }) }));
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
    ["being archived and restored", (state) => archive(archive(state, 11), 12, null)],
    ["a failed read after being restored", (state) => reducer(archive(archive(state, 11), 12, null), { type: "waitingFailed", pmId: 1, error: new Error("offline"), ended: false })],
    ["a question asked after being restored", (state) => applyChange(archive(archive(state, 11), 12, null), changeOf(13, "router.item.created", { item: item(7) }))],
    ["a snapshot while archived", (state) => archive(load({ seq: 20, ...everything(), pms: [ARCHIVED, makePm({ id: 2 })] }, archive(state, 11)), 21, null)],
    ["being restored while disconnected", (state) => load({ seq: 20, ...everything() }, archive(state, 11))],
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

  it("also holds when the refusal comes while the project is archived", () => {
    const state = archive(refuse(archive(load(everything()), 11)), 12, null);
    expect(pmOf(state)).toMatchObject(nothing);
    expect(pmOf(read(state, [row(6)]))).toMatchObject({ complete: true, cards: [{ kind: "gate" }, { kind: "question" }] });
  });

  it.each<[string, (state: HubState) => HubState]>([
    ["a snapshot", (state) => load({ seq: 20, router: router(item(9)), pms: [makePm({ id: 1, createdAt: 77 }), makePm({ id: 2 })] }, state)],
    ["events", (state) => {
      const removed = applyChange(archive(state, 11), changeOf(12, "pm.removed", { pmId: 1 }));
      expect(Object.keys(removed.waiting.pms)).not.toContain("1");
      return applyChange(applyChange(removed, changeOf(13, "pm.created", { pm: makePm({ id: 1, createdAt: 77 }) })), changeOf(14, "router.item.created", { item: item(9) }));
    }],
  ])("does not hold a later project with the same number to it, after %s", (_name, replace) => {
    expect(pmOf(replace(refuse(load(everything()))))).toMatchObject({ cards: [{ question: "Question 9" }], complete: true });
  });

  it("stops marking its Worker as waiting for the user", () => {
    const conversations = [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 1 } }), makeConvSnapshot([], { workerId: 70, conversation: { id: 90, kind: "worker", pmId: 1, projectId: 1 } })];
    const state = load({ pendingSandboxApprovals: [sandbox(4)], conversations });
    expect(workersOf(state, 1)[0]!.sandboxApprovalPending).toBe(true);
    expect(workersOf(refuse(state), 1)[0]!.sandboxApprovalPending).toBe(false);
  });
});

describe("what a sandbox approval allows", () => {
  const WHOLE = formatSandboxApprovalCardText(sandbox(4));
  const request = (meta: Message["meta"] = {}, over: Partial<Message> = {}) =>
    ask(8, { sandboxApprovalRef: { approvalId: 4, workerId: 70 }, ...meta } as Message["meta"], { text: WHOLE, ...over });
  const older = (messages: Message[], over: Partial<StateSnapshot> = {}) => load({
    waitingCoverage: undefined, pendingSandboxApprovals: undefined,
    conversations: [1, 2].map((id) => makeConvSnapshot([...messages, ask(9, { answered: true })].filter((own) => own.conversationId === id), { hasMore: true, conversation: { id, pmId: id, projectId: id } })), ...over,
  } as Partial<StateSnapshot>);
  const refuse = (state: HubState) => reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("403"), ended: true });
  const list = (state: HubState, question = WHOLE.slice(0, WAITING_ASK_QUESTION_CHARS + 1)) =>
    reducer(state, { type: "waitingRead", pmId: 1, seq: state.seq, partial: false, rows: [{ askMessageId: 8, question, createdAt: 8, sandboxApprovalId: 4 }] });
  const shown = (state: HubState) => pmOf(state).cards.map(({ kind, ready, sandbox: own }) => [kind, ready, own?.text === WHOLE]);

  it("is known from the message that asked, also when it is loaded after an older computer's list", () => {
    expect(shown(list(refuse(older([request()]))))).toEqual([["sandbox", true, true]]);
    const summary = list(refuse(older([])));
    expect(shown(summary)).toEqual([["sandbox", false, false]]);
    const loaded = reducer(summary, { type: "olderDone", conversationId: 1, messages: [request()], hasMore: false });
    expect(shown(loaded)).toEqual([["sandbox", true, true]]);
    expect(waiting(loaded).cards[0]!.key).toBe(waiting(summary).cards[0]!.key);
  });

  it("is never taken from the list's own words, however short they are", () => {
    expect(shown(list(older([]), "Allow it"))).toEqual([["sandbox", false, false]]);
    expect(shown(list(list(older([]), "Allow it")))).toEqual([["sandbox", false, false]]);
  });

  it.each<[string, Message]>([
    ["asks for another approval", request({ sandboxApprovalRef: { approvalId: 5, workerId: 70 } } as Message["meta"])],
    ["asks for an app approval with the same number", request({ sandboxApprovalRef: undefined, appApprovalRef: { approvalId: 4, workerId: 70, appId: "a", appName: "A", riskLevel: "low" } } as Message["meta"])],
    ["is another one with the same approval number", request({}, { id: 7 })],
    ["is in another project", request({}, { conversationId: 2 })],
  ])("is not known from a message that %s", (_name, message) => {
    const summary = list(older([]));
    expect(shown(reducer(summary, { type: "olderDone", conversationId: message.conversationId, messages: [message], hasMore: false }))).toEqual([["sandbox", false, false]]);
  });

  it("stays known from the record, with or without a message, when a list has only its first words", () => {
    const named = (messageId: number | null) => load({ waitingCoverage: undefined, pendingSandboxApprovals: [sandbox(4, { messageId })] });
    expect(shown(named(null))).toEqual([["sandbox", true, true]]);
    expect(shown(reducer(named(null), { type: "waitingRead", pmId: 1, seq: 10, partial: false, rows: [] }))).toEqual([["sandbox", true, true]]);
    expect(shown(list(named(8)))).toEqual([["sandbox", true, true]]);
    expect(shown(read(load(), [{ origin: "sandbox", approvalId: 4, askMessageId: null, question: "Worker", createdAt: 4, approval: sandbox(4) }]))).toEqual([["sandbox", true, true]]);
    expect(shown(list(refuse(named(8))))).toEqual([["sandbox", false, false]]);
  });
});

describe("a card whose chat message says that it is over", () => {
  type News = (state: HubState, message: Message) => HubState;
  const WHOLE = formatSandboxApprovalCardText(sandbox(4));
  const allows = (id: number, meta: object = {}, over: Partial<Message> = {}) =>
    ask(id, { options: undefined, sandboxApprovalRef: { approvalId: 4, workerId: 70 }, ...meta } as Message["meta"], { text: WHOLE, ...over });
  const worker = (id: number, pmId: number) => makeConvSnapshot([], { workerId: id, conversation: { id: id + 20, kind: "worker", pmId, projectId: pmId } });
  const recent = (id: number, messages: Message[] = []) => makeConvSnapshot([...messages, ask(900 + id, { answered: true }, { conversationId: id })], { hasMore: true, conversation: { id, pmId: id, projectId: id } });
  const older: Partial<StateSnapshot> = { waitingCoverage: undefined, pendingSandboxApprovals: undefined, conversations: [recent(1), recent(2), worker(70, 1), worker(71, 2)] } as Partial<StateSnapshot>;
  const PLAIN: PendingCard[] = [
    { askMessageId: 8, question: WHOLE.slice(0, WAITING_ASK_QUESTION_CHARS + 1), createdAt: 8, sandboxApprovalId: 4 }, { askMessageId: 5, question: "Question 5", createdAt: 5 },
  ];
  const plain = (state: HubState, rows = PLAIN) => reducer(state, { type: "waitingRead", pmId: 1, rows, seq: state.seq, partial: false });
  /** An older computer: the request is known by its first words, beside a question that stays open. */
  const listed = (over: Partial<StateSnapshot> = {}) => plain(load({ ...older, router: router(item(5)), ...over }));
  const page: News = (state, message) => reducer(state, { type: "olderDone", conversationId: message.conversationId, messages: [ask(3, { answered: true }), message], hasMore: false });
  const elsewhere: News = (state, message) => reducer(state, { type: "messagesRead", messages: [message] });
  const news: [string, News][] = [
    ["earlier history", page],
    ["a page read for something else", elsewhere],
    ["an event", (state, message) => applyChange(state, messageChange(state.seq + 1, "message.updated", message))],
    ["a conversation looked up", (state, message) => {
      const { 1: _unknown, ...conversations } = state.conversations;
      return reducer({ ...state, conversations }, { type: "lookupDone", ids: [1], lookup: { conversations: [recent(1, [message])], sessions: [] } });
    }],
    ["a snapshot", (state, message) => plain(load({ seq: 20, ...older, router: router(item(5)), conversations: [recent(1, [message]), recent(2), worker(70, 1), worker(71, 2)] }, state))],
  ];
  const over = [["answered", { answered: true }], ["closed", { answered: true, closed: true }]] as const;
  const kinds = (state: HubState) => pmOf(state).cards.map(({ kind, askMessageId }) => `${kind} ${askMessageId}`).toSorted();
  const asksUser = (state: HubState) => workersOf(state, 1).map(({ sandboxApprovalPending }) => sandboxApprovalPending);

  it.each(news.flatMap(([name, tell]) => over.map(([end, meta]) => [name, end, tell, meta] as const)))("goes from every list when %s brings it %s, and only that card goes", (_name, _end, tell, meta) => {
    const open = tell(listed(), allows(8));
    // Only a loaded message names the Worker.
    expect([kinds(open), asksUser(open)]).toEqual([["question 5", "sandbox 8"], [tell !== elsewhere]]);
    for (const before of [open, listed()]) {
      const state = tell(before, allows(8, meta));
      expect([kinds(state), asksUser(state), waiting(state).cards.length]).toEqual([["question 5"], [false], 1]);
    }
  });

  it.each(news)("is not brought back after %s by a late list, event, page or snapshot", (_name, tell) => {
    const ended = tell(listed(), allows(8, { answered: true }));
    const late: Record<string, HubState> = {
      list: plain(ended),
      "refusal and list": plain(reducer(ended, { type: "waitingFailed", pmId: 1, error: new Error("403"), ended: true })),
      "archiving and list": plain(archive(archive(ended, 21), 22, null)),
      event: applyChange(ended, messageChange(21, "message.updated", allows(8))),
      page: page(ended, allows(8)),
      snapshot: plain(load({ seq: 22, ...older, router: router(item(5)) }, ended)),
      "snapshot that lists it": load({ seq: 22, router: router(item(5)), pendingSandboxApprovals: [sandbox(4, { messageId: 8 })] }, ended),
    };
    for (const [name, state] of Object.entries(late)) expect([name, kinds(state), asksUser(state).includes(true)]).toEqual([name, ["question 5"], false]);
  });

  it("is taken from the computer again once that has started anew", () => {
    const ended = page(listed(), allows(8, { answered: true }));
    const restarted = load({ seq: 5, bootId: OTHER_BOOT_ID, router: router(item(5)), pendingSandboxApprovals: [sandbox(4, { messageId: 8 })] }, ended);
    expect(kinds(restarted)).toEqual(["question 5", "sandbox 8"]);
  });

  it.each<[string, Message]>([
    ["asked for another approval", allows(8, { answered: true, sandboxApprovalRef: { approvalId: 5, workerId: 70 } })],
    ["asked for an app approval with the same number", allows(8, { answered: true, sandboxApprovalRef: undefined, appApprovalRef: { approvalId: 4, workerId: 70, appId: "a", appName: "A", riskLevel: "low" } })],
    ["is another one with the same approval number", allows(7, { answered: true })],
    ["is a question with the number of the approval", ask(4, { answered: true })],
    ["is in another project", allows(8, { answered: true }, { conversationId: 2 })],
    ["is in another project and has another number", allows(7, { answered: true }, { conversationId: 2 })],
  ])("stays when the message that is over %s, whether the list comes before or after it", (_name, message) => {
    for (const tell of [page, elsewhere]) {
      for (const state of [tell(listed(), message), plain(tell(load({ ...older, router: router(item(5)) }), message))]) expect(kinds(state)).toEqual(["question 5", "sandbox 8"]);
    }
  });

  it("leaves a whole record alone that has no message, and one with the same number of another kind", () => {
    const records = { router: router(item(5)), pendingSandboxApprovals: [sandbox(4, { messageId: 8 }), sandbox(6)], pendingAppApprovals: [app(4)] };
    const state = page(load({ ...records, conversations: older.conversations! }), allows(8, { answered: true }));
    expect(waiting(state).cards.map(({ kind, ready, sandbox: own }) => [kind, ready, own?.approvalId]).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([["app", true, undefined], ["question", true, undefined], ["sandbox", true, 6]]);
  });

  it("ends an approval whose record does not name its message yet, also when the record arrives later", () => {
    const records = { router: router(item(5)), pendingSandboxApprovals: [sandbox(4), sandbox(6)], conversations: older.conversations! };
    const ended = page(load(records), allows(8, { answered: true }));
    for (const state of [ended, load({ seq: 22, ...records }, ended)]) expect([waiting(state).cards.length, waiting(state).cards.flatMap(({ sandbox: own }) => own?.approvalId ?? [])]).toEqual([2, [6]]);
  });

  it.each([["earlier history", page], ["a page read for something else", elsewhere]] as const)("ends questions, graph steps, app approvals and Done steps from %s as well", (_name, tell) => {
    const start = read(load({ router: router(item(6), item(7)), activeTaskGraphs: [gateGraph(5)], pendingAppApprovals: [app(4, { messageId: 9 })], conversations: older.conversations! }), [
      row(6), row(7), { origin: "gate", askMessageId: 5, question: "Ship it?", createdAt: 5, gate: { graphId: 5, nodeKey: "ship" } },
      { origin: "app", approvalId: 4, askMessageId: 9, question: "Allow it", createdAt: 9, expiresAt: NOW + 600_000, approval: app(4, { messageId: 9 }) },
      { origin: "blocker", blockerId: 3, askMessageId: 10, question: "Sign in", createdAt: 10 },
    ]);
    expect([kinds(start), pmOf(start).steps.length]).toEqual([["app 9", "gate 5", "question 6", "question 7"], 1]);
    const ended = [
      ask(6, { answered: true }), ask(5, { answered: true, gateRef: { graphId: 5, nodeKey: "ship" } } as Message["meta"]),
      ask(9, { closed: true, appApprovalRef: { approvalId: 4, workerId: 70, appId: "a", appName: "A", riskLevel: "low" } } as Message["meta"]), ask(10, { answered: true, blockerRef: { blockerId: 3 } } as Message["meta"]),
    ].reduce(tell, start);
    expect([kinds(ended), pmOf(ended).steps.length]).toEqual([["question 7"], 0]);
  });

  it("changes nothing when what was read ends no card", () => {
    const state = page(listed(), allows(8));
    expect(elsewhere(state, allows(8))).toBe(state);
    expect(waiting(elsewhere(state, makeMessage({ id: 2 })))).toBe(waiting(state));
  });
});

describe("cards that were dropped without an answer", () => {
  const drops: Record<string, (state: HubState) => HubState> = {
    "a refusal": (state) => reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("gone"), ended: true }),
    "archiving and restoring": (state) => archive(archive(state, 11), 12, null),
  };
  const unnamed: Record<string, Partial<StateSnapshot>> = {
    "a sandbox approval": { pendingSandboxApprovals: [sandbox(4)] }, "an app approval": { pendingAppApprovals: [app(4)] }, "a question": { router: router(item(4, { askMessageId: null })) },
  };
  const cases = Object.keys(drops).flatMap((drop) => Object.keys(unnamed).map((kind) => [drop, kind] as const));
  const plain = (state: HubState, ...rows: PendingCard[]) => reducer(state, { type: "waitingRead", pmId: 1, rows, seq: state.seq, partial: false });
  const seen = (state: HubState) => [pmOf(state).cards.length, pmOf(state).complete];

  it.each(cases)("after %s, no number of plain lists of an older computer makes up for %s without a message, only a snapshot does", (drop, kind) => {
    const older = { waitingCoverage: undefined, ...unnamed[kind] };
    let state = drops[drop]!(load(older));
    expect(seen(state)).toEqual([0, false]);
    for (let i = 0; i < 3; i++) expect(seen((state = plain(state)))).toEqual([0, false]);
    expect(pmOf(state, 2).complete).toBe(true);
    expect(seen(plain(reducer(state, { type: "waitingRetry", pmId: 1 })))).toEqual([0, false]);
    const reloaded = load({ seq: 20, ...older }, state);
    expect(seen(reloaded)).toEqual([1, true]);
    expect(seen(plain(reloaded))).toEqual([1, true]);
    expect(pmOf(reloaded).cards[0]!.arrived).toBe(false);
    expect(seen(plain(load({ seq: 20, ...older }, drops[drop]!(load(older)))))).toEqual([1, true]);
  });

  it("does not call an older computer's list whole after one had no room for a card without a message", () => {
    const rows = Array.from({ length: WAITING_ENTRIES_PER_DEVICE_MAX }, (_, i) => ({ askMessageId: i + 1, question: `Old ${i}`, createdAt: i }));
    const full = plain(load({ waitingCoverage: undefined, pendingSandboxApprovals: [sandbox(4, { createdAt: NOW })] }), ...rows);
    expect(seen(full)).toEqual([0, false]);
    expect(seen(plain(full))).toEqual([0, false]);
  });

  it.each(cases)("after %s, one whole list of a current computer brings back %s", (drop, kind) => {
    const rows: Record<string, WaitingCardRow> = {
      "a sandbox approval": { origin: "sandbox", approvalId: 4, askMessageId: null, question: "Allow it", createdAt: 4, approval: sandbox(4) },
      "an app approval": { origin: "app", approvalId: 4, askMessageId: null, question: "Allow it", createdAt: 4, expiresAt: NOW + 600_000, approval: app(4) },
      "a question": { origin: "decision", itemId: 4, askMessageId: null, question: "Question 4", createdAt: 4, item: item(4, { askMessageId: null }) },
    };
    const state = read(drops[drop]!(load(unnamed[kind])), [rows[kind]!]);
    expect(seen(state)).toEqual([1, true]);
    expect(pmOf(state).cards[0]!.arrived).toBe(false);
  });

  it.each(Object.keys(drops))("after %s, a snapshot that is itself cut does not make an older computer's list whole", (drop) => {
    const many = Array.from({ length: PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX }, (_, i) => sandbox(i + 1));
    const cut = load({ seq: 20, waitingCoverage: undefined, pendingSandboxApprovals: many }, plain(drops[drop]!(load({ waitingCoverage: undefined }))));
    expect(seen(plain(plain(cut)))).toEqual([many.length, false]);
  });

  it.each(Object.keys(drops))("after %s, an older computer's list still ends cards and announces new ones", (drop) => {
    const back = plain(drops[drop]!(load({ waitingCoverage: undefined })), { askMessageId: 5, question: "Allow it", createdAt: 5, sandboxApprovalId: 5 });
    expect(pmOf(back).cards).toMatchObject([{ kind: "sandbox", arrived: false }]);
    const next = plain(back, { askMessageId: 6, question: "Allow that", createdAt: 6, sandboxApprovalId: 6 });
    expect(pmOf(next)).toMatchObject({ cards: [{ askMessageId: 6, arrived: true }], complete: false });
  });

  it.each(Object.keys(drops))("after %s, a question the Router still knows comes back with an older computer's list", (drop) => {
    const back = plain(drops[drop]!(load({ waitingCoverage: undefined, router: router(item(5)) })), { askMessageId: 5, question: "Question 5", createdAt: 5 });
    expect(pmOf(back)).toMatchObject({ cards: [{ question: "Question 5", ready: true, arrived: false }], complete: false });
  });

  it("does not take the cards of a project restored while disconnected for new ones", () => {
    const listed = { router: router(item(5)), pendingSandboxApprovals: [sandbox(4)] };
    const archived = load({ seq: 20, ...listed, pms: [ARCHIVED, makePm({ id: 2 })] }, archive(load(listed), 11));
    const state = load({ seq: 30, ...listed, router: router(item(5), item(8, { pmId: 2, conversationId: 2 })) }, archived);
    expect(waiting(state).cards.map(({ pmId, arrived }) => [pmId, arrived])).toEqual([[2, true], [1, false], [1, false]]);
  });

  it("leaves the steps of an archived project that was not refused where they were", () => {
    const state = archive(archive(load({ activeTaskGraphs: [gateGraph(5)] }), 11), 12, null);
    expect(pmOf(state)).toMatchObject({ cards: [{ kind: "gate" }], complete: false });
    expect(pmOf(read(state, []))).toMatchObject({ cards: [{ kind: "gate" }], complete: true });
  });
});

describe("each reason why cards may be missing", () => {
  const reasons: Record<(typeof MISSING_REASONS)[number], Partial<WaitingBucket>> = {
    partial: { partial: true }, lacks: { lacks: { cards: 1, bytes: 10 } }, dropped: { dropped: true }, refused: { refused: true },
  };
  const listed = read(load(), [], { seq: 15 });
  const because = (patch: Partial<WaitingBucket>, from = listed): HubState => ({ ...from, waiting: { ...from.waiting, pms: { ...from.waiting.pms, 1: { ...from.waiting.pms[1]!, ...patch } } } });
  const asked = changeOf(12, "router.item.created", { item: item(5) });
  const entries = (state: HubState) => state.waiting.pms[1]!.entries;

  /** Null once the card is taken for over, which also takes the failure away. */
  async function refusedAnswer(state: HubState): Promise<string | null> {
    onTestFinished(() => cardAnswers.reset());
    const hub: AnswerHub = { client: localClient, waiting: { retry: () => {}, answered: () => {} } as unknown as AnswerHub["waiting"], state: { ...state, connection: "open", recovering: false }, subscribe: () => () => {} };
    const card = { device: LOCAL_DEVICE, id: "sandbox:4", askMessageId: null, pmId: 1 };
    const reply = { choice: "reject", note: "" };
    cardAnswers.submit(card, { reply, expects: { chosenOption: "reject", note: "" }, send: () => Promise.reject(new ApiError(409, { text: "Not now", code: "conflict", raw: "Not now" })) }, { client: localClient, hub });
    await vi.waitFor(() => expect(["sending", "checking"]).not.toContain(cardAnswers.get(answerKey(card))?.phase));
    return cardAnswers.get(answerKey(card))?.phase ?? null;
  }

  it("leaves a whole list to prove what it does", async () => {
    expect(pmOf(listed).complete).toBe(true);
    expect(entries(applyChange(listed, asked))).toEqual([]);
    expect(entries(load({ seq: 20, router: router(item(5)) }, listed))).toMatchObject([{ id: "m:5", arrived: true }]);
    expect(entries(read(listed, [row(5)]))).toMatchObject([{ id: "m:5", arrived: true }]);
    expect(await refusedAnswer(listed)).toBeNull();
  });

  it.each(MISSING_REASONS)("%s: the list is not complete, takes in a late event, and does not prove a card over", async (reason) => {
    const state = because(reasons[reason]);
    expect(pmOf(state).complete).toBe(false);
    expect(entries(applyChange(state, asked))).toMatchObject([{ id: "m:5" }]);
    expect(await refusedAnswer(state)).toBe("failed");
  });

  it.each(MISSING_REASONS)("%s: a card that turns up later is new only where the reason cannot have hidden it", (reason) => {
    const state = because(reasons[reason]);
    const isNew = (next: HubState) => entries(next)[0]!.arrived === true;
    // A snapshot names its cards whatever a list left out, and a list never held the dropped cards.
    expect([isNew(load({ seq: 20, router: router(item(5)) }, state)), isNew(read(state, [row(5)]))]).toEqual([reason === "partial", reason === "dropped"]);
  });

  it("still announces what was asked while a computer without a list was disconnected", () => {
    const older = { waitingCoverage: undefined, router: router(item(5)) };
    const known = reducer(load(older), { type: "waitingRead", pmId: 1, rows: [], seq: 10, partial: true });
    expect(pmOf(known).complete).toBe(false);
    const back = load({ ...older, seq: 20, router: router(item(5), item(6)) }, known);
    expect(waiting(back).cards.map(({ askMessageId, arrived }) => [askMessageId, arrived])).toEqual([[6, true], [5, false]]);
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

describe("the most that is kept of one computer", () => {
  const heavy = (id: number, pmId = 1) => item(id, { askMessageId: null, pmId, projectId: pmId, conversationId: pmId, context: "x".repeat(20_000) });
  const heavyRow = (id: number, pmId = 1): WaitingCardRow => ({ origin: "decision", itemId: id, askMessageId: null, question: `Question ${id}`, createdAt: id, item: heavy(id, pmId) });
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
  const bytesOf = (state: HubState) => Object.values(state.waiting.pms).flatMap((bucket) => bucket?.entries ?? []).reduce((sum, entry) => sum + JSON.stringify(entry).length * 2, 0);
  const lists = (count: number) => [1, 2].reduce((state, pmId) => read(state, ids(pmId * 1_000, count).map((id) => heavyRow(id, pmId)), { pmId }), load());
  const sources: Record<string, (count: number) => HubState> = {
    "one page of each project": lists,
    "a snapshot": (count) => load({ router: router(...[1, 2].flatMap((pmId) => ids(pmId * 1_000, count).map((id) => heavy(id, pmId)))) }),
    events: (count) => ids(11, count * 2).reduce((state, seq) => applyChange(state, changeOf(seq, "router.item.created", { item: heavy(seq, (seq % 2) + 1) })), load()),
  };

  it.each(Object.keys(sources))("holds for %s, and says that cards are missing", (source) => {
    const [few, many] = [sources[source]!(20), sources[source]!(100)];
    expect([waiting(few).cards.length, waiting(few).complete]).toEqual([40, true]);
    expect(bytesOf(many)).toBeLessThanOrEqual(WAITING_ENTRIES_PER_DEVICE_MAX_BYTES);
    expect(bytesOf(many)).toBeGreaterThan(WAITING_ENTRIES_PER_DEVICE_MAX_BYTES * 0.9);
    expect(waiting(many).complete).toBe(false);
  });

  it("also holds when a card that is known grows, which stays as it was", () => {
    const [full, known] = [sources.events!(100), 5_000];
    const small = item(known, { askMessageId: null });
    const room = applyChange({ ...full, waiting: { ...full.waiting, pms: { 1: { ...full.waiting.pms[1]!, entries: full.waiting.pms[1]!.entries.slice(1) }, 2: full.waiting.pms[2] } } }, changeOf(1_000, "router.item.created", { item: small }));
    const grown = applyChange(room, changeOf(1_001, "router.item.updated", { item: { ...heavy(known), context: "x".repeat(60_000) } }));
    expect(bytesOf(grown)).toBeLessThanOrEqual(WAITING_ENTRIES_PER_DEVICE_MAX_BYTES);
    expect(questions(grown)).toContain(`Question ${known}`);
  });
});
