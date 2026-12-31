import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import type { TurnSummary } from "../shared/turn.ts";
import { workerEventOf, type Message, type SandboxApprovalSummary } from "../shared/index.ts";
import type { DeviceRead, DeviceView } from "./devices.ts";
import { DeviceReadsProvider, usePmStop, useWorkerNow, type PmStop, type WorkerNow } from "./data-view.ts";
import { pmStopOf } from "./pm-stop.ts";
import type { ReadsStore } from "./read-view.ts";
import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import { changeOf, makeConvSnapshot, makeMessage, makePm, makeSession, makeSnapshot, makeSystemMessage, makeUserMessage, makeWorkerLine } from "./test-utils.ts";
import { createClient } from "./client.ts";
import { DeviceScope } from "./device-scope.tsx";
import { WORK_REREAD_DELAY_MS } from "./limits.ts";
import { queryClient } from "./query-client.ts";
import { memberOf, reportOf, WorkWindowServer } from "./test-work-window.ts";
import { deviceWaitingOf } from "./waiting-cards.ts";
import { rereadWork } from "./work-refresh.ts";
import { WorkContext, WorkVisit, type WorkAccess } from "./work-visit.ts";
import { workerNowOf } from "./worker-now.ts";

const QUOTA = "API Error: 429 rate_limit_error: You have hit your limit";
const WORKER = 30;

const turnOf = (over: Partial<TurnSummary> & Pick<TurnSummary, "id">): TurnSummary => ({
  sessionId: 1, conversationId: 1, cause: "input", status: "ended", outcome: "failed", stopSource: null, failureReason: QUOTA, parentTurnId: null,
  startedAt: 10_000, endedAt: 20_000, durationMs: 10_000, firstOutputId: 2, lastOutputId: 3,
  inputs: [{ messageId: 1, role: "opening", afterMessageId: null }], background: null, ...over,
});

type Line = NonNullable<Parameters<typeof makeWorkerLine>[0]["line"]>;
const lineOf = (id: number, line: Line) => makeWorkerLine({ id, conversationId: 1, createdAt: id * 1_000, line: { workerId: 3, workerConversationId: WORKER, ...line } });

function workerState({ lines = [], session = { activity: "idle" }, own = [], turns, kind }: {
  lines?: Message[]; session?: Partial<Parameters<typeof makeSession>[0]> | null; own?: Message[]; turns?: TurnSummary[]; kind?: "side_chat";
}): HubState {
  return reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [makePm({ id: 1 })],
    conversations: [makeConvSnapshot(lines, { conversation: { id: 1, pmId: 1 } }), {
      ...makeConvSnapshot(own, { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } }), ...(turns && { turns }), ...(kind && { workerKind: kind }),
    }],
    sessions: session ? [makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, ...session })] : [],
  }) });
}

const task = (id: number, status: Message["status"] = "replied") => makeMessage({ id, conversationId: WORKER, sender: "pm", status, createdAt: id * 1_000 });
const report = (id: number, line: Line = {}) => lineOf(id, { event: "report", status: "done", ...line });
const checked = { sha: "a".repeat(40), verification: "verified", reason: null, checkedAt: 5_000 } as const;
const ended = (id: number, line: Line = {}) => lineOf(id, { event: "ended", status: null, ...line });
const words = { status: "unformatted", summary: "Fixed" } as const;

