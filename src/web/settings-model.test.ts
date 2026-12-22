import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_PATHS,
  type BrowserSessionInfo,
  type DeviceInfo,
  type ProviderAuthMethodDescriptor,
  type StateSnapshot,
  type VendorSyncPreviewResponse,
} from "../shared/index.ts";
import { ApiError, createClient, localClient } from "./client.ts";
import { ChoiceRows } from "./components/ChoiceRows.tsx";
import { ComputersSection } from "./components/DeviceSettings.tsx";
import type { DeviceView } from "./devices.ts";
import { splitAccountSummaryParts, webErrorText } from "./format.ts";
import { SECOND_TICK_MS } from "./limits.ts";
import type { NotifySettings } from "./notify.ts";
import { resetQueryClient } from "./query-client.ts";
import {
  BROWSER_SESSIONS_QUERY_KEY,
  CONFIRM_TIMEOUT_MS,
  NOTIFY_BLOCKED,
  SESSIONS_POLL_MS,
  defaultProviderAuthMethodId,
  defaultProviderAuthTargetId,
  describeComputersSummary,
  promotePriority,
  describeNotifySummary,
  describeProvidersSummary,
  extractProviderAuthTargets,
  useBrowserSessions,
  useCachedBrowserSessionsSummary,
  useCachedProvidersSummary,
  useAccount,
  useCopyFeedback,
  useDeviceRemove,
  useDeviceRename,
  useProvidersSetting,
  useSignInLink,
  useUiScaleSetting,
  useVendorSyncSetting,
  visibleAuthMethodsForTarget,
  visibleMcpVendorBadges,
} from "./settings-model.ts";
import { SettingsDeviceTargetProvider, useSettingsDeviceTarget, type SettingsComputer } from "./settings-device-target.ts";
import {
  formatVendorSyncRemovalConfirm,
  hasVendorSyncChanges,
  mcpSyncConclusion,
  mcpSyncDisplayBadges,
  skillSyncConclusion,
  skillSyncDisplayBadges,
  vendorSyncRemovalSummary,
} from "./vendor-sync-view.ts";
import { useShellModel } from "./shell-model.ts";
import { initialState } from "./state.ts";
import {
  FakeApi,
  FakeWebSocket,
  followComputers,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
} from "./test-utils.ts";
import { UI_SCALE_KEY } from "./ui-scale.ts";
import { Button } from "./ui/button.tsx";

const MAC_ID = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
followComputers(TOKYO_ID, "tokyo");
const HOME_ID = "7a8b9c0d-1e2f-4a3b-8c5d-6e7f8a9b0c1d";

const macInfo: DeviceInfo = { id: MAC_ID, name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const tokyoInfo: DeviceInfo = { id: TOKYO_ID, name: "Tokyo", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };
const homeInfo: DeviceInfo = { id: HOME_ID, name: "Home", platform: "darwin", self: false, online: true, link: "relay", fingerprint: null };

function makeDeviceView(info: DeviceInfo, status: DeviceView["status"] = "online", lastOnlineAt: number | null = 1_000): DeviceView {
  return {
    key: info.self ? "" : info.id,
    info,
    state: initialState,
    status,
    lastOnlineAt,
  };
}

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
  return { qc, wrapper };
}

beforeEach(() => {
  resetQueryClient();
  localStorage.clear();
  delete document.documentElement.dataset.uiScale;
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useUiScaleSetting", () => {
  it("reads md (Default) by default, applies and saves a change at once, and keeps mounted copies in sync with stable references", () => {
    const first = renderHook(() => useUiScaleSetting());
    const second = renderHook(() => useUiScaleSetting());

    expect(first.result.current.scale).toBe("md");
    expect(first.result.current.label).toBe("Default");
    expect(first.result.current.options.map((o) => o.label)).toEqual(["Compact", "Default", "Large", "XL"]);

    const initialRef = first.result.current;
    first.rerender();
    expect(first.result.current).toBe(initialRef);

    act(() => {
      first.result.current.setScale("xl");
    });

    expect(document.documentElement.dataset.uiScale).toBe("xl");
    expect(localStorage.getItem(UI_SCALE_KEY)).toBe("xl");
    expect(first.result.current.scale).toBe("xl");
    expect(first.result.current.label).toBe("XL");
    expect(second.result.current.scale).toBe("xl");
    expect(second.result.current.label).toBe("XL");
  });
});

describe("NOTIFY_BLOCKED 与 describeNotifySummary", () => {
  it("区分可用与受阻权限，返回单一 On / Off 摘要", () => {
    const makeNotify = (permission: NotifySettings["permission"], enabled: boolean): NotifySettings => ({
      permission,
      enabled,
      setEnabled: async () => {},
    });

    expect(NOTIFY_BLOCKED.granted).toBeUndefined();
    expect(NOTIFY_BLOCKED.default).toBeUndefined();
    expect(NOTIFY_BLOCKED.denied).toContain("Blocked by the browser");
    expect(NOTIFY_BLOCKED.unsupported).toContain("doesn't support notifications");
    expect(NOTIFY_BLOCKED.install).toContain("Add to Home Screen");

    expect(describeNotifySummary(makeNotify("granted", true))).toBe("On");
    expect(describeNotifySummary(makeNotify("granted", false))).toBe("Off");
    expect(describeNotifySummary(makeNotify("denied", true))).toBe("Off");
    expect(describeNotifySummary(makeNotify("install", false))).toBe("Off");
  });
});

describe("describeComputersSummary 与 promotePriority", () => {
  it("返回单一干净摘要（无 · / | / / 拼接），覆盖单机、多机在线、离线与重连，并保持相同输入对象缓存命中", () => {
    const single = [makeDeviceView(macInfo, "online")];
    expect(describeComputersSummary(single)).toBe("This computer");

    const twoOnline = { devices: [makeDeviceView(macInfo, "online"), makeDeviceView(tokyoInfo, "online"), makeDeviceView(homeInfo, "offline")] };
    expect(describeComputersSummary(twoOnline)).toBe("2 online");
    expect(describeComputersSummary(twoOnline)).toBe("2 online");

    const allRemoteOffline = [makeDeviceView(macInfo, "online"), makeDeviceView(tokyoInfo, "offline")];
    expect(describeComputersSummary(allRemoteOffline)).toBe("Offline");

    const remoteReconnecting = [makeDeviceView(macInfo, "online"), makeDeviceView(tokyoInfo, "reconnecting")];
    expect(describeComputersSummary(remoteReconnecting)).toBe("Attention");

    for (const input of [single, twoOnline, allRemoteOffline, remoteReconnecting]) {
      const text = describeComputersSummary(input);
      expect(text).not.toMatch(/[·|/]/);
    }
  });

  it("promotePriority moves the picked computer to first while preserving failover order", () => {
    const a = "a" as const;
    expect(promotePriority([a, "b", "c"], "c")).toEqual(["c", "a", "b"]);
    expect(promotePriority([a, "b", "c"], "b")).toEqual(["b", "a", "c"]);
    expect(promotePriority([a, "b"], "a")).toEqual(["a", "b"]);
    expect(promotePriority([a, "b"], "x")).toEqual(["a", "b"]);
  });
});

