import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyRouterSlice, type AppApprovalSummary, type PendingCard, type RouterDecisionItem, type StateSnapshot, type WaitingCardRow, type WaitingCardsPage, type WaitingCoverage } from "../shared/index.ts";
import { API_ERRORS, humanize } from "../shared/errors.ts";
import { ApiError } from "./client.ts";
import { WAITING_CLOCK_SLACK_MS, WAITING_ENTRIES_PER_DEVICE_MAX, WAITING_REREAD_MS, WAITING_RETRY } from "./limits.ts";
import { applyChange, initialState, reducer, type HubState } from "./state.ts";
import { changeOf, makeConvSnapshot, makePm, makeProject, makeSnapshot, makeUserMessage, messageChange } from "./test-utils.ts";
import { deviceWaitingOf } from "./waiting-cards.ts";
import { WaitingBudget, WaitingReader } from "./waiting-reader.ts";
import type { WaitingAction } from "./waiting-state.ts";

const LISTED: WaitingCoverage = { version: 1, decisionsTruncated: false, sandboxTruncated: false, appTruncated: false, serverNow: 0 };
const row = (id: number): WaitingCardRow => ({ origin: "decision", itemId: id, askMessageId: id, question: `Question ${id}`, createdAt: id });
const page = (cards: WaitingCardRow[], next: string | null = null, seq = 10): WaitingCardsPage => ({ cards, next, seq, serverNow: Date.now() });
const asked: RouterDecisionItem = {
  id: 1, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1, question: "Question 1", context: "", options: [], askMessageId: 1, resolution: null, createdAt: 1, updatedAt: 1,
};
const refused = (status: number) => new ApiError(status, { code: null, text: "refused", raw: "" });

interface Call { pmId: number; cursor: string | null; signal: AbortSignal; resolve: (body: never) => void; reject: (error: unknown) => void }

