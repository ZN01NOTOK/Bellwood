import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createStore } from "zustand";
import { ApiError } from "./client.ts";
import {
  DeviceReadsProvider, hubSource, useDeviceRead, useReadList, useReadView,
  type DeviceRead, type DeviceStatus, type ReadError, type ReadList, type ReadSource, type ReadTarget, type ReadView,
} from "./data-view.ts";
import type { DeviceKey } from "./devices.ts";
import { revokeReadScope } from "./read-scope.ts";
import { withReadTimes } from "./read-times.ts";
import { initialState, reducer, type HubAction, type HubState } from "./state.ts";
import { OSAKA, TOKYO, rig, secretSnapshot } from "./test-reads.ts";
import { FakeWebSocket, changeOf, makeMessage, makePm } from "./test-utils.ts";

const target: ReadTarget = { device: TOKYO, pmId: 1 };
const idle = <T,>(data: T | undefined, over: Partial<ReadSource<T>> = {}): ReadSource<T> => ({ data, dataUpdatedAt: data === undefined ? 0 : 500, error: null, isFetching: false, ...over });
const refusal = (status: number, code: string | null = null) => new ApiError(status, { code, text: "no", raw: "" } as never);

function mount<T>(first: ReadSource<T>, status: DeviceStatus = "online") {
  const reads = createStore<ReadonlyMap<DeviceKey, DeviceRead>>(() => new Map([[TOKYO, { status, lastOnlineAt: 100, writable: false }]]));
  const wrapper = ({ children }: { children: ReactNode }) => createElement(DeviceReadsProvider, { value: reads }, children);
  return renderHook(({ source }) => useReadView(target, source), { wrapper, initialProps: { source: first } });
}