describe("useCopyFeedback", () => {
  it("复制成功后 copied 置 true 并在 resetMs 后自动复位，连点重置计时，卸载时清理定时器", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { result, unmount } = renderHook(() => useCopyFeedback(800));
    expect(result.current.copied).toBe(false);

    await act(async () => {
      result.current.copy("first");
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("first");
    expect(result.current.copied).toBe(true);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    await act(async () => {
      result.current.copy("second");
      await Promise.resolve();
    });
    expect(result.current.copied).toBe(true);

    // 距第二次复制仅过 500ms，不应提前复位
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.copied).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current.copied).toBe(false);

    await act(async () => {
      result.current.copy("before-unmount");
      await Promise.resolve();
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  });
});

describe("设备与账号 hooks", () => {
  it("useDeviceRename / useDeviceRemove 发改名、移除请求；useAccount 登录、核对、排中心顺序后用回来的状态", async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path: url.pathname, body });
        if (method === "PATCH" && url.pathname === API_PATHS.device(TOKYO_ID)) return Response.json({ ...tokyoInfo, name: (body as { name: string }).name });
        if (method === "DELETE" && url.pathname === API_PATHS.device(TOKYO_ID)) return new Response(null, { status: 204 });
        if (method === "GET" && url.pathname === API_PATHS.account) return Response.json({ state: "signed_out", lastError: null });
        if (method === "POST" && url.pathname === API_PATHS.accountLogin) {
          return Response.json({ state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://github.com/login/device", expiresAt: 1 });
        }
        if (method === "POST" && url.pathname === API_PATHS.accountApprovalBegin(TOKYO_ID)) return Response.json({ state: "signed_out", lastError: null });
        if (method === "PUT" && url.pathname === API_PATHS.accountPriority) return Response.json({ state: "signed_out", lastError: "中继拒绝" });
        return Response.json({ error: "not_found" }, { status: 404 });
      }),
    );

    const onChanged = vi.fn();
    const device = makeDeviceView(tokyoInfo);

    const rename = renderHook(() => useDeviceRename(device, onChanged));
    expect(await rename.result.current.save()).toBe("unchanged");
    act(() => rename.result.current.setName("x".repeat(200)));
    expect(rename.result.current.problem).not.toBeNull();
    act(() => rename.result.current.setName("  Tokyo Dev  "));
    await act(async () => {
      expect(await rename.result.current.save()).toBe("saved");
    });
    expect(onChanged).toHaveBeenCalledTimes(1);

    const remove = renderHook(() => useDeviceRemove(device, onChanged));
    await act(async () => {
      expect(await remove.result.current.remove()).toBe(true);
    });
    expect(onChanged).toHaveBeenCalledTimes(2);

    const { wrapper } = makeWrapper();
    const account = renderHook(() => useAccount(), { wrapper });
    await waitFor(() => expect(account.result.current.status).toEqual({ state: "signed_out", lastError: null }));
    await act(async () => {
      expect(await account.result.current.signIn("https://relay.example")).toBe(true);
    });
    expect(calls.find((c) => c.path === API_PATHS.accountLogin)?.body).toEqual({ relayUrl: "https://relay.example" });
    await act(async () => {
      await account.result.current.beginApproval(TOKYO_ID);
      await account.result.current.setPriority([TOKYO_ID, MAC_ID]);
    });
    expect(calls.find((c) => c.path === API_PATHS.accountPriority)?.body).toEqual({ priority: [TOKYO_ID, MAC_ID] });
  });

  it("useAccount 避免初始或过时 GET /api/account 覆盖较新的 account.updated 与变更结果", async () => {
    let accountRequests = 0;
    let resolveFirstGet!: (value: Response) => void;
    let resolveThirdGet!: (value: Response) => void;
    let resolveLogin!: (value: Response) => void;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === API_PATHS.account) {
          accountRequests += 1;
          if (accountRequests === 1) return new Promise<Response>((resolve) => (resolveFirstGet = resolve));
          if (accountRequests === 2) {
            return Promise.resolve(
              Response.json({
                state: "signing_in",
                userCode: "WDJB-MJHT",
                verificationUri: "https://github.com/login/device",
                expiresAt: Date.now() + 60_000,
              }),
            );
          }
          return new Promise<Response>((resolve) => (resolveThirdGet = resolve));
        }
        if (method === "POST" && url.pathname === API_PATHS.accountLogin) {
          return new Promise<Response>((resolve) => (resolveLogin = resolve));
        }
        return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
      }),
    );

    const { qc, wrapper } = makeWrapper();
    const { invalidateAccount } = await import("./query-client.ts");
    const account = renderHook(() => useAccount(), { wrapper });
    await waitFor(() => expect(accountRequests).toBe(1));

    // Invalidate while initial GET #1 is still in flight (data === undefined): must re-fetch GET #2 automatically.
    void invalidateAccount(qc);
    resolveFirstGet(Response.json({ state: "signed_out", lastError: null }));
    await waitFor(() => expect(account.result.current.status).toMatchObject({ state: "signing_in", userCode: "WDJB-MJHT" }));
    expect(accountRequests).toBe(2);

    // Start GET #3, then complete a newer mutation before GET #3 resolves: stale GET #3 must not overwrite the mutation result.
    void invalidateAccount(qc);
    await waitFor(() => expect(accountRequests).toBe(3));
    let signInPromise!: Promise<boolean>;
    act(() => {
      signInPromise = account.result.current.signIn();
    });
    await waitFor(() => expect(typeof resolveLogin).toBe("function"));
    resolveLogin(
      Response.json({
        state: "awaiting_approval",
        login: { provider: "github", userId: "1", login: "alice" },
        relay: "connected",
        approval: null,
      }),
    );
    await act(async () => {
      expect(await signInPromise).toBe(true);
    });
    expect(account.result.current.status).toMatchObject({ state: "awaiting_approval" });

    resolveThirdGet(Response.json({ state: "signed_out", lastError: "stale" }));
    await waitFor(() => expect(account.result.current.status).toMatchObject({ state: "awaiting_approval" }));
  });

  it("在途 setPriority 期间收到 invalidateAccount 时无论 GET 与旧 PUT 谁先返回都保留最新状态", async () => {
    const signedIn = (centerPriority: string[]) =>
      Response.json({
        state: "signed_in",
        login: { provider: "github", userId: "1", login: "alice" },
        relay: "connected",
        selfId: MAC_ID,
        centerPriority,
        devices: [],
        pendingApprovals: [],
      });

    const getResolvers: Array<(value: Response) => void> = [];
    const putResolvers: Array<(value: Response) => void> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === API_PATHS.account) {
          return new Promise<Response>((resolve) => getResolvers.push(resolve));
        }
        if (method === "PUT" && url.pathname === API_PATHS.accountPriority) {
          return new Promise<Response>((resolve) => putResolvers.push(resolve));
        }
        return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
      }),
    );

    const { qc, wrapper } = makeWrapper();
    const { invalidateAccount } = await import("./query-client.ts");
    const account = renderHook(() => useAccount(), { wrapper });
    await waitFor(() => expect(getResolvers).toHaveLength(1));
    getResolvers[0]!(signedIn([MAC_ID, TOKYO_ID]));
    await waitFor(() => expect(account.result.current.status).toMatchObject({ centerPriority: [MAC_ID, TOKYO_ID] }));

    // Order 1: GET from invalidateAccount resolves before the older in-flight PUT settles.
    let firstPut!: Promise<boolean>;
    act(() => {
      firstPut = account.result.current.setPriority([TOKYO_ID, MAC_ID]);
    });
    await waitFor(() => expect(putResolvers).toHaveLength(1));

    const firstInvalidate = invalidateAccount(qc);
    await waitFor(() => expect(getResolvers).toHaveLength(2));
    getResolvers[1]!(signedIn([TOKYO_ID, MAC_ID]));
    await firstInvalidate;
    await waitFor(() => expect(account.result.current.status).toMatchObject({ centerPriority: [TOKYO_ID, MAC_ID] }));

    putResolvers[0]!(signedIn([MAC_ID, TOKYO_ID]));
    await act(async () => {
      expect(await firstPut).toBe(true);
    });
    expect(account.result.current.status).toMatchObject({ centerPriority: [TOKYO_ID, MAC_ID] });

    // Order 2: older in-flight PUT settles before the GET triggered by invalidateAccount resolves.
    let secondPut!: Promise<boolean>;
    act(() => {
      secondPut = account.result.current.setPriority([HOME_ID, MAC_ID]);
    });
    await waitFor(() => expect(putResolvers).toHaveLength(2));

    const secondInvalidate = invalidateAccount(qc);
    await waitFor(() => expect(getResolvers).toHaveLength(3));

    putResolvers[1]!(signedIn([MAC_ID, TOKYO_ID]));
    await act(async () => {
      expect(await secondPut).toBe(true);
    });
    expect(account.result.current.status).toMatchObject({ centerPriority: [TOKYO_ID, MAC_ID] });

    getResolvers[2]!(signedIn([HOME_ID, MAC_ID]));
    await secondInvalidate;
    await waitFor(() => expect(account.result.current.status).toMatchObject({ centerPriority: [HOME_ID, MAC_ID] }));
  });

  it("连续失败变更后 ticket 与 invalidateAccount 水位仍保持严格单调不回退", async () => {
    const signedIn = (centerPriority: string[]) =>
      Response.json({
        state: "signed_in",
        login: { provider: "github", userId: "1", login: "alice" },
        relay: "connected",
        selfId: MAC_ID,
        centerPriority,
        devices: [],
        pendingApprovals: [],
      });

    let putAttempt = 0;
    let resolveThirdPut!: (value: Response) => void;
    let resolveSecondGet!: (value: Response) => void;
    let getAttempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === API_PATHS.account) {
          getAttempt += 1;
          if (getAttempt === 1) return Promise.resolve(signedIn([MAC_ID, TOKYO_ID]));
          return new Promise<Response>((resolve) => (resolveSecondGet = resolve));
        }
        if (method === "PUT" && url.pathname === API_PATHS.accountPriority) {
          putAttempt += 1;
          if (putAttempt <= 2) return Promise.resolve(Response.json({ error: "temporary_failure" }, { status: 500 }));
          return new Promise<Response>((resolve) => (resolveThirdPut = resolve));
        }
        return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
      }),
    );

    const { qc, wrapper } = makeWrapper();
    const { invalidateAccount } = await import("./query-client.ts");
    const account = renderHook(() => useAccount(), { wrapper });
    await waitFor(() => expect(account.result.current.status).toMatchObject({ centerPriority: [MAC_ID, TOKYO_ID] }));

    // Two consecutive failed mutations advance latest without advancing gen.
    await act(async () => {
      expect(await account.result.current.setPriority([TOKYO_ID, MAC_ID])).toBe(false);
    });
    await act(async () => {
      expect(await account.result.current.setPriority([HOME_ID, MAC_ID])).toBe(false);
    });
    expect(account.result.current.error).not.toBeNull();

    // A third mutation claims ticket > previous failures, then invalidateAccount must advance strictly above that ticket.
    let thirdPut!: Promise<boolean>;
    act(() => {
      thirdPut = account.result.current.setPriority([TOKYO_ID, MAC_ID]);
    });
    await waitFor(() => expect(typeof resolveThirdPut).toBe("function"));

    const invalidation = invalidateAccount(qc);
    await waitFor(() => expect(typeof resolveSecondGet).toBe("function"));
    resolveSecondGet(signedIn([TOKYO_ID, MAC_ID]));
    await invalidation;
    await waitFor(() => expect(account.result.current.status).toMatchObject({ centerPriority: [TOKYO_ID, MAC_ID] }));

    resolveThirdPut(signedIn([MAC_ID, TOKYO_ID]));
    await act(async () => {
      expect(await thirdPut).toBe(true);
    });
    expect(account.result.current.status).toMatchObject({ centerPriority: [TOKYO_ID, MAC_ID] });
  });
});

