import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import type { CompletedWorkPage } from "../shared/index.ts";
import { ApiError, createClient } from "./client.ts";
import { DeviceScope } from "./device-scope.tsx";
import type { DeviceRead, DeviceStatus } from "./devices.ts";
import { queryClient } from "./query-client.ts";
import { DeviceReadsProvider } from "./read-view.ts";
import { makeSnapshot } from "./test-utils.ts";
import { useCompletedWork } from "./useCompletedWork.ts";

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

const pageOf = (id: number, next: CompletedWorkPage["next"] = null): CompletedWorkPage => ({
  items: [{ kind: "worker", workerId: id, conversationId: id, title: `Worker ${id}`, finishedAt: id * 1_000, outcome: "done", prUrl: null }], next, total: 2,
});
const SECOND = { finishedAt: 1, id: 1 } as unknown as NonNullable<CompletedWorkPage["next"]>;

function phone(status: DeviceStatus = "online") {
  const client = createClient(null);
  const read = vi.spyOn(client, "fetchCompletedWork").mockImplementation(async (_, cursor) => (cursor ? pageOf(2) : pageOf(1, SECOND)));
  const reads = createStore(() => new Map<string, DeviceRead>());
  const online = (status: DeviceStatus) => reads.setState(new Map([["", { status, lastOnlineAt: 1, writable: true }]]), true);
  online(status);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DeviceReadsProvider value={reads}><DeviceScope client={client} server={makeSnapshot().server}>{children}</DeviceScope></DeviceReadsProvider>
  );
  return { read, online, open: () => renderHook(() => useCompletedWork(1, true), { wrapper }) };
}

const ids = (work: ReturnType<typeof useCompletedWork>) => work.days.flatMap((day) => day.items.map((item) => (item as { workerId: number }).workerId));

it("returns to its rows at once and checks them behind", async () => {
  const { read, open } = phone();
  const first = open();
  expect(first.result.current.status).toBe("loading");
  await waitFor(() => expect(ids(first.result.current)).toEqual([1]));
  first.unmount();
  const again = open();
  expect(again.result.current.status).toBe("ready");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("keeps rows while its computer is away and checks them once when it is back", async () => {
  const { read, online, open } = phone();
  const { result } = open();
  await waitFor(() => expect(ids(result.current)).toEqual([1]));
  act(() => online("offline"));
  expect(ids(result.current)).toEqual([1]);
  expect(read).toHaveBeenCalledTimes(1);
  act(() => online("reconnecting"));
  act(() => online("online"));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  read.mockRejectedValueOnce(new ApiError(502, { code: null, text: "Away", raw: "" }));
  act(() => online("offline"));
  act(() => online("online"));
  await waitFor(() => expect(result.current.error).not.toBeNull());
  expect(ids(result.current)).toEqual([1]);
});

it("reads once while the first connection is still opening, and checks after a drop that follows", async () => {
  const { read, online, open } = phone("connecting");
  const { result } = open();
  await waitFor(() => expect(ids(result.current)).toEqual([1]));
  act(() => online("online"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(read).toHaveBeenCalledTimes(1);
  act(() => online("reconnecting"));
  act(() => online("online"));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("checks once when a computer that dropped before its first connection opened answers", async () => {
  const { read, online, open } = phone("connecting");
  const { result } = open();
  await waitFor(() => expect(ids(result.current)).toEqual([1]));
  act(() => online("reconnecting"));
  act(() => online("connecting"));
  act(() => online("online"));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(read).toHaveBeenCalledTimes(2);
});

it("loads the next page after a check instead of ending it", async () => {
  const { read, open } = phone();
  const { result } = open();
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  let answer!: (page: CompletedWorkPage) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  act(() => result.current.retry());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => { result.current.loadMore(); result.current.loadMore(); });
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => answer(pageOf(5, SECOND)));
  await waitFor(() => expect(new Set(ids(result.current))).toEqual(new Set([2, 5])));
  expect(read).toHaveBeenCalledTimes(3);
});
