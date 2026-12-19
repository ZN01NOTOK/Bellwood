import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MESSAGE_PAGE_SIZE, type MessagesPage } from "../shared/index.ts";
import { localClient } from "./client.ts";
import { makeConvSnapshot, makeMessage } from "./test-utils.ts";
import { followingPage, useAskHistory } from "./useAskHistory.ts";

afterEach(() => vi.restoreAllMocks());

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