describe("浏览器会话与扫码链接 hooks", () => {
  it("useBrowserSessions 支持 enabled: false 懒加载、404 幂等退出与确认超时自动复位", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const list: BrowserSessionInfo[] = [
      { id: "mac", userAgent: "Mac", createdAt: 0, lastSeenAt: 100, current: true },
      { id: "pixel", userAgent: "Pixel", createdAt: 0, lastSeenAt: 120, current: false },
      { id: "gone", userAgent: "iPad", createdAt: 0, lastSeenAt: 80, current: false },
    ];
    api.browserSessions = () => ({ status: 200, body: { sessions: list } });
    api.deleteBrowserSession = (id) => (id === "gone" ? { status: 404, body: { error: "not_found" } } : { status: 204, body: null });
    api.install();

    const onSignedOut = vi.fn();
    const { wrapper } = makeWrapper();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useBrowserSessions({ enabled, onSignedOut }),
      { initialProps: { enabled: false }, wrapper },
    );

    expect(api.callsTo("GET", /^\/api\/sessions$/)).toHaveLength(0);
    expect(result.current.sessions).toBeNull();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.sessions).toHaveLength(3));

    // 404 幂等删除
    const goneSession = result.current.sessions!.find((s) => s.id === "gone")!;
    act(() => result.current.signOut(goneSession));
    await waitFor(() => expect(result.current.sessions!.some((s) => s.id === "gone")).toBe(false));
    expect(result.current.rowErrors.gone).toBeUndefined();

    // 确认状态在 CONFIRM_TIMEOUT_MS 后自动复位
    vi.useFakeTimers();
    act(() => {
      result.current.setConfirmingSelf(true);
      result.current.setConfirmingAll(true);
    });
    expect(result.current.confirmingSelf).toBe(true);
    expect(result.current.confirmingAll).toBe(true);
    act(() => {
      vi.advanceTimersByTime(CONFIRM_TIMEOUT_MS);
    });
    expect(result.current.confirmingSelf).toBe(false);
    expect(result.current.confirmingAll).toBe(false);
  });


  it("useSignInLink 在冷缓存（初始未拉取会话）下点击生成不会因首次拉回旧会话误关二维码，仅在新设备登录后自动收起，过期后停止每秒计时", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const api = new FakeApi(makeSnapshot({}));
    let sessions: BrowserSessionInfo[] = [{ id: "existing-phone", userAgent: "iPhone", createdAt: 0, lastSeenAt: 100, current: true }];
    api.browserSessions = () => ({ status: 200, body: { sessions } });
    api.loginLink = () => ({ status: 201, body: { url: "https://hub.example/auth#link=tok1", expiresAt: Date.now() + 5_000 } });
    api.install();

    const { wrapper } = makeWrapper();
    // 模拟手机端 #/settings/sign-in：进入时不拉会话，点生成后才开启轮询
    const { result } = renderHook(
      () => {
        const signIn = useSignInLink();
        const browsers = useBrowserSessions({ enabled: signIn.polling, pollWhileActive: signIn.polling });
        return { signIn, browsers };
      },
      { wrapper },
    );

    expect(api.callsTo("GET", /^\/api\/sessions$/)).toHaveLength(0);

    act(() => result.current.signIn.generate());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // 首次拉回已有会话 existing-phone，绝不能误判为新登录收起二维码
    expect(api.callsTo("GET", /^\/api\/sessions$/)).toHaveLength(1);
    expect(result.current.signIn.link?.url).toBe("https://hub.example/auth#link=tok1");
    expect(result.current.signIn.polling).toBe(true);

    // 复制链接
    await act(async () => {
      result.current.signIn.copyLink();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("https://hub.example/auth#link=tok1");
    expect(result.current.signIn.copied).toBe(true);

    // 倒计时走 1s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SECOND_TICK_MS);
    });
    expect(result.current.signIn.remainingMs).toBe(4_000);

    // 另一台设备扫码登录成功：下一次轮询出现新会话 new-mac，自动收起并停轮询
    sessions = [...sessions, { id: "new-mac", userAgent: "Mac", createdAt: 0, lastSeenAt: 200, current: false }];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS);
    });
    expect(result.current.signIn.link).toBeNull();
    expect(result.current.signIn.polling).toBe(false);

    const pollsAfterHide = api.callsTo("GET", /^\/api\/sessions$/).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSIONS_POLL_MS * 3);
    });
    expect(api.callsTo("GET", /^\/api\/sessions$/)).toHaveLength(pollsAfterHide);
  });
});