describe("what a Worker is doing now", () => {
  it.each([
    ["working", { session: { activity: "working" as const }, turns: [turnOf({ id: 1, status: "running", outcome: null, startedAt: 70 })] }, { state: "working", at: 70 }],
    ["stopping", { session: { activity: "stopping" as const } }, { state: "working", at: null }],
    ["preparing", { session: null, own: [task(4, "queued")] }, { state: "working", at: 4_000 }],
    ["reported and open", { lines: [report(5)] }, { state: "waiting", waitingFor: "pm", at: 5_000 }],
    ["flagged", { lines: [report(5, { status: "problem" })] }, { state: "waiting", waitingFor: "pm", at: 5_000 }],
    ["gave up", { lines: [report(5, { status: "gave_up" })] }, { state: "failed", at: 5_000 }],
    ["failed turn", { turns: [turnOf({ id: 1 })] }, { state: "failed", at: 20_000 }],
    ["no session", { session: null }, { state: "open", at: null }],
    ["idle side chat", { kind: "side_chat" as const }, { state: "unknown", at: null }],
    ["ended, and no report is loaded", { lines: [ended(6)] }, { state: "done", at: 6_000, guess: true }],
    ["ended without an answer", { lines: [ended(6, { finalResult: null })] }, { state: "cancelled", at: 6_000, guess: true }],
    ["ended side chat", { kind: "side_chat" as const, lines: [ended(6)] }, { state: "done", at: 6_000 }],
    ["reported done and ended", { lines: [report(5), ended(6)] }, { state: "done", at: 5_000 }],
    ["unverified PASS", { lines: [report(5, { reportedVerdict: "PASS" }), ended(6)] }, { state: "failed", at: 5_000 }],
    ["PASS of a completed step", { lines: [report(5, { reportedVerdict: "PASS", completedStep: true }), ended(6)] }, { state: "done", at: 5_000 }],
    ["reported a commit", { lines: [report(5, { reportedCommit: "a".repeat(40) }), ended(6)] }, { state: "done", at: 5_000 }],
    ["answered and ended", { lines: [report(5, words), ended(6, { finalResult: 5 })] }, { state: "done", at: 5_000 }],
    ["answered, then asked by the user", { lines: [report(5, words), ended(9, { finalResult: 5 })], own: [task(8)] }, { state: "done", at: 5_000 }],
    ["answered, ended before the next answer", { lines: [report(5, words), ended(6, { finalResult: null })] }, { state: "cancelled", at: 6_000 }],
    ["answered, not known whether to the last task", { lines: [report(5, words), ended(6, { finalResult: "unknown" })] }, { state: "done", at: 5_000 }],
    ["answered after what was kept", { lines: [report(4, words), report(5, words), ended(6, { finalResult: 4 })] }, { state: "done", at: 4_000 }],
    ["answered without a record of the end", { lines: [report(5, words), ended(6)] }, { state: "done", at: 5_000 }],
    ["flagged a problem and ended", { lines: [report(5, { status: "problem" }), ended(6, { finalResult: 5 })] }, { state: "done", at: 5_000 }],
    ["left no words", { lines: [report(5, { ...words, summary: "" }), ended(6, { finalResult: null })] }, { state: "done", at: 5_000 }],
    ["left no words, then asked again", { lines: [report(5, { ...words, summary: "" }), ended(9, { finalResult: null })], own: [task(8)] }, { state: "cancelled", at: 9_000 }],
    ["pending review", { lines: [report(5, { reportedVerdict: "PASS", reviewFact: { ...checked, verification: "pending" } }), ended(6)] }, { state: "failed", at: 5_000 }],
    ["review FAIL", { lines: [report(5, { reportedVerdict: "FAIL" }), ended(6)] }, { state: "failed", at: 5_000 }],
    ["verified FAIL", { lines: [report(5, { reportedVerdict: "FAIL", reviewFact: checked }), ended(6)] }, { state: "failed", at: 5_000 }],
    ["verified review", { lines: [report(5, { reportedVerdict: "PASS", reviewFact: checked }), ended(6)] }, { state: "done", at: 5_000, guess: true }],
    ["verified review, then asked by the user", { lines: [report(5, { reportedVerdict: "PASS", reviewFact: checked }), ended(9)], own: [makeUserMessage({ id: 8, conversationId: WORKER, createdAt: 8_000 })] }, { state: "failed", at: 9_000 }],
    ["replaced FAIL, ended", { lines: [report(5, { reportedVerdict: "FAIL", reviewFact: { ...checked, replaced: true } }), ended(6)] }, { state: "failed", at: 5_000 }],
    ["verified review, then asked again", { lines: [report(5, { reportedVerdict: "PASS", reviewFact: checked }), ended(9)], own: [task(8)] }, { state: "failed", at: 9_000 }],
    ["replaced FAIL, open", { lines: [report(5, { reportedVerdict: "FAIL", reviewFact: { ...checked, replaced: true } })], turns: [turnOf({ id: 1, outcome: "ok" })] }, { state: "waiting", waitingFor: "pm", at: 20_000 }],
    ["superseded FAIL, open", { lines: [report(5, { reportedVerdict: "FAIL", reviewFact: { ...checked, verification: "superseded" } })] }, { state: "waiting", waitingFor: "pm", at: null }],
  ] satisfies [string, Parameters<typeof workerState>[0], WorkerNow][])("%s", (_name, input, expected) => {
    expect(workerNowOf(workerState(input), WORKER)).toEqual(expected);
  });

  it("does not let an earlier result speak for a newer round of work", () => {
    const fail = report(5, { reportedVerdict: "FAIL" });
    expect(workerNowOf(workerState({ lines: [fail], own: [task(8)], session: { activity: "working" } }), WORKER).state).toBe("working");
    expect(workerNowOf(workerState({ lines: [fail], own: [task(8, "queued")] }), WORKER)).toEqual({ state: "working", at: 8_000 });
    expect(workerNowOf(workerState({ lines: [report(5), ended(9)], own: [task(8)] }), WORKER)).toEqual({ state: "cancelled", at: 9_000 });
  });

  it("knows how a Worker ended when only its last line came along", () => {
    const at = 9_000;
    const state = (finalResult: number | null) => reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
      pms: [makePm({ id: 1 })],
      conversations: [makeConvSnapshot([report(5, words)], { hasMore: true, conversation: { id: 1, pmId: 1 } }), {
        ...makeConvSnapshot([], { workerId: 3, workerEnded: true, conversation: { kind: "worker", id: WORKER, pmId: 1 } }),
        workerLine: { messageId: 9, at, endedAt: at, line: workerEventOf(ended(9, { finalResult }))! },
      }],
    }) });
    expect(workerNowOf(state(5), WORKER)).toEqual({ state: "done", at: 5_000 });
    expect(workerNowOf(state(null), WORKER)).toEqual({ state: "cancelled", at });
  });

  it("waits for the user while a sandbox request is open", () => {
    const ask = makeMessage({ id: 7, conversationId: 1, createdAt: 7_000, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 11, workerId: 3 } } });
    const state = workerState({ session: { activity: "working" } });
    expect(workerNowOf(applyChange(state, changeOf(state.seq + 1, "message.created", { message: ask })), WORKER)).toEqual({ state: "waiting", at: 7_000, waitingFor: "you" });
  });

  it("takes the request from the same cards as every screen, also when no message shows it", () => {
    const approval: SandboxApprovalSummary = {
      id: 11, workerId: 3, workerTitle: "Build", pmId: 1, conversationId: 1, messageId: null, vendor: "claude", model: null, workspace: "worktree", branch: null,
      capabilities: [], taskSummary: "Make it", status: "pending", createdAt: 7_000,
    };
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1 })], pendingSandboxApprovals: [approval],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } })],
      sessions: [makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, activity: "working" })],
    });
    const state = reducer(initialState, { type: "loaded", snapshot });
    const asking = { state: "waiting", at: 7_000, waitingFor: "you" };
    expect(workerNowOf(state, WORKER)).toEqual(asking);
    const refused = reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("403"), ended: true });
    expect(workerNowOf(refused, WORKER).state).toBe("working");
    expect(workerNowOf(reducer(refused, { type: "loaded", snapshot }), WORKER).state).toBe("working");
  });
});

