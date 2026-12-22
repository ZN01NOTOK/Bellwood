import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeishuStatusView } from "../shared/feishu.ts";
import type { AccountId, AccountStatusView, DeviceFingerprint, DeviceInfo } from "../shared/index.ts";
import { channelsViewOf, feishuStatusKey, useFeishuChannels, type NodeResult } from "./channels-model.ts";
import { ApiError, localClient } from "./client.ts";
import { LOCAL_DEVICE, type DeviceView } from "./devices.ts";
import { ACCOUNT_QUERY_KEY, queryClient } from "./query-client.ts";
import { initialState } from "./state.ts";

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";
const FP = "a".repeat(64) as DeviceFingerprint;

function computer(id: string, name: string, status: DeviceView["status"]): DeviceView {
  const self = id === MAC;
  const info: DeviceInfo = { id, name, platform: "darwin", self, online: status === "online", link: self ? "local" : "relay", fingerprint: null };
  return { key: self ? "" : id, info, state: initialState, status, lastOnlineAt: 1_000 };
}

function status(over: Partial<FeishuStatusView> = {}): FeishuStatusView {
  return {
    state: "connected",
    brand: "feishu",
    appId: "cli_one",
    botName: "Bot",
    ownerOpenId: "ou_owner",
    ownerName: "Alex",
    registration: null,
    missing: [],
    lastError: null,
    chats: [
      { chatId: "oc_a", target: { kind: "pm", pmId: 1 }, name: "A", mode: "group", triggerMode: "auto", guestTier: "observer", guestCount: 0, archived: false },
      { chatId: "oc_b", target: { kind: "pm", pmId: 2 }, name: "B", mode: "group", triggerMode: "auto", guestTier: "observer", guestCount: 0, archived: true },
    ],
    ...over,
  } as FeishuStatusView;
}

const signedIn = (centerPriority: string[], feishuHolder: string | null): AccountStatusView => ({
  state: "signed_in",
  login: { provider: "github", userId: "1", login: "alice" },
  accountId: "acct_abcdefghijklmnopqrstuvwxyz" as AccountId,
  relayUrl: "https://relay.test",
  relay: "connected",
  devices: [{ id: OLD, name: "Old PC", platform: "win32", fingerprint: FP, self: false, online: false, link: null, lastSeenAt: 1 }],
  approvals: [],
  centerPriority,
  feishuHolder,
});

const ok = (data: FeishuStatusView): NodeResult => ({ data, error: null });
const failed = (code: string, httpStatus: number): NodeResult => ({ data: undefined, error: new ApiError(httpStatus, { code: code as ApiError["code"], text: code, raw: code }) });

it("keeps a single computer free of hub ranks and reads its own hub status", () => {
  const view = channelsViewOf([computer(MAC, "Mac", "online")], [ok(status())], null);
  expect(view.multiDevice).toBe(false);
  expect(view.hubOrder).toBeNull();
  expect(view.bot?.hostKey).toBe("");
  expect(view.local.groups.map((g) => g.name)).toEqual(["A"]);
});

it("degrades each computer on its own and follows the account's hub", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online"), computer(OLD, "Old PC", "offline")];
  const results = [ok(status({ hosting: false })), failed("forbidden_peer", 403), { data: undefined, error: null }];
  const view = channelsViewOf(computers, results, signedIn([TOKYO, MAC, OLD], MAC));
  expect(view.nodes.map((n) => n.phase)).toEqual(["ready", "needs_update", "offline"]);
  expect(view.bot?.hostKey).toBe("");
  expect(view.bot?.canManageGroups).toBe(true);
  expect(view.hasOfflineComputers).toBe(true);
  expect(view.hubOrder?.map((r) => [r.rank, r.name, r.isHub])).toEqual([[1, "Tokyo", false], [2, "Mac", true], [3, "Old PC", false]]);
});

