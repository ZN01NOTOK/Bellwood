import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyRouterSlice, serverInfoFor, type Message, type RouterDecisionItem, type StateSnapshot, type TaskGraph, type TaskNode, type WaitingCoverage } from "../shared/index.ts";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import { API_ERRORS } from "../shared/errors.ts";
import { cardAnswers, type AnswerRequest } from "./card-answers.ts";
import { StepUserActionCard } from "./components/GraphActions.tsx";
import { WaitingProvider, useCardAnswer, useWaiting } from "./data-view.ts";
import type { DecisionSubmissionInput } from "./decision-actions.ts";
import { getDecisionDraft, setDecisionDraft } from "./decision-drafts.ts";
import { ContentOwner, DeviceScope } from "./device-scope.tsx";
import { CARD_ANSWERS_UNSETTLED_MAX } from "./limits.ts";
import { revokeReadScope } from "./read-scope.ts";
import { SELF, OSAKA, TOKYO, device, rig, secretSnapshot } from "./test-reads.ts";
import { changeOf, makeConvSnapshot, makeMessage, messageChange, reachRemote } from "./test-utils.ts";
import { useMessageAnswer } from "./use-card-answer.ts";

const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() };
const item = (id: number, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
  id: id * 10, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: `Question ${id}?`, context: "", options: ["Yes", "No"], askMessageId: id, resolution: null, createdAt: id, updatedAt: id, ...over,
});
const ask = (id: number, meta: Partial<Message["meta"]> = {}) => makeMessage({ id, conversationId: 1, text: `Question ${id}?`, meta: { needsUser: true, options: ["Yes", "No"], ...meta } });
const snapshot = (over: Partial<StateSnapshot> = {}) => secretSnapshot("plan", {
  router: { ...emptyRouterSlice(), items: [item(5), item(6)] }, waitingCoverage: LISTED,
  conversations: [makeConvSnapshot([ask(5), ask(6)], { conversation: { id: 1, pmId: 1 } })], ...over,
});

const RESOLVE = `/d/${TOKYO}/api/router/items/50/resolve`;
const ORIGINAL = `/d/${TOKYO}/api/conversations/1/messages?before=6`;
const DRAFT = `ask:${TOKYO}:5`;
const YES = { optionIndex: 0, note: "" };
const NO = { optionIndex: 1, note: "" };

const posts = (path = RESOLVE) => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === path && init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)) as { clientId: string; optionIndex: number | null; note?: string });
const proof = (chosenOption = "Yes", note = "") => ({ item: item(5, { status: "resolved", resolution: { chosenIndex: 0, chosenOption, note, actor: "router", resolvedAt: 1, clientId: posts().at(-1)!.clientId } }) });

async function open(over: Partial<StateSnapshot> = {}) {
  const own = rig();
  own.answer(`/d/${TOKYO}/api/state`, snapshot(over));
  await own.start();
  await reachRemote(own.socketOf(TOKYO));
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={own.qc}><WaitingProvider value={own.store.waiting}>{children}</WaitingProvider></QueryClientProvider>;
  const keyOf = (at: number) => own.store.getSnapshot().waiting.get(TOKYO)!.pms.get(1)!.cards[at]!.key;
  const key = keyOf(0);
  const { result } = renderHook(() => ({ answer: useCardAnswer(key), cards: useWaiting(TOKYO, 1).data?.map(({ askMessageId }) => askMessageId) ?? [] }), { wrapper });
  const now = () => ({ phase: result.current.answer.phase, cards: result.current.cards });
  const send = (action: DecisionSubmissionInput = YES) => {
    let isSent = false;
    act(() => { isSent = result.current.answer.submit(action); });
    return isSent;
  };
  const reply = async (path: string, body: unknown, status = 200) => {
    const held = await own.take(path);
    await act(async () => held.reply(body, status));
  };
  const push = (change: Parameters<ReturnType<typeof own.socketOf>["push"]>[0]) => act(() => own.socketOf(TOKYO).push(change));
  return { ...own, wrapper, result, now, send, reply, push, key, keyOf };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cardAnswers.reset();
  vi.unstubAllGlobals();
});