describe("useVendorSyncSetting", () => {
  const samplePreview: VendorSyncPreviewResponse = {
    scannedAt: 1_700_000_000_000,
    truncated: false,
    mcpServers: [
      {
        key: "mcp-a",
        name: "mcp-a",
        transport: "stdio",
        maskedTarget: "npx a",
        maskedAuth: [],
        usesMcpRemoteBridge: false,
        vendors: [],
      },
      {
        key: "mcp-b",
        name: "mcp-b",
        transport: "sse",
        maskedTarget: "https://b.example/sse",
        maskedAuth: [],
        usesMcpRemoteBridge: true,
        vendors: [],
      },
    ],
    skills: [
      {
        key: "global:skill-1",
        name: "skill-1",
        scope: "global",
        sourcePath: "/tmp/skill-1",
        vendors: [],
      },
    ],
    nonSyncable: [],
  };

  it("扫描预览默认全选，切换勾选后执行同步正确拆分 selected 与 remove 列表并更新结果摘要，失败时保留勾选状态", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: samplePreview });
    api.install();
    const { wrapper } = makeWrapper();

    const { result } = renderHook(() => useVendorSyncSetting(), { wrapper });
    expect(result.current.preview).toBeNull();

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    expect(result.current.hasSyncableItems).toBe(true);
    expect([...result.current.checkedMcp]).toEqual(["mcp-a", "mcp-b"]);
    expect([...result.current.checkedSkills]).toEqual(["global:skill-1"]);

    act(() => result.current.toggleMcp("mcp-b", false));
    expect(result.current.checkedMcp.has("mcp-b")).toBe(false);

    // 先模拟一次失败：保留预览和勾选
    api.vendorSyncApply = () => ({ status: 500, body: { error: "同步写入失败", code: "internal" } });
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.applyError).not.toBeNull());
    expect(result.current.preview).not.toBeNull();
    expect(result.current.checkedMcp.has("mcp-b")).toBe(false);

    // 再成功提交：更新摘要并关闭预览
    api.vendorSyncApply = (body) => ({
      status: 200,
      body: {
        backupId: "bk-1",
        syncedMcpCount: body.selectedMcpKeys.length,
        removedMcpCount: body.removeMcpKeys.length,
        linkedSkillCount: body.selectedSkillKeys.length,
        unlinkedSkillCount: body.removeSkillKeys.length,
        preservedPrivateSkillCount: 0,
        updatedFiles: 2,
      },
    });
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    expect(result.current.lastSummary).toBe("1 MCP synced, 1 MCP removed, 1 skills linked");
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/).at(-1)!.body).toEqual({
      selectedMcpKeys: ["mcp-a"],
      removeMcpKeys: ["mcp-b"],
      selectedSkillKeys: ["global:skill-1"],
      removeSkillKeys: [],
    });
  });
});