/** One computer whose lists stay open until the test answers them. */
function computer(key: string, { pms = 1, cut = false, old = false, budget = new WaitingBudget(), over = {} as Partial<StateSnapshot> } = {}) {
  const ids = Array.from({ length: pms }, (_, i) => i + 1);
  const snapshot = (seq: number) => makeSnapshot({
    seq, pms: ids.map((id) => makePm({ id })), projects: ids.map((id) => makeProject({ id, pmId: id, conversationId: id })), router: emptyRouterSlice(),
    conversations: ids.map((id) => makeConvSnapshot([], { conversation: { id, pmId: id, projectId: id } })),
    ...(!old && { waitingCoverage: { ...LISTED, decisionsTruncated: cut, serverNow: Date.now() } }), ...over,
  });
  const calls: Call[] = [];
  const plain: Call[] = [];
  const open = (into: Call[], pmId: number, cursor: string | null, signal: AbortSignal) => new Promise<never>((resolve, reject) => into.push({ pmId, cursor, signal, resolve, reject }));
  let state: HubState = { ...reducer(initialState, { type: "loaded", snapshot: snapshot(10) }), connection: "open" };
  const set = (next: HubState) => {
    state = next;
    reader.poke();
  };
  const reader: WaitingReader = new WaitingReader({
    key, get state() { return state; }, apply: (action: WaitingAction) => set(reducer(state, action)),
    client: { fetchWaitingCards: (pmId, cursor, signal) => open(calls, pmId, cursor, signal), fetchPendingCards: (pmId, signal) => open(plain, pmId, null, signal) },
  }, budget);
  reader.start();
  return {
    calls, plain, reader, set, get state() { return state; },
    change: (seq: number, pmId: number) => set(applyChange(state, changeOf(seq, "project.updated", { project: makeProject({ id: pmId, pmId }), waitingCardsChanged: { pmId } }))),
    reload: (seq: number) => set({ ...reducer(state, { type: "loaded", snapshot: snapshot(seq) }), connection: "open" }),
    ids: (pmId = 1) => deviceWaitingOf(state, key).pms.get(pmId)!.cards.map(({ askMessageId, app }) => askMessageId ?? app?.approvalId),
    complete: () => deviceWaitingOf(state, key).complete,
  };
}
const answer = async (call: Call | undefined, body: WaitingCardsPage | PendingCard[]) => {
  call!.resolve(body as never);
  await vi.advanceTimersByTimeAsync(0);
};
const fail = async (call: Call | undefined, error: unknown) => {
  call!.reject(error);
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("reads nothing for a computer that named every card, until a project is on screen", () => {
  const own = computer("a", { pms: 3 });
  expect(own.calls).toHaveLength(0);
  own.reader.watch(2);
  expect(own.calls.map(({ pmId }) => pmId)).toEqual([2]);
});

it("shows no page before the last one, and reads all pages of a cut list", async () => {
  const own = computer("a", { cut: true });
  await answer(own.calls[0], page([row(1), row(2)], "next"));
  expect(own.ids()).toEqual([]);
  expect(own.calls[1]!.cursor).toBe("next");
  await answer(own.calls[1], page([row(3)]));
  expect([own.ids(), own.complete()]).toEqual([[1, 2, 3], true]);
  expect(own.calls).toHaveLength(2);
});

it("throws away pages that a change overtook, and reads once more after a pause", async () => {
  const own = computer("a", { cut: true });
  await answer(own.calls[0], page([row(1)], "next"));
  for (const seq of [11, 12, 13]) own.change(seq, 1);
  await answer(own.calls[1], page([row(2)]));
  expect([own.ids(), own.calls.length]).toEqual([[], 2]);
  await vi.advanceTimersByTimeAsync(WAITING_REREAD_MS);
  expect(own.calls).toHaveLength(3);
  expect(own.calls[2]!.cursor).toBeNull();
  await answer(own.calls[2], page([row(2)], null, 13));
  expect([own.ids(), own.complete(), own.calls.length]).toEqual([[2], true, 3]);
});

it("is neither restarted nor asked again by messages, graph progress or other projects", async () => {
  const own = computer("a", { pms: 2 });
  own.reader.watch(1);
  const graph = {
    id: 5, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "active" as const, originMsgId: null, nodes: [], edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
  };
  for (let seq = 11; seq < 40; seq += 3) {
    own.set(applyChange(own.state, messageChange(seq, "message.created", makeUserMessage({ id: seq, conversationId: 1 }))));
    own.set(applyChange(own.state, changeOf(seq + 1, "task_graph.updated", { graph: { ...graph, updatedAt: seq } })));
    own.set(applyChange(own.state, changeOf(seq + 2, "project.updated", { project: makeProject({ id: 2, pmId: 2, name: `Name ${seq}` }) })));
  }
  await answer(own.calls[0], page([row(1)]));
  await vi.advanceTimersByTimeAsync(60_000);
  expect([own.ids(), own.calls.length]).toEqual([[1], 1]);
});

it("does not read again when projects are opened and left", async () => {
  const own = computer("a", { pms: 2 });
  for (let i = 0; i < 5; i++) {
    for (const pmId of [1, 2]) {
      const release = own.reader.watch(pmId);
      if (i === 0) await answer(own.calls.at(-1), page([row(pmId)]));
      release();
      release();
    }
  }
  expect(own.calls).toHaveLength(2);
});

it("reads two projects per computer and four in all, and every one in the end", async () => {
  const budget = new WaitingBudget();
  const all = ["a", "b", "c"].map((key) => computer(key, { pms: 5, cut: true, budget }));
  const open = () => all.flatMap(({ calls }) => calls).filter((call) => !done.has(call));
  const done = new Set<Call>();
  expect(all.map(({ calls }) => calls.length)).toEqual([2, 2, 0]);
  let third = 0;
  for (let i = 0; i < 15; i++) {
    expect(open().length).toBeLessThanOrEqual(4);
    const call = open()[0];
    done.add(call!);
    await answer(call, page([]));
    if (all[2]!.calls.length > 0 && third === 0) third = i + 1;
  }
  expect(third).toBe(1);
  expect(all.map(({ calls, complete }) => [calls.length, complete()])).toEqual([[5, true], [5, true], [5, true]]);
});

it("puts the project on screen first", async () => {
  const own = computer("a", { pms: 6, cut: true });
  own.reader.watch(6);
  await answer(own.calls[0], page([]));
  expect(own.calls[2]!.pmId).toBe(6);
});

it("starts over once when the cursor is refused, and then waits like after any failure", async () => {
  const own = computer("a", { cut: true });
  await answer(own.calls[0], page([row(1)], "next"));
  await fail(own.calls[1], refused(400));
  expect(own.calls[2]!.cursor).toBeNull();
  await answer(own.calls[2], page([row(1)], "next"));
  await fail(own.calls[3], refused(400));
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.firstMs - 1);
  expect(own.calls).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(own.calls).toHaveLength(5);
});