describe("one answer for one card", () => {
  it("sends once however many screens and clicks ask for it, and keeps the card until the ledger has it", async () => {
    const { result, wrapper, reply, now, store, push } = await open();
    const old = renderHook(() => useMessageAnswer({ id: "m:5", askMessageId: 5, pmId: 1, conversationId: 1 }, store.hub(TOKYO).client), { wrapper });
    const other: AnswerRequest = { reply: { choice: "No", note: "" }, expects: { chosenOption: "No", note: "" }, send: vi.fn() };
    const sent: boolean[] = [];
    act(() => {
      sent.push(result.current.answer.submit(YES), result.current.answer.submit(YES), result.current.answer.submit(NO), old.result.current.submit(other));
    });
    expect(sent).toEqual([true, false, false, false]);
    expect(posts()).toHaveLength(1);
    expect(other.send).not.toHaveBeenCalled();
    expect([now(), old.result.current.isLocked]).toEqual([{ phase: "sending", cards: [5, 6] }, true]);
    await reply(RESOLVE, proof());
    // No event has said so yet.
    expect(now()).toEqual({ phase: "answered", cards: [6] });
    push(changeOf(11, "router.item.created", { item: item(5) }));
    expect(now().cards).toEqual([6]);
    expect(result.current.answer.submit(NO)).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("clears the draft only once the answer arrived", async () => {
    const { send, reply } = await open();
    setDecisionDraft(DRAFT, "Only on Friday", { pmId: 1, conversationId: 1 });
    send({ optionIndex: 0, note: "Only on Friday" });
    expect(getDecisionDraft(DRAFT)).toBe("Only on Friday");
    await reply(RESOLVE, proof("Yes", "Only on Friday"));
    expect(getDecisionDraft(DRAFT)).toBe("");
  });

  it("does not send a card that is over, not fully read, or on a computer that takes no answer", async () => {
    const { send, result, push, socketOf, now } = await open({ conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } })], router: { ...emptyRouterSlice(), items: [item(5)] } });
    const { submit } = result.current.answer;
    act(() => socketOf(TOKYO).drop());
    await waitFor(() => expect(result.current.answer.writable).toBe(false));
    expect(send()).toBe(false);
    push(changeOf(11, "router.item.updated", { item: item(5, { status: "superseded" }) }));
    expect(submit(YES)).toBe(false);
    expect([posts(), now().phase]).toEqual([[], "idle"]);
  });

  it("does not send an approval whose whole text is still being read", async () => {
    const own = await open({ router: { ...emptyRouterSlice(), items: [item(6)] }, waitingCoverage: undefined, conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } })] });
    await own.reply(`/d/${TOKYO}/api/pms/1/pending-cards`, [{ askMessageId: 5, question: "Run it", createdAt: 5, sandboxApprovalId: 4 }, { askMessageId: 6, question: "Question 6?", createdAt: 6 }]);
    await waitFor(() => expect(own.now().cards).toEqual([5, 6]));
    const { result } = renderHook(() => useCardAnswer(own.keyOf(0)), { wrapper: own.wrapper });
    expect(result.current.detail?.status).toBe("loading");
    expect(result.current.submit({ allow: true })).toBe(false);
    expect(posts(`/d/${TOKYO}/api/sandbox-approvals/4/decide`)).toEqual([]);
  });
});