describe("useVendorSyncSetting：别家应用自带的 MCP", () => {
  const preview: VendorSyncPreviewResponse = {
    scannedAt: 1_700_000_000_000,
    truncated: false,
    hostBoundConfirmSupported: true,
    mcpServers: [
      { key: "plain", name: "plain", transport: "stdio", maskedTarget: "npx a", maskedAuth: [], usesMcpRemoteBridge: false, vendors: [] },
      {
        key: "node_repl",
        name: "node_repl",
        transport: "stdio",
        maskedTarget: "node_repl",
        maskedAuth: [],
        usesMcpRemoteBridge: false,
        hostBound: { app: "ChatGPT", sources: [{ vendor: "codex", label: "Codex" }], reason: "Runs from inside the ChatGPT app and may not work without it" },
        vendors: [],
      },
    ],
    skills: [],
    nonSyncable: [],
  };

  it("默认不勾选；按默认值同步时它既不在 selected 也不在 remove 且 confirmedHostBoundMcpKeys 为空；手动勾上才进 selected 与 confirmedHostBoundMcpKeys，再取消勾选仍不进 remove", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.vendorSyncApply = (body) => ({
      status: 200,
      body: { backupId: null, syncedMcpCount: body.selectedMcpKeys.length, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 0 },
    });
    api.install();
    const { wrapper } = makeWrapper();
    const { result } = renderHook(() => useVendorSyncSetting(), { wrapper });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    expect([...result.current.checkedMcp]).toEqual(["plain"]);

    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/).at(-1)!.body).toMatchObject({
      selectedMcpKeys: ["plain"],
      removeMcpKeys: [],
      confirmedHostBoundMcpKeys: [],
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.toggleMcp("node_repl", true));
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/).at(-1)!.body).toMatchObject({
      selectedMcpKeys: ["plain", "node_repl"],
      removeMcpKeys: [],
      confirmedHostBoundMcpKeys: ["node_repl"],
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.toggleMcp("node_repl", true));
    act(() => result.current.toggleMcp("node_repl", false));
    act(() => result.current.toggleMcp("plain", false));
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/).at(-1)!.body).toMatchObject({
      selectedMcpKeys: [],
      removeMcpKeys: ["plain"],
      confirmedHostBoundMcpKeys: [],
    });
  });

  it("切换目标设备 client 时自动清空上一台设备的 preview、勾选状态与摘要", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.vendorSyncApply = () => ({
      status: 200,
      body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
    });
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.lastSummary).toBe("1 MCP synced"));

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());

    rerender({ client: tokyoClient });
    expect(result.current.preview).toBeNull();
    expect([...result.current.checkedMcp]).toEqual([]);
    expect(result.current.lastSummary).toBeNull();
  });

  it("切换设备前发出的扫描在切换后才回来：结果不会当成新设备的预览，新设备上无法拿它去同步", async () => {
    const api = new FakeApi(makeSnapshot({}));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.vendorSyncPreview = async () => {
      await gate;
      return { status: 200, body: preview };
    };
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.scanning).toBe(true));
    rerender({ client: tokyoClient });
    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(api.callsTo("GET", /\/api\/vendor-sync\/preview$/)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.current.preview).toBeNull();
    expect([...result.current.checkedMcp]).toEqual([]);
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.applyError).not.toBeNull());
    expect(api.callsTo("POST", /\/api\/vendor-sync\/apply$/)).toHaveLength(0);
  });

  /** 让挂起的请求放行后，等它的回调与随后的重画都跑完。 */
  async function settle(release: () => void, gate: Promise<void>) {
    await act(async () => {
      release();
      await gate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function makeGate() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  }

  it("tokyo 的扫描挂起时切到本机并打开本机预览：tokyo 晚到不会打掉本机预览与勾选，切回 tokyo 也不会弹出作废的结果", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const tokyo = makeGate();
    api.vendorSyncPreview = async (device) => {
      if (device === "tokyo") {
        await tokyo.gate;
        return { status: 200, body: { ...preview, scannedAt: 1 } };
      }
      return { status: 200, body: { ...preview, scannedAt: 2 } };
    };
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: tokyoClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.scanning).toBe(true));
    rerender({ client: localClient });
    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview?.scannedAt).toBe(2));
    act(() => result.current.toggleMcp("plain", false));

    await settle(tokyo.release, tokyo.gate);
    expect(api.callsTo("GET", /^\/d\/tokyo\/api\/vendor-sync\/preview$/)).toHaveLength(1);
    expect(result.current.preview?.scannedAt).toBe(2);
    expect([...result.current.checkedMcp]).toEqual([]);

    rerender({ client: tokyoClient });
    expect(result.current.preview).toBeNull();
  });

  it("本机扫描 #1 挂起时切走再切回、重扫 #2 并改勾选：#1 晚到不会覆盖 #2 的预览与勾选，同步按 #2 提交", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const first = makeGate();
    let localScans = 0;
    api.vendorSyncPreview = async (device) => {
      if (device !== null) return { status: 200, body: preview };
      localScans += 1;
      if (localScans === 1) {
        await first.gate;
        return { status: 200, body: { ...preview, scannedAt: 10 } };
      }
      return { status: 200, body: { ...preview, scannedAt: 20 } };
    };
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.scanning).toBe(true));
    rerender({ client: tokyoClient });
    rerender({ client: localClient });
    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview?.scannedAt).toBe(20));
    act(() => result.current.toggleMcp("node_repl", true));

    await settle(first.release, first.gate);
    expect(localScans).toBe(2);
    expect(result.current.preview?.scannedAt).toBe(20);
    expect([...result.current.checkedMcp]).toEqual(["plain", "node_repl"]);

    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    expect(api.callsTo("POST", /^\/api\/vendor-sync\/apply$/).at(-1)!.body).toMatchObject({
      selectedMcpKeys: ["plain", "node_repl"],
      confirmedHostBoundMcpKeys: ["node_repl"],
    });
  });

  it("打开本机预览后切到 tokyo 再切回：旧预览不会自己重新弹出", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    rerender({ client: tokyoClient });
    rerender({ client: localClient });
    expect(result.current.preview).toBeNull();
    expect([...result.current.checkedMcp]).toEqual([]);
  });

  it("同步请求挂起时切走再切回并重扫：旧同步晚到不会关掉新预览，也不会写出摘要", async () => {
    const api = new FakeApi(makeSnapshot({}));
    let localScans = 0;
    api.vendorSyncPreview = (device) => {
      if (device === null) localScans += 1;
      return { status: 200, body: { ...preview, scannedAt: localScans * 10 } };
    };
    const firstApply = makeGate();
    api.vendorSyncApply = async () => {
      await firstApply.gate;
      return {
        status: 200,
        body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
      };
    };
    api.install();
    const { wrapper } = makeWrapper();
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview?.scannedAt).toBe(10));
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.applying).toBe(true));
    rerender({ client: tokyoClient });
    rerender({ client: localClient });
    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview?.scannedAt).toBe(20));

    await settle(firstApply.release, firstApply.gate);
    expect(api.callsTo("POST", /^\/api\/vendor-sync\/apply$/)).toHaveLength(1);
    expect(result.current.preview?.scannedAt).toBe(20);
    expect(result.current.lastSummary).toBeNull();
  });

  it("兼容旧版远端设备（preview 未带 hostBoundConfirmSupported 时不发 confirmedHostBoundMcpKeys），且 visibleMcpVendorBadges 按 WeakMap 保持引用稳定", async () => {
    const legacyPreview: VendorSyncPreviewResponse = {
      scannedAt: 1_700_000_000_000,
      truncated: false,
      mcpServers: preview.mcpServers,
      skills: [],
      nonSyncable: [],
    };
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: legacyPreview });
    api.vendorSyncApply = () => ({
      status: 200,
      body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
    });
    api.install();
    const { wrapper } = makeWrapper();
    const { result } = renderHook(() => useVendorSyncSetting(), { wrapper });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());
    const sentBody = api.callsTo("POST", /\/api\/vendor-sync\/apply$/).at(-1)!.body as Record<string, unknown>;
    expect("confirmedHostBoundMcpKeys" in sentBody).toBe(false);

    const hostItem = {
      ...preview.mcpServers[1]!,
      vendors: [
        { vendor: "codex" as const, label: "Codex", status: "present" as const },
        { vendor: "claude" as const, label: "Claude", status: "will_add" as const },
        { vendor: "agy" as const, label: "Antigravity", status: "mcp_remote" as const },
      ],
    };
    const badgesOff1 = visibleMcpVendorBadges(hostItem, false);
    const badgesOff2 = visibleMcpVendorBadges(hostItem, false);
    expect(badgesOff1).toEqual([{ vendor: "codex", label: "Codex", status: "present" }]);
    expect(badgesOff1).toBe(badgesOff2);
    expect(visibleMcpVendorBadges(hostItem, true)).toBe(hostItem.vendors);
  });

  it("applyVendorSync advances capabilities generation before and after write and invalidates [\"capabilities\", device]", async () => {
    const api = new FakeApi(makeSnapshot({}));
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.vendorSyncApply = () => ({
      status: 200,
      body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
    });
    api.install();
    const { qc, wrapper } = makeWrapper();
    const { queryGenerationOf } = await import("./query-client.ts");
    const localGen = queryGenerationOf(qc, "capabilities::default");
    const otherGen = queryGenerationOf(qc, "capabilities:tokyo:default");
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const { result } = renderHook(() => useVendorSyncSetting(undefined, "capabilities"), { wrapper });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    const genBefore = localGen.gen;
    const otherBefore = otherGen.gen;
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.preview).toBeNull());

    expect(localGen.gen).toBeGreaterThan(genBefore);
    expect(otherGen.gen).toBe(otherBefore);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["capabilities", ""] });
  });

  it("applyVendorSync finishing after unmount still advances generation and invalidates [\"capabilities\", device]", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const localApply = makeGate();
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.vendorSyncApply = async () => {
      await localApply.gate;
      return {
        status: 200,
        body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
      };
    };
    api.install();
    const { qc, wrapper } = makeWrapper();
    const { queryGenerationOf } = await import("./query-client.ts");
    const localGen = queryGenerationOf(qc, "capabilities::default");
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const { result, unmount } = renderHook(() => useVendorSyncSetting(localClient, "capabilities"), { wrapper });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    const genBefore = localGen.gen;
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.applying).toBe(true));
    expect(localGen.gen).toBe(genBefore + 1);

    unmount();
    await settle(localApply.release, localApply.gate);
    expect(localGen.gen).toBe(genBefore + 2);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["capabilities", ""] });
  });

  it("applyVendorSync finishing after switching computers still invalidates the original computer without overwriting the active summary", async () => {
    const api = new FakeApi(makeSnapshot({}));
    const localApply = makeGate();
    api.vendorSyncPreview = () => ({ status: 200, body: preview });
    api.vendorSyncApply = async (_body, device) => {
      if (device === null) {
        await localApply.gate;
        return {
          status: 200,
          body: { backupId: null, syncedMcpCount: 1, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
        };
      }
      return {
        status: 200,
        body: { backupId: null, syncedMcpCount: 2, removedMcpCount: 0, linkedSkillCount: 0, unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1 },
      };
    };
    api.install();
    const { qc, wrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const tokyoClient = createClient("tokyo");
    const { result, rerender } = renderHook(({ client }) => useVendorSyncSetting(client, "capabilities"), {
      wrapper,
      initialProps: { client: localClient },
    });

    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.applying).toBe(true));

    rerender({ client: tokyoClient });
    act(() => result.current.previewVendorSync());
    await waitFor(() => expect(result.current.preview).not.toBeNull());
    act(() => result.current.applyVendorSync());
    await waitFor(() => expect(result.current.lastSummary).toBe("2 MCP synced"));

    invalidateSpy.mockClear();
    await settle(localApply.release, localApply.gate);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["capabilities", ""] });
    expect(result.current.lastSummary).toBe("2 MCP synced");
  });

  it("counts a missing SSE bridge as a change only until it is installed", () => {
    const preview: VendorSyncPreviewResponse = {
      scannedAt: 1, truncated: false, skills: [], nonSyncable: [],
      mcpServers: [{
        key: "events", name: "events", transport: "sse", maskedTarget: "https://example.org/sse",
        maskedAuth: [], usesMcpRemoteBridge: true,
        vendors: [{ vendor: "codex", label: "Codex", status: "mcp_remote" }],
      }],
    };
    const selected = new Set(["events"]);
    const pending = preview.mcpServers[0]!;
    expect(mcpSyncConclusion(pending, true).text).toBe("Add to Codex");
    expect(hasVendorSyncChanges(preview, selected, new Set())).toBe(true);
    const synced = { ...pending, vendors: [{ ...pending.vendors[0]!, status: "present" as const }] };
    expect(mcpSyncConclusion(synced, true).text).toBe("All synced");
    expect(hasVendorSyncChanges({ ...preview, mcpServers: [synced] }, selected, new Set())).toBe(false);
  });

  it("hasVendorSyncChanges returns false when every item is already synced or non-destructive no-op, and true for adds or removals", () => {
    expect(hasVendorSyncChanges(null, new Set(), new Set())).toBe(false);
    const allSynced: VendorSyncPreviewResponse = {
      scannedAt: 1,
      truncated: false,
      mcpServers: [
        {
          key: "gh",
          name: "gh",
          transport: "stdio",
          maskedTarget: "npx gh",
          maskedAuth: [],
          usesMcpRemoteBridge: false,
          vendors: [
            { vendor: "claude", label: "Claude Code", status: "present" },
            { vendor: "codex", label: "Codex", status: "kept" },
          ],
        },
        {
          key: "host",
          name: "host",
          transport: "stdio",
          maskedTarget: "/Applications/ChatGPT.app/node",
          maskedAuth: [],
          usesMcpRemoteBridge: false,
          hostBound: { app: "ChatGPT", sources: [{ vendor: "codex", label: "Codex" }], reason: "Host app" },
          vendors: [
            { vendor: "codex", label: "Codex", status: "present" },
            { vendor: "claude", label: "Claude Code", status: "will_add" },
          ],
        },
      ],
      skills: [
        {
          key: "global:s1",
          name: "s1",
          scope: "global",
          sourcePath: "/skills/s1",
          vendors: [
            { vendor: "codex", label: "Codex", status: "native" },
            { vendor: "claude", label: "Claude Code", status: "symlink" },
            { vendor: "cursor", label: "Cursor", status: "conflict" },
          ],
        },
      ],
      nonSyncable: [
        { key: "c:1", name: "slack", vendor: "claude", vendorLabel: "Claude Code", kind: "cloud_connector", reason: "OAuth" },
      ],
    };
    expect(hasVendorSyncChanges(allSynced, new Set(["gh"]), new Set(["global:s1"]))).toBe(false);
    expect(hasVendorSyncChanges(allSynced, new Set(), new Set(["global:s1"]))).toBe(true);
    expect(hasVendorSyncChanges(allSynced, new Set(["gh", "host"]), new Set(["global:s1"]))).toBe(true);
    expect(hasVendorSyncChanges(allSynced, new Set(["gh"]), new Set())).toBe(true);
    const nativeOnlySkill: VendorSyncPreviewResponse = {
      ...allSynced,
      mcpServers: [],
      skills: [{ ...allSynced.skills[0]!, vendors: [{ vendor: "codex", label: "Codex", status: "native" }] }],
    };
    expect(hasVendorSyncChanges(nativeOnlySkill, new Set(), new Set())).toBe(false);
  });
});