describe("a sandbox request that an older computer lists by number alone", () => {
  const asking = { state: "waiting", at: 7_000, waitingFor: "you" };
  const request = (meta: Message["meta"] = {}, over: Partial<Message> = {}) =>
    makeMessage({ id: 7, conversationId: 1, text: "Allow it", createdAt: 7_000, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 11, workerId: 3 }, ...meta }, ...over });
  const approval: SandboxApprovalSummary = {
    id: 11, workerId: 3, workerTitle: "Build", pmId: 1, conversationId: 1, messageId: 7, vendor: "claude", model: null, workspace: "worktree", branch: null,
    capabilities: [], taskSummary: "Make it", status: "pending", createdAt: 7_000,
  };
  const later = makeMessage({ id: 9, conversationId: 1, createdAt: 9_000 });
  const snapshotOf = (messages: Message[], seq = 10, listed = true) => makeSnapshot({
    seq, waitingCoverage: undefined, pms: [makePm({ id: 1 }), makePm({ id: 2 })], ...(listed && { pendingSandboxApprovals: [approval] }),
    conversations: [
      makeConvSnapshot(messages.filter((own) => own.conversationId === 1), { hasMore: true, conversation: { id: 1, pmId: 1 } }), makeConvSnapshot([], { workerId: 3, conversation: { kind: "worker", id: WORKER, pmId: 1 } }),
      makeConvSnapshot(messages.filter((own) => own.conversationId === 2), { conversation: { id: 2, pmId: 2 } }), makeConvSnapshot([], { workerId: 4, conversation: { kind: "worker", id: 40, pmId: 2 } }),
    ],
    sessions: [makeSession({ sessionId: 9, conversationId: WORKER, pmId: 1, activity: "working" }), makeSession({ sessionId: 10, conversationId: 40, pmId: 2, activity: "working" })],
  });
  const load = (messages: Message[], listed = true) => reducer(initialState, { type: "loaded", snapshot: snapshotOf(messages, 10, listed) });
  const refuse = (state: HubState) => reducer(state, { type: "waitingFailed", pmId: 1, error: new Error("403"), ended: true });
  const list = (state: HubState) => reducer(state, {
    type: "waitingRead", pmId: 1, seq: state.seq, partial: false, rows: [{ askMessageId: 7, question: "Allow it", sandboxApprovalId: 11, createdAt: 7_000 }],
  });
  const older = (state: HubState, message: Message) => reducer(state, { type: "olderDone", conversationId: message.conversationId, messages: [message], hasMore: false });
  const seen = (state: HubState) => {
    const { cards, complete } = deviceWaitingOf(state, "").pms.get(1)!;
    return { approvals: cards.map(({ sandbox }) => sandbox?.approvalId), complete, now: workerNowOf(state, WORKER) };
  };
  const working = { state: "working", at: null };

  it("shows the Worker waiting again together with its card, and neither while the list is refused", () => {
    expect(seen(load([request(), later]))).toMatchObject({ approvals: [11], now: asking });
    const refused = refuse(load([request(), later]));
    expect(seen(refused)).toEqual({ approvals: [], complete: false, now: working });
    const back = list(refused);
    expect(seen(back)).toEqual({ approvals: [11], complete: false, now: asking });
    expect(seen(refuse(back))).toEqual({ approvals: [], complete: false, now: working });
    expect(seen(reducer(back, { type: "loaded", snapshot: snapshotOf([request(), later], 20) }))).toEqual({ approvals: [11], complete: true, now: asking });
  });

  it.each<[string, () => HubState]>([
    ["after the list", () => older(list(refuse(load([later]))), request())],
    ["between the refusal and the list", () => list(older(refuse(load([later])), request()))],
    ["after the list of a computer whose snapshot lists no approvals", () => older(list(load([later], false)), request())],
  ])("finds the Worker when the message is loaded %s", (_name, state) => {
    expect(seen(state())).toMatchObject({ approvals: [11], now: asking });
  });

  it.each<[string, Message[]]>([
    ["no message is loaded", [later]],
    ["its message asks for another approval", [request({ sandboxApprovalRef: { approvalId: 12, workerId: 3 } }), later]],
    ["another message has the same approval number", [request({}, { id: 6 }), later]],
    ["an app approval has the same number", [request({ sandboxApprovalRef: undefined, appApprovalRef: { approvalId: 11, workerId: 3, workerTitle: "Build", appId: "a", appName: "A", riskLevel: "low", warning: null } }), later]],
    ["the message is in another project", [request({}, { conversationId: 2 }), later]],
  ])("does not guess whose it is when %s", (_name, messages) => {
    const state = list(refuse(load(messages)));
    expect(seen(state)).toEqual({ approvals: [11], complete: false, now: working });
    expect(workerNowOf(state, 40)).toEqual(working);
  });

  it("ends the card with its answer or its Worker, and an old list does not bring it back", () => {
    const back = list(refuse(load([request(), later])));
    const answered = applyChange(back, changeOf(11, "message.updated", { message: request({ answered: true }) }));
    const over = applyChange(back, changeOf(11, "worker.ended", { pmId: 1, workerId: 3, conversationId: WORKER, endedAt: 12_000 }));
    expect(seen(list(answered))).toMatchObject({ approvals: [], now: working });
    expect(seen(list(over))).toMatchObject({ approvals: [], now: { state: "done", guess: true } });
  });
});

