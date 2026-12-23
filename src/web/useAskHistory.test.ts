import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { MESSAGE_PAGE_SIZE, type MessagesPage } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { lastHistoryTarget } from "./data-view.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { queryClient } from "./query-client.ts";
import { manageReads } from "./read-cache.ts";
import { revokeReadScope } from "./read-scope.ts";
import { makeConvSnapshot, makeMessage } from "./test-utils.ts";
import { followingPage, useAskHistory } from "./useAskHistory.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
});

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const readFrom = (ids: number[]) => async (before: number) => {
  const earlier = ids.filter(id => id < before);
  return { messages: earlier.slice(-MESSAGE_PAGE_SIZE).map(id => makeMessage({ id })), hasMore: earlier.length > MESSAGE_PAGE_SIZE };
};

it("walks across sparse message IDs without dropping the start of a dense run", async () => {
  const ids = [1, 2, ...range(100_000, 300), 200_000];
  const read = vi.fn(readFrom(ids));
  const seen = [1, 2];
  while (seen.at(-1)! < 200_000) {
    const page = await followingPage(seen.at(-1)!, 200_000, read);
    seen.push(...page.messages.map(m => m.id));
  }
  expect(seen).toEqual(ids);
});

it("jumps directly, pages both ways and joins the live tail once", async () => {
  const read = readFrom(range(1, 3000));
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const view = makeConvSnapshot([makeMessage({ id: 3000, text: "Live" })], { hasMore: true });
  const { result, rerender } = renderHook((id: number | null) => useAskHistory(view, id ? { id, n: 1 } : null, true, vi.fn()), { initialProps: 2800 as number | null });
  const ids = () => result.current.history?.messages.map(m => m.id);
  await waitFor(() => expect(ids()).toContain(2800));
  expect(fetch).toHaveBeenCalledTimes(1);
  rerender(null);
  act(() => result.current.loadOlder());
  await waitFor(() => expect(ids()).toHaveLength(200));
  const first = ids()![0]!;
  while (!result.current.history?.joined) {
    const last = ids()!.at(-1)!;
    act(() => result.current.loadNewer());
    await waitFor(() => expect(ids()!.at(-1)).toBeGreaterThan(last));
  }
  expect(ids()).toEqual(range(first, 3001 - first));
  expect(result.current.history?.messages.at(-1)?.text).toBe("Live");
});

it("drops its pages with their project, also when the removal does not list the conversation", async () => {
  onTestFinished(manageReads(queryClient));
  let resolve!: (page: MessagesPage) => void;
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation(() => new Promise<MessagesPage>(done => { resolve = done; }));
  const view = makeConvSnapshot([makeMessage({ id: 3000 })], { hasMore: true, conversation: { id: 1, pmId: 7 } });
  const { result, rerender } = renderHook((id: number | null) => useAskHistory(view, id ? { id, n: 1 } : null, true, vi.fn()), { initialProps: 2800 as number | null });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  rerender(null);
  const removed = (pmId: number) => act(() => revokeReadScope({ kind: "project", device: LOCAL_DEVICE, pmId, projectIds: [], conversationIds: [] }));
  removed(8);
  expect(result.current.waiting).toBe(true);
  removed(7);
  await act(async () => resolve(await readFrom(range(2700, 200))(2850)));
  expect(result.current.history).toBeNull();
  expect(queryClient.getQueryCache().findAll({ queryKey: ["ask-history"] }).filter(query => query.state.data !== undefined)).toEqual([]);
});