describe("an answer that may not have arrived", () => {
  it("keeps a refused answer on its card, sends the same one under the same id and another one under a new id", async () => {
    const { send, reply, now, result } = await open();
    send();
    await reply(RESOLVE, { error: "Too long", code: "invalid" }, 400);
    expect(now()).toEqual({ phase: "failed", cards: [5, 6] });
    expect([result.current.answer.reply, result.current.answer.unsure]).toEqual([{ choice: "Yes", note: "" }, false]);
    act(() => result.current.answer.retry());
    await reply(RESOLVE, { error: "Too long", code: "invalid" }, 400);
    send(NO);
    const [first, second, third] = posts().map(({ clientId }) => clientId);
    expect([second === first, third === first]).toEqual([true, false]);
  });

  it("finds a recorded answer whose response was lost without sending it again", async () => {
    const { send, reply, now, take } = await open();
    send();
    const lost = await take(RESOLVE);
    await act(async () => lost.reply({ code: "internal", error: "no" }, 500));
    expect(now()).toEqual({ phase: "checking", cards: [5, 6] });
    expect(send()).toBe(false);
    await reply(ORIGINAL, { messages: [ask(5, { answered: true, chosenOption: "Yes" })], hasMore: false });
    expect(now()).toEqual({ phase: "answered", cards: [6] });
    expect(posts()).toHaveLength(1);
  });

  it("waits for the connection before it looks, and allows only the same answer while the first may still arrive", async () => {
    const { send, reply, now, take, result, socketOf, answer, store } = await open();
    send();
    const lost = await take(RESOLVE);
    act(() => socketOf(TOKYO).drop());
    await act(async () => lost.reply({ code: "timeout", error: "no" }, 504));
    expect(now().phase).toBe("checking");
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === ORIGINAL)).toBe(false);
    answer(`/d/${TOKYO}/api/state`, snapshot({ seq: 11 }));
    const before = socketOf(TOKYO);
    act(() => store.hub(TOKYO).wake());
    await waitFor(() => expect(socketOf(TOKYO)).not.toBe(before));
    await act(async () => reachRemote(socketOf(TOKYO)));
    await reply(ORIGINAL, { messages: [ask(5)], hasMore: false });
    await waitFor(() => expect(now()).toEqual({ phase: "failed", cards: [5, 6] }));
    expect(result.current.answer.unsure).toBe(true);
    act(() => result.current.answer.dismiss());
    expect([send(NO), now().phase, posts().length]).toEqual([false, "failed", 1]);
    expect(String((result.current.answer.error as Error).message)).toContain("earlier answer may still arrive");
    act(() => result.current.answer.retry());
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it("looks again after the check itself failed, and never repeats the answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { send, reply, now } = await open();
    send();
    await reply(RESOLVE, "<html>", 200);
    await reply(ORIGINAL, { code: "internal", error: "no" }, 500);
    expect(now().phase).toBe("checking");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await reply(ORIGINAL, { messages: [ask(5, { answered: true, chosenOption: "Yes" })], hasMore: false });
    expect([now().phase, posts().length]).toEqual(["answered", 1]);
    vi.useRealTimers();
  });

  it("offers a card again that could not be answered just now", async () => {
    const { send, reply, now, result } = await open();
    send();
    await reply(RESOLVE, { code: "conflict", error: "Not now" }, 409);
    await reply(ORIGINAL, { messages: [ask(5)], hasMore: false });
    expect([now(), result.current.answer.unsure]).toEqual([{ phase: "failed", cards: [5, 6] }, false]);
    expect(send(NO)).toBe(true);
  });
});

describe("a card answered on two sides", () => {
  it("takes the other side’s answer, keeps what was typed here and does not call it sent", async () => {
    const { send, reply, now } = await open();
    setDecisionDraft(DRAFT, "Only on Friday", { pmId: 1, conversationId: 1 });
    send({ optionIndex: 0, note: "Only on Friday" });
    await reply(RESOLVE, { code: "conflict", error: "Handled" }, 409);
    await reply(ORIGINAL, { messages: [ask(5, { answered: true, chosenOption: "No" })], hasMore: false });
    expect(now()).toEqual({ phase: "idle", cards: [6] });
    expect(getDecisionDraft(DRAFT)).toBe("Only on Friday");
  });

  it.each([
    ["its own answer", { answered: true, chosenOption: "Yes" }, "answered"],
    ["another answer", { answered: true, chosenOption: "No" }, "idle"],
    ["a closed question", { answered: true, closed: true }, "idle"],
  ])("believes an event about %s that comes before the response, and a late failure brings nothing back", async (_name, meta, phase) => {
    const { send, now, take, push } = await open();
    send();
    const late = await take(RESOLVE);
    push(messageChange(11, "message.updated", ask(5, meta as Partial<Message["meta"]>)));
    expect(now()).toEqual({ phase, cards: [6] });
    await act(async () => late.reply({ code: "invalid", error: "no" }, 400));
    expect(now()).toEqual({ phase, cards: [6] });
  });

  it("does not touch the next card when the answer to the one before fails late", async () => {
    const own = await open();
    own.send();
    const late = await own.take(RESOLVE);
    own.push(messageChange(11, "message.updated", ask(5, { answered: true, chosenOption: "No" })));
    const next = renderHook(() => useCardAnswer(own.keyOf(0)), { wrapper: own.wrapper });
    await act(async () => late.reply({ code: "internal", error: "no" }, 500));
    expect([next.result.current.phase, next.result.current.detail?.card.askMessageId]).toEqual(["idle", 6]);
    expect(posts(`/d/${TOKYO}/api/router/items/60/resolve`)).toEqual([]);
  });
});