it("keeps what was read of a list that is too long, without calling it complete", async () => {
  const own = computer("a", { cut: true });
  await answer(own.calls[0], page([row(1), row(2)], "next"));
  await fail(own.calls[1], refused(409));
  await vi.advanceTimersByTimeAsync(120_000);
  expect([own.ids(), own.complete(), own.calls.length]).toEqual([[1, 2], false, 2]);
});

it("waits longer after every failure, keeps the last cards, and reads at once when asked to", async () => {
  const own = computer("a");
  own.reader.watch(1);
  await answer(own.calls[0], page([row(1)]));
  own.change(11, 1);
  await fail(own.calls[1], new Error("offline"));
  expect(own.ids()).toEqual([1]);
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.firstMs);
  await fail(own.calls[2], new Error("offline"));
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.firstMs);
  expect(own.calls).toHaveLength(3);
  own.reader.retry(1);
  await answer(own.calls[3], page([], null, 11));
  expect([own.ids(), own.complete()]).toEqual([[], true]);
});

it.each([401, 403, 404])("drops the cards of a project that may no longer be read (%i), and leaves the others", async (status) => {
  const own = computer("a", { pms: 2, cut: true });
  await answer(own.calls[1], page([row(2)]));
  await answer(own.calls[0], page([row(1)]));
  own.change(11, 1);
  await fail(own.calls[2], refused(status));
  expect([own.ids(1), own.ids(2)]).toEqual([[], [2]]);
});

it("asks a refusing computer again, and shows the project only once the list is read", async () => {
  const own = computer("a", { cut: true, over: { router: { ...emptyRouterSlice(), items: [asked] } } });
  expect(own.ids()).toEqual([1]);
  await fail(own.calls[0], refused(403));
  own.reload(20);
  await vi.advanceTimersByTimeAsync(0);
  await fail(own.calls[1], refused(500));
  expect([own.ids(), own.complete(), own.calls.length]).toEqual([[], false, 2]);
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.firstMs);
  await answer(own.calls[2], page([row(1)], null, 20));
  expect([own.ids(), own.complete()]).toEqual([[1], true]);
});

const archive = (own: ReturnType<typeof computer>, seq: number, archivedAt: number | null) => own.set(applyChange(own.state, changeOf(seq, "pm.updated", { pm: makePm({ id: 1, archivedAt }) })));

it("goes on hiding a refused project that is archived and restored, until its list is read", async () => {
  const own = computer("a", { pms: 2, cut: true, over: { router: { ...emptyRouterSlice(), items: [asked] } } });
  await answer(own.calls[1], page([row(2)]));
  await fail(own.calls[0], refused(403));
  archive(own, 11, 1);
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.maxMs);
  expect(own.calls).toHaveLength(2);
  archive(own, 12, null);
  own.set(applyChange(own.state, changeOf(13, "router.item.updated", { item: asked })));
  await fail(own.calls[2], refused(500));
  expect([own.ids(), own.ids(2), own.complete()]).toEqual([[], [2], false]);
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.maxMs);
  await answer(own.calls[3], page([row(1)], null, 13));
  expect([own.ids(), own.complete(), own.calls.length]).toEqual([[1], true, 4]);
});

it.each([[403, []], [404, [1]]] as const)("takes a list that ended with %i after the project was archived for a refusal only when it is one", async (status, shown) => {
  const own = computer("a", { cut: true });
  archive(own, 11, 1);
  await fail(own.calls[0], refused(status));
  archive(own, 12, null);
  own.set(applyChange(own.state, changeOf(13, "router.item.created", { item: asked })));
  expect(own.ids()).toEqual(shown);
});

it("never calls an older computer's list whole after it was refused, however often it is read", async () => {
  const own = computer("a", { old: true });
  own.reader.watch(1);
  await fail(own.plain[0], refused(403));
  await vi.advanceTimersByTimeAsync(WAITING_RETRY.firstMs);
  for (const [i, seq] of [[1, 11], [2, 12], [3, 13]] as const) {
    await answer(own.plain[i], []);
    expect([own.plain.length, own.complete()]).toEqual([i + 1, false]);
    own.change(seq, 1);
  }
  own.reload(20);
  await vi.advanceTimersByTimeAsync(0);
  await answer(own.plain.at(-1), []);
  expect(own.complete()).toBe(true);
});

