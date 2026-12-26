import { userEvent } from "@testing-library/user-event";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { BrowserSessionInfo } from "../../shared/index.ts";
import { FakeApi, makeSnapshot } from "../test-utils.ts";
import { SecurityPage } from "../next/settings/SecurityPage.tsx";
import { SETTLE_MS } from "../limits.ts";
import { queryClient } from "../query-client.ts";
import { pointerClick } from "../test-pointer.ts";
import * as settings from "../settings-model.ts";
import { qrModules } from "../qr-path.ts";

/** 老服务端回 { error: "internal_error" } 时网页显示的话：中文 + 怎么办（shared/errors.ts 的表）。 */
const INTERNAL = "守护进程出了意外的错，已记进日志，重试一次；还不行看日志";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

const session = (over: Partial<BrowserSessionInfo> & { id: string }): BrowserSessionInfo => ({
  userAgent: MAC,
  createdAt: 0,
  lastSeenAt: Date.now(),
  current: false,
  ...over,
});

let api: FakeApi;
let onSignedOut: Mock<() => void>;
let list: BrowserSessionInfo[];

beforeEach(() => {
  api = new FakeApi(makeSnapshot({}));
  list = [session({ id: "mac", current: true }), session({ id: "phone", userAgent: IPHONE, lastSeenAt: Date.now() - 5 * 60_000 })];
  api.browserSessions = () => ({ status: 200, body: { sessions: list } });
  api.install();
  onSignedOut = vi.fn<() => void>();
  const useSessions = settings.useBrowserSessions;
  vi.spyOn(settings, "useBrowserSessions").mockImplementation(options => useSessions({ ...options, onSignedOut }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function show() {
  render(<SecurityPage onClose={vi.fn()} />);
  await screen.findByText("iPhone Safari");
}

const rowOf = (name: string) => screen.getByRole("group", { name });
async function signOut(name: string) {
  await userEvent.click(within(rowOf(name)).getByRole("button", { name: "More for " + name }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Sign out" }));
}

describe("Signed-in browsers", () => {
  it("marks this browser and shows last activity for other devices", async () => {
    await show();
    const mine = rowOf("Mac Chrome");
    expect(within(mine).getByText("This browser")).toBeVisible();
    expect(mine.textContent).not.toContain("·");
    const phone = rowOf("iPhone Safari");
    expect(within(phone).getByText(/5m ago/)).toBeVisible();
    expect(within(phone).queryByText("This browser")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out all" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Sign in on another device" })).toBeEnabled();
  });

  it("reports a failed read and blocks mass sign-out until retry succeeds", async () => {
    api.browserSessions = () => ({ status: 401, body: { error: "unauthorized" } });
    render(<SecurityPage onClose={vi.fn()} />);
    expect(await screen.findByText("登录过期了，重新登录")).toBeVisible();
    const signOutAll = screen.getByRole("button", { name: "Sign out all" });
    expect.soft(signOutAll).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(signOutAll);
    expect.soft(screen.queryByRole("button", { name: "Sign out all?" })).toBeNull();
    expect(api.callsTo("POST", /logout-all/)).toHaveLength(0);
    api.browserSessions = () => ({ status: 200, body: { sessions: list } });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("This browser");
    expect(screen.getByRole("button", { name: "Sign out all" })).not.toHaveAttribute("aria-disabled");
    await userEvent.click(screen.getByRole("button", { name: "Sign out all" }));
    expect(screen.getByRole("button", { name: "Sign out all?" })).toBeVisible();
  });
});

describe("单个退出", () => {
  it("退别的浏览器：发 DELETE，那一行消失，别的不动，页面不刷新", async () => {
    await show();
    await signOut("iPhone Safari");
    await waitFor(() => expect(screen.queryByText("iPhone Safari")).not.toBeInTheDocument());
    expect(api.callsTo("DELETE", /^\/api\/sessions\/phone$/)).toHaveLength(1);
    expect(screen.getByText("Mac Chrome")).toBeInTheDocument();
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it("退自己（这个浏览器）：先变确认态（确认退出 / 取消），点取消恢复，点确认退出才发 DELETE 并回到登录页", async () => {
    await show();
    await signOut("Mac Chrome");
    expect(api.callsTo("DELETE", /^\/api\/sessions\/mac$/)).toHaveLength(0);
    expect(onSignedOut).not.toHaveBeenCalled();
    await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Sign out of this browser?")).toBeNull();
    expect(api.callsTo("DELETE", /sessions/)).toHaveLength(0);
    await signOut("Mac Chrome");
    await act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
    await pointerClick(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(api.callsTo("DELETE", /^\/api\/sessions\/mac$/)).toHaveLength(1);
  });

  it("失败：那一行留着，下面写原因；按钮能再点", async () => {
    api.deleteBrowserSession = () => ({ status: 500, body: { error: "internal_error" } });
    await show();
    await signOut("iPhone Safari");
    expect(await screen.findByRole("alert")).toHaveTextContent(INTERNAL);
    expect(rowOf("iPhone Safari")).toBeVisible();
    api.deleteBrowserSession = () => ({ status: 204 });
    await signOut("iPhone Safari");
    await waitFor(() => expect(screen.queryByText("iPhone Safari")).toBeNull());
    expect(api.callsTo("DELETE", /sessions/)).toHaveLength(2);
  });

  it("别人已经把它退了（404）：这一行也消失，不报错", async () => {
    api.deleteBrowserSession = () => ({ status: 404, body: { error: "not_found" } });
    await show();
    await signOut("iPhone Safari");
    await waitFor(() => expect(screen.queryByText("iPhone Safari")).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Sign out all", () => {
  it("cancels a pending confirmation if refreshing the visible sessions fails", async () => {
    await show();
    await userEvent.click(screen.getByRole("button", { name: "Sign out all" }));
    expect(screen.getByRole("button", { name: "Sign out all?" })).toBeVisible();
    const read = api.browserSessions;
    api.browserSessions = () => ({ status: 500, body: { error: "internal_error" } });
    const refresh = () => act(() => queryClient.invalidateQueries({ queryKey: settings.BROWSER_SESSIONS_QUERY_KEY }));
    await refresh();
    expect(await screen.findByRole("alert")).toHaveTextContent(INTERNAL);
    expect(rowOf("iPhone Safari")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign out all" })).toHaveAttribute("aria-disabled", "true");
    api.browserSessions = read;
    await refresh();
    await userEvent.click(screen.getByRole("button", { name: "Sign out all" }));
    expect(screen.getByRole("button", { name: "Sign out all?" })).toBeVisible();
    expect(api.callsTo("POST", /logout-all/)).toHaveLength(0);
  });

  it("点一下只是变成“确认全部退出”，不发请求；再点才发，然后回到登录页", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Sign out all" }));
    expect(api.callsTo("POST", /logout-all/)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Sign out all?" }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(api.callsTo("POST", /^\/api\/sessions\/logout-all$/)).toHaveLength(1);
  });

  it("点了又点别处（失去焦点）：退回“全部退出”，没发请求", async () => {
    await show();
    const button = screen.getByRole("button", { name: "Sign out all" });
    button.focus();
    fireEvent.click(button);
    fireEvent.blur(screen.getByRole("button", { name: "Sign out all?" }));
    expect(screen.getByRole("button", { name: "Sign out all" })).toBeInTheDocument();
    expect(api.callsTo("POST", /logout-all/)).toHaveLength(0);
  });

  it("失败：写原因，不刷新", async () => {
    api.logoutAll = () => ({ status: 500, body: { error: "internal_error" } });
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Sign out all" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out all?" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(INTERNAL);
    expect(onSignedOut).not.toHaveBeenCalled();
  });
});

describe("在手机上打开", () => {
  it("点“显示二维码”：发 POST，显示二维码和倒计时 5:00；二维码是图（有名字）", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Sign in on another device" }));
    const qr = await screen.findByRole("img", { name: "Sign-in QR code" });
    expect(qr.querySelectorAll("path").length).toBeGreaterThan(0);
    expect(api.callsTo("POST", /^\/api\/login-links$/)).toHaveLength(1);
    expect(screen.getByText(/^[45]:\d\d left$/)).toBeInTheDocument();
    // 链接本身（一次性令牌）不写在页面上
    expect(document.body.textContent).not.toContain("fake-code");
  });

  it("倒计时一秒一秒走；到点换成“已过期”和“重新生成”，二维码撤掉；重新生成发新的", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const start = Date.now();
    api.loginLink = () => ({ status: 201, body: { url: "http://127.0.0.1:4317/auth#link=a", expiresAt: Date.now() + 300_000 } });
    render(<SecurityPage onClose={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in on another device" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("5:00 left")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText("4:59 left")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(Date.now() - start).toBeGreaterThanOrEqual(300_000);
    expect(screen.getByText("Expired")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Sign-in QR code" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create again" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("img", { name: "Sign-in QR code" })).toBeInTheDocument();
    expect(api.callsTo("POST", /^\/api\/login-links$/)).toHaveLength(2);
  });

  it("手机扫码登录之后（列表里多出一个浏览器）二维码自己收起来", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    render(<SecurityPage onClose={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in on another device" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("img", { name: "Sign-in QR code" })).toBeInTheDocument();
    list = [...list, session({ id: "new", userAgent: IPHONE.replace("18_0", "18_1") })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.queryByRole("img", { name: "Sign-in QR code" })).not.toBeInTheDocument();
    expect(screen.getAllByText("iPhone Safari").length).toBe(2);
  });

  it("生成失败：写原因，没有二维码", async () => {
    api.loginLink = () => ({ status: 500, body: { error: "internal_error" } });
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Sign in on another device" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(INTERNAL);
    expect(screen.queryByRole("img", { name: "Sign-in QR code" })).not.toBeInTheDocument();
  });
});

describe("qrModules（二维码的点阵）", () => {
  it("正方形，每边至少 21 格（二维码最小的一档），里面有深有浅；同样的内容同样的点阵", () => {
    const m = qrModules("http://127.0.0.1:4317/auth#link=abc");
    expect(m.length).toBeGreaterThanOrEqual(21);
    expect(m.every((row) => row.length === m.length)).toBe(true);
    const dark = m.flat().filter(Boolean).length;
    expect(dark).toBeGreaterThan(0);
    expect(dark).toBeLessThan(m.length * m.length);
    expect(qrModules("http://127.0.0.1:4317/auth#link=abc")).toEqual(m);
  });

  it("三个角上有定位块（7×7 的框：外圈全深）", () => {
    const m = qrModules("hello");
    const n = m.length;
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
      for (let i = 0; i < 7; i++) {
        expect(m[r]![c + i]).toBe(true);
        expect(m[r + 6]![c + i]).toBe(true);
        expect(m[r + i]![c]).toBe(true);
        expect(m[r + i]![c + 6]).toBe(true);
      }
    }
  });

  it("内容越长点阵越大；长链接（43 位码的完整地址）也能编", () => {
    const short = qrModules("a").length;
    const url = `https://tokyo.tail1234.ts.net/auth#link=${"x".repeat(43)}`;
    expect(qrModules(url).length).toBeGreaterThan(short);
    expect(qrModules(url).length).toBeLessThanOrEqual(57);
  });
});