describe("a checkpoint sent back with a note alone", () => {
  const DECIDE = `/d/${TOKYO}/api/task-graphs/7/nodes/ship/decide`;
  const STEP_DRAFT = `ask:${TOKYO}:5`;
  const step = {
    key: "ship", title: "Ship", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0, activeWorkerId: null, workerIds: [], artifact: null, decision: null,
    gateQuestion: "Ship it?", gateOptions: ["通过", "打回"], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: 5, gateCheckpoint: true, createdAt: 1, updatedAt: 1,
  } as const;
  const graph = {
    id: 7, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active", originMsgId: null, nodes: [step], edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
  } as unknown as TaskGraph;
  const gate = { gateRef: { graphId: 7, nodeKey: "ship", checkpoint: true } } as Partial<Message["meta"]>;
  const recorded = ask(5, { ...gate, answered: true, chosenOption: "打回", answerNote: "Not yet" });
  const event = messageChange(11, "message.updated", recorded);
  const decided = { graph: { ...graph, nodes: [{ ...step, status: "running", waitingFor: null, gateAskMessageId: null }] }, messageId: 9 };

  it.each(["the event comes first", "the response comes first", "the response is lost"])("is the user’s own answer when %s", async (order) => {
    const { send, reply, now, push, take, store } = await open({ router: emptyRouterSlice(), activeTaskGraphs: [graph], conversations: [makeConvSnapshot([ask(5, gate)], { conversation: { id: 1, pmId: 1 } })] });
    setDecisionDraft(STEP_DRAFT, "Not yet", { pmId: 1, conversationId: 1 });
    expect(send({ optionIndex: null, note: "Not yet" })).toBe(true);
    if (order === "the event comes first") push(event);
    else if (order === "the response comes first") await reply(DECIDE, decided);
    else {
      await reply(DECIDE, { code: "internal", error: "no" }, 500);
      await reply(ORIGINAL, { messages: [recorded], hasMore: false });
    }
    expect(now().phase).toBe("answered");
    expect(getDecisionDraft(STEP_DRAFT)).toBe("");
    if (order === "the event comes first") await act(async () => (await take(DECIDE)).reply(decided));
    const shown = store.getSnapshot().devices.find(({ key }) => key === TOKYO)!.state.conversations[1]!.messages.find(({ id }) => id === 5)!;
    if (order !== "the response is lost") expect(shown.meta).toMatchObject({ answered: true, chosenOption: "打回", answerNote: "Not yet" });
    expect(posts(DECIDE)).toHaveLength(1);
  });
});

describe("what is kept", () => {
  it("forgets an answer with the computer or the project it belongs to", async () => {
    const own = await open();
    own.send();
    const late = await own.take(RESOLVE);
    act(() => revokeReadScope({ kind: "project", device: OSAKA, pmId: 1, projectIds: [1], conversationIds: [1] }));
    expect(own.now().phase).toBe("sending");
    act(() => own.store.setDevices([device(SELF), device(OSAKA)]));
    expect(own.now()).toEqual({ phase: "idle", cards: [] });
    await act(async () => late.reply(proof()));
    expect(own.now().phase).toBe("idle");
  });

  it("stops taking answers while too many are still on their way", async () => {
    const own = await open();
    const hub = own.store.hub(TOKYO);
    const request = { reply: { choice: "Yes", note: "" }, expects: { chosenOption: "Yes", note: "" }, send: vi.fn(() => new Promise<null>(() => {})) };
    const at = (id: number) => cardAnswers.submit({ device: TOKYO, id: `m:${id}`, askMessageId: id, pmId: 1, conversationId: 1 }, request, { client: hub.client, hub });
    const sent = Array.from({ length: CARD_ANSWERS_UNSETTLED_MAX + 1 }, (_, i) => at(100 + i));
    expect([sent.filter(Boolean).length, sent.at(-1), request.send.mock.calls.length]).toEqual([CARD_ANSWERS_UNSETTLED_MAX, false, CARD_ANSWERS_UNSETTLED_MAX]);
  });
});

