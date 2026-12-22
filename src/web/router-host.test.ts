// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountStatusView, DeviceId, RouterCommandRecord } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { LOCAL_DEVICE, type DeviceStatus, type DeviceView } from "./devices.ts";
import { ROUTER_HOST_FAILOVER_GRACE_MS } from "./limits.ts";
import { useRouterCommands } from "./router-commands.ts";
import { selectRouterHost, useRouterHost } from "./router-host.ts";
import { turnEntryOfCommand } from "./router-stream.ts";
import { initialState } from "./state.ts";
import { resetQueryClient } from "./query-client.ts";

const LOCAL_ID = "00000000-0000-4000-8000-000000000001" as DeviceId;
const TOKYO_ID = "00000000-0000-4000-8000-000000000002" as DeviceId;
const OSAKA_ID = "00000000-0000-4000-8000-000000000003" as DeviceId;

function deviceView(
  key: string,
  id: DeviceId,
  name: string,
  opts: { online?: boolean; status?: DeviceStatus; ready?: boolean } = {},
): DeviceView {
  const self = key === LOCAL_DEVICE;
  const state = { ...initialState, phase: opts.ready === false ? ("loading" as const) : ("ready" as const) };
  return {
    key,
    info: { id, name, platform: "darwin", self, online: opts.online ?? true, link: self ? "local" : "lan", fingerprint: null },
    status: opts.status ?? "online",
    state,
    lastOnlineAt: 1,
  };
}

function signedInAccount(overrides: Partial<Extract<AccountStatusView, { state: "signed_in" }>> = {}): AccountStatusView {
  return {
    state: "signed_in",
    login: { provider: "github", userId: "1", login: "alice" },
    accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa" as never,
    relayUrl: "https://relay.example",
    relay: "connected",
    devices: [],
    approvals: [],
    centerPriority: [TOKYO_ID, LOCAL_ID, OSAKA_ID],
    feishuHolder: null,
    ...overrides,
  };
}

