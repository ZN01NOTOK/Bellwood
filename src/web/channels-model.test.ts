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
import { followComputers } from "./test-utils.ts";

const MAC = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
const OLD = "33333333-3333-4333-8333-333333333333";
followComputers(TOKYO);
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

  function legacyQuery(qc: QueryClient, key: string) {
    return qc.getQueryCache().find<FeishuStatusView>({ queryKey: feishuStatusKey(key), exact: false, predicate: (q) => q.queryKey.at(-1) === "legacy" });
  }

  function mount(initial: FeishuStatusView) {
    let server = initial;
    vi.spyOn(localClient, "fetchFeishuStatus").mockImplementation(async () => server);
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    const hook = renderHook(() => useFeishuChannels(null, null), { wrapper });
    const cached = () => legacyQuery(qc, LOCAL_DEVICE)?.state.data;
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

  it("keeps the save and its failure visible across a page change, then clears it on retry", async () => {
    const { qc, wrapper } = retainedQueries();
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const sent = deferred<void>();
    const denied = new Error("Unavailable");
    vi.spyOn(localClient, "postFeishuDisconnect").mockImplementationOnce(async () => {
      await sent.promise;
      throw denied;
    }).mockResolvedValue(status());
    const open = () => renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    const first = open();
    await waitFor(() => expect(first.result.current.view.local.phase).toBe("ready"));
    act(() => { void first.result.current.actions.disconnect(false); });
    first.unmount();
    const second = open();
    expect(second.result.current.actions.busy).toBe("disconnect");
    sent.resolve();
    await waitFor(() => expect(second.result.current.actions.errors.bot).toBe(denied));
    expect(second.result.current.actions.busy).toBeNull();
    await waitFor(() => expect(second.result.current.view.local.phase).toBe("ready"));
    await act(async () => { await second.result.current.actions.disconnect(false); });
    await waitFor(() => expect(second.result.current.actions.errors.bot).toBeUndefined());
    second.unmount();
    qc.clear();
  });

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
      expect(qc.getQueryCache().find({ queryKey: feishuStatusKey(LOCAL_DEVICE), exact: false })).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(qc.getQueryCache().find({ queryKey: feishuStatusKey(LOCAL_DEVICE), exact: false })).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains groups without treating an offline computer as ready, including after reopening", async () => {
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status({ hosting: false }));
    const remoteRead = vi.fn(async () => Response.json(status({ hosting: true })));
    vi.stubGlobal("fetch", remoteRead);
    const { qc, wrapper } = retainedQueries();
    const local = computer(MAC, "Mac", "online");
    const offline = computer(TOKYO, "Tokyo", "offline");
    const open = (initialProps: DeviceView) => renderHook((remote) => useFeishuChannels([local, remote], null, { keep: true }), { wrapper, initialProps });
    const first = open(computer(TOKYO, "Tokyo", "online"));
    await waitFor(() => expect(first.result.current.view.nodes[1]?.phase).toBe("ready"));
    first.rerender(offline);
    expect(first.result.current.view.bot?.hostKey).toBeNull();
    const cached = { phase: "offline", status: null, sync: "unknown", groups: [{ chatId: "oc_a" }] };
    expect(first.result.current.view.nodes[1]).toMatchObject(cached);
    first.unmount();
    const second = open(offline);
    expect(second.result.current.view.nodes[1]).toMatchObject(cached);
    expect(remoteRead).toHaveBeenCalledTimes(1);
    second.rerender(computer(TOKYO, "Tokyo", "online"));
    await waitFor(() => expect(second.result.current.view.bot?.hostKey).toBe(TOKYO));
    expect(second.result.current.view.nodes[1]?.phase).toBe("ready");
    second.unmount();
    qc.clear();
  });

  it.each([
    ["device_offline", 502, "offline"],
    ["forbidden_peer", 403, "needs_update"],
    ["unavailable", 503, "unavailable"],
    ["internal", 500, "error"],
    ["peer_unauthorized", 401, "error"],
  ] as const)("keeps only display data after a cached host returns %s until retry succeeds", async (code, http, phase) => {
    const { qc, wrapper } = retainedQueries();
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const local = status({ hosting: false, botName: "Local" });
    const remote = status({ hosting: true, state: "awaiting_owner", botName: "Remote" });
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(local);
    const writes: string[] = [];
    const refresh = deferred<Response>();
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") {
        writes.push(url);
        if (url.endsWith("/resync")) return Response.json(remote);
        if (url.endsWith("/policy")) return Response.json(remote.chats[0]);
        return Response.json({ code: "123456", expiresAt: 123 });
      }
      reads++;
      if (reads === 2) return refresh.promise;
      return Response.json(reads === 1 ? remote : { ...remote, botName: "Recovered" });
    }));
    const open = () => renderHook(() => useFeishuChannels(fleet, null, { keep: true }), { wrapper });
    const first = open();
    await waitFor(() => expect(first.result.current.view.bot?.hostKey).toBe(TOKYO));
    first.unmount();
    const second = open();
    const { result } = second;
    expect(result.current.view.nodes[1]?.groups).toHaveLength(1);
    expect(result.current.view.nodes[1]?.phase).toBe("loading");
    refresh.resolve(Response.json({ code }, { status: http }));
    await waitFor(() => expect(result.current.view.nodes[1]?.phase).toBe(phase));
    expect(result.current.view.nodes[1]).toMatchObject({ status: null, isHub: false, sync: "unknown" });
    expect(result.current.view.nodes[1]?.groups).toHaveLength(http === 401 || http === 403 ? 0 : 1);
    expect(result.current.view.bot).toMatchObject({ hostKey: null, status: { botName: "Local" } });
    await act(async () => {
      await result.current.actions.issueBindCode(TOKYO);
      result.current.actions.setPolicy(TOKYO, { pmId: 1, triggerMode: "auto" });
      result.current.actions.resync([TOKYO]);
    });
    expect(writes).toEqual([]);
    expect(reads).toBe(2);
    act(() => result.current.actions.retryNode(TOKYO));
    await waitFor(() => expect(result.current.view.bot?.status.botName).toBe("Recovered"));
    expect(result.current.view.bot?.hostKey).toBe(TOKYO);
    await act(async () => { await result.current.actions.issueBindCode(TOKYO); });
    act(() => result.current.actions.setPolicy(TOKYO, { pmId: 1, triggerMode: "auto" }));
    await waitFor(() => expect(reads).toBe(4));
    act(() => result.current.actions.resync([TOKYO]));
    await waitFor(() => expect(reads).toBe(5));
    expect(writes).toEqual(["bind-code", "chats/1/policy", "resync"].map((path) => `/d/${TOKYO}/api/feishu/${path}`));
    second.unmount();
    qc.clear();
  });

  it("does not extend a legacy query's lifetime when keep is used for the same computer", async () => {
    const { qc, wrapper } = retainedQueries();
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const kept = renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    await waitFor(() => expect(kept.result.current.view.local.phase).toBe("ready"));
    const legacy = renderHook(() => useFeishuChannels(null, null), { wrapper });
    await waitFor(() => expect(legacy.result.current.view.local.phase).toBe("ready"));
    expect(legacyQuery(qc, LOCAL_DEVICE)?.state.data).toBeDefined();
    legacy.unmount();
    await waitFor(() => expect(legacyQuery(qc, LOCAL_DEVICE)?.state.data).toBeUndefined());
    expect(kept.result.current.view.local.groups).toHaveLength(1);
    kept.unmount();
    qc.clear();
  });

  it("forgets dormant groups when the legacy reader sees removal and the same device ID returns", async () => {
    const { qc, wrapper } = retainedQueries();
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const account = signedIn([MAC, TOKYO], null);
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const read = vi.fn<() => Promise<Response>>().mockImplementation(async () => Response.json(status()));
    vi.stubGlobal("fetch", read);
    const open = (keep: boolean) => renderHook((devices) => useFeishuChannels(devices, account, { keep }), { wrapper, initialProps: fleet });
    const retained = open(true);
    await waitFor(() => expect(retained.result.current.view.nodes[1]?.groups).toHaveLength(1));
    retained.unmount();
    const legacy = open(false);
    await waitFor(() => expect(legacy.result.current.view.nodes[1]?.groups).toHaveLength(1));
    legacy.rerender(fleet.slice(0, 1));
    legacy.unmount();
    read.mockImplementation(async () => Response.json({ code: "unavailable" }, { status: 503 }));
    const again = open(true);
    await waitFor(() => expect(again.result.current.view.nodes[1]?.phase).toBe("unavailable"));
    expect(again.result.current.view.nodes[1]?.groups).toHaveLength(0);
    expect(again.result.current.view.local.groups).toHaveLength(1);
    again.unmount();
    qc.clear();
  });

  it("revokes the retained sibling when a legacy write is denied after its query was collected", async () => {
    const { qc, wrapper } = retainedQueries();
    const host = status({ hosting: true, state: "awaiting_owner" });
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValueOnce(host).mockResolvedValueOnce(host)
      .mockRejectedValue(failed("unavailable", 503).error);
    const write = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => write.promise));
    const open = (keep: boolean) => renderHook(() => useFeishuChannels(null, null, { keep }), { wrapper });
    const retained = open(true);
    await waitFor(() => expect(retained.result.current.view.local.groups).toHaveLength(1));
    retained.unmount();
    const legacy = open(false);
    await waitFor(() => expect(legacy.result.current.view.local.groups).toHaveLength(1));
    let issued!: ReturnType<typeof legacy.result.current.actions.issueBindCode>;
    act(() => { issued = legacy.result.current.actions.issueBindCode(LOCAL_DEVICE); });
    legacy.unmount();
    await waitFor(() => expect(legacyQuery(qc, LOCAL_DEVICE)).toBeUndefined());
    write.resolve(Response.json({ code: "peer_unauthorized" }, { status: 401 }));
    expect(await issued).toBeNull();
    const again = open(true);
    await waitFor(() => expect(again.result.current.view.local.phase).toBe("unavailable"));
    expect(again.result.current.view.local.groups).toHaveLength(0);
    again.unmount();
    qc.clear();
  });

  it.each([
    [false, 401, "peer_unauthorized", 0],
    [true, 401, "peer_unauthorized", 0],
    [false, 403, "forbidden_peer", 0],
    [false, 404, "device_not_found", 0],
    [false, 503, "unavailable", 1],
    [true, 503, "unavailable", 1],
    [true, 502, "device_offline", 1],
  ] as const)("shares access but not lifetime across readers (concurrent=%s, HTTP %s)", async (concurrent, http, code, count) => {
    const { qc, wrapper } = retainedQueries();
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const account = signedIn([MAC, TOKYO], null);
    const next = deferred<Response>();
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const read = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(status({ hosting: true })))
      .mockResolvedValueOnce(Response.json({ code }, { status: http }))
      .mockReturnValue(next.promise);
    vi.stubGlobal("fetch", read);
    const open = (keep: boolean) => renderHook(() => useFeishuChannels(fleet, account, { keep }), { wrapper });
    const first = open(true);
    await waitFor(() => expect(first.result.current.view.nodes[1]?.groups).toHaveLength(1));
    const groups = first.result.current.view.local.groups;
    if (!concurrent) first.unmount();
    const legacy = open(false);
    await waitFor(() => expect(legacy.result.current.fetching).toBe(false));
    expect(read).toHaveBeenCalledTimes(2);
    if (concurrent) {
      expect(first.result.current.view.nodes[1]?.groups).toHaveLength(count);
      expect(first.result.current.view.local.groups).toBe(groups);
      first.unmount();
    }
    legacy.unmount();
    const again = open(true);
    const sizes = () => again.result.current.view.nodes.map((node) => node.groups.length);
    expect(sizes()).toEqual([1, count]);
    next.resolve(Response.json({ code: "unavailable" }, { status: 503 }));
    await waitFor(() => expect(again.result.current.fetching).toBe(false));
    expect(sizes()).toEqual([1, count]);
    again.unmount();
    qc.clear();
  });

  it.each([true, false])("rejects a sibling reader's old GET and binding after recovery (first keep=%s)", async (keep) => {
    const { qc, wrapper } = retainedQueries();
    const host = status({ hosting: true, state: "awaiting_owner" });
    const old = deferred<FeishuStatusView>();
    const bind = deferred<{ code: string; expiresAt: number }>();
    const read = vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValueOnce(host).mockReturnValueOnce(old.promise)
      .mockRejectedValueOnce(failed("peer_unauthorized", 401).error).mockResolvedValue({ ...host, botName: "Recovered", chats: [] });
    vi.spyOn(localClient, "postFeishuBindCode").mockReturnValue(bind.promise);
    const open = (mode: boolean) => renderHook(() => useFeishuChannels(null, null, { keep: mode }), { wrapper });
    const first = open(keep);
    const current = () => first.result.current;
    await waitFor(() => expect(current().view.local.groups).toHaveLength(1));
    let issued!: ReturnType<typeof first.result.current.actions.issueBindCode>;
    act(() => { issued = current().actions.issueBindCode(LOCAL_DEVICE); });
    act(() => current().actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const second = open(!keep);
    await waitFor(() => expect(second.result.current.view.local.phase).toBe("error"));
    expect(current().view.local.groups).toHaveLength(0);
    expect(current().view.bot).toBeNull();
    second.unmount();
    act(() => current().actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(current().view.bot?.status.botName).toBe("Recovered"));
    await act(async () => {
      old.resolve(host);
      bind.resolve({ code: "123456", expiresAt: 123 });
      expect(await issued).toBeNull();
    });
    expect(current().view.local.groups).toHaveLength(0);
    expect(current().view.bot?.status.botName).toBe("Recovered");
    first.unmount();
    qc.clear();
  });

  it.each(["account", "fingerprint"])("isolates a delayed denial after changing %s", async (change) => {
    const { qc, wrapper } = retainedQueries();
    const account = signedIn([MAC, TOKYO], null);
    if (account.state !== "signed_in") throw new Error("Expected a signed-in fixture");
    const local = computer(MAC, "Mac", "online");
    const peer = computer(TOKYO, "Tokyo", "online");
    const replacement = change === "fingerprint" ? { ...peer, info: { ...peer.info, fingerprint: FP } } : peer;
    const session = change === "account" ? { ...account, accountId: "acct_22222222222222222222222222" as AccountId } : account;
    const denial = deferred<Response>();
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(denial.promise).mockResolvedValueOnce(Response.json(status())));
    const prior = renderHook(() => useFeishuChannels([local, peer], account), { wrapper });
    const fresh = renderHook(() => useFeishuChannels([local, replacement], session, { keep: true }), { wrapper });
    await waitFor(() => expect(fresh.result.current.view.nodes[1]?.phase).toBe("ready"));
    const groups = fresh.result.current.view.nodes[1]?.groups;
    denial.resolve(Response.json({ code: "peer_unauthorized" }, { status: 401 }));
    await waitFor(() => expect(prior.result.current.view.nodes[1]?.phase).toBe("error"));
    expect(fresh.result.current.view.nodes[1]?.groups).toBe(groups);
    expect(fresh.result.current.view.nodes[1]?.phase).toBe("ready");
    prior.unmount();
    fresh.unmount();
    qc.clear();
  });

  it("does not treat lost access during owner binding as a completed setup or retain the groups after closing", async () => {
    const { qc, wrapper } = retainedQueries();
    const read = vi.spyOn(localClient, "fetchFeishuStatus")
      .mockResolvedValueOnce(status({ state: "awaiting_owner", hosting: true }))
      .mockRejectedValue(failed("peer_unauthorized", 401).error);
    const hook = renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    await waitFor(() => expect(hook.result.current.view.local.groups).toHaveLength(1));
    act(() => hook.result.current.actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(hook.result.current.view.local.phase).toBe("error"));
    expect(hook.result.current.view.local.groups).toHaveLength(0);
    expect(hook.result.current.view.bot).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
    hook.unmount();
    expect(qc.getQueriesData({ queryKey: feishuStatusKey(LOCAL_DEVICE) })).toHaveLength(0);
  });

  it.each([
    ["peer_unauthorized", 401, 0],
    ["forbidden_peer", 403, 1],
  ] as const)("rechecks read access after a binding request returns %s", async (code, http, count) => {
    const { qc, wrapper } = retainedQueries();
    const read = vi.spyOn(localClient, "fetchFeishuStatus")
      .mockResolvedValueOnce(status({ hosting: true, state: "awaiting_owner" }))
      .mockRejectedValue(failed("unavailable", 503).error);
    vi.spyOn(localClient, "postFeishuBindCode").mockRejectedValue(failed(code, http).error);
    const hook = renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    await waitFor(() => expect(hook.result.current.view.local.groups).toHaveLength(1));
    await act(async () => { await hook.result.current.actions.issueBindCode(LOCAL_DEVICE); });
    await waitFor(() => expect(hook.result.current.view.local.phase).toBe("unavailable"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.result.current.view.local.groups).toHaveLength(count);
    hook.unmount();
    qc.clear();
  });

  it("honors a pending write's authorization failure across a transient read failure", async () => {
    const { qc, wrapper } = retainedQueries();
    const write = deferred<Response>();
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const read = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(status()))
      .mockImplementation(async () => Response.json({ code: "unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", vi.fn((url: string) => url.endsWith("/resync") ? write.promise : read()));
    const hook = renderHook(() => useFeishuChannels(fleet, null, { keep: true }), { wrapper });
    const current = () => hook.result.current;
    await waitFor(() => expect(current().view.nodes[1]?.phase).toBe("ready"));
    act(() => current().actions.resync([TOKYO]));
    act(() => current().actions.retryNode(TOKYO));
    await waitFor(() => expect(current().view.nodes[1]?.phase).toBe("unavailable"));
    expect(current().view.nodes[1]?.groups).toHaveLength(1);
    write.resolve(Response.json({ code: "peer_unauthorized" }, { status: 401 }));
    await waitFor(() => expect(current().actions.busy).toBeNull());
    expect(current().view.nodes[1]?.groups).toHaveLength(0);
    hook.unmount();
    qc.clear();
  });

  it.each([
    ["peer_unauthorized", 401, 0],
    ["forbidden", 403, 0],
    ["forbidden_peer", 403, 0],
    ["device_not_found", 404, 0],
    ["not_found", 404, 1],
    ["device_offline", 502, 1],
    ["unavailable", 503, 1],
  ] as const)("retains only authorized groups after %s, an outage, reconnect and reopen", async (code, http, count) => {
    const { qc, wrapper } = retainedQueries();
    const local = computer(MAC, "Mac", "online");
    const remote = computer(TOKYO, "Tokyo", "online");
    const recovery = deferred<Response>();
    const read = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(status()))
      .mockResolvedValueOnce(Response.json({ code }, { status: http }))
      .mockImplementation(async () => Response.json({ code: "unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", read);
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    const open = () => renderHook((peer) => useFeishuChannels([local, peer], null, { keep: true }), { wrapper, initialProps: remote });
    const hook = open();
    const peer = () => hook.result.current.view.nodes[1]!;
    await waitFor(() => expect(peer().groups).toHaveLength(1));
    const localGroups = hook.result.current.view.local.groups;
    const retry = async (calls: number) => {
      act(() => hook.result.current.actions.retryNode(TOKYO));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(hook.result.current.fetching).toBe(false));
    };
    await retry(2);
    expect(peer().groups).toHaveLength(count);
    await retry(3);
    expect(peer().phase).toBe("unavailable");
    expect(peer().groups).toHaveLength(count);
    expect(qc.getQueriesData<FeishuStatusView>({ queryKey: feishuStatusKey(TOKYO) }).some(([, value]) => value?.chats.length)).toBe(count === 1);
    hook.rerender(computer(TOKYO, "Tokyo", "offline"));
    expect(peer().groups).toHaveLength(count);
    hook.rerender(remote);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(hook.result.current.fetching).toBe(false));
    expect(peer().groups).toHaveLength(count);
    expect(hook.result.current.view.local.groups).toBe(localGroups);
    hook.unmount();
    read.mockReturnValueOnce(recovery.promise);
    const reopened = open();
    expect(reopened.result.current.view.nodes[1]?.groups).toHaveLength(count);
    recovery.resolve(Response.json(status({ chats: [] })));
    await waitFor(() => expect(reopened.result.current.view.nodes[1]?.phase).toBe("ready"));
    expect(reopened.result.current.view.nodes[1]?.groups).toHaveLength(0);
    reopened.unmount();
    qc.clear();
  });

  it("rejects a binding code and a late read from before a denial even after the same host recovers", async () => {
    const { qc, wrapper } = retainedQueries();
    const host = status({ hosting: true, state: "awaiting_owner" });
    const late = deferred<FeishuStatusView>();
    const bind = deferred<{ code: string; expiresAt: number }>();
    const read = vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValueOnce(host).mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(failed("peer_unauthorized", 401).error).mockResolvedValue(host);
    vi.spyOn(localClient, "postFeishuBindCode").mockReturnValue(bind.promise);
    const hook = renderHook(() => useFeishuChannels(null, null, { keep: true }), { wrapper });
    const current = () => hook.result.current;
    await waitFor(() => expect(current().view.local.phase).toBe("ready"));
    let issued!: ReturnType<typeof hook.result.current.actions.issueBindCode>;
    act(() => { issued = current().actions.issueBindCode(LOCAL_DEVICE); });
    act(() => current().actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    act(() => current().actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(current().view.local.phase).toBe("error"));
    await act(async () => { late.resolve(host); await late.promise; });
    expect(current().view.local.groups).toHaveLength(0);
    act(() => current().actions.retryNode(LOCAL_DEVICE));
    await waitFor(() => expect(current().view.local.groups).toHaveLength(1));
    await act(async () => {
      bind.resolve({ code: "123456", expiresAt: 123 });
      expect(await issued).toBeNull();
    });
    hook.unmount();
    qc.clear();
  });

  it("keeps an authoritative holder in the order but drops its binding authority when it disconnects", async () => {
    const { qc, wrapper } = retainedQueries();
    const account = signedIn([TOKYO, MAC], TOKYO);
    const local = computer(MAC, "Mac", "online");
    const delayed = deferred<Response>();
    const bind = vi.fn(() => delayed.promise);
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status({ hosting: true }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/bind-code") ? bind() : Response.json(status({ state: "awaiting_owner" }))));
    const hook = renderHook((remote) => useFeishuChannels([local, remote], account, { keep: true }), {
      wrapper, initialProps: computer(TOKYO, "Tokyo", "online"),
    });
    await waitFor(() => expect(hook.result.current.view.bot?.hostKey).toBe(TOKYO));
    const actions = hook.result.current.actions;
    let issued!: ReturnType<typeof actions.issueBindCode>;
    act(() => { issued = actions.issueBindCode(TOKYO); });
    expect(bind).toHaveBeenCalledTimes(1);
    hook.rerender(computer(TOKYO, "Tokyo", "offline"));
    expect(hook.result.current.view.hubOrder?.[0]?.isHub).toBe(true);
    expect(hook.result.current.view.bot?.hostKey).toBeNull();
    await act(async () => {
      delayed.resolve(Response.json({ code: "123456", expiresAt: 123 }));
      expect(await issued).toBeNull();
      expect(await actions.issueBindCode(TOKYO)).toBeNull();
    });
    expect(bind).toHaveBeenCalledTimes(1);
    hook.unmount();
    qc.clear();
  });

  it("drops retained groups when a device is removed or the account changes", async () => {
    const { qc, wrapper } = retainedQueries();
    const fleet = [computer(MAC, "Mac", "online"), computer(TOKYO, "Tokyo", "online")];
    const account = signedIn([MAC, TOKYO], null);
    vi.spyOn(localClient, "fetchFeishuStatus").mockResolvedValue(status());
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(status())));
    const hook = renderHook(({ devices, session }) => useFeishuChannels(devices, session, { keep: true }), {
      wrapper, initialProps: { devices: fleet, session: account },
    });
    await waitFor(() => expect(hook.result.current.view.nodes.every((n) => n.phase === "ready")).toBe(true));
    hook.rerender({ devices: fleet.slice(0, 1), session: account });
    expect(qc.getQueriesData({ queryKey: feishuStatusKey(TOKYO) })).toHaveLength(0);
    hook.rerender({ devices: fleet.slice(0, 1), session: { state: "signed_out", lastError: null } });
    expect(hook.result.current.view.local.groups).toHaveLength(0);
    expect(qc.getQueriesData({ queryKey: feishuStatusKey(LOCAL_DEVICE) })).toHaveLength(1);
    hook.unmount();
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
    await waitFor(() => expect(legacyQuery(qc, TOKYO)).toBeUndefined());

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
    expect(legacyQuery(qc, TOKYO)?.state.data?.state).toBe("unconfigured");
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
    await waitFor(() => expect(legacyQuery(qc, TOKYO)).toBeUndefined());

    connected = false;
    pendingDisconnect.resolve(Response.json(unconfigured));
    await disconnectDone;

    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    staleResync.resolve(Response.json(status({ hosting: true })));
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ACCOUNT_QUERY_KEY }));

    expect(legacyQuery(qc, TOKYO)?.state.data).toBeUndefined();
    const reopened = renderHook(() => useFeishuChannels(fleet, null), { wrapper });
    await waitFor(() => expect(reopened.result.current.view.nodes[1]?.phase).toBe("ready"));
    expect(reopened.result.current.view.bot?.status.state).toBe("unconfigured");
  });
});