it("ignores a late history response after another decision or a return to the live chat", async () => {
  let resolve!: (page: MessagesPage) => void;
  const late = new Promise<MessagesPage>(done => { resolve = done; });
  const read = readFrom(range(1, 3000));
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementationOnce(() => late).mockImplementation((_id, before) => read(before));
  const view = makeConvSnapshot([makeMessage({ id: 3000 })], { hasMore: true });
  const { result, rerender } = renderHook((id: number) => useAskHistory(view, { id, n: 1 }, true, vi.fn()), { initialProps: 203 });
  expect(fetch).toHaveBeenCalledTimes(1);
  rerender(310);
  await waitFor(() => expect(result.current.history?.messages.some(m => m.id === 310)).toBe(true));
  await act(async () => resolve(await read(250)));
  expect(result.current.anchor).toBe(310);
  rerender(3000);
  expect(result.current.history).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps reading through a rolling live tail and a smaller reconnect snapshot", async () => {
  const read = readFrom(range(1, 900));
  vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const { result, rerender } = renderHook(({ end, count, rev }) => {
    const view = makeConvSnapshot(range(end - count + 1, count).map(id => makeMessage({ id, text: "Live" })), { hasMore: true });
    return useAskHistory(view, end === 601 ? { id: 253, n: 1 } : null, true, vi.fn(), rev);
  }, { initialProps: { end: 601, count: 200, rev: 0 } });
  const ids = () => result.current.history?.messages.map(m => m.id);
  await waitFor(() => expect(ids()).toContain(253));
  act(() => result.current.loadNewer());
  await waitFor(() => expect(ids()).toEqual(range(203, 399)));
  for (const end of [602, 700, 850]) {
    rerender({ end, count: 200, rev: 0 });
    expect(ids()).toEqual(range(203, end - 202));
  }
  rerender({ end: 850, count: 20, rev: 1 });
  expect(ids()).toEqual(range(203, 648));
  expect(result.current.history?.joined).toBe(true);
});

it("refreshes the retained sparse range after paging back and answering the decision", async () => {
  const ids = range(1, 400).map(i => i * 10);
  const read = readFrom(ids);
  let answered = false;
  vi.spyOn(localClient, "fetchOlderMessages").mockImplementation(async (_id, before) => {
    const page = await read(before);
    if (answered) for (const message of page.messages) if (message.id === 2000) message.text = "Answered";
    return page;
  });
  const view = makeConvSnapshot([makeMessage({ id: 4000 })], { hasMore: true });
  const { result, rerender } = renderHook((rev: number) =>
    useAskHistory({ ...view, outsideRev: rev }, rev ? null : { id: 2000, n: 1 }, true, vi.fn()), { initialProps: 0 });
  const messages = () => result.current.history?.messages ?? [];
  await waitFor(() => expect(messages()).toHaveLength(100));
  act(() => result.current.loadOlder());
  await waitFor(() => expect(messages()).toHaveLength(200));
  act(() => result.current.loadNewer());
  await waitFor(() => expect(messages().at(-1)?.id).toBeGreaterThan(2040));
  const retained = messages().map(m => m.id);
  expect(retained).toEqual(ids.slice(4, 4 + retained.length));
  answered = true;
  rerender(1);
  await waitFor(() => expect(messages().find(m => m.id === 2000)?.text).toBe("Answered"));
  expect(messages().map(m => m.id)).toEqual(retained);
});

it("preserves live writes during refresh, allows deletions and never bridges an unseen gap", async () => {
  const ids = range(1, 900);
  const read = readFrom(ids);
  let resolve!: (page: MessagesPage) => void;
  const delayed = new Promise<MessagesPage>(done => { resolve = done; });
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const { result, rerender } = renderHook(({ end, rev }) => {
    const view = makeConvSnapshot(range(end - 199, 200).map(id => makeMessage({ id, text: "Live" })), { hasMore: true });
    return useAskHistory(view, rev ? null : { id: 253, n: 1 }, true, vi.fn(), rev);
  }, { initialProps: { end: 601, rev: 0 } });
  const messages = () => result.current.history?.messages ?? [];
  await waitFor(() => expect(messages()).toHaveLength(100));
  act(() => result.current.loadNewer());
  await waitFor(() => expect(messages()).toHaveLength(399));
  fetch.mockImplementationOnce(() => delayed);
  rerender({ end: 601, rev: 1 });
  expect(fetch).toHaveBeenCalledTimes(4);
  rerender({ end: 630, rev: 1 });
  await act(async () => resolve(await readFrom(ids.filter(id => id !== 260))(303)));
  await waitFor(() => expect(messages().map(m => m.id)).toEqual(range(203, 428).filter(id => id !== 260)));
  expect(messages().filter(m => m.id >= 402).every(m => m.text === "Live")).toBe(true);
  rerender({ end: 900, rev: 1 });
  expect(result.current.history?.joined).toBe(false);
  expect(messages().at(-1)?.id).toBe(630);
});

