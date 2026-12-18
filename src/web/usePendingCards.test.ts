import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PendingCard } from "../shared/index.ts";
import { createClient } from "./client.ts";
import { initialState } from "./state.ts";
import { usePendingCards } from "./usePendingCards.ts";

const peer = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const ready = { ...initialState, phase: "ready", connection: "open" } as const;
const card = { askMessageId: 1, createdAt: 1, question: "Remote" };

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
