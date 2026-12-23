import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyRouterSlice, type Message, type PendingCard, type RouterDecisionItem, type StateSnapshot, type WaitingCardRow, type WaitingCoverage } from "../shared/index.ts";
import {
  DeviceReadsProvider, WaitingProvider, useAllWaiting, useStepsForYou, useWaiting, useWaitingDetail,
  type AllWaiting, type DeviceCards, type StepForYou, type WaitingCard, type WaitingDetail, type WaitingKind,
} from "./data-view.ts";
import { OSAKA, SELF, TOKYO, device, rig, secretSnapshot } from "./test-reads.ts";
import { changeOf, makeConvSnapshot, makeMessage, messageChange, reachRemote } from "./test-utils.ts";

const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: Date.now() };
const item = (id: number, question: string, over: Partial<RouterDecisionItem> = {}): RouterDecisionItem => ({
  id, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question, context: "", options: ["Yes", "No"], askMessageId: id, resolution: null, createdAt: id, updatedAt: id, ...over,
});
const asked = (question: string, over: Partial<StateSnapshot> = {}) => secretSnapshot("plan", { router: { ...emptyRouterSlice(), items: [item(5, question)] }, waitingCoverage: LISTED, ...over });
const row = (id: number, question: string): WaitingCardRow => ({ origin: "decision", itemId: id, askMessageId: id, question, createdAt: id });
const step = (id: number, question: string): WaitingCardRow => ({ origin: "blocker", blockerId: 3, askMessageId: id, question, createdAt: id });
const listOf = (id: string) => `/d/${id}/api/pms/1/pending-cards?view=waiting`;
const page = (cards: WaitingCardRow[], seq = 10) => ({ cards, next: null, seq, serverNow: Date.now() });

async function fleet() {
  const own = rig();
  own.answer("/api/state", asked("Local?"));
  own.answer(`/d/${TOKYO}/api/state`, asked("Tokyo?"));
  own.answer(`/d/${OSAKA}/api/state`, asked("Osaka?"));
  await own.start();
  for (const id of [TOKYO, OSAKA]) await reachRemote(own.socketOf(id));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={own.qc}><DeviceReadsProvider value={own.store.reads}><WaitingProvider value={own.store.waiting}>{children}</WaitingProvider></DeviceReadsProvider></QueryClientProvider>
  );
  return { ...own, wrapper };
}
const texts = (cards: readonly WaitingCard[] | undefined) => cards?.map(({ question }) => question);

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe("useWaiting", () => {
  it("shows the cards of the computer asked for, never those of the one before with the same numbers", async () => {
    const { wrapper } = await fleet();
    const seen: (string[] | undefined)[] = [];
    const { result, rerender } = renderHook(({ id }) => {
      const own = useWaiting(id, 1);
      seen.push([id, ...(texts(own.data) ?? [])]);
      return own;
    }, { wrapper, initialProps: { id: TOKYO } });
    rerender({ id: OSAKA });
    expect(texts(result.current.data)).toEqual(["Osaka?"]);
    rerender({ id: TOKYO });
    expect(texts(result.current.data)).toEqual(["Tokyo?"]);
    expect(seen.every((entry) => entry![1] === (entry![0] === TOKYO ? "Tokyo?" : "Osaka?"))).toBe(true);
  });

  it("drops the cards of a computer that was removed at once, and a late list does not bring them back after pairing again", async () => {
    const { store, wrapper, take, answer } = await fleet();
    const { result } = renderHook(() => ({ own: useWaiting(TOKYO, 1), all: useAllWaiting() }), { wrapper });
    const before = result.current.own.data![0]!.key;
    const late = await take(listOf(TOKYO));
    answer(`/d/${TOKYO}/api/state`, asked("Tokyo again?"));
    act(() => store.setDevices([device(SELF), device(OSAKA)]));
    expect(texts(result.current.own.data) ?? []).toEqual([]);
    expect(texts(result.current.all.cards)!.toSorted()).toEqual(["Local?", "Osaka?"]);
    act(() => store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]));
    await act(async () => late.reply(page([row(5, "Tokyo?"), row(6, "Secret?")])));
    await waitFor(() => expect(texts(result.current.own.data)).toEqual(["Tokyo again?"]));
    expect(result.current.own.data![0]!.key).not.toBe(before);
  });

  it("drops the cards of a project whose list is refused, and keeps the other computers", async () => {
    const { wrapper, take } = await fleet();
    const { result } = renderHook(() => ({ own: useWaiting(TOKYO, 1), all: useAllWaiting() }), { wrapper });
    const list = await take(listOf(TOKYO));
    await act(async () => list.reply({ code: "forbidden", error: "no" }, 403));
    await waitFor(() => expect(result.current.own.data).toBeUndefined());
    expect(result.current.own.complete).toBe(false);
    expect(texts(result.current.all.cards)!.toSorted()).toEqual(["Local?", "Osaka?"]);
  });

  it("keeps the last cards through a failure and a lost connection, without calling them complete after the failure", async () => {
    const { wrapper, take, socketOf } = await fleet();
    const { result } = renderHook(() => ({ ...useWaiting(TOKYO, 1), all: useAllWaiting() }), { wrapper });
    const list = await take(listOf(TOKYO));
    await act(async () => list.reply({ code: "internal", error: "no" }, 500));
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(texts(result.current.data)).toEqual(["Tokyo?"]);
    expect([result.current.complete, result.current.all.complete, result.current.all.cards.length]).toEqual([false, false, 3]);
    expect(result.current.all.devices.map(({ device: key, complete }) => [key, complete])).toContainEqual([OSAKA, true]);
    act(() => result.current.retry!());
    const again = await take(listOf(TOKYO));
    expect([result.current.error, result.current.complete]).toEqual([null, false]);
    await act(async () => again.reply(page([row(5, "Tokyo?")])));
    await waitFor(() => expect([result.current.complete, result.current.all.complete]).toEqual([true, true]));
    act(() => socketOf(TOKYO).drop());
    expect(texts(result.current.data)).toEqual(["Tokyo?"]);
  });
});