it("reads a failed project again when asked to, although it is not on screen", async () => {
  const own = computer("a");
  const release = own.reader.watch(1);
  await fail(own.calls[0], refused(500));
  release();
  own.reader.retry(1);
  expect([own.calls.length, own.complete()]).toEqual([2, false]);
  await answer(own.calls[1], page([]));
  expect([own.ids(), own.complete()]).toEqual([[], true]);
});

it("replaces a read that a new snapshot overtook, even when the old one never ends", async () => {
  const own = computer("a", { cut: true });
  own.reload(20);
  await vi.advanceTimersByTimeAsync(0);
  expect(own.calls[0]!.signal.aborted).toBe(true);
  await answer(own.calls[1], page([row(2)], null, 20));
  await answer(own.calls[0], page([row(1)], null, 10));
  expect([own.ids(), own.calls.length]).toEqual([[2], 2]);
});

it("reads nothing while the connection is down and goes on once it is back", async () => {
  const own = computer("a", { cut: true });
  own.set({ ...own.state, connection: "reconnecting" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect([own.calls.length, own.calls[0]!.signal.aborted]).toEqual([1, true]);
  own.set({ ...own.state, connection: "open" });
  await answer(own.calls[1], page([row(1)]));
  expect(own.ids()).toEqual([1]);
});

it("asks an older computer only for its plain list, and does not call a full one complete", async () => {
  const own = computer("a", { old: true });
  own.reader.watch(1);
  await answer(own.plain[0], []);
  expect([own.calls.length, own.complete()]).toEqual([0, true]);
});

it("lets an approval run out on time and checks once, although the other clock is slightly behind", async () => {
  const start = Date.now();
  const approval: AppApprovalSummary = {
    id: 7, workerId: 70, workerTitle: "Check", pmId: 1, conversationId: 1, messageId: null, vendor: "codex", appId: "calculator", appName: "Calculator", riskLevel: "low", warning: null,
    status: "pending", createdAt: start, expiresAt: start + 10_000, decisions: ["deny"],
  };
  const own = computer("a", { over: { pendingAppApprovals: [approval] } });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(own.ids()).toEqual([7]);
  await vi.advanceTimersByTimeAsync(1);
  expect([own.ids(), own.complete(), own.calls.length]).toEqual([[], false, 0]);
  await vi.advanceTimersByTimeAsync(WAITING_CLOCK_SLACK_MS);
  await answer(own.calls[0], page([]));
  await vi.advanceTimersByTimeAsync(60_000);
  expect([own.complete(), own.calls.length]).toEqual([true, 1]);
});

it("ends reads and timers with the computer", async () => {
  const own = computer("a", { cut: true });
  own.reader.stop();
  await answer(own.calls[0], page([row(1)]));
  await vi.advanceTimersByTimeAsync(120_000);
  expect([own.ids(), own.calls.length, vi.getTimerCount()]).toEqual([[], 1, 0]);
});

const sized = (id: number, pmId: number, chars = 0, askMessageId: number | null = null): RouterDecisionItem =>
  ({ ...asked, id, askMessageId, pmId, projectId: pmId, conversationId: pmId, question: `Question ${id}`, context: "x".repeat(chars), createdAt: id, updatedAt: id });
const sizedRow = (id: number, pmId: number, chars = 0): WaitingCardRow => ({ origin: "decision", itemId: id, askMessageId: null, question: `Question ${id}`, createdAt: id, item: sized(id, pmId, chars) });
const span = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
/** What fills one computer. A context takes two bytes per character. */
const LIMITS = { "by number": { most: WAITING_ENTRIES_PER_DEVICE_MAX, chars: 0 }, "by size": { most: 41, chars: 50_000 } } as const;
type Computer = ReturnType<typeof computer>;
const listOf = (own: Computer, pmId: number) => deviceWaitingOf(own.state, "a").pms.get(pmId)!;
const newCard = (own: Computer, seq: number, item: RouterDecisionItem) => own.set(applyChange(own.state, changeOf(seq, "router.item.created", { item })));
const endCard = (own: Computer, seq: number, id: number) => own.set(applyChange(own.state, changeOf(seq, "router.item.updated", { item: { ...sized(id, 1), status: "resolved" } })));

const LEFT_OUT = span(5_001, 3);
/** Project 1 fills the computer. The three cards of project 2 find no room, whichever way they arrive. */
const arrivals: Record<string, (limit: keyof typeof LIMITS) => Promise<Computer>> = {
  "in its list": async (limit) => {
    const { most, chars } = LIMITS[limit];
    const own = computer("a", { pms: 2, cut: true });
    await answer(own.calls[0], page(span(1, most).map((id) => sizedRow(id, 1, chars))));
    await answer(own.calls[1], page(LEFT_OUT.map((id) => sizedRow(id, 2, chars))));
    return own;
  },
  "in a snapshot": async (limit) => {
    const { most, chars } = LIMITS[limit];
    return computer("a", { pms: 2, over: { router: { ...emptyRouterSlice(), items: [...span(1, most).map((id) => sized(id, 1, chars)), ...LEFT_OUT.map((id) => sized(id, 2, chars))] } } });
  },
  "as events": async (limit) => {
    const { most, chars } = LIMITS[limit];
    const own = computer("a", { pms: 2, over: { router: { ...emptyRouterSlice(), items: span(1, most).map((id) => sized(id, 1, chars)) } } });
    LEFT_OUT.forEach((id, i) => newCard(own, 11 + i, sized(id, 2, chars)));
    return own;
  },
};
const ways = Object.keys(arrivals).flatMap((way) => (Object.keys(LIMITS) as (keyof typeof LIMITS)[]).map((limit) => [way, limit] as const));

it.each(ways)("fills in cards that found no room %s, as soon as another project’s cards end (full %s)", async (way, limit) => {
  const own = await arrivals[way]!(limit);
  const reads = own.calls.length;
  expect([listOf(own, 1).complete, listOf(own, 2).cards.length, listOf(own, 2).complete, own.complete()]).toEqual([true, 0, false, false]);
  for (const i of [1, 2, 3]) {
    endCard(own, 100 + i, i);
    expect([own.calls.length, own.calls.at(-1)!.pmId]).toEqual([reads + i, 2]);
    await answer(own.calls.at(-1), page(LEFT_OUT.map((id) => sizedRow(id, 2, LIMITS[limit].chars)), null, 100 + i));
    expect([listOf(own, 2).cards.length, own.complete()]).toEqual([i, i === 3]);
  }
  endCard(own, 200, 4);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(own.calls).toHaveLength(reads + 3);
  // They were asked long ago, so there is nothing to announce.
  expect(listOf(own, 2).cards.some(({ arrived }) => arrived)).toBe(false);
});

it.each(ways)("asks nothing more while the computer stays full, after cards found no room %s (full %s)", async (way, limit) => {
  const own = await arrivals[way]!(limit);
  const reads = own.calls.length;
  for (const i of span(0, 20)) {
    own.set(applyChange(own.state, messageChange(101 + i, "message.created", makeUserMessage({ id: 9_000 + i, conversationId: 1 }))));
    own.set({ ...own.state, connection: "reconnecting" });
    own.set({ ...own.state, connection: "open" });
    await vi.advanceTimersByTimeAsync(60_000);
  }
  expect([own.calls.length, own.complete()]).toEqual([reads, false]);
});

it("waits for as much room as the next card takes, and not for the first that comes free", async () => {
  const own = computer("a", { pms: 2, cut: true });
  await answer(own.calls[0], page([...span(1, 80).map((id) => sizedRow(id, 1, 25_000)), ...span(81, 5).map((id) => sizedRow(id, 1))]));
  await answer(own.calls[1], page([sizedRow(5_001, 2, 70_000)]));
  for (const id of span(81, 5)) endCard(own, id, id);
  expect([own.calls.length, own.complete()]).toEqual([2, false]);
  endCard(own, 100, 1);
  expect(own.calls).toHaveLength(3);
});

it("fills in the new wording of a card that had no room to grow", async () => {
  const own = computer("a", { over: { router: { ...emptyRouterSlice(), items: [...span(1, 41).map((id) => sized(id, 1, 50_000)), sized(42, 1)] } } });
  own.set(applyChange(own.state, changeOf(11, "router.item.updated", { item: { ...sized(42, 1, 40_000), question: "New wording" } })));
  expect([listOf(own, 1).cards.at(-1)!.question, own.complete(), own.calls.length]).toEqual(["Question 42", false, 0]);
  endCard(own, 12, 1);
  await answer(own.calls[0], page([...span(2, 40).map((id) => sizedRow(id, 1, 50_000)), { ...sizedRow(42, 1), item: { ...sized(42, 1, 40_000), question: "New wording" } } as WaitingCardRow], null, 12));
  expect([listOf(own, 1).cards.at(-1)!.question, own.complete(), own.calls.length]).toEqual(["New wording", true, 1]);
});

it("fills them in when the project that took the room is archived, and judges anew with every snapshot", async () => {
  const own = await arrivals["in its list"]!("by number");
  archive(own, 11, 1);
  await answer(own.calls[2], page(LEFT_OUT.map((id) => sizedRow(id, 2)), null, 11));
  expect([listOf(own, 2).cards.length, own.complete(), own.calls.length]).toEqual([3, true, 3]);

  const again = await arrivals["in a snapshot"]!("by number");
  again.reload(20);
  await vi.advanceTimersByTimeAsync(60_000);
  expect([again.complete(), again.calls.length]).toEqual([false, 0]);
  const small = { ...emptyRouterSlice(), items: LEFT_OUT.map((id) => sized(id, 2)) };
  again.set({ ...reducer(again.state, { type: "loaded", snapshot: makeSnapshot({ seq: 30, pms: [1, 2].map((id) => makePm({ id })), router: small, waitingCoverage: LISTED, conversations: [] }) }), connection: "open" });
  expect([listOf(again, 2).cards.map(({ arrived }) => arrived), again.complete(), again.calls.length]).toEqual([[false, false, false], true, 0]);
});

it.each([[5_001, true], [null, false]])("fills in what an older computer’s list names, and does not call it whole for a card it cannot name (%s)", async (askMessageId, complete) => {
  const own = computer("a", { pms: 2, old: true });
  const release = own.reader.watch(1);
  await answer(own.plain[0], span(1, WAITING_ENTRIES_PER_DEVICE_MAX).map((id) => ({ askMessageId: id, question: `Question ${id}`, createdAt: id })));
  release();
  newCard(own, 11, sized(5_001, 2, 0, askMessageId));
  expect([own.plain.length, listOf(own, 2).complete]).toEqual([1, false]);
  own.set(applyChange(own.state, changeOf(12, "router.item.updated", { item: { ...sized(1, 1, 0, 1), status: "resolved" } })));
  await answer(own.plain[1], askMessageId === null ? [] : [{ askMessageId, question: "Question 5001", createdAt: 5_001 }]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect([own.plain.length, listOf(own, 2).cards.length, listOf(own, 2).complete]).toEqual([2, complete ? 1 : 0, complete]);
});

const missing = (raw: string) => new ApiError(404, humanize({ code: "not_found", error: raw }, 404));

it("keeps the cards of a computer that has no such list, calls them not all, and asks it only once", async () => {
  const items = [asked, { ...asked, id: 2, askMessageId: 2, pmId: 2, projectId: 2, conversationId: 2 }];
  const own = computer("a", { pms: 2, old: true, over: { router: { ...emptyRouterSlice(), items } } });
  own.reader.watch(1);
  await fail(own.plain[0], missing(API_ERRORS.not_found.text));
  own.reader.watch(2);
  own.reader.retry(1);
  for (const seq of [11, 12, 13]) own.change(seq, 1);
  await vi.advanceTimersByTimeAsync(600_000);
  expect([own.ids(1), own.ids(2), own.complete(), own.plain.length]).toEqual([[1], [2], false, 1]);
  expect(deviceWaitingOf(own.state, "a").pms.get(1)!.error).toBeNull();
  newCard(own, 14, sized(3, 1, 0, 3));
  expect(own.ids(1)).toEqual([1, 3]);
  archive(own, 15, 1);
  expect(deviceWaitingOf(own.state, "a").cards.map(({ pmId }) => pmId)).toEqual([2]);

  // It may have been updated in the meantime.
  own.reload(20);
  for (const call of own.plain.slice(1)) await answer(call, [{ askMessageId: call.pmId, question: `Question ${call.pmId}`, createdAt: 1 }]);
  expect([own.ids(1), own.complete(), own.plain.length]).toEqual([[1], true, 3]);
});

it("still ends the cards of an older computer’s project that is gone", async () => {
  const own = computer("a", { old: true, over: { router: { ...emptyRouterSlice(), items: [asked] } } });
  own.reader.watch(1);
  await fail(own.plain[0], missing("Active project manager not found"));
  expect(own.ids()).toEqual([]);
});