function pmState(messages: Message[], turns: TurnSummary[], over: { session?: Partial<Parameters<typeof makeSession>[0]>; archivedAt?: number } = {}): HubState {
  return reducer(initialState, { type: "loaded", snapshot: makeSnapshot({
    pms: [makePm({ id: 1, ...(over.archivedAt && { archivedAt: over.archivedAt }) })],
    conversations: [{ ...makeConvSnapshot(messages, { conversation: { id: 1, pmId: 1 } }), turns }],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1, vendor: "claude", activity: "idle", ...over.session })],
  }) });
}

const asked = makeUserMessage({ id: 1, status: "replied" });
const half = makeMessage({ id: 3, text: "Half done" });
const continued = (id: number, status: Message["status"], failureReason: string | null = null) =>
  makeSystemMessage({ id, status, failureReason, event: { event: "turn.continued", sessionId: 1, turnId: 7 } });
const limit = { status: "rejected", resetsAt: 1_900_000_000, windows: {} } as unknown as NonNullable<ReturnType<typeof makeSession>["rateLimit"]>;

describe("why a PM stopped", () => {
  it("offers to continue the turn that already answered in part", () => {
    const stop: PmStop | null = pmStopOf(pmState([asked, half], [turnOf({ id: 7 })], { session: { rateLimit: limit } }), 1, true);
    expect(stop).toMatchObject({ kind: "quota", resumeAt: 1_900_000_000_000, canResume: true, turnId: 7, retryMessageId: null, switchable: true });
    expect(stop!.text).not.toBe("");
  });

  it("offers a new try, and another provider, only for an input nothing answered", () => {
    const failed = makeUserMessage({ id: 1, status: "failed", failureReason: QUOTA });
    const silent = turnOf({ id: 7, firstOutputId: null, lastOutputId: null });
    expect(pmStopOf(pmState([failed], [silent]), 1, true)).toMatchObject({ canResume: false, turnId: 7, retryMessageId: 1, switchable: true, resumeAt: null });
    expect(pmStopOf(pmState([{ ...failed, failureReason: "ECONNRESET" }], [{ ...silent, failureReason: "ECONNRESET" }]), 1, true)).toMatchObject({ kind: "network", switchable: false });
  });

  it("takes the reason of the latest failed Continue", () => {
    expect(pmStopOf(pmState([asked, half, continued(4, "failed", "ECONNRESET")], [turnOf({ id: 7 })]), 1, true)).toMatchObject({ kind: "network", turnId: 7, canResume: true });
  });

  it.each([
    ["a waiting Continue", pmState([asked, half, continued(4, "queued")], [turnOf({ id: 7 })])],
    ["a newer question", pmState([asked, half, makeUserMessage({ id: 5, status: "queued" })], [turnOf({ id: 7 })])],
    ["a later good turn", pmState([asked, half], [turnOf({ id: 7 }), turnOf({ id: 8, outcome: "ok", failureReason: null })])],
    ["work under way", pmState([asked, half], [turnOf({ id: 7 })], { session: { activity: "working" } })],
    ["a stop by the user", pmState([asked, half], [turnOf({ id: 7, outcome: "interrupted", failureReason: null })])],
  ])("is over after %s", (_name, state) => {
    expect(pmStopOf(state, 1, true)).toBeNull();
  });

  it("says why but allows nothing while read-only or archived", () => {
    const messages = [asked, half];
    for (const stop of [pmStopOf(pmState(messages, [turnOf({ id: 7 })]), 1, false), pmStopOf(pmState(messages, [turnOf({ id: 7 })], { archivedAt: 5 }), 1, true)]) {
      expect(stop).toMatchObject({ kind: "quota", canResume: false, switchable: false });
    }
  });
});