describe("useReadView", () => {
  it.each<[string, ReadSource<string[]>, DeviceStatus, boolean]>([
    ["waiting for the first answer", idle<string[]>(undefined, { isFetching: true }), "online", true],
    ["waiting for the computer to connect", idle<string[]>(undefined), "connecting", true],
    ["waiting for the computer to come back", idle<string[]>(undefined), "reconnecting", true],
    ["checking content it already has", idle(["work"], { isFetching: true }), "online", false],
    ["checking a confirmed empty list", idle<string[]>([], { isFetching: true }), "online", false],
    ["the first read failed", idle<string[]>(undefined, { error: refusal(503) }), "online", false],
    ["never read and offline", idle<string[]>(undefined, { isFetching: true }), "offline", false],
    ["never read and unreachable", idle<string[]>(undefined, { isFetching: true }), "unreachable", false],
    ["not asked yet", idle<string[]>(undefined), "online", false],
  ])("firstRead while %s", (_case, source, status, expected) => {
    expect(mount(source, status).result.current.firstRead).toBe(expected);
  });

  it("treats null and an empty list as answers, with their time", () => {
    expect(mount(idle(null)).result.current).toMatchObject({ data: null, updatedAt: 500, firstRead: false, error: null });
    expect(mount(idle<string[]>([])).result.current).toMatchObject({ data: [], updatedAt: 500 });
    expect(mount(idle(undefined)).result.current).toMatchObject({ data: undefined, updatedAt: null });
  });

  it("keeps content and its time through an ordinary failure, and names what failed", () => {
    const failed = refusal(503);
    const { result } = mount(idle(["work"], { error: failed }), "offline");
    expect(result.current).toMatchObject({ data: ["work"], updatedAt: 500, status: "offline", retry: null });
    expect(result.current.error).toEqual({ cause: failed, target } satisfies ReadError);
  });

  it("shows nothing in the very render that carries a refusal", () => {
    const { result, rerender } = mount(idle(["work"]));
    rerender({ source: idle(["work"], { error: refusal(403, "forbidden") }) });
    expect(result.current).toMatchObject({ data: undefined, updatedAt: null, firstRead: false });
  });

  it("shows nothing from an ended authorization even while its parent still passes the old reading", () => {
    const old = idle(["secret"]);
    const { result, rerender } = mount(old);
    act(() => revokeReadScope({ kind: "device", device: TOKYO }));
    expect(result.current.data).toBeUndefined();
    rerender({ source: { ...old, isFetching: true } });
    expect(result.current.data).toBeUndefined();
    rerender({ source: idle(["allowed again"], { dataUpdatedAt: 900 }) });
    expect(result.current).toMatchObject({ data: ["allowed again"], updatedAt: 900 });
  });

  it("returns the same object while nothing it reports has changed, including after another computer is revoked", () => {
    const refetch = vi.fn();
    const data = ["work"];
    const { result, rerender } = mount(idle(data, { refetch }));
    const first: ReadView<string[]> = result.current;
    rerender({ source: idle(data, { refetch }) });
    act(() => revokeReadScope({ kind: "device", device: OSAKA }));
    expect(result.current).toBe(first);
    first.retry!();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("does not call a list complete while a source is missing or nothing was read", () => {
    const list = (source: ReadSource<readonly string[]>, complete: boolean) => {
      const view: ReadList<string> = renderHook(() => useReadList(target, source, complete)).result.current;
      return view.complete;
    };
    expect(list(idle<string[]>([]), true)).toBe(true);
    expect(list(idle<string[]>([]), false)).toBe(false);
    expect(list(idle<string[]>(undefined), true)).toBe(false);
  });
});

describe("hubSource", () => {
  const step = (state: HubState, action: HubAction, now: number) => withReadTimes(state, reducer(state, action), action, now);

  it("dates a project by its own changes, not by sends, other projects or link changes", () => {
    let state: HubState = initialState;
    expect(hubSource(state, 1, state.pms)).toMatchObject({ data: undefined, isFetching: true });
    state = step(state, { type: "loaded", snapshot: { ...secretSnapshot("plan"), pms: [makePm({ id: 1 }), makePm({ id: 2 })] } }, 1_000);
    expect(hubSource(state, 1, state.pms)).toMatchObject({ data: state.pms, dataUpdatedAt: 1_000, isFetching: false });
    state = step(state, { type: "connection", status: "closed" } as unknown as HubAction, 1_500);
    state = step(state, { type: "change", change: changeOf(11, "pm.updated", { pm: makePm({ id: 2, name: "Second" }) }) }, 2_000);
    expect([1, 2].map((pmId) => hubSource(state, pmId, null).dataUpdatedAt)).toEqual([1_000, 2_000]);
    state = step(state, { type: "change", change: changeOf(12, "message.created", { message: makeMessage({ id: 90, text: "new" }) }) }, 3_000);
    expect([1, 2].map((pmId) => hubSource(state, pmId, null).dataUpdatedAt)).toEqual([3_000, 2_000]);
  });
});

describe("useDeviceRead", () => {
  it("is not writable for a computer nobody knows", () => {
    expect(renderHook(() => useDeviceRead(TOKYO)).result.current).toEqual({ status: "unreachable", lastOnlineAt: null, writable: false });
  });

  it("lets this computer be written to only while its own connection is open and up to date", async () => {
    const { store, start, answer, hold, take } = rig();
    await start();
    const local = () => store.reads.getState().get("")!;
    const socket = FakeWebSocket.instances.findLast((ws) => !ws.url.includes("/d/"))!;
    expect(local().writable).toBe(false);
    socket.open();
    await vi.waitFor(() => expect(local()).toMatchObject({ status: "online", writable: true }));

    const before = local();
    const osaka = store.reads.getState().get(OSAKA);
    socket.push(changeOf(11, "message.created", { message: makeMessage({ id: 90, text: "new" }) }));
    await vi.waitFor(() => expect(store.getSnapshot().devices[0]!.state.conversations[1]!.messages).toHaveLength(2));
    expect(local()).toBe(before);

    hold("/api/state");
    socket.push({ type: "resync" });
    await vi.waitFor(() => expect(local().writable).toBe(false));
    (await take("/api/state")).reply(secretSnapshot("local plan", { seq: 12 }));
    await vi.waitFor(() => expect(local().writable).toBe(true));
    answer("/api/state", secretSnapshot("local plan", { seq: 12 }));
    expect(store.reads.getState().get(OSAKA)).toBe(osaka);
    socket.drop();
    await vi.waitFor(() => expect(local().writable).toBe(false));
  });

  it("lets a remote computer be written to only once its own snapshot has answered, and not while it is being checked", async () => {
    const { store, start, socketOf, hold, take } = rig();
    await start();
    const tokyo = () => store.reads.getState().get(TOKYO)!;
    const seen = [tokyo().writable];
    onTestFinished(store.reads.subscribe((reads) => {
      const writable = reads.get(TOKYO)?.writable;
      if (writable !== undefined && writable !== seen.at(-1)) seen.push(writable);
    }));
    hold(`/d/${TOKYO}/api/state`);
    socketOf(TOKYO).accept();
    expect(tokyo()).toMatchObject({ status: "connecting", writable: false });
    socketOf(TOKYO).push(changeOf(11, "pm.updated", { pm: makePm({ id: 1, name: "renamed" }) }));
    const first = await take(`/d/${TOKYO}/api/state`);
    expect(tokyo().writable).toBe(false);
    first.reply(secretSnapshot("tokyo secret", { seq: 11 }));
    await vi.waitFor(() => expect(tokyo()).toMatchObject({ status: "online", writable: true }));

    socketOf(TOKYO).push({ type: "resync" });
    expect(tokyo()).toMatchObject({ status: "online", writable: false });
    (await take(`/d/${TOKYO}/api/state`)).reply(secretSnapshot("caught up", { seq: 12 }));
    await vi.waitFor(() => expect(tokyo().writable).toBe(true));
    expect(seen).toEqual([false, true, false, true]);
    store.setDevices([]);
    expect(store.reads.getState().has(TOKYO)).toBe(false);
  });
});