afterEach(() => {
  resetQueryClient();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("selectRouterHost", () => {
  it("degrades immediately to LOCAL_DEVICE with multiDevice=false when standalone or unmanaged", () => {
    const local = deviceView(LOCAL_DEVICE, LOCAL_ID, "LocalMac");
    const result = selectRouterHost({
      managed: false,
      devices: [local],
      selfId: LOCAL_ID,
      account: null,
      accountLoadError: null,
      accountGraceExpired: false,
      graceExpiredFor: null,
    });
    expect(result.host.key).toBe(LOCAL_DEVICE);
    expect(result.host.multiDevice).toBe(false);
    expect(result.host.resolving).toBe(false);
    expect(result.host.ready).toBe(true);
    expect(result.waitingForAccount).toBe(false);
  });

  it("holds resolving=true during initial account fetch when a reachable remote exists, then falls back after grace timeout", () => {
    const local = deviceView(LOCAL_DEVICE, LOCAL_ID, "LocalMac");
    const tokyo = deviceView(TOKYO_ID, TOKYO_ID, "Tokyo");

    const waiting = selectRouterHost({
      managed: true,
      devices: [local, tokyo],
      selfId: LOCAL_ID,
      account: null,
      accountLoadError: null,
      accountGraceExpired: false,
      graceExpiredFor: null,
    });
    expect(waiting.host.resolving).toBe(true);
    expect(waiting.host.ready).toBe(false);
    expect(waiting.waitingForAccount).toBe(true);

    const timedOut = selectRouterHost({
      managed: true,
      devices: [local, tokyo],
      selfId: LOCAL_ID,
      account: null,
      accountLoadError: null,
      accountGraceExpired: true,
      graceExpiredFor: null,
    });
    expect(timedOut.host.key).toBe(LOCAL_DEVICE);
    expect(timedOut.host.resolving).toBe(false);
    expect(timedOut.host.ready).toBe(true);
  });

  it("prefers feishuHolder over centerPriority, and fails over stalled connecting/reconnecting peers after grace timeout", () => {
    const local = deviceView(LOCAL_DEVICE, LOCAL_ID, "LocalMac");
    const tokyoConnecting = deviceView(TOKYO_ID, TOKYO_ID, "Tokyo", { status: "connecting", ready: false });
    const osakaOnline = deviceView(OSAKA_ID, OSAKA_ID, "Osaka", { status: "online" });
    const account = signedInAccount({ feishuHolder: TOKYO_ID, centerPriority: [TOKYO_ID, OSAKA_ID, LOCAL_ID] });

    // Inside grace window: stays on preferred Tokyo with waitingGraceFor set.
    const duringGrace = selectRouterHost({
      managed: true,
      devices: [local, tokyoConnecting, osakaOnline],
      selfId: LOCAL_ID,
      account,
      accountLoadError: null,
      accountGraceExpired: false,
      graceExpiredFor: null,
    });
    expect(duringGrace.host.key).toBe(TOKYO_ID);
    expect(duringGrace.host.ready).toBe(false);
    expect(duringGrace.waitingGraceFor).toBe(TOKYO_ID);

    // After 3s grace expires: immediately tightens to online candidates and fails over to Osaka!
    const failedOver = selectRouterHost({
      managed: true,
      devices: [local, tokyoConnecting, osakaOnline],
      selfId: LOCAL_ID,
      account,
      accountLoadError: null,
      accountGraceExpired: false,
      graceExpiredFor: TOKYO_ID,
    });
    expect(failedOver.host.key).toBe(OSAKA_ID);
    expect(failedOver.host.ready).toBe(true);
    expect(failedOver.waitingGraceFor).toBeNull();
  });
});

describe("useRouterHost", () => {
  it("never fetches /api/account on a single-device fleet and fails over a stalled remote host after ROUTER_HOST_FAILOVER_GRACE_MS", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    let accountCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://127.0.0.1:1");
      if (url.pathname === "/api/account") {
        accountCalls += 1;
        return Response.json(signedInAccount({ feishuHolder: TOKYO_ID }));
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const local = deviceView(LOCAL_DEVICE, LOCAL_ID, "LocalMac");
    const { result: single } = renderHook(
      () => useRouterHost({ managed: true, devices: [local], selfId: LOCAL_ID }),
      { wrapper },
    );
    expect(single.current.key).toBe(LOCAL_DEVICE);
    expect(accountCalls).toBe(0);

    // Multi-device with Tokyo stuck in "connecting": fails over to LOCAL_DEVICE after 3s grace, then switches back when Tokyo reaches "online".
    vi.useFakeTimers();
    const tokyoConnecting = deviceView(TOKYO_ID, TOKYO_ID, "Tokyo", { status: "connecting", ready: false });
    const { result, rerender } = renderHook(
      ({ devices }: { devices: readonly DeviceView[] }) => useRouterHost({ managed: true, devices, selfId: LOCAL_ID }),
      { wrapper, initialProps: { devices: [local, tokyoConnecting] as readonly DeviceView[] } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.key).toBe(TOKYO_ID);

    await act(async () => {
      vi.advanceTimersByTime(ROUTER_HOST_FAILOVER_GRACE_MS + 50);
    });
    expect(result.current.key).toBe(LOCAL_DEVICE);

    // Once Tokyo recovers to "online", host switches back cleanly.
    const tokyoOnline = deviceView(TOKYO_ID, TOKYO_ID, "Tokyo", { status: "online", ready: true });
    rerender({ devices: [local, tokyoOnline] });
    expect(result.current.key).toBe(TOKYO_ID);
  });
});

describe("useRouterCommands cross-host isolation", () => {
  it("isolates optimistic sends and commandId=1 retries strictly by hostKey", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);

    const calls: Array<{ host: string; id: number }> = [];
    const clientFor = (host: string) =>
      ({
        postRetryRouterCommand: vi.fn(async (id: number) => {
          calls.push({ host, id });
          return new Promise(() => {});
        }),
        postRouterCommand: vi.fn(async () => new Promise(() => {})),
      }) as unknown as HubClient;

    const failedCmd = (clientId: string): RouterCommandRecord => ({
      id: 1,
      clientId,
      inputText: "retry me",
      vendor: "claude",
      model: null,
      effort: null,
      status: "failed",
      plan: null,
      dispatched: null,
      error: "boom",
      durationMs: 10,
      createdAt: 100,
      updatedAt: 101,
    });
    const localTurn = turnEntryOfCommand(failedCmd("c-local"), LOCAL_ID, true);
    const tokyoTurn = turnEntryOfCommand(failedCmd("c-tokyo"), LOCAL_ID, true);

    const localHook = renderHook(() => useRouterCommands([localTurn], LOCAL_ID, LOCAL_DEVICE, clientFor), { wrapper });
    const tokyoHook = renderHook(() => useRouterCommands([tokyoTurn], LOCAL_ID, TOKYO_ID, clientFor), { wrapper });

    act(() => {
      localHook.result.current.retryCommand(localTurn.command!);
    });
    // Retry on LOCAL_DEVICE marks commandId=1 on local only; Tokyo's commandId=1 is unaffected and can independently retry.
    await vi.waitFor(() => expect(localHook.result.current.retries[1]).toBeDefined());
    expect(tokyoHook.result.current.retries[1]).toBeUndefined();

    act(() => {
      tokyoHook.result.current.retryCommand(tokyoTurn.command!);
    });
    await vi.waitFor(() => expect(tokyoHook.result.current.retries[1]).toBeDefined());
    expect(calls).toEqual([
      { host: LOCAL_DEVICE, id: 1 },
      { host: TOKYO_ID, id: 1 },
    ]);
  });
});