it("marks computers that lag behind the account's bot", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online"), computer(OLD, "Old PC", "online")];
  const results = [ok(status({ hosting: true })), ok(status({ hosting: false, appId: null })), ok(status({ hosting: false, ownerOpenId: "ou_other" as FeishuStatusView["ownerOpenId"] }))];
  const view = channelsViewOf(computers, results, signedIn([MAC, TOKYO, OLD], null));
  expect(view.bot?.hostKey).toBe("");
  expect(view.nodes.map((n) => n.sync)).toEqual(["in_sync", "unconfigured", "out_of_sync"]);
});

it("marks the computer that hosts the bot as the hub in the order when the account has not named one", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
  const view = channelsViewOf(computers, [ok(status({ hosting: true })), ok(status({ hosting: false }))], signedIn([TOKYO, MAC], null));
  expect(view.nodes.map((n) => n.isHub)).toEqual([true, false]);
  expect(view.hubOrder?.map((r) => [r.name, r.isHub])).toEqual([["Tokyo", false], ["Mac", true]]);
});

it("lists every computer's status without an order when the account is unavailable", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
  const view = channelsViewOf(computers, [ok(status({ hosting: true })), failed("forbidden_peer", 403)], null);
  expect(view.hubOrder?.map((r) => [r.rank, r.name, r.isHub, r.node?.phase])).toEqual([[null, "Mac", true, "ready"], [null, "Tokyo", false, "needs_update"]]);
  expect(view.priority).toEqual([]);
});

it("waits for a hub before offering an owner binding code", () => {
  const computers = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
  const pending = status({ state: "awaiting_owner", ownerOpenId: null, ownerName: null, hosting: false });
  expect(channelsViewOf(computers, [ok(pending), ok(pending)], signedIn([MAC, TOKYO], null)).bot?.hostKey).toBeNull();
  expect(channelsViewOf(computers, [ok(pending), ok(pending)], signedIn([MAC, TOKYO], TOKYO)).bot?.hostKey).toBe(TOKYO);
});