describe("ChoiceRows 与 Button destructive", () => {
  it("ChoiceRows renders single-line 30px Info rows and two-line rows with a consequence, and the destructive Button keeps the danger style", () => {
    const onPick = vi.fn();
    const { unmount } = render(
      createElement(ChoiceRows, {
        label: "Interface scale",
        value: "lg",
        onChange: onPick,
        options: [
          { value: "sm", label: "Compact" },
          { value: "lg", label: "Large" },
        ],
      }),
    );

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]!.className.split(/\s+/)).toEqual(expect.arrayContaining(["info-row", "h-7.5", "pointer-coarse:min-h-11"]));
    expect(radios[0]).not.toHaveAttribute("aria-describedby");
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    fireEvent.click(radios[0]!);
    expect(onPick).toHaveBeenCalledWith("sm");
    unmount();

    const onDescribed = vi.fn();
    const describedRender = render(
      createElement(ChoiceRows, {
        label: "Policy",
        value: "a",
        onChange: onDescribed,
        options: [
          { value: "a", label: "Option A", detail: "Keeps the current setup" },
          { value: "b", label: "Option B", detail: "Applies on the next run" },
        ],
      }),
    );
    const describedRadios = screen.getAllByRole("radio");
    expect(describedRadios[0]!.className.split(/\s+/)).toContain("py-1.5");
    expect(describedRadios[0]).toHaveAttribute("aria-describedby");
    fireEvent.click(describedRadios[1]!);
    expect(onDescribed).toHaveBeenCalledWith("b");
    describedRender.unmount();

    render(createElement(Button, { variant: "destructive" }, "Remove"));
    const btn = screen.getByRole("button", { name: "Remove" });
    const classes = btn.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        "btn-destructive",
        "disabled:bg-disabled",
        "disabled:text-disabled-foreground",
      ]),
    );
    expect(classes).not.toContain("disabled:opacity-50");
    expect(classes).not.toContain("btn-solid");
    expect(classes).not.toContain("bg-danger");
    expect(classes).not.toContain("text-primary-foreground");
  });

});

describe("shell-model deviceSettings 引用稳定", () => {
  it("聊天流式 session.status 增量推送时不换 deviceSettings 引用，设备清单变化时立即更新", async () => {
    const snap: StateSnapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "hi" })], { conversation: { id: 1, pmId: 1, title: "小林" } })],
      sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1, status: "running", activity: "working", streamingText: "a" })],
    });
    const api = new FakeApi(snap);
    let devices: DeviceInfo[] = [macInfo];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        if (url.pathname === "/api/devices" && (init?.method ?? "GET") === "GET") {
          return Response.json({ devices });
        }
        return api.fetch(input, init);
      }),
    );
    installFakeWebSocket();

    const { result } = renderHook(() => useShellModel({ mobile: false }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.open());
    await waitFor(() => expect(result.current.content?.deviceSettings).not.toBeNull());

    const initialRef = result.current.content!.deviceSettings;
    expect(initialRef?.devices).toHaveLength(1);

    // 流式增量文字推送不应击穿 deviceSettings 引用
    act(() => {
      FakeWebSocket.instances[0]!.push({
        seq: 2,
        type: "session.status",
        data: { session: makeSession({ sessionId: 1, conversationId: 1, pmId: 1, status: "running", activity: "working", streamingText: "abcde" }) },
      });
    });
    expect(result.current.content!.deviceSettings).toBe(initialRef);

    // 设备清单变化（别的设备加入账号）应立即产生新引用
    devices = [macInfo, tokyoInfo];
    act(() => result.current.content!.deviceSettings!.onChanged());
    await waitFor(() => expect(result.current.content!.deviceSettings?.devices).toHaveLength(2));
    expect(result.current.content!.deviceSettings).not.toBe(initialRef);
  });
});

describe("shell-model 手机路由回退", () => {
  const boot = async (hash: string) => {
    window.location.hash = hash;
    const api = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "hi" })], { conversation: { id: 1, pmId: 1, title: "小林" } })],
      }),
    );
    api.install();
    installFakeWebSocket();
    const rendered = renderHook(() => useShellModel({ mobile: true }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.open());
    return { api, ...rendered };
  };

  afterEach(() => {
    window.location.hash = "";
  });

  it("#/w/<项目经理对话编号>：编号已经在快照里且不是 Worker 对话，立即当无效路由退回列表，不单拉、不卡在空态", async () => {
    const { api } = await boot("#/w/1");
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect(api.calls.filter((c) => c.path === "/api/conversations/lookup")).toHaveLength(0);
  });

  it("#/w/<不存在的编号>：单拉过确认没有再退回列表", async () => {
    const { api } = await boot("#/w/999");
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect(api.calls.filter((c) => c.path === "/api/conversations/lookup").map((c) => c.query.get("ids"))).toEqual(["999"]);
  });
});