describe("reading them from a screen", () => {
  function fleet(states: Record<string, HubState>, writable = true) {
    const viewsOf = (next: Record<string, HubState>) => ({ devices: Object.entries(next).map(([key, state]) => ({ key, state })) as unknown as DeviceView[] });
    const live = createStore(() => viewsOf(states));
    const ensureConversation = vi.fn();
    const reads = createStore(() => new Map<string, DeviceRead>(Object.keys(states).map((key) => [key, { status: "online", lastOnlineAt: 1, writable }])));
    const value: ReadsStore = { ...reads, live: { ...live, ensureConversation } };
    const wrapper = ({ children }: { children: ReactNode }) => <DeviceReadsProvider value={value}>{children}</DeviceReadsProvider>;
    return { wrapper, ensureConversation, set: (next: Record<string, HubState>) => act(() => live.setState(viewsOf(next))) };
  }

  it("keeps the same numbers on two computers apart, and the same reference while nothing changed", () => {
    const busy = workerState({ session: { activity: "working" } });
    const { wrapper, set } = fleet({ "": busy, remote: workerState({ lines: [report(5)] }) });
    let renders = 0;
    const local = renderHook(() => { renders++; return useWorkerNow(null, WORKER); }, { wrapper });
    const remote = renderHook(() => useWorkerNow("remote", WORKER), { wrapper });
    expect([local.result.current.state, remote.result.current.state]).toEqual(["working", "waiting"]);
    const before = local.result.current;
    set({ "": { ...busy, seq: busy.seq + 1 }, remote: workerState({}) });
    expect(local.result.current).toBe(before);
    expect(renders).toBe(1);
  });

  it("shows a recovered sandbox request on its own computer only", () => {
    const ask = makeMessage({ id: 7, conversationId: 1, createdAt: 7_000, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 11, workerId: 3 } } });
    const mine = workerState({ lines: [ask], session: { activity: "working" } });
    const refused = reducer(mine, { type: "waitingFailed", pmId: 1, error: new Error("403"), ended: true });
    const { wrapper, set } = fleet({ "": refused, remote: refused });
    const { result } = renderHook(() => [useWorkerNow(null, WORKER), useWorkerNow("remote", WORKER)], { wrapper });
    expect(result.current.map(({ state }) => state)).toEqual(["working", "working"]);
    const rows = [{ askMessageId: 7, question: "Allow it", sandboxApprovalId: 11, createdAt: 7_000 }];
    set({ "": reducer(refused, { type: "waitingRead", pmId: 1, seq: refused.seq, partial: false, rows }), remote: refused });
    expect(result.current).toEqual([{ state: "waiting", at: 7_000, waitingFor: "you" }, { state: "working", at: null }]);
  });

  it("asks the ledger once whether the review of an ended Worker still holds, for every place that shows it", async () => {
    const review = [report(5, { reportedVerdict: "PASS", reviewFact: checked }), ended(9)];
    const server = new WorkWindowServer();
    const replaced = reportOf(3, 5, { reportedVerdict: "PASS", reviewFact: { ...checked, replaced: true } });
    server.ended = [memberOf(3, { conversationId: WORKER, status: "ended", outcome: "ended", latestReport: replaced })];
    const client = createClient(null);
    vi.spyOn(client, "fetchWorkPage").mockImplementation((_pmId, query) => server.answer(query));
    const access: WorkAccess = {
      pageId: "page", pmId: 1, pmConversationId: 1, online: true, denied: false, revision: "1", visible: true, visit: new WorkVisit({ view: "overview" }, "before"),
      open: vi.fn(), back: vi.fn(), reset: vi.fn(), revoke: vi.fn(),
    };
    const read = (states: Record<string, HubState>, device: string | null = null) => {
      const { wrapper: Reads } = fleet(states);
      const wrapper = ({ children }: { children: ReactNode }) =>
        <Reads><DeviceScope client={client} server={makeSnapshot().server}><WorkContext value={access}>{children}</WorkContext></DeviceScope></Reads>;
      return renderHook(() => [useWorkerNow(device, WORKER), useWorkerNow(device, WORKER)].map(({ state }) => state), { wrapper }).result;
    };
    // An ordinary result needs no answer, and the ledger of this computer has none for another one.
    expect(read({ "": workerState({ lines: [report(5), ended(9)] }) }).current).toEqual(["done", "done"]);
    expect(read({ "": workerState({}), remote: workerState({ lines: review }) }, "remote").current).toEqual(["done", "done"]);
    expect(server.log).toEqual([]);

    const shown = read({ "": workerState({ lines: review }) });
    await waitFor(() => expect(shown.current).toEqual(["failed", "failed"]));
    act(() => rereadWork(queryClient, "", 1));
    await act(() => new Promise((resolve) => setTimeout(resolve, WORK_REREAD_DELAY_MS + 5)));
    expect(shown.current).toEqual(["failed", "failed"]);
    expect(server.log).toEqual(["workers top"]);
    queryClient.clear();
  });

  it("asks once for a Worker it does not know", () => {
    const { wrapper, ensureConversation, set } = fleet({ "": workerState({}) });
    const { result } = renderHook(() => useWorkerNow(null, 77), { wrapper });
    expect(result.current).toEqual({ state: "unknown", at: null });
    set({ "": workerState({}) });
    expect(ensureConversation.mock.calls).toEqual([["", 77]]);
  });

  it("takes permission to continue from the computer", () => {
    const state = pmState([asked, half], [turnOf({ id: 7 })]);
    expect(renderHook(() => usePmStop(null, 1), fleet({ "": state })).result.current?.canResume).toBe(true);
    expect(renderHook(() => usePmStop(null, 1), fleet({ "": state }, false)).result.current?.canResume).toBe(false);
  });
});