describe("a card drawn from its step, whose message is not loaded", () => {
  const node = { key: "ship", title: "Ship", status: "waiting", workerIds: [], activeWorkerId: null, artifact: null, gateQuestion: "Ship it?", gateOptions: ["Yes", "No"], gateRecommended: null, gateSummaryMd: "", gateAskMessageId: 5 } as unknown as TaskNode;
  const graph = { id: 7, pmId: 1, conversationId: 1, title: "Release", status: "active", nodes: [node], edges: [] } as unknown as TaskGraph;
  const approval = { ...node, gateAskMessageId: null, sandboxApproval: { id: 4, text: "Run it" } } as unknown as TaskNode;
  const noMessages = [makeConvSnapshot([], { conversation: { id: 1, pmId: 1 } })];
  /** The Work panel does not say whose card it is. `owner` stands for a screen that does. */
  const draw = async (step: TaskNode, over: Partial<StateSnapshot> = {}, owner: { pmId?: number } = { pmId: 1 }) => {
    const own = await open({ router: { ...emptyRouterSlice(), items: [item(6)] }, conversations: noMessages, ...over });
    render(<StepUserActionCard graph={graph} node={step} />, { wrapper: ({ children }) => own.wrapper({ children: <DeviceScope client={own.store.hub(TOKYO).client} server={serverInfoFor("linux")}><ContentOwner {...owner}>{children}</ContentOwner></DeviceScope> }) });
    return own;
  };
  const press = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));

  it.each([[500, "internal"], [409, "conflict"]] as const)("says that the answer failed with %i, and takes another try", async (status, code) => {
    const { reply } = await draw(node);
    press(/Yes/);
    await reply(`/d/${TOKYO}/api/task-graphs/7/nodes/ship/decide`, { code, error: "The ledger is busy" }, status);
    await reply(ORIGINAL, { messages: [ask(5)], hasMore: false });
    expect(await screen.findByRole("alert")).toHaveTextContent(API_ERRORS[code].text);
    expect(screen.getByRole("button", { name: /Yes/ })).toBeEnabled();
  });

  it("does not take a card for over because a list that is not whole leaves it out", async () => {
    const { reply } = await draw(approval, { waitingCoverage: undefined });
    press(/^Reject/);
    await reply(`/d/${TOKYO}/api/sandbox-approvals/4/decide`, { code: "conflict", error: "Not now" }, 409);
    await reply(`/d/${TOKYO}/api/pms/1/pending-cards`, { code: "not_found", error: API_ERRORS.not_found.text }, 404);
    expect(await screen.findByRole("alert")).toHaveTextContent(API_ERRORS.conflict.text);
    expect(screen.getByRole("button", { name: /^Reject/ })).toBeEnabled();
  });

  const DECIDE = `/d/${TOKYO}/api/sandbox-approvals/4/decide`;
  const LIST = `/d/${TOKYO}/api/pms/1/pending-cards`;
  const named = { pendingSandboxApprovals: [{ ...SANDBOX_APPROVAL, id: 4, pmId: 1, conversationId: 1, messageId: null, status: "pending" as const, createdAt: 4 }] };
  const bucketIn = (own: Awaited<ReturnType<typeof draw>>) => own.viewOf(TOKYO)!.state.waiting.pms[1]!;

  it.each(["was lost when the list was refused for a while", "was never named"])("says that the answer failed when an older computer’s list leaves out an approval that %s", async (why) => {
    const own = await draw(approval, { waitingCoverage: undefined, ...(why !== "was never named" && named) });
    if (why !== "was never named") {
      await own.reply(LIST, { code: "forbidden", error: "Not now" }, 403);
      expect(bucketIn(own)).toMatchObject({ entries: [], dropped: true, refused: true });
    } else await own.reply(LIST, []);
    press(/^Reject/);
    await own.reply(DECIDE, { code: "conflict", error: "Not now" }, 409);
    await own.reply(LIST, []);
    await waitFor(() => expect(bucketIn(own)).toMatchObject({ partial: false, uncertain: false, read: expect.any(Number) }));
    expect(bucketIn(own).entries.some(({ id }) => id === "sandbox:4")).toBe(false);
    expect(await screen.findByRole("alert")).toHaveTextContent(API_ERRORS.conflict.text);
    expect(screen.getByRole("button", { name: /^Reject/ })).toBeEnabled();
    press(/^Reject/);
    expect(posts(DECIDE)).toHaveLength(2);
  });

  it("says that the answer failed when the card was listed at the press and lost while an older computer was asked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const own = await draw(approval, { waitingCoverage: undefined, ...named }, {});
    await own.reply(LIST, []);
    press(/^Reject/);
    await own.reply(DECIDE, { code: "conflict", error: "Not now" }, 409);
    await own.reply(LIST, { code: "forbidden", error: "Not now" }, 403);
    expect(bucketIn(own)).toMatchObject({ entries: [], dropped: true, refused: true });
    own.answer(LIST, []);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await waitFor(() => expect(cardAnswers.get(`${TOKYO}\nsandbox:4`)?.phase).not.toBe("checking"));
    expect(bucketIn(own)).toMatchObject({ entries: [], dropped: true, partial: false });
    expect(screen.getByRole("alert")).toHaveTextContent(API_ERRORS.conflict.text);
    press(/^Reject/);
    expect(posts(DECIDE)).toHaveLength(2);
    vi.useRealTimers();
  });

  it("takes a card for over that the whole list of a current computer leaves out", async () => {
    const own = await draw(approval);
    press(/^Reject/);
    await own.reply(DECIDE, { code: "conflict", error: "Handled" }, 409);
    await own.reply(`/d/${TOKYO}/api/pms/1/pending-cards?view=waiting`, { cards: [], next: null, seq: 10, serverNow: Date.now() });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Reject/ })).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