describe("Providers 摘要 WeakMap 缓存与登录方法纯函数", () => {
  it("describeProvidersSummary：未加载返回 undefined，0 家就绪返回 Attention + 琥珀点，N 家就绪返回 N ready，同一数组引用恒定", () => {
    expect(describeProvidersSummary(undefined)).toEqual({ summary: undefined, attention: false });
    expect(describeProvidersSummary([])).toBe(describeProvidersSummary(null));

    const noneReady = [{ availability: "not_installed" as const }, { availability: "signed_out" as const }];
    const r0 = describeProvidersSummary(noneReady);
    expect(r0).toEqual({ summary: "Attention", attention: true });
    expect(describeProvidersSummary(noneReady)).toBe(r0);
    const savedKey = [{ availability: "signed_out" as const, installed: true, accountSummary: "API key configured" }];
    expect(describeProvidersSummary(savedKey)).toEqual({ summary: "Attention", attention: true });
    expect(describeProvidersSummary([{ availability: "unknown" }])).toEqual({ summary: "Attention", attention: true });

    const fourReady = [
      { availability: "available" as const },
      { availability: "available" as const },
      { availability: "signed_out" as const },
      { availability: "available" as const },
      { availability: "not_installed" as const },
      { availability: "available" as const },
    ];
    const r4 = describeProvidersSummary(fourReady);
    expect(r4).toEqual({ summary: "4 ready", attention: false });
    expect(r4.summary).not.toMatch(/[·|/]/);
    expect(describeProvidersSummary(fourReady)).toBe(r4);
  });

  it("useCachedProvidersSummary：打开时 0 次 HTTP 请求，只读已有缓存", () => {
    resetQueryClient();
    const api = new FakeApi(makeSnapshot({}));
    api.install();
    const { result } = renderHook(() => useCachedProvidersSummary());
    expect(result.current).toEqual({ summary: undefined, attention: false });
    expect(api.calls).toEqual([]);
  });

  it("defaultProviderAuthMethodId 与多子模型商过滤：远端自动优选 device_code，子目标按 targetIds 精准过滤", () => {
    const methods: readonly ProviderAuthMethodDescriptor[] = [
      {
        id: "browser",
        kind: "browser_oauth",
        label: "Browser",
        manualInput: "callback_url",
        preferDeviceCodeWhenRemote: true,
      },
      { id: "device_code", kind: "device_code", label: "Device code" },
      { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-..." },
    ];
    expect(defaultProviderAuthMethodId(methods, false)).toBe("browser");
    expect(defaultProviderAuthMethodId(methods, true)).toBe("device_code");

    const aggregated: readonly ProviderAuthMethodDescriptor[] = [
      {
        id: "api_key",
        kind: "api_key",
        label: "API key",
        placeholder: "sk-...",
        targets: [
          { id: "sub-key-only", label: "KeyOnly", configured: false },
          { id: "sub-oauth", label: "WithOAuth", configured: true, supportsOauth: true },
        ],
      },
      {
        id: "browser",
        kind: "browser_oauth",
        label: "Browser",
        manualInput: "code_or_callback",
        targetIds: ["sub-oauth"],
      },
      { id: "device_code", kind: "device_code", label: "Device code", targetIds: ["sub-oauth"] },
    ];
    expect(extractProviderAuthTargets(aggregated)).toHaveLength(2);
    expect(visibleAuthMethodsForTarget(aggregated, "sub-key-only").map((m) => m.id)).toEqual(["api_key"]);
    expect(visibleAuthMethodsForTarget(aggregated, "sub-oauth").map((m) => m.id)).toEqual([
      "api_key",
      "browser",
      "device_code",
    ]);
    expect(
      defaultProviderAuthTargetId([
        { id: "a", label: "A", configured: true },
        { id: "b", label: "B", configured: false },
        { id: "c", label: "C", configured: false },
      ]),
    ).toBe("b");
    expect(
      defaultProviderAuthTargetId([
        { id: "a", label: "A", configured: true },
        { id: "b", label: "B", configured: true },
      ]),
    ).toBe("a");
    expect(defaultProviderAuthTargetId(null)).toBeUndefined();
  });

  it("vendor-sync-view caches display badges stably by WeakMap and summarizes removals accurately", () => {
    const mcp = {
      key: "filesystem",
      name: "filesystem",
      transport: "stdio" as const,
      maskedTarget: "npx -y @mcp/fs",
      maskedAuth: [],
      usesMcpRemoteBridge: false,
      vendors: [
        { vendor: "claude" as const, label: "Claude Code", status: "will_add" as const },
        { vendor: "codex" as const, label: "Codex", status: "present" as const },
        { vendor: "cursor" as const, label: "Cursor", status: "kept" as const },
      ],
    };
    const skill = {
      key: "global:review",
      name: "review",
      scope: "global" as const,
      sourcePath: "~/.agents/skills/review",
      vendors: [
        { vendor: "claude" as const, label: "Claude Code", status: "symlink" as const },
        { vendor: "agy" as const, label: "Antigravity", status: "will_link" as const },
        { vendor: "codex" as const, label: "Codex", status: "native" as const },
      ],
    };
    expect(mcpSyncDisplayBadges(mcp, true)).toBe(mcpSyncDisplayBadges(mcp, true));
    expect(mcpSyncDisplayBadges(mcp, false)).toBe(mcpSyncDisplayBadges(mcp, false));
    expect(mcpSyncDisplayBadges(mcp, false)).toEqual([
      { vendor: "codex", label: "Codex", statusText: "Remove", tone: "danger" },
      { vendor: "cursor", label: "Cursor", statusText: "Remove", tone: "danger" },
    ]);
    expect(skillSyncDisplayBadges(skill, true)).toBe(skillSyncDisplayBadges(skill, true));
    expect(skillSyncDisplayBadges(skill, false)).toBe(skillSyncDisplayBadges(skill, false));
    expect(skillSyncDisplayBadges(skill, false)).toEqual([
      { vendor: "claude", label: "Claude Code", statusText: "Remove", tone: "danger" },
      { vendor: "codex", label: "Codex", statusText: "Native", tone: "neutral" },
    ]);

    const preview: VendorSyncPreviewResponse = {
      scannedAt: 1,
      truncated: false,
      mcpServers: [mcp],
      skills: [skill],
      nonSyncable: [],
    };
    const both = vendorSyncRemovalSummary(preview, new Set(), new Set());
    expect(both).toEqual({ mcpCount: 1, skillCount: 1, total: 2 });
    expect(formatVendorSyncRemovalConfirm(both)).toBe("Remove 1 MCP server and 1 skill from provider configs?");
    const onlyMcp = vendorSyncRemovalSummary(preview, new Set(), new Set(["global:review"]));
    expect(formatVendorSyncRemovalConfirm(onlyMcp)).toBe("Remove 1 MCP server from provider configs?");

    expect(mcpSyncConclusion(mcp, true)).toBe(mcpSyncConclusion(mcp, true));
    expect(mcpSyncConclusion(mcp, true)).toEqual({ text: "Add to Claude Code", tone: "muted" });
    expect(mcpSyncConclusion(mcp, false)).toBe(mcpSyncConclusion(mcp, false));
    expect(mcpSyncConclusion(mcp, false)).toEqual({ text: "Remove from Codex, Cursor", tone: "danger" });

    const manyMcp = {
      ...mcp,
      vendors: [
        { vendor: "claude" as const, label: "Claude Code", status: "will_add" as const },
        { vendor: "agy" as const, label: "Antigravity", status: "will_add" as const },
        { vendor: "cursor" as const, label: "Cursor", status: "will_add" as const },
        { vendor: "codex" as const, label: "Codex", status: "present" as const },
        { vendor: "pi" as const, label: "Pi", status: "present" as const },
        { vendor: "deepseek" as const, label: "DeepSeek", status: "kept" as const },
      ],
    };
    expect(mcpSyncConclusion(manyMcp, true)).toEqual({ text: "Add to 3 providers", tone: "muted" });
    expect(mcpSyncConclusion(manyMcp, false)).toEqual({ text: "Remove from 3 providers", tone: "danger" });

    const syncedMcp = { ...mcp, vendors: [{ vendor: "codex" as const, label: "Codex", status: "present" as const }] };
    expect(mcpSyncConclusion(syncedMcp, true)).toEqual({ text: "All synced", tone: "muted" });

    const hostMcp = {
      ...mcp,
      hostBound: {
        app: "ChatGPT",
        sources: [{ vendor: "codex" as const, label: "Codex" }],
        reason: "Runs from inside the ChatGPT app",
      },
    };
    expect(mcpSyncConclusion(hostMcp, false)).toEqual({ text: "Not synced (ChatGPT app)", tone: "muted" });
    expect(mcpSyncConclusion(hostMcp, true)).toEqual({ text: "Add to Claude Code", tone: "muted" });

    expect(skillSyncConclusion(skill, true)).toBe(skillSyncConclusion(skill, true));
    expect(skillSyncConclusion(skill, true)).toEqual({ text: "Add to Antigravity", tone: "muted" });
    expect(skillSyncConclusion(skill, false)).toBe(skillSyncConclusion(skill, false));
    expect(skillSyncConclusion(skill, false)).toEqual({ text: "Remove from Claude Code", tone: "danger" });

    const nonRemovableSkill = {
      ...skill,
      vendors: [{ vendor: "codex" as const, label: "Codex", status: "native" as const }],
    };
    expect(skillSyncConclusion(nonRemovableSkill, true)).toEqual({ text: "All synced", tone: "muted" });
    expect(skillSyncConclusion(nonRemovableSkill, false)).toEqual({ text: "Not synced", tone: "muted" });
  });

  it("webErrorText formats English API errors without Chinese fallbacks and splitAccountSummaryParts removes U+00B7", () => {
    expect(webErrorText(new ApiError(400, { code: null, text: "出错了（400）", raw: "Invalid API key" }))).toEqual({
      text: "Invalid API key",
      raw: "Invalid API key",
    });
    expect(webErrorText(new ApiError(400, { code: "invalid", text: "请求内容不对", raw: "Key too short" }))).toEqual({
      text: "Key too short",
      raw: "Key too short",
    });
    expect(webErrorText(new ApiError(404, { code: "device_not_found", text: "没有这台设备", hint: "到设备页刷新设备清单", raw: "没有这台设备" })).text).toBe(
      "Computer not found. Refresh the list in Computers",
    );
    expect(webErrorText(new ApiError(502, { code: null, text: "出错了（502）", raw: "那台设备连不上" })).text).toBe(
      "Can't reach this computer. Check that it's powered on and online",
    );
    expect(webErrorText(new ApiError(502, { code: null, text: "出错了（502）", raw: "<html>Bad Gateway</html>" })).text).toBe(
      "Request failed (502)",
    );
    expect(splitAccountSummaryParts("alex.chen@acme-studio.dev \u00b7 Max")).toEqual([
      "alex.chen@acme-studio.dev",
      "Max",
    ]);
    expect(splitAccountSummaryParts("alice@example.com")).toEqual(["alice@example.com"]);
  });
});

describe("useProvidersSetting 设备切换状态隔离与在途防串台", () => {
  const computers: readonly SettingsComputer[] = [
    makeDeviceView(macInfo, "online"),
    makeDeviceView(tokyoInfo, "online"),
  ];
  const providerStatus = (vendor: "codex" = "codex") => ({
    git: { installed: false, installing: false },
    providers: [
      {
        vendor,
        label: "Codex",
        installed: false,
        availability: "not_installed" as const,
        installable: true,
        updatable: false,
        authMethods: [],
        job: null,
        authFlow: null,
      },
    ],
  });

  function renderSharedProviders() {
    const { qc } = makeWrapper();
    let switchSharedDevice!: (next: string) => void;
    function Harness({ children }: { children: ReactNode }) {
      const target = useSettingsDeviceTarget(computers, "");
      switchSharedDevice = target.selectDevice;
      return createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SettingsDeviceTargetProvider, { value: target }, children),
      );
    }
    const hook = renderHook(
      () => useProvidersSetting({ enabled: true, devices: computers, defaultDeviceKey: "" }),
      { wrapper: Harness },
    );
    return { hook, switchSharedDevice: (next: string) => switchSharedDevice(next) };
  }

  it("clears rowErrors, gitError, and busyKey when shared Computer changes from another tab and ignores late in-flight results", async () => {
    let rejectMacInstall!: (reason?: unknown) => void;
    let resolveTokyoInstall!: (value: Response) => void;
    let rejectMacGit!: (reason?: unknown) => void;
    let resolveMacRefresh!: (value: Response) => void;
    let resolveTokyoRefresh!: (value: Response) => void;
    let macInstallCall = 0;
    let macGitCall = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://127.0.0.1:1");
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/api/providers") {
          if (url.searchParams.get("refresh") === "1") {
            return new Promise<Response>((resolve) => (resolveMacRefresh = resolve));
          }
          return Promise.resolve(Response.json(providerStatus()));
        }
        if (method === "GET" && url.pathname === `/d/${TOKYO_ID}/api/providers`) {
          if (url.searchParams.get("refresh") === "1") {
            return new Promise<Response>((resolve) => (resolveTokyoRefresh = resolve));
          }
          return Promise.resolve(Response.json(providerStatus()));
        }
        if (method === "POST" && url.pathname === "/api/providers/codex/install") {
          macInstallCall += 1;
          if (macInstallCall === 1) {
            return Promise.resolve(Response.json({ error: "Mac Studio local disk full" }, { status: 400 }));
          }
          return new Promise<Response>((_resolve, reject) => (rejectMacInstall = reject));
        }
        if (method === "POST" && url.pathname === `/d/${TOKYO_ID}/api/providers/codex/install`) {
          return new Promise<Response>((resolve) => (resolveTokyoInstall = resolve));
        }
        if (method === "POST" && url.pathname === API_PATHS.providerGitInstall) {
          macGitCall += 1;
          if (macGitCall === 1) {
            return Promise.resolve(Response.json({ error: "Mac git install failed" }, { status: 400 }));
          }
          return new Promise<Response>((_resolve, reject) => (rejectMacGit = reject));
        }
        return Promise.resolve(Response.json({ error: `unexpected ${method} ${url.pathname}` }, { status: 404 }));
      }),
    );

    const { hook, switchSharedDevice } = renderSharedProviders();
    await waitFor(() => expect(hook.result.current.status).not.toBeNull());

    // 1. Errors recorded on This computer must disappear when another tab changes shared Computer.
    await act(async () => {
      await hook.result.current.install("codex");
      await hook.result.current.installGit();
    });
    expect(hook.result.current.rowErrors.codex).toMatchObject({ text: "Mac Studio local disk full" });
    expect(hook.result.current.gitError).toMatchObject({ text: "Mac git install failed" });

    act(() => switchSharedDevice(TOKYO_ID));
    expect(hook.result.current.deviceKey).toBe(TOKYO_ID);
    expect(hook.result.current.rowErrors).toEqual({});
    expect(hook.result.current.gitError).toBeNull();
    expect(hook.result.current.busyKey).toBeNull();

    // Stable empty reference when re-rendering with unchanged inputs.
    const emptyErrorsRef = hook.result.current.rowErrors;
    hook.rerender();
    expect(hook.result.current.rowErrors).toBe(emptyErrorsRef);

    // 2. Switching back to Mac, starting an in-flight install, switching to Tokyo, starting Tokyo's install:
    // late failure from Mac must not write rowErrors onto Tokyo or clear Tokyo's busyKey.
    act(() => switchSharedDevice(""));
    let macInstallPromise!: Promise<unknown>;
    act(() => {
      macInstallPromise = hook.result.current.install("codex");
    });
    expect(hook.result.current.busyKey).toBe("install:codex");

    act(() => switchSharedDevice(TOKYO_ID));
    expect(hook.result.current.busyKey).toBeNull();

    let tokyoInstallPromise!: Promise<unknown>;
    act(() => {
      tokyoInstallPromise = hook.result.current.install("codex");
    });
    expect(hook.result.current.busyKey).toBe("install:codex");

    await act(async () => {
      rejectMacInstall(new Error("Stale Mac install failure"));
      await macInstallPromise;
    });
    expect(hook.result.current.rowErrors).toEqual({});
    expect(hook.result.current.busyKey).toBe("install:codex");

    await act(async () => {
      resolveTokyoInstall(Response.json(providerStatus().providers[0]));
      await tokyoInstallPromise;
    });
    expect(hook.result.current.busyKey).toBeNull();

    // 3. Stale gitError after switching Mac -> Tokyo -> Mac must not attach to the reopened Mac view.
    act(() => switchSharedDevice(""));
    let macGitPromise!: Promise<unknown>;
    act(() => {
      macGitPromise = hook.result.current.installGit();
    });
    expect(hook.result.current.busyKey).toBe("git");
    act(() => switchSharedDevice(TOKYO_ID));
    act(() => switchSharedDevice(""));
    expect(hook.result.current.busyKey).toBeNull();
    await act(async () => {
      rejectMacGit(new Error("Stale Mac git failure"));
      await macGitPromise;
    });
    expect(hook.result.current.gitError).toBeNull();

    // 4. Stale refresh finishing on Mac must not clear Tokyo's active refresh busyKey.
    let macRefreshPromise!: Promise<void>;
    act(() => {
      macRefreshPromise = hook.result.current.refresh();
    });
    expect(hook.result.current.refreshing).toBe(true);
    act(() => switchSharedDevice(TOKYO_ID));
    expect(hook.result.current.refreshing).toBe(false);
    let tokyoRefreshPromise!: Promise<void>;
    act(() => {
      tokyoRefreshPromise = hook.result.current.refresh();
    });
    expect(hook.result.current.refreshing).toBe(true);
    await act(async () => {
      resolveMacRefresh(Response.json(providerStatus()));
      await macRefreshPromise;
    });
    expect(hook.result.current.refreshing).toBe(true);
    await act(async () => {
      resolveTokyoRefresh(Response.json(providerStatus()));
      await tokyoRefreshPromise;
    });
    expect(hook.result.current.refreshing).toBe(false);
  });
});