describe("useAllWaiting", () => {
  it("is complete only when every computer is, and drops a card another client answered", async () => {
    const { wrapper, socketOf, answer, viewOf } = await fleet();
    const { result } = renderHook(() => useAllWaiting(), { wrapper });
    expect([result.current.cards.length, result.current.complete]).toEqual([3, true]);
    act(() => socketOf(TOKYO).push(changeOf(11, "router.item.updated", { item: item(5, "Tokyo?", { status: "resolved" }) })));
    await waitFor(() => expect(texts(result.current.cards)!.toSorted()).toEqual(["Local?", "Osaka?"]));
    answer(`/d/${TOKYO}/api/state`, asked("Tokyo?", { seq: 30, waitingCoverage: { ...LISTED, decisionsTruncated: true } }));
    act(() => socketOf(TOKYO).push({ type: "resync" }));
    await waitFor(() => expect(viewOf(TOKYO)?.state.seq).toBe(30));
    await waitFor(() => expect(result.current.complete).toBe(false));
    const all: AllWaiting = result.current;
    const osaka: DeviceCards | undefined = all.devices.find((own) => own.device === OSAKA);
    expect(osaka).toMatchObject({ complete: true, cards: [{ kind: "question" satisfies WaitingKind }] });
  });
});

describe("useStepsForYou", () => {
  it("does not say there are none before the list was read, and shows steps without counting them", async () => {
    const { wrapper, take } = await fleet();
    const { result } = renderHook(() => ({ steps: useStepsForYou(TOKYO, 1), cards: useWaiting(TOKYO, 1) }), { wrapper });
    expect(result.current.steps).toMatchObject({ data: undefined, firstRead: true });
    const list = await take(listOf(TOKYO));
    await act(async () => list.reply(page([row(5, "Tokyo?"), step(6, "Sign in to the store")])));
    const signIn: Omit<StepForYou, "key"> = { askMessageId: 6, blockerId: 3, text: "Sign in to the store" };
    await waitFor(() => expect(result.current.steps.data).toEqual([expect.objectContaining(signIn)]));
    expect(texts(result.current.cards.data)).toEqual(["Tokyo?"]);
  });

  it("reports an empty list once it was read, and removes a step that is done", async () => {
    const { wrapper, take, socketOf } = await fleet();
    const { result } = renderHook(() => useStepsForYou(TOKYO, 1), { wrapper });
    const list = await take(listOf(TOKYO));
    await act(async () => list.reply(page([])));
    await waitFor(() => expect(result.current.data).toEqual([]));
    const blocker = makeMessage({ id: 6, text: "Sign in to the store", meta: { needsUser: true, blockerRef: { blockerId: 3 } } as Message["meta"] });
    act(() => socketOf(TOKYO).push(messageChange(11, "message.created", blocker)));
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    act(() => socketOf(TOKYO).push(messageChange(12, "message.updated", { ...blocker, meta: { ...blocker.meta, closed: true } as Message["meta"] })));
    await waitFor(() => expect(result.current.data).toEqual([]));
  });

  it("reads the whole text of a long step before showing it", async () => {
    const { wrapper, take } = await fleet();
    const long = `Sign in to the store. ${"Then open the settings page. ".repeat(10)}`;
    const { result } = renderHook(() => useStepsForYou(TOKYO, 1), { wrapper });
    const list = await take(listOf(TOKYO));
    await act(async () => list.reply(page([step(600, long.slice(0, 81))])));
    const text = await vi.waitFor(() => take(`/d/${TOKYO}/api/conversations/1/messages?before=601`));
    expect(result.current.data).toBeUndefined();
    await act(async () => text.reply({ messages: [makeMessage({ id: 600, text: long })], hasMore: false }));
    await waitFor(() => expect(result.current.data?.[0]?.text).toBe(long));
  });
});

