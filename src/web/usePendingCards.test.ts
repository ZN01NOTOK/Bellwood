import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PendingCard } from "../shared/index.ts";
import { createClient } from "./client.ts";
import { initialState } from "./state.ts";
import { usePendingCards } from "./usePendingCards.ts";

const peer = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const ready = { ...initialState, phase: "ready", connection: "open" } as const;
const card = { askMessageId: 1, createdAt: 1, question: "Remote" };

it("cancels even the first read and never borrows rows on a quick PM round trip", async () => {
  const client = createClient(null);
  const fetch = vi.spyOn(client, "fetchPendingCards").mockReturnValue(new Promise(() => {}));
  const { result, rerender } = renderHook(({ pmId, revision }) =>
    usePendingCards(client, { ...ready, pendingCardsRev: { 1: revision } }, pmId),
  { initialProps: { pmId: 1, revision: 1 } });
  fetch.mockResolvedValueOnce([card]);
  rerender({ pmId: 1, revision: 2 });
  expect(fetch.mock.calls[0]![1].aborted).toBe(true);
  await waitFor(() => expect(result.current.cards).toEqual([card]));
  rerender({ pmId: 2, revision: 2 });
  expect(result.current.cards).toEqual([]);
  rerender({ pmId: 1, revision: 2 });
  expect(result.current.cards).toEqual([]);
  expect(fetch.mock.calls[2]![1].aborted).toBe(true);
});

it("retains only authorized rows during refresh and ignores superseded reads", async () => {
  const client = createClient(null);
  let late!: (cards: PendingCard[]) => void;
  const fetch = vi.spyOn(client, "fetchPendingCards")
    .mockResolvedValueOnce([card, { ...card, askMessageId: 2, expiresAt: 1 }])
    .mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce([{ ...card, question: "Current" }])
    .mockRejectedValueOnce(new Error("Forbidden"))
    .mockReturnValue(new Promise(() => {}));
  const props = { pmId: 1, revision: 1, snapshotRev: 1, other: 0 };
  const { result, rerender } = renderHook(({ pmId, revision, snapshotRev, other }) =>
    usePendingCards(client, { ...ready, snapshotRev, pendingCardsRev: { 1: revision, 2: other } }, pmId),
  { initialProps: props });
  await waitFor(() => expect(result.current.cards).toEqual([card]));
  const first = result.current.cards;
  rerender({ ...props, other: 2 });
  expect(fetch).toHaveBeenCalledOnce();
  rerender({ ...props, revision: 3 });
  expect(result.current.cards).toBe(first);
  rerender({ ...props, snapshotRev: 2 });
  expect(fetch.mock.calls[1]![1].aborted).toBe(true);
  expect(result.current.cards).toBe(first);
  await waitFor(() => expect(result.current.cards[0]?.question).toBe("Current"));
  await act(async () => late([card]));
  expect(result.current.cards[0]?.question).toBe("Current");
  rerender({ ...props, revision: 4 });
  await waitFor(() => expect(result.current.retry).not.toBeNull());
  expect(result.current.cards).toEqual([]);
  act(() => result.current.retry!());
  expect(result.current.cards).toEqual([]);
  rerender({ ...props, pmId: 2 });
  expect(result.current.cards).toEqual([]);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe(2);
});

it("isolates identical PM and message numbers across devices and clears pending reads on disconnect or denial", async () => {
  let resolve!: (cards: PendingCard[]) => void;
  const first = new Promise<PendingCard[]>(done => { resolve = done; });
  const local = createClient(null);
  const remote = createClient(peer);
  const fetchLocal = vi.spyOn(local, "fetchPendingCards").mockReturnValue(first);
  const fetchRemote = vi.spyOn(remote, "fetchPendingCards").mockResolvedValueOnce([card]).mockRejectedValueOnce(new Error("Forbidden"));
  const { result, rerender } = renderHook(({ client, online }) =>
    usePendingCards(client, online ? ready : { ...ready, connection: "reconnecting" }, 1),
  { initialProps: { client: local, online: true } });
  expect(fetchLocal).toHaveBeenCalledOnce();
  rerender({ client: remote, online: true });
  expect(fetchLocal.mock.calls[0]![1].aborted).toBe(true);
  await waitFor(() => expect(result.current.cards).toEqual([card]));
  await act(async () => resolve([{ ...card, question: "Local" }]));
  expect(result.current.cards).toEqual([card]);
  rerender({ client: remote, online: false });
  expect(result.current.cards).toEqual([]);
  rerender({ client: remote, online: true });
  await waitFor(() => expect(result.current.retry).not.toBeNull());
  expect(fetchRemote).toHaveBeenCalledTimes(2);
  fetchRemote.mockResolvedValueOnce([card]);
  act(() => result.current.retry!());
  await waitFor(() => expect(result.current.cards).toEqual([card]));
  expect(result.current.retry).toBeNull();
  rerender({ client: remote, online: false });
  expect(result.current.cards).toEqual([]);
});