it("evicts from the opposite end when paging back from a full window", async () => {
  const read = readFrom(range(1, 5000));
  vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const { result, rerender } = renderHook((end: number) => {
    const view = makeConvSnapshot(range(end - 199, 200).map(id => makeMessage({ id })), { hasMore: true });
    return useAskHistory(view, end === 1601 ? { id: 1253, n: 1 } : null, true, vi.fn());
  }, { initialProps: 1601 });
  const ids = () => result.current.history?.messages.map(m => m.id);
  await waitFor(() => expect(ids()).toHaveLength(100));
  act(() => result.current.loadNewer());
  await waitFor(() => expect(ids()).toHaveLength(399));
  act(() => result.current.setFollowing(true));
  for (let end = 1702; end <= 4902; end += 200) rerender(end);
  expect(ids()).toEqual(range(1703, 3200));
  act(() => result.current.setFollowing(false));
  act(() => result.current.loadOlder());
  await waitFor(() => expect(ids()?.[0]).toBe(1603));
  expect(result.current.history?.joined).toBe(false);
  expect(ids()).toEqual(range(1603, ids()!.length));
  act(() => result.current.loadNewer());
  await waitFor(() => expect(ids()).toEqual(range(1703, 3200)));
});

it.each([3100, 3500])("keeps both directions readable across a live list of %i messages", async count => {
  const read = readFrom(range(1, 6000));
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const end = 2000 + count;
  const { result, rerender } = renderHook(({ head, tail, rev }) => {
    const messages = range(head, tail - head + 1).map(id => makeMessage({ id, text: "Live" }));
    return useAskHistory(makeConvSnapshot(messages, { hasMore: true }), rev < 0 ? { id: 1901, n: 1 } : null, true, vi.fn(), Math.max(0, rev));
  }, { initialProps: { head: 2001, tail: end, rev: -1 } });
  const ids = () => result.current.history!.messages.map(m => m.id);
  await waitFor(() => expect(ids()).toContain(1901));
  expect(fetch).toHaveBeenCalledTimes(1);
  rerender({ head: 2001, tail: end, rev: 0 });
  const forward = async () => {
    const last = ids().at(-1)!;
    act(() => result.current.loadNewer());
    await waitFor(() => expect(ids().at(-1)).toBeGreaterThan(last));
    expect(ids()).toContain(last);
    expect(ids().length).toBeLessThanOrEqual(3200);
    expect(ids()).toEqual(range(ids()[0]!, ids().length));
  };
  await forward();
  expect(ids()[0]).toBe(1851);
  while (!result.current.history!.joined) await forward();
  expect(ids().at(-1)).toBe(end);
  expect(fetch).toHaveBeenCalledTimes(2);
  const start = ids()[0]!;
  act(() => result.current.loadOlder());
  await waitFor(() => expect(ids()[0]).toBe(start - 100));
  expect(ids()).toEqual(range(start - 100, 3200));
  expect(result.current.history!.joined).toBe(false);
  rerender({ head: 2001, tail: end + 1, rev: 0 });
  expect(ids()).toEqual(range(start - 100, 3200));
  rerender({ head: end - 198, tail: end + 1, rev: 1 });
  await waitFor(() => expect(result.current.history!.messages[500]?.text).not.toBe("Live"));
  expect(ids()).toEqual(range(start - 100, 3200));
  while (!result.current.history!.joined) await forward();
  expect(ids().at(-1)).toBe(end + 1);
  rerender({ head: end - 197, tail: end + 2, rev: 1 });
  expect(ids()).toEqual(range(end - 3198, 3200));
  await forward();
  act(() => result.current.setFollowing(true));
  rerender({ head: end - 196, tail: end + 3, rev: 1 });
  expect(ids()).toEqual(range(end - 3196, 3200));
});