describe("Feishu status queries and writes", () => {
  const unconfigured = status({ state: "unconfigured", appId: null, botName: null, ownerOpenId: null, ownerName: null, chats: [] });
  const registering = status({ ...unconfigured, state: "registering", registration: { url: "https://example.org/r", expiresAt: Date.now() + 60_000 } });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function mount(initial: FeishuStatusView) {
    let server = initial;
    vi.spyOn(localClient, "fetchFeishuStatus").mockImplementation(async () => server);
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const hook = renderHook(() => useFeishuChannels(null, null), { wrapper });
    const cached = () => qc.getQueryData<FeishuStatusView>(feishuStatusKey(LOCAL_DEVICE));
    return { ...hook, cached, setServer: (next: FeishuStatusView) => (server = next) };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function retainedQueries() {
    const qc = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    return { qc, wrapper };
  }

  it("shows groups immediately, rechecks on reopening and drops them after five idle minutes", async () => {
    const next = deferred<FeishuStatusView>();
    const read = vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValueOnce(status()).mockReturnValue(next.promise);
    const { qc, wrapper } = retainedQueries();
    const open = () => renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    const first = open();
    await waitFor(() => expect(first.result.current.view.local.groups).toHaveLength(1));
    first.unmount();
    const second = open();
    expect(second.result.current.view.local.groups).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);
    next.resolve(status({ chats: [] }));
    await waitFor(() => expect(second.result.current.view.local.groups).toHaveLength(0));
    vi.useFakeTimers();
    try {
      second.unmount();
      vi.advanceTimersByTime(5 * 60_000 - 1);
      expect(qc.getQueryData(feishuStatusKey(LOCAL_DEVICE))).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(qc.getQueryData(feishuStatusKey(LOCAL_DEVICE))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains groups without treating an offline computer as ready, including after reopening", async () => {
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const remoteRead = vi.fn(async () => Response.json(status()));
    vi.stubGlobal("fetch", remoteRead);
    const { qc, wrapper } = retainedQueries();
    const local = computer(MAC, "Mac", "online");
    const offline = computer(TOKYO, "Tokyo", "offline");
    const open = (initialProps: DeviceView) => renderHook((remote) => useFeishuChannels([local, remote], null, { keep: true }), { wrapper, initialProps });
    const first = open(computer(TOKYO, "Tokyo", "online"));
    await waitFor(() => expect(first.result.current.view.nodes[1]?.phase).toBe("ready"));
    first.rerender(offline);
    const cached = { phase: "offline", status: null, sync: "unknown", groups: [{ chatId: "oc_a" }] };
    expect(first.result.current.view.nodes[1]).toMatchObject(cached);
    first.unmount();
    const second = open(offline);
    expect(second.result.current.view.nodes[1]).toMatchObject(cached);
    expect(remoteRead).toHaveBeenCalledTimes(1);
    second.rerender(computer(TOKYO, "Tokyo", "online"));
    await waitFor(() => expect(remoteRead).toHaveBeenCalledTimes(2));
    expect(second.result.current.view.nodes[1]?.phase).toBe("ready");
    second.unmount();
    qc.clear();
  });

  it("keeps a disconnect when a resync sent before it answers late", async () => {
    const { result, cached, setServer } = mount(status());
    await waitFor(() => expect(result.current.view.local.status?.state).toBe("connected"));
    const resync = deferred<FeishuStatusView>();
    vi.spyOn(localClient, "postFeishuResync").mockReturnValue(resync.promise);
    vi.spyOn(localClient, "postFeishuDisconnect").mockImplementation(async () => setServer(unconfigured));
    act(() => result.current.actions.resync([LOCAL_DEVICE]));
    await act(() => result.current.actions.disconnect(false));
    await waitFor(() => expect(result.current.view.local.status?.state).toBe("unconfigured"));
    await act(async () => {
      resync.resolve(status());
      await resync.promise;
    });
    expect(cached()?.state).toBe("unconfigured");
    expect(result.current.view.local.status?.state).toBe("unconfigured");
  });

  it("keeps the newer of two overlapping changes made on this computer", async () => {
    const { result, cached, setServer } = mount(unconfigured);
    await waitFor(() => expect(result.current.view.local.status?.state).toBe("unconfigured"));
    const cancel = deferred<FeishuStatusView>();
    vi.spyOn(localClient, "deleteFeishuRegistration").mockReturnValue(cancel.promise);
    vi.spyOn(localClient, "postFeishuRegistration").mockImplementation(async () => setServer(registering));
    act(() => result.current.actions.cancelRegistration());
    act(() => result.current.actions.startRegistration());
    await waitFor(() => expect(result.current.view.local.status?.state).toBe("registering"));
    await act(async () => {
      cancel.resolve(unconfigured);
      await cancel.promise;
      // Read before the trailing refetch lands so a transient stale write cannot hide behind it.
      expect(cached()?.state).toBe("registering");
    });
    await waitFor(() => expect(result.current.view.local.status?.state).toBe("registering"));
  });

  it("refetches instead of writing a resync that a group policy change overtook", async () => {
    const before = status();
    const after = status({ chats: before.chats.map((chat) => ({ ...chat, guestTier: "collaborator" as const })) });
    const { result, cached, setServer } = mount(before);
    await waitFor(() => expect(result.current.view.local.status).toBe(before));
    const resync = deferred<FeishuStatusView>();
    vi.spyOn(localClient, "postFeishuResync").mockReturnValue(resync.promise);
    const policy = vi.spyOn(localClient, "putFeishuChatPolicy").mockImplementation(async () => {
      setServer(after);
      return after.chats[0]!;
    });
    act(() => result.current.actions.resync([LOCAL_DEVICE]));
    act(() => result.current.actions.setPolicy(LOCAL_DEVICE, { pmId: 1, guestTier: "collaborator" }));
    await waitFor(() => expect(policy).toHaveBeenCalled());
    await waitFor(() => expect(cached()).toEqual(after));
    await act(async () => {
      resync.resolve(before);
      await resync.promise;
    });
    expect(cached()).toEqual(after);
  });

  it("blocks a stale resync from overwriting the state fetched by retryNode", async () => {
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const staleResync = deferred<Response>();
    let tokyoReply: () => Response = () => Response.json(status({ hosting: true }));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && path === "/api/feishu") return Response.json(status({ hosting: false }));
      if (method === "GET" && path === `/d/${TOKYO}/api/feishu`) return tokyoReply();
      if (method === "POST" && path === `/d/${TOKYO}/api/feishu/resync`) return staleResync.promise;
      throw new Error(`Unexpected ${method} ${path}`);
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const first = renderHook(() => useFeishuChannels(fleet, null), { wrapper });
    await waitFor(() => expect(first.result.current.view.nodes[1]?.phase).toBe("ready"));

    act(() => first.result.current.actions.resync([TOKYO]));
    first.unmount();
    await waitFor(() => expect(qc.getQueryCache().find({ queryKey: feishuStatusKey(TOKYO), exact: true })).toBeUndefined());

    tokyoReply = () => Response.json({ code: "internal" }, { status: 500 });
    const second = renderHook(() => useFeishuChannels(fleet, null), { wrapper });
    await waitFor(() => expect(second.result.current.view.nodes[1]?.phase).toBe("error"));

    tokyoReply = () => Response.json(unconfigured);
    act(() => second.result.current.actions.retryNode(TOKYO));
    await waitFor(() => expect(second.result.current.view.nodes[1]?.status?.state).toBe("unconfigured"));

    await act(async () => {
      staleResync.resolve(Response.json(status({ hosting: true })));
      await staleResync.promise;
    });
    expect(qc.getQueryData<FeishuStatusView>(feishuStatusKey(TOKYO))?.state).toBe("unconfigured");
    expect(second.result.current.view.nodes[1]?.status?.state).toBe("unconfigured");
  });

  it("blocks a late remote resync after disconnect even when unmount already collected the remote query", async () => {
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const staleResync = deferred<Response>();
    const pendingDisconnect = deferred<Response>();
    let connected = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && path === "/api/feishu") return Response.json(connected ? status({ hosting: false }) : unconfigured);
      if (method === "GET" && path === `/d/${TOKYO}/api/feishu`) return Response.json(connected ? status({ hosting: true }) : unconfigured);
      if (method === "POST" && path === `/d/${TOKYO}/api/feishu/resync`) return staleResync.promise;
      if (method === "POST" && path === "/api/feishu/disconnect") return pendingDisconnect.promise;
      throw new Error(`Unexpected ${method} ${path}`);
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const first = renderHook(() => useFeishuChannels(fleet, null), { wrapper });
    await waitFor(() => expect(first.result.current.view.nodes[1]?.status?.state).toBe("connected"));

    act(() => first.result.current.actions.resync([TOKYO]));
    let disconnectDone!: Promise<boolean>;
    act(() => {
      disconnectDone = first.result.current.actions.disconnect(false);
    });
    // Closing Channels drops the unobserved gcTime: 0 remote entry from QueryCache before disconnect finishes.
    first.unmount();
    await waitFor(() => expect(qc.getQueryCache().find({ queryKey: feishuStatusKey(TOKYO), exact: true })).toBeUndefined());

    connected = false;
    pendingDisconnect.resolve(Response.json(unconfigured));
    await disconnectDone;

    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    staleResync.resolve(Response.json(status({ hosting: true })));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ACCOUNT_QUERY_KEY }));

    expect(qc.getQueryData<FeishuStatusView>(feishuStatusKey(TOKYO))).toBeUndefined();
    const reopened = renderHook(() => useFeishuChannels(fleet, null), { wrapper });
    await waitFor(() => expect(reopened.result.current.view.nodes[1]?.phase).toBe("ready"));
    expect(reopened.result.current.view.bot?.status.state).toBe("unconfigured");
  });
});