it("reads the options of a listed card only when it is on screen, and lets nobody answer before", async () => {
  const { wrapper, take } = await fleet();
  const { result, rerender } = renderHook(({ open }) => {
    const { data } = useWaiting(TOKYO, 1);
    return useWaitingDetail(open ? (data?.find(({ askMessageId }) => askMessageId === 600) ?? null) : null);
  }, { wrapper, initialProps: { open: false } });
  const list = await take(listOf(TOKYO));
  await act(async () => list.reply(page([row(5, "Tokyo?"), row(600, "Which plan?")])));
  expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes("/messages"))).toBe(false);
  rerender({ open: true });
  const status = () => (result.current satisfies WaitingDetail | null)?.status;
  await waitFor(() => expect(status()).toBe("loading"));
  expect(result.current!.card.ready).toBe(false);
  const text = await take(`/d/${TOKYO}/api/conversations/1/messages?before=601`);
  await act(async () => text.reply({ messages: [makeMessage({ id: 600, text: "Which plan?", meta: { needsUser: true, options: ["Small", "Large"] } })], hasMore: false }));
  await waitFor(() => expect(result.current).toMatchObject({ status: "ready", card: { ready: true, options: ["Small", "Large"] } }));
});

describe("a sandbox approval that an older computer lists by its first words", () => {
  const WHOLE = `Worker #3 (Build). ${"It can read every file on this disk. ".repeat(5)}`;
  const TEXT = `/d/${TOKYO}/api/conversations/1/messages?before=601`;
  const OLDER = `/d/${TOKYO}/api/conversations/1/messages?before=800`;
  const PLAIN = `/d/${TOKYO}/api/pms/1/pending-cards`;
  const rows: PendingCard[] = [{ askMessageId: 600, question: WHOLE.slice(0, 81), createdAt: 600, sandboxApprovalId: 11 }];
  const request = (approvalId: number, over: Partial<Message> = {}) => ({
    messages: [makeMessage({ id: 600, text: WHOLE, meta: { needsUser: true, sandboxApprovalRef: { approvalId, workerId: 3 } }, ...over })], hasMore: false,
  });

  async function listed() {
    const own = await fleet();
    const old = secretSnapshot("plan", { seq: 20, conversations: [makeConvSnapshot([makeMessage({ id: 800, text: "plan" })], { hasMore: true, conversation: { id: 1, pmId: 1 } })] });
    own.answer(`/d/${TOKYO}/api/state`, old);
    act(() => own.socketOf(TOKYO).push({ type: "resync" }));
    await waitFor(() => expect(own.viewOf(TOKYO)?.state.seq).toBe(20));
    const { result } = renderHook(() => {
      const { data } = useWaiting(TOKYO, 1);
      return useWaitingDetail(data?.find(({ kind }) => kind === "sandbox") ?? null);
    }, { wrapper: own.wrapper });
    const list = await own.take(PLAIN);
    await act(async () => list.reply(rows));
    await waitFor(() => expect(result.current).toMatchObject({ status: "loading", card: { ready: false } }));
    return { ...own, result };
  }

  it("may be decided only with the text of the message that asked for it", async () => {
    const { result, take } = await listed();
    const text = await take(TEXT);
    await act(async () => text.reply(request(11)));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", card: { ready: true, question: WHOLE, sandbox: { approvalId: 11, text: WHOLE } } }));
  });

  it.each<[string, unknown, number]>([
    ["asks for another approval", request(12), 200],
    ["is from another conversation", request(11, { conversationId: 2 }), 200],
    ["is gone", { messages: [], hasMore: false }, 200],
    ["may not be read", { code: "forbidden", error: "no" }, 403],
    ["cannot be read", { code: "internal", error: "no" }, 500],
  ])("stays closed when the message %s, and opens after a retry that finds it", async (_name, body, status) => {
    const { result, take } = await listed();
    const first = await take(TEXT);
    await act(async () => first.reply(body, status));
    await waitFor(() => expect(result.current!.status).toBe("error"));
    expect(result.current!.card.ready).toBe(false);
    act(() => result.current!.retry());
    const second = await take(TEXT);
    expect(result.current!.card.ready).toBe(false);
    await act(async () => second.reply(request(11)));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", card: { ready: true, sandbox: { text: WHOLE } } }));
  });

  const over = (approvalId = 11, over: Partial<Message> = {}) => request(approvalId, { meta: { needsUser: true, answered: true, closed: true, sandboxApprovalRef: { approvalId, workerId: 3 } }, ...over });
  const cards = (own: Awaited<ReturnType<typeof listed>>, id = TOKYO) => own.store.getSnapshot().waiting.get(id)!.cards.map(({ kind, askMessageId }) => `${kind} ${askMessageId}`);

  /** The three ways a screen reads this chat: its earlier history, the text of the card, and the surroundings of one message. */
  const readers: Record<string, (own: Awaited<ReturnType<typeof listed>>) => Promise<unknown>> = {
    "earlier history": async (own) => {
      own.hold(OLDER);
      const loading = own.store.hub(TOKYO).loadOlder(1);
      const page = await own.take(OLDER);
      await act(async () => page.reply(over()));
      await loading;
    },
    "the text read again": async (own) => {
      act(() => own.result.current!.retry());
      const page = await own.take(TEXT);
      await act(async () => page.reply(over()));
    },
    "the messages around another one": async (own) => {
      const { client } = own.store.hub(TOKYO);
      const reading = client.fetchOlderMessages(1, 700);
      const page = await own.take(`/d/${TOKYO}/api/conversations/1/messages?before=700`);
      await act(async () => page.reply(over()));
      await reading;
    },
  };

  it.each(Object.entries(readers).flatMap(([name, read]) => [[name, "before", read], [name, "after", read]] as const))("is gone for good once %s says it is over, %s its text was read", async (_name, order, read) => {
    const own = await listed();
    if (order === "after") {
      const text = await own.take(TEXT);
      await act(async () => text.reply(request(11)));
      await waitFor(() => expect(own.result.current!.card.ready).toBe(true));
    }
    expect(cards(own)).toEqual(["sandbox 600"]);
    await read(own);
    await waitFor(() => expect(own.result.current).toBeNull());
    expect(cards(own)).toEqual([]);
    // The list and the text that were already on their way still tell what was true before.
    act(() => own.store.hub(TOKYO).waiting.retry(1));
    const list = await own.take(PLAIN);
    await act(async () => list.reply(rows));
    if (order === "before" && _name !== "the text read again") await act(async () => (await own.take(TEXT)).reply(request(11)));
    await waitFor(() => expect(own.viewOf(TOKYO)!.state.waiting.pms[1]!.uncertain).toBe(false));
    expect([own.result.current, cards(own)]).toEqual([null, []]);
  });

  it.each<[string, ReturnType<typeof over>, string]>([
    ["that asked for another approval", over(12), TOKYO], ["with another number", over(11, { id: 599 }), TOKYO], ["of another project", over(11, { conversationId: 2 }), TOKYO], ["with the same numbers on another computer", over(), OSAKA],
  ])("stays when the message that is over is one %s", async (_name, body, id) => {
    const own = await listed();
    const text = await own.take(TEXT);
    await act(async () => text.reply(request(11)));
    await waitFor(() => expect(own.result.current!.card.ready).toBe(true));
    const reading = own.store.hub(id).client.fetchOlderMessages(1, 700);
    const page = await own.take(`/d/${id}/api/conversations/1/messages?before=700`);
    await act(async () => page.reply(body));
    await reading;
    expect([cards(own), own.result.current!.card.ready]).toEqual([["sandbox 600"], true]);
  });

  it("does not take a late text from before the computer was paired again", async () => {
    const { result, take, store, socketOf, viewOf } = await listed();
    const late = await take(TEXT);
    act(() => store.setDevices([device(SELF), device(OSAKA)]));
    expect(result.current).toBeNull();
    act(() => store.setDevices([device(SELF), device(TOKYO), device(OSAKA)]));
    await waitFor(() => expect(viewOf(TOKYO)?.state.phase).toBe("ready"));
    await act(() => reachRemote(socketOf(TOKYO)));
    const list = await take(PLAIN);
    await act(async () => list.reply(rows));
    await act(async () => late.reply(request(11)));
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toMatchObject({ status: "loading", card: { ready: false } });
    const text = await take(TEXT);
    await act(async () => text.reply(request(11)));
    await waitFor(() => expect(result.current!.card.ready).toBe(true));
  });
});