it("opens the pages kept for the same message at once, checks them, and reads another message on its own", async () => {
  onTestFinished(manageReads(queryClient));
  const read = readFrom(range(1, 3000));
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const view = (id: number, end = 3000) => makeConvSnapshot(range(end - 9, 10).map((n) => makeMessage({ id: n, text: "Live" })), { hasMore: true, conversation: { id, pmId: 1 } });
  const open = (id: number, target: number | null, end?: number) =>
    renderHook(() => useAskHistory(view(id, end), target ? { id: target, n: 1 } : null, true, vi.fn()));
  const first = open(1, 2500);
  await waitFor(() => expect(first.result.current.history?.messages.some((m) => m.id === 2500)).toBe(true));
  act(() => first.result.current.loadOlder());
  await waitFor(() => expect(first.result.current.history?.messages).toHaveLength(200));
  first.unmount();
  expect(lastHistoryTarget(queryClient, null, 1, 1)).toBe(2500);
  expect(lastHistoryTarget(queryClient, null, 2, 1)).toBeNull();

  fetch.mockClear();
  let answer!: () => void;
  const checked = new Promise<void>((done) => { answer = done; });
  fetch.mockImplementation(async (_id, before) => { await checked; return read(before); });
  const again = open(1, 2500, 3005);
  expect(again.result.current.waiting).toBe(false);
  expect(again.result.current.history?.messages.map((m) => m.id)).toEqual(range(2350, 200));
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => answer());
  expect(again.result.current.history?.messages.map((m) => m.id)).toEqual(range(2350, 200));
  expect(open(1, 1500).result.current.waiting).toBe(true);
  expect(open(2, 2500).result.current.waiting).toBe(true);
  expect(open(1, null).result.current.history).toBeNull();
});

it("joins a kept window to the live tail once and drops it when it may no longer be read", async () => {
  onTestFinished(manageReads(queryClient));
  const read = readFrom(range(1, 400));
  const fetch = vi.spyOn(localClient, "fetchOlderMessages").mockImplementation((_id, before) => read(before));
  const view = (end: number) => makeConvSnapshot(range(301, end - 300).map((id) => makeMessage({ id, text: "Live" })), { hasMore: true, conversation: { id: 1, pmId: 7 } });
  const open = (end: number) =>
    renderHook((focus: { id: number; n: number } | null) => useAskHistory(view(end), focus, true, vi.fn()), { initialProps: { id: 150, n: 1 } as { id: number; n: number } | null });
  const first = open(400);
  await waitFor(() => expect(first.result.current.history).not.toBeNull());
  for (let i = 0; i < 3 && !first.result.current.history!.joined; i++) {
    const before = first.result.current.history!.messages.length;
    act(() => first.result.current.loadNewer());
    await waitFor(() => expect(first.result.current.history!.messages.length).toBeGreaterThan(before));
  }
  const start = first.result.current.history!.messages[0]!.id;
  first.unmount();
  const again = open(405);
  expect(again.result.current.history!.messages.map((m) => m.id)).toEqual(range(start, 406 - start));
  fetch.mockRejectedValue(new ApiError(403, { code: null, text: "Refused", raw: "" }));
  again.unmount();
  const refused = open(405);
  expect(refused.result.current.history).not.toBeNull();
  refused.rerender(null);
  await waitFor(() => expect(refused.result.current.history).toBeNull());
  refused.unmount();
  expect(lastHistoryTarget(queryClient, null, 1, 7)).toBeNull();
});
