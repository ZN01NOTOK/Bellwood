import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { WORK_CAPABILITIES } from "../shared/task-groups.ts";
import { WorkWindowServer } from "./test-work-window.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, vendorSpec } from "../shared/index.ts";
import type { AgentVendor, Message, QuotaResponse, RateLimitInfo, RateLimitWindow, SessionState, StateSnapshot, WsServerMessage } from "../shared/index.ts";
import { formatContext, formatCount, formatTokens } from "./format.ts";
import { App } from "./App.tsx";
import { pointerClick } from "./test-pointer.ts";
import { SETTLE_MS } from "./limits.ts";
import { fetchedQuotaUsage, isWaitingForQuota, listConversations, quotaUsage, runningWorkerCount, workerPhaseOf } from "./selectors.ts";
import { initialState, reducer } from "./state.ts";
import {
  FakeApi,
  FakeWebSocket,
  changeOf,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeToolMessage,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
  messageChange,
  openFirstConversation,
  sessionChange,
} from "./test-utils.ts";

let api: FakeApi;

async function boot(snapshot: StateSnapshot = withWorker(), configure?: (api: FakeApi) => void) {
  await import("./next/index.tsx");
  openFirstConversation(snapshot);
  api = new FakeApi(snapshot);
  configure?.(api);
  api.install();
  installFakeWebSocket();
  await act(async () => render(<App />));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("main");
  return FakeWebSocket.last;
}

function push(ws: FakeWebSocket, msg: WsServerMessage) {
  act(() => ws.push(msg));
}

/**
 * 小林（对话 1）派了一个 Worker“修 X”（编号 3，对话 30）。小林的会话里有“已派出”“做完了”两行；
 * Worker 的对话里有任务、它的回复和两步操作。
 */
function withWorker(over: Partial<StateSnapshot> = {}): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" })],
    conversations: [
      makeConvSnapshot(
        [
          makeMessage({ id: 1, conversationId: 1, text: "派个 Worker 修 X" }),
          makeWorkerLine({ id: 2, conversationId: 1, line: { event: "started" } }),
          makeWorkerLine({ id: 3, conversationId: 1, line: { event: "report", status: "done", summary: "改好了，测试通过" } }),
        ],
        { conversation: { id: 1, pmId: 1, title: "小林" } },
      ),
      makeConvSnapshot(
        [
          makeMessage({ id: 10, conversationId: 30, sender: "pm", sessionId: null, status: "replied", text: "任务：修 X" }),
          makeToolMessage({ id: 11, conversationId: 30, workerId: 3, text: "Bash: git status" }),
          makeToolMessage({ id: 12, conversationId: 30, workerId: 3, text: "Edit: src/x.ts" }),
          makeMessage({ id: 13, conversationId: 30, workerId: 3, text: "已经修好了" }),
        ],
        { conversation: makeWorkerConversation() },
      ),
    ],
    sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 30 })],
    ...over,
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}


const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, SETTLE_MS)));
const nav = () => screen.getByRole("navigation", { name: "Projects" });
const navRow = (name: RegExp) => within(nav()).getByText(name).closest("button")!;
const chat = () => screen.getByRole("region", { name: "小林" });
const log = () => within(chat()).getByRole("log");
const worker = () => screen.getByRole("region", { name: /修 X$/ });
const button = (name: string) => screen.getByRole("button", { name });

async function showWorker() {
  window.location.hash = "#/w/30";
  await screen.findByRole("button", { name: "Close" });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Work" })).toBeNull());
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.restoreAllMocks();
});

describe("那一行", () => {
  it("opens the report from the whole row without showing internal instructions", async () => {
    await boot();
    const row = within(log()).getByRole("button", { name: /修 X/ });
    expect(row).not.toHaveTextContent("改好了，测试通过");
    expect(within(log()).queryByText(/Started|的汇报】/)).toBeNull();
    await pointerClick(row);
    expect(location.hash).toBe("#/w/30");
    expect(within(worker()).getByText("任务：修 X")).toBeVisible();
    expect(within(worker()).getByText("已经修好了")).toBeVisible();
    await pointerClick(button("Close"));
    expect(location.hash).toBe("#/c/1");
  });

  it("开工、收工这两行不进对话：只有它们时对话里没有按钮，也没有 Started 和 Ended", async () => {
    await boot(
      withWorker({
        conversations: [
          makeConvSnapshot(
            [
              makeWorkerLine({ id: 2, conversationId: 1, line: { event: "started", readonly: true, title: "调查 Y" } }),
              makeWorkerLine({ id: 3, conversationId: 1, line: { event: "ended", title: "调查 Y" } }),
            ],
            { conversation: { id: 1, pmId: 1, title: "小林" } },
          ),
        ],
      }),
    );
    expect(within(log()).queryAllByRole("button")).toHaveLength(0);
    expect(within(log()).queryByText(/调查 Y|Started|Ended/)).not.toBeInTheDocument();
  });

  it("opens the Worker from a legacy direct message notice", async () => {
    const user = userEvent.setup();
    await boot(
      withWorker({
        conversations: [
          makeConvSnapshot(
            [makeWorkerLine({ id: 2, conversationId: 1, line: { event: "user_message", summary: "顺便改 README" }, text: "【用户直接对 Worker #3 · 修 X 说的话（Worker 已收到）】\n\n顺便改 README" })],
            { conversation: { id: 1, pmId: 1, title: "小林" } },
          ),
          withWorker().conversations[1]!,
        ],
      }),
    );
    const line = within(log()).getByRole("button", { name: "修 X You said 顺便改 README" });
    expect(within(log()).queryByText(/Worker 已收到/)).not.toBeInTheDocument();
    await user.click(line);
    expect(screen.getByRole("region", { name: /修 X$/ })).toBeInTheDocument();
  });

  it("各种事件：有问题、放弃了、没按格式、这一轮没做完、建 worktree 失败各一行，已收工不显示", async () => {
    const lines = [
      { event: "report", status: "problem", summary: "缺一个 key" },
      { event: "report", status: "gave_up", summary: "做不了" },
      { event: "report", status: "unformatted", summary: "我改完了" },
      { event: "turn_failed", status: null, summary: "被停止了" },
      { event: "worktree_failed", status: null, summary: "目录被占用" },
      { event: "ended", status: null, summary: null },
    ] as const;
    await boot(
      withWorker({
        conversations: [
          makeConvSnapshot(lines.map((line, i) => makeWorkerLine({ id: i + 2, conversationId: 1, line })), {
            conversation: { id: 1, pmId: 1, title: "小林" },
          }),
        ],
      }),
    );
    const buttons = within(log()).getAllByRole("button");
    expect(buttons).toHaveLength(5);
    expect(buttons.map(b => b.querySelector("svg")?.getAttribute("aria-label"))).toEqual(["Waiting", "Error", undefined, "Error", "Error"]);
    for (const button of buttons) expect(button).toHaveTextContent(/修 X/);
    expect(within(log()).queryByText(/Ended/)).toBeNull();
  });

  it("推一条新的汇报，会话里多一行；推收工不多；左栏那一行只有名字，不带上这些消息", async () => {
    const ws = await boot();
    const reports = () => within(log()).getAllByRole("button", { name: /修 X/ });
    expect(reports()).toHaveLength(1);
    push(ws, messageChange(11, "message.created", makeWorkerLine({ id: 4, conversationId: 1, line: { event: "ended" } })));
    expect(reports()).toHaveLength(1);
    push(ws, messageChange(12, "message.created", makeWorkerLine({ id: 5, conversationId: 1, line: { event: "report", status: "problem", summary: "缺一个 key" } })));
    expect(reports()).toHaveLength(2);
    expect(navRow(/小林/)).toHaveAccessibleName(/小林$/);
    expect(within(nav()).queryByText(/修 X|Ended|Flagged/)).not.toBeInTheDocument();
  });

  it("meta 不认识（事件名没见过）：当普通的系统提示显示原文，不崩", async () => {
    await boot(
      withWorker({
        conversations: [
          makeConvSnapshot([makeMessage({ id: 2, conversationId: 1, sender: "system", kind: "worker", text: "奇怪的一行", meta: { event: "x" } })], {
            conversation: { id: 1, pmId: 1, title: "小林" },
          }),
        ],
      }),
    );
    expect(within(log()).getByText("奇怪的一行")).toBeInTheDocument();
  });
});

describe("Sidebar", () => {
  it("不显示 Worker 的对话", async () => {
    await boot();
    expect(within(nav()).getAllByRole("listitem")).toHaveLength(1);
    expect(within(nav()).queryByText("修 X")).not.toBeInTheDocument();
  });
});

describe("Worker conversation", () => {
  it.each([
    { activity: "working", status: "running" },
    { activity: "working", status: "running", apiRetry: { attempt: 5, maxRetries: 10, retryAt: null, errorStatus: null, error: "unknown" } },
    { activity: "preparing", status: "idle" },
  ] as const)("stops only the Worker while $activity", async session => {
    const ws = await boot();
    await showWorker();
    push(ws, sessionChange(11, makeSession({ sessionId: 2, conversationId: 30, ...session })));
    if (session.activity === "preparing") {
      await pointerClick(button("More"));
      await pointerClick(await screen.findByRole("menuitem", { name: "Stop" }));
    } else await pointerClick(within(worker()).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(api.callsTo("POST", /stop$/).map(call => call.path)).toEqual(["/api/conversations/30/stop"]));
  });

  it("快照里没有的早收工 Worker：点开先单拉一次，拉到就显示它的对话", async () => {
    const full = withWorker();
    const worker = full.conversations.find((c) => c.conversation.id === 30)!;
    await boot({ ...full, conversations: full.conversations.filter((c) => c.conversation.id !== 30) }, fake => {
      fake.lookup = query => ({ status: 200, body: { conversations: query.get("ids") === "30" ? [worker] : [], sessions: [] } });
    });
    await showWorker();
    const region = await screen.findByRole("region", { name: /修 X$/ });
    expect(await within(region).findByText("已经修好了")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.path === "/api/conversations/lookup")).toHaveLength(1);
  });

  it.each(["direct link", "PM report"])("closes a missing Worker opened via %s after one lookup", async (source) => {
    const user = userEvent.setup();
    const snapshot = withWorker();
    if (source === "direct link") history.replaceState(null, "", "/#/w/30");
    await boot({ ...snapshot, conversations: snapshot.conversations.filter((c) => c.conversation.id !== 30) });
    if (source === "PM report") await user.click(within(log()).getByRole("button", { name: /修 X/ }));
    expect(await screen.findByText("Can’t load this Worker")).toBeInTheDocument();
    expect(api.calls.filter((c) => c.path === "/api/conversations/lookup").map((c) => c.query.get("ids"))).toEqual(["30"]);
    await pointerClick(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: /修 X/ })).toBeNull();
    await waitFor(() => expect(location.hash).toBe(source === "direct link" ? "#/router" : "#/c/1"));
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.queryByText("Can’t load this Worker")).toBeNull();
  });

  it("shows a failed End once and clears it on retry", async () => {
    const user = userEvent.setup();
    const end = vi.fn().mockReturnValueOnce({ status: 503, body: { error: "Unavailable" } }).mockReturnValue({ status: 202 });
    await boot(withWorker(), (fake) => { fake.endWorker = end; });
    await showWorker();
    await user.click(button("More"));
    await user.click(await screen.findByRole("menuitem", { name: "End" }));
    expect(await screen.findByText("Couldn’t end it")).toBeVisible();
    expect(end).toHaveBeenCalledExactlyOnceWith(30);
    await settle();
    await pointerClick(button("Try again"));
    await waitFor(() => expect(end).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Couldn’t end it")).toBeNull();
  });

  it("Worker 的标题栏 ⋯ 菜单显示只读（取自项目经理会话里的“已派出”那一行）", async () => {
    const user = userEvent.setup();
    await boot(
      withWorker({
        conversations: [
          makeConvSnapshot([makeWorkerLine({ id: 2, conversationId: 1, line: { readonly: true } })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([makeMessage({ id: 10, conversationId: 30, text: "x" })], { conversation: makeWorkerConversation() }),
        ],
      }),
    );
    await showWorker();
    await user.click(button("More"));
    await user.click(await screen.findByRole("menuitem", { name: "Details" }));
    expect(await screen.findByText("Read-only")).toBeVisible();
  });
});

describe("最左栏的额度", () => {
  const win = (utilization: number, over: Partial<RateLimitWindow> = {}): RateLimitWindow => ({ utilization, resetsAt: 1_793_619_600, status: "allowed", ...over });
  const limit = (windows: Record<string, RateLimitWindow>, status = "allowed"): RateLimitInfo => ({ status, resetsAt: null, windows });
  const quota = (five: number, seven: number) => limit({ five_hour: win(five), seven_day: win(seven, { resetsAt: 1_793_646_000 }) });
  const withQuota = (rateLimit: RateLimitInfo) =>
    withWorker({ sessions: [makeSession({ conversationId: 1, pmId: 1, rateLimit, lastEventAt: 5 })] });
  const railNav = () => screen.getByRole("navigation", { name: "Projects" });
  const badge = () => within(railNav()).getByRole("button", { name: /usage/i });
  // 样例里的重置时间（1_793_619_600、1_793_646_000）要在“现在”之后，不然窗口算已重置
  const T_BEFORE_RESET = (1_793_619_600 - 3600) * 1000;
  const currentQuotaServer = { platform: "darwin", folderPicker: true, fileActions: true, currentQuota: true } as const;
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T_BEFORE_RESET }));
  afterEach(() => void vi.useRealTimers());
  const currentQuotaTimers = () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
      shouldAdvanceTime: true,
      now: T_BEFORE_RESET,
    });
  };

  it("uses the current Codex account instead of the 30-day window from ledger session 201", async () => {
    vi.setSystemTime(new Date("2026-11-24T05:47:00Z"));
    const user = userEvent.setup();
    await boot(withWorker({
      server: currentQuotaServer,
      sessions: [
        makeSession({ sessionId: 201, vendor: "codex", lastEventAt: 1_794_118_727_948, rateLimit: {
          status: "allowed", resetsAt: 1_796_193_546, windows: { thirty_day: win(0.4, { resetsAt: 1_796_193_546 }) },
        } }),
        makeSession({ sessionId: 1221, vendor: "codex", lastEventAt: 1_795_409_451_168, rateLimit: limit({}, "rejected") }),
      ],
    }), (fake) => { fake.quota = () => ({ status: 200, body: {
      groups: [{ vendor: "codex", id: "codex", windows: { seven_day: win(0, { resetsAt: 1_796_104_026 }) } }],
    } }); });
    await within(railNav()).findByRole("button", { name: /usage/i });
    await user.click(badge());
    expect(screen.queryByRole("progressbar", { name: /Used in 30 days/ })).not.toBeInTheDocument();
    expect(await screen.findByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", "0");
  });

  it("shows current Claude and Antigravity quota before any session and omits expired windows", async () => {
    const user = userEvent.setup();
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => {
      fake.quota = () => ({ status: 200, body: {
        groups: [
          { vendor: "claude", id: "claude", windows: { five_hour: win(0.9, { resetsAt: T_BEFORE_RESET / 1000 }), seven_day: win(0.05) } },
          { vendor: "agy", id: "gemini", windows: { five_hour: win(0.25) } },
        ],
      } });
    });
    await user.click(await within(railNav()).findByRole("button", { name: /usage/i }));
    const claude = await screen.findByRole("region", { name: "Claude" });
    expect(within(claude).queryByRole("progressbar", { name: /Used in 5 hours/ })).not.toBeInTheDocument();
    expect(within(claude).getByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", "5");
    expect(within(screen.getByRole("region", { name: "Antigravity Gemini" })).getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "25");
  });

  it("preloads the desktop meter once, asks for one refresh per open, and reads nothing more while no vendor is refreshing", async () => {
    currentQuotaTimers();
    const user = userEvent.setup();
    const readQuota = vi.fn(() => ({ status: 200, body: {
      groups: [{ vendor: "codex", id: "codex", windows: { five_hour: win(0.25) } }],
    } }));
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => { fake.quota = readQuota; });
    const refreshes = () => api.calls.filter((c) => c.path === "/api/quota" && c.query.get("refresh") === "1").length;
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(1));
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(readQuota).toHaveBeenCalledTimes(1);
    expect(refreshes()).toBe(0);

    await user.click(badge());
    expect(await screen.findByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "25");
    await waitFor(() => expect(refreshes()).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(readQuota).toHaveBeenCalledTimes(2);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Usage" })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(readQuota).toHaveBeenCalledTimes(2);
  });

  it("reopens Usage after two minutes with the last reading while the next reading is pending", async () => {
    currentQuotaTimers();
    const user = userEvent.setup();
    const quotaReply = (utilization: number) => ({ status: 200, body: {
      groups: [{ vendor: "codex", id: "codex", windows: {
        five_hour: win(utilization),
        seven_day: win(0.2, { resetsAt: (T_BEFORE_RESET + 30_000) / 1000 }),
      } }],
    } });
    const refresh = deferred<ReturnType<typeof quotaReply>>();
    let hold = false;
    const readQuota = vi.fn<FakeApi["quota"]>(() => hold ? refresh.promise : quotaReply(0.25));
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => { fake.quota = readQuota; });
    await user.click(badge());
    expect(await screen.findByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", "20");
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(2));
    await user.keyboard("{Escape}");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(readQuota).toHaveBeenCalledTimes(2);

    hold = true;
    await user.click(badge());
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("No usage available")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "25");
    expect(screen.queryByRole("progressbar", { name: /Used in 7 days/ })).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Loading" })).toBeVisible();
    refresh.resolve(quotaReply(0.5));
    await waitFor(() => expect(screen.getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "50"));
    expect(screen.queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("shows Loading on reopen while replacing the only window after it resets", async () => {
    currentQuotaTimers();
    const user = userEvent.setup();
    const quotaReply = (window: RateLimitWindow, fetchedAt: number) => ({ status: 200, body: {
      groups: [{ vendor: "codex" as const, id: "codex", windows: { five_hour: window } }],
      vendors: [{ vendor: "codex" as const, fetchedAt, refreshing: false, lastAttempt: { at: fetchedAt, outcome: "ok" as const } }],
    } });
    const refresh = deferred<ReturnType<typeof quotaReply>>();
    let hold = false;
    const readQuota = vi.fn<FakeApi["quota"]>(() => hold ? refresh.promise : quotaReply(win(0.25, { resetsAt: (T_BEFORE_RESET + 30_000) / 1000 }), T_BEFORE_RESET));
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => { fake.quota = readQuota; });
    await user.click(badge());
    await screen.findByRole("progressbar", { name: /Used in 5 hours/ });
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(2));
    await user.keyboard("{Escape}");
    await act(() => vi.advanceTimersByTimeAsync(120_000));

    hold = true;
    await user.click(badge());
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("No usage available")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Codex" })).getByRole("img", { name: "Loading" })).toBeVisible();
    refresh.resolve(quotaReply(win(0.5), Date.now()));
    expect(await screen.findByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "50");
    expect(screen.queryByRole("img", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("reopens mobile Settings after ten minutes with the cached reading, a fresh refresh, and no closed polling", async () => {
    currentQuotaTimers();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
    const user = userEvent.setup();
    const quotaReply = (utilization: number) => ({ status: 200, body: {
      groups: [{ vendor: "codex", id: "codex", windows: { five_hour: win(utilization) } }],
    } });
    const refresh = deferred<ReturnType<typeof quotaReply>>();
    let hold = false;
    const readQuota = vi.fn<FakeApi["quota"]>(() => hold ? refresh.promise : quotaReply(0.25));
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => { fake.quota = readQuota; });
    expect(readQuota).not.toHaveBeenCalled();
    act(() => { window.location.hash = "#/settings"; });
    const bar = { name: "Codex 5h usage" };
    expect(await screen.findByRole("progressbar", bar)).toHaveAttribute("aria-valuenow", "25");
    expect(readQuota).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(screen.queryByRole("progressbar", bar)).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(readQuota).toHaveBeenCalledTimes(1);

    hold = true;
    await user.click(screen.getByRole("button", { name: /^Settings/ }));
    expect(screen.getByRole("progressbar", bar)).toHaveAttribute("aria-valuenow", "25");
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(2));
    refresh.resolve(quotaReply(0.5));
    await waitFor(() => expect(screen.getByRole("progressbar", bar)).toHaveAttribute("aria-valuenow", "50"));
  });

  it("drops the last reading of a daemon without vendor status when the refresh read fails", async () => {
    currentQuotaTimers();
    const user = userEvent.setup();
    const reading = { status: 200, body: { groups: [{ vendor: "codex", id: "codex", windows: { five_hour: win(0.25) } }] } };
    const readQuota = vi.fn<FakeApi["quota"]>(() => ({ status: 503, body: { error: "unavailable" } })).mockReturnValueOnce(reading);
    await boot(withWorker({ server: currentQuotaServer, sessions: [] }), (fake) => { fake.quota = readQuota; });
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(1));
    await user.click(badge());
    await waitFor(() => expect(readQuota).toHaveBeenCalledTimes(2));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.queryByRole("progressbar", { name: /Used in 5 hours/ })).not.toBeInTheDocument();
    expect(screen.getByText("Couldn’t update usage")).toBeVisible();
  });

  describe("Fetched Antigravity quota on legacy daemons", () => {
    const agySession = () => makeSession({ sessionId: 9, conversationId: 30, vendor: "agy", lastEventAt: 5 });
    const agyWorker = () => withWorker({ sessions: [agySession()] });
    const claudeAndAgy = () =>
      withWorker({ sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1, rateLimit: quota(0.37, 0.59), lastEventAt: 5 }), agySession()] });
    const reply = {
      groups: [
        { vendor: "agy", id: "gemini", windows: { five_hour: win(0.25), seven_day: win(0.5, { resetsAt: 1_793_646_000 }) } },
        { vendor: "agy", id: "claude_gpt", windows: { five_hour: win(0.9) } },
      ],
    };
    const ask = () => api.calls.filter((c) => c.path === "/api/quota").length;

    it("reopens Usage after ten minutes with the last legacy reading", async () => {
      currentQuotaTimers();
      const user = userEvent.setup();
      const refresh = deferred<{ status: number; body: unknown }>();
      const readQuota = vi.fn<FakeApi["quota"]>(() => refresh.promise).mockReturnValueOnce({ status: 200, body: reply });
      await boot(agyWorker(), (fake) => { fake.quota = readQuota; });
      await user.click(badge());
      await screen.findByRole("region", { name: "Antigravity Gemini" });
      await user.keyboard("{Escape}");
      await act(() => vi.advanceTimersByTimeAsync(600_000));
      expect(readQuota).toHaveBeenCalledTimes(1);

      await user.click(badge());
      expect.soft(screen.queryByText("No usage available")).not.toBeInTheDocument();
      const geminiBar = () => within(screen.getByRole("region", { name: "Antigravity Gemini" })).getByRole("progressbar", { name: /Used in 5 hours/ });
      expect(geminiBar()).toHaveAttribute("aria-valuenow", "25");
      expect(readQuota).toHaveBeenCalledTimes(2);
      refresh.resolve({ status: 200, body: { groups: [{ vendor: "agy", id: "gemini", windows: { five_hour: win(0.5) } }] } });
      await waitFor(() => expect(geminiBar()).toHaveAttribute("aria-valuenow", "50"));
    });

    it("fetches each Antigravity group on open alongside the local reading", async () => {
      const user = userEvent.setup();
      await boot(claudeAndAgy(), (fake) => { fake.quota = () => ({ status: 200, body: reply }); });
      expect(ask()).toBe(0);
      await user.click(badge());
      const gemini = await screen.findByRole("region", { name: "Antigravity Gemini" });
      expect(within(gemini).getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "25");
      expect(within(gemini).getByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", "50");
      expect(within(screen.getByRole("region", { name: "Antigravity Claude and GPT" })).getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "90");
      expect(ask()).toBe(1);
      expect(within(screen.getByRole("region", { name: "Claude" })).getByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", "59");
    });
    it("查失败或没有：不显示 agy 那块，别家的照常", async () => {
      const user = userEvent.setup();
      await boot(claudeAndAgy());
      await user.click(badge());
      await waitFor(() => expect(ask()).toBe(1));
      expect(screen.getByRole("region", { name: "Claude" })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: /Antigravity/ })).not.toBeInTheDocument();
    });

    it("offers Usage without polling when no source is available", async () => {
      await boot();
      expect(screen.getByRole("button", { name: "Usage" })).toBeVisible();
      expect(ask()).toBe(0);
    });
  });


  it("updates an open Usage window from live session data and clamps invalid values", async () => {
    const ws = await boot(withQuota(quota(0.31, 0.75)));
    await pointerClick(badge());
    const check = (five: string, seven: string) => {
      expect(screen.getByRole("progressbar", { name: /Used in 5 hours/ })).toHaveAttribute("aria-valuenow", five);
      expect(screen.getByRole("progressbar", { name: /Used in 7 days/ })).toHaveAttribute("aria-valuenow", seven);
    };
    check("31", "75");
    push(ws, sessionChange(11, makeSession({ conversationId: 1, pmId: 1, rateLimit: quota(1.2, -0.1), lastEventAt: 6 })));
    check("100", "0");
  });
});

describe("Work column", () => {
  it.each([
    { model: "sonnet", effort: "high", label: "Sonnet High" },
    { model: null, effort: null, label: "Opus 5.5" },
  ] as const)("opens details with the current model and effort: $label", async ({ model, effort, label }) => {
    const snapshot = crowd();
    const sessions = snapshot.sessions.map(s => s.conversationId === 30 ? { ...s, vendor: "claude" as const, model, effort } : s);
    await boot({ ...snapshot, sessions }, fake => {
      fake.models = () => ({ status: 200, body: { catalogs: [{ ...bundledModelCatalog("claude"), source: "vendor", defaultModel: "Opus 5.5" }] } });
    });
    await pointerClick(within(workerGroup()).getByRole("button", { name: /修 X/ }));
    expect(location.hash).toBe("#/w/30");
    await pointerClick(button("More"));
    await pointerClick(await screen.findByRole("menuitem", { name: "Details" }));
    expect(await screen.findByText(label)).toBeVisible();
    await pointerClick(button("Back"));
    expect(worker()).toBeVisible();
    await pointerClick(button("Back"));
    expect(rail()).toBeVisible();
    expect(location.hash).toBe("#/c/1");
  });

  it("lists recent deliveries and returns from Done without losing the row", async () => {
    const server = new WorkWindowServer();
    server.completed = [{ kind: "worker", conversationId: 32, workerId: 32, title: "查日志", outcome: "done", finishedAt: Date.now(), prUrl: null }];
    await boot(crowd({ workCapabilities: { ...WORK_CAPABILITIES, windows: true } }), fake => {
      const send = fake.fetch.getMockImplementation()!;
      fake.fetch.mockImplementation(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (!url.pathname.endsWith("/task-groups")) return send(input, init);
        return Response.json(await server.answer({ window: url.searchParams.get("window") === "recent" ? "recent" : "completed" }));
      });
    });
    await waitFor(() => expect(server.log).toContain("recent top"));
    const done = await within(rail()!).findByRole("region", { name: "Done" });
    expect(await within(done).findByRole("button", { name: /查日志/ })).toBeVisible();
    expect(server.asked("recent")).toEqual(["recent top"]);
    await pointerClick(within(done).getByRole("button", { name: "Done" }));
    expect(await within(screen.getByRole("region", { name: "Done" })).findByRole("button", { name: /查日志/ })).toBeVisible();
    await pointerClick(button("Back"));
    expect(await within(rail()!).findByRole("button", { name: /查日志/ })).toBeVisible();
  });

  const rail = () => screen.queryByRole("region", { name: "Work" });
  const toggle = () => button("Work");
  const closeRail = () => within(rail()!).getByRole("button", { name: "Close" });
  const workerGroup = () => within(rail()!).getByRole("region", { name: "In progress" });
  const rows = () => within(workerGroup()).getAllByRole("button").map(b => b.querySelector(".t-row-name")!.textContent!.replace(/^#\d+ /, ""));
  /** 小林（对话 1）派了 30 修 X、31 写文档、32 查日志；老马（对话 2）派了 40 老马的活。 */
  const crowd = (over: Partial<StateSnapshot> = {}) =>
    withWorker({
      pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
      conversations: [
        makeConvSnapshot([makeWorkerLine({ id: 2, conversationId: 1, line: { event: "started" } })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "老马" } }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "写文档" }) }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 32, title: "查日志" }) }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 40, pmId: 2, title: "老马的活" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
        makeSession({ sessionId: 2, conversationId: 2, pmId: 2 }),
        makeSession({ sessionId: 3, conversationId: 30, status: "running", activity: "working" }),
        makeSession({ sessionId: 4, conversationId: 31 }),
        makeSession({ sessionId: 5, conversationId: 32, status: "ended" }),
        makeSession({ sessionId: 6, conversationId: 40 }),
      ],
      ...over,
    });
  const alone = () => makeSnapshot({ pms: [makePm({ id: 1, name: "小林" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } })] });
  const installShellSize = () => {
    const observers: { cb: ResizeObserverCallback; targets: Set<Element> }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private entry: { cb: ResizeObserverCallback; targets: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.entry = { cb, targets: new Set() };
          observers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.targets.add(target);
        }
        disconnect() {
          this.entry.targets.clear();
        }
        unobserve(target: Element) {
          this.entry.targets.delete(target);
        }
      },
    );
    return (width: number) => {
      const shell = document.documentElement;
      Object.defineProperty(shell, "clientWidth", { configurable: true, value: width });
      act(() => {
        for (const { cb, targets } of observers) {
          if (targets.has(shell)) cb([{ target: shell, contentRect: { width } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        }
      });
    };
  };

  it("opens an empty list and closes it without changing the conversation", async () => {
    await boot(alone());
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    const before = chat();
    await pointerClick(toggle());
    expect(await within(rail()!).findByText("Nothing running")).toBeVisible();
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    await pointerClick(closeRail());
    expect(rail()).toBeNull();
    expect(chat()).toBe(before);
  });

  it("shows one Work list with no tabs: the PM question under Needs you, live Workers under In progress, never Pieces", async () => {
    await boot(
      crowd({
        conversations: [
          makeConvSnapshot([makeMessage({ id: 5, conversationId: 1, text: "用 A 还是 B？", meta: { needsUser: true } })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) }),
        ],
      }),
    );
    expect(within(rail()!).queryAllByRole("tab")).toHaveLength(0);
    expect(within(rail()!).getByRole("heading", { name: "Work" })).toBeInTheDocument();
    expect(within(await within(rail()!).findByRole("region", { name: "Needs you" })).getByRole("button", { name: /Needs you\s*用 A 还是 B？/ })).toBeInTheDocument();
    expect(rows()).toEqual(["修 X"]);
    expect(rail()!.textContent).not.toMatch(/\bPieces?\b/i);
  });

  it("手动收起后记住：刷新后还是收着；之后来了新的 Worker 也不自己弹开", async () => {
    const user = userEvent.setup();
    await boot(crowd());
    await user.click(toggle()!);
    cleanup();
    const ws = await boot(crowd());
    expect(rail()).not.toBeInTheDocument();
    push(ws, changeOf(11, "conversation.created", { conversation: makeWorkerConversation({ id: 33, title: "新活" }) }));
    expect(rail()).not.toBeInTheDocument();
    await user.click(toggle()!);
    cleanup();
    await boot(crowd());
    expect(rail()).toBeInTheDocument();
  });

  it("updates desktop Work when only the sandbox cards change on a legacy device", async () => {
    const ws = await boot(crowd());
    const row = () => within(workerGroup()).getByRole("button", { name: /修 X/ });
    expect(row().querySelector('[data-mark="working"]')).not.toBeNull();
    const message = makeMessage({ id: 41, conversationId: 99, meta: { needsUser: true, sandboxApprovalRef: { approvalId: 7, workerId: 3 } } });
    push(ws, messageChange(11, "message.updated", message));
    expect(within(row()).getByRole("img", { name: "Needs you" })).toBeVisible();
    expect(within(workerGroup()).getByRole("button", { name: /写文档/ })).toHaveTextContent("Waiting for PM");
    push(ws, messageChange(12, "message.updated", { ...message, meta: { ...message.meta, answered: true } }));
    expect(row().querySelector('[data-mark="working"]')).not.toBeNull();
  });

  it("一堆收工的 Worker：In progress 只列没收工的", async () => {
    const ended = Array.from({ length: 30 }, (_, i) => 100 + i);
    await boot(
      crowd({
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) }),
          ...ended.map((id) => makeConvSnapshot([], { conversation: makeWorkerConversation({ id, title: `旧活 ${id}` }) })),
        ],
        sessions: [
          makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
          makeSession({ sessionId: 3, conversationId: 30, status: "running", activity: "working" }),
          ...ended.map((id) => makeSession({ sessionId: id, conversationId: id, status: "ended" })),
        ],
      }),
    );
    expect(rows()).toEqual(["修 X"]);
  });

  it("项目经理的会话里有“收工”那一行也算收工；会话还没有的 Worker 照常列出", async () => {
    const lines = [
      makeWorkerLine({ id: 2, conversationId: 1, line: { workerConversationId: 31, event: "ended" } }),
      makeWorkerLine({ id: 3, conversationId: 1, line: { workerConversationId: 32, event: "worktree_failed" } }),
    ];
    await boot(
      crowd({
        conversations: [
          makeConvSnapshot(lines, { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, title: "写文档" }) }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 32, title: "查日志" }) }),
        ],
        sessions: [],
      }),
    );
    expect(rows()).toEqual(["修 X"]);
  });
  it("切换项目经理：列表跟着变；对方没有活跃工作时自动收起面板但保留开关", async () => {
    const user = userEvent.setup();
    await boot(crowd());
    await user.click(navRow(/老马/));
    expect(rows()).toEqual(["老马的活"]);
    cleanup();
    await boot(crowd({ conversations: crowd().conversations.filter((c) => c.conversation.id !== 40) }));
    await user.click(navRow(/老马/));
    expect(toggle()).toBeInTheDocument();
    expect(rail()).not.toBeInTheDocument();
  });

  it("实时变：收工那一行一来，这个 Worker 从 Active 列表移出", async () => {
    const ws = await boot(crowd());
    expect(rows()).toEqual(["修 X", "写文档"]);
    push(ws, messageChange(12, "message.created", makeWorkerLine({ id: 50, conversationId: 1, line: { workerConversationId: 30, event: "ended" } })));
    expect(rows()).toEqual(["写文档"]);
  });

  it("第一个 Worker 一派出来，右栏自己展开", async () => {
    const ws = await boot(alone());
    expect(rail()).not.toBeInTheDocument();
    push(ws, changeOf(11, "conversation.created", { conversation: makeWorkerConversation({ id: 33, title: "新活" }) }));
    expect(rows()).toEqual(["新活"]);
  });

  describe("没有活跃工作（没有在干活的 Worker 或活跃任务图）：右栏默认收起", () => {
    const onlyEnded = () => crowd({ sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 3, conversationId: 30, status: "ended" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }), makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) })] });
    const header = () => screen.getByRole("heading", { name: "小林" }).closest("header")!;

    it("只有收工的 Worker：右栏默认收起，顶栏按钮在；点开关打开，再点关闭并记住", async () => {
      const user = userEvent.setup();
      await boot(onlyEnded());
      expect(rail()).not.toBeInTheDocument();
      expect(within(header()).getByRole("button", { name: "Work" })).toBeInTheDocument();
      await user.click(toggle()!);
      expect(rail()).toBeInTheDocument();
      await user.click(closeRail());
      expect(rail()).not.toBeInTheDocument();
      expect(localStorage.getItem("agent-hub.rightRail")).toBe("closed");
    });

    it("手动打开后，来了在干活的 Worker 照样开着；手动打开的不记成“收起”", async () => {
      const user = userEvent.setup();
      const ws = await boot(onlyEnded());
      await user.click(toggle()!);
      expect(localStorage.getItem("agent-hub.rightRail")).toBeNull();
      push(ws, changeOf(11, "conversation.created", { conversation: makeWorkerConversation({ id: 33, title: "新活" }) }));
      expect(rows()).toEqual(["新活"]);
    });

    it("来了新的未收工 Worker：右栏自动出来", async () => {
      const ws = await boot(onlyEnded());
      expect(rail()).not.toBeInTheDocument();
      push(ws, changeOf(11, "conversation.created", { conversation: makeWorkerConversation({ id: 33, title: "新活" }) }));
      expect(rows()).toEqual(["新活"]);
    });

    it("在干活的 Worker 都收工了：右栏自己收起，开关还在", async () => {
      const ws = await boot(crowd({ sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 3, conversationId: 30, status: "running", activity: "working" })], conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }), makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) })] }));
      expect(rail()).toBeInTheDocument();
      push(ws, messageChange(12, "message.created", makeWorkerLine({ id: 50, conversationId: 1, line: { workerConversationId: 30, event: "ended" } })));
      expect(rail()).not.toBeInTheDocument();
      expect(toggle()).toHaveAttribute("aria-pressed", "false");
    });
  });

  it("returns to the current Worker after reading a side chat linked in the PM conversation", async () => {
    const snapshot = withWorker();
    const returned = makeWorkerLine({ id: 20, conversationId: 1, status: "replied", line: {
      event: "side_chat_returned", workerId: 4, workerConversationId: 40, title: "Layout options", readonly: true,
    } });
    const pm = snapshot.conversations[0]!;
    await boot({ ...snapshot, conversations: [
      { ...pm, messages: [...pm.messages, returned] }, snapshot.conversations[1]!,
      { ...makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 40, title: "Layout options" }) }), workerKind: "side_chat" },
    ] });
    await showWorker();
    const user = userEvent.setup();
    await user.click(await within(screen.getByRole("main")).findByRole("button", { name: /Layout options/ }));
    await user.click(await screen.findByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: /修 X$/ })).toBeInTheDocument();
    expect(window.location.hash).toBe("#/w/30");
  });

  it("keeps the conversation and draft visible while navigating Worker detail in a narrow desktop window", async () => {
    const resizeShell = installShellSize();
    const user = userEvent.setup();
    await boot(crowd());
    const mainBefore = chat();
    await user.type(within(mainBefore).getByRole("textbox", { name: "Message" }), "narrow draft");
    resizeShell(960);
    expect(rail()).toBeVisible();
    expect(chat()).toBe(mainBefore);
    await user.click(within(workerGroup()).getByRole("button", { name: /修 X/ }));
    expect(screen.getByRole("region", { name: /修 X$/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(rail()).toBeInTheDocument();
    expect(localStorage.getItem("agent-hub.rightRail")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(chat()).toBe(mainBefore);
    expect(screen.getByRole("main")).toBeVisible();
    expect(within(mainBefore).getByRole("textbox", { name: "Message" })).toHaveValue("narrow draft");
  });
});

describe("formatTokens / formatCount", () => {
  it("不到 1000 原样；1000 以上用 K、M，3 位有效数字，去掉多余的 0", () => {
    expect(formatTokens(0)).toBe("0 tokens");
    expect(formatTokens(1)).toBe("1 token");
    expect(formatTokens(820)).toBe("820 tokens");
    expect(formatTokens(999)).toBe("999 tokens");
    expect(formatTokens(1000)).toBe("1K tokens");
    expect(formatTokens(1234)).toBe("1.23K tokens");
    expect(formatTokens(12_340)).toBe("12.3K tokens");
    expect(formatTokens(291_000)).toBe("291K tokens");
    expect(formatTokens(6_480_000)).toBe("6.48M tokens");
    expect(formatTokens(64_800_000)).toBe("64.8M tokens");
    expect(formatTokens(648_000_000)).toBe("648M tokens");
    expect(formatTokens(1_234_000_000)).toBe("1234M tokens");
  });

  it("K 和 M 的边界：999_999 进到 1M，不写成 1000K", () => {
    expect(formatCount(999_499)).toBe("999K");
    expect(formatCount(999_500)).toBe("1M");
    expect(formatCount(999_999)).toBe("1M");
    expect(formatCount(1_000_000)).toBe("1M");
  });

  it("formatContext：现在的对话长度（不是累计）；没有记录（老 Worker、还没干过活）显示“—”", () => {
    expect(formatContext({ input: 100, cacheRead: 200_000, cacheWrite: 90_000, output: 1000, context: 158_000 })).toBe("158K context");
    expect(formatContext({ input: 100, cacheRead: 200_000, cacheWrite: 90_000, output: 1000, context: 820 })).toBe("820 context");
    expect(formatContext({ input: 100, cacheRead: 200_000, cacheWrite: 90_000, output: 1000, context: 0 })).toBe("—");
  });
});

describe("selectors", () => {
  const loaded = (snapshot: StateSnapshot) => reducer(initialState, { type: "loaded", snapshot });

  it("workerPhaseOf：收工（已收工、建 worktree 失败那一行，或会话 ended）/ 准备中（任务说明还在排队）/ 能接话", () => {
    const at = (workerMessages: Message[], lines: Message[] = [], status: "idle" | "ended" = "idle", activity: SessionState["activity"] = "idle") =>
      workerPhaseOf(
        loaded(
          withWorker({
            conversations: [
              makeConvSnapshot([makeWorkerLine({ id: 2, conversationId: 1 }), ...lines], { conversation: { id: 1, pmId: 1, title: "小林" } }),
              makeConvSnapshot(workerMessages, { conversation: makeWorkerConversation() }),
            ],
            sessions: [makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 30, status, activity })],
          }),
        ),
        30,
      );
    const task = (status: Message["status"]) => makeMessage({ id: 10, conversationId: 30, sender: "pm", status, text: "任务" });
    expect(at([task("queued")])).toBe("preparing");
    expect(at([task("delivered")])).toBe("open");
    expect(at([task("replied"), makeMessage({ id: 11, conversationId: 30, sender: "pm", status: "queued", text: "打回" })])).toBe("open");
    expect(at([task("replied")], [makeWorkerLine({ id: 3, conversationId: 1, line: { event: "ended" } })])).toBe("ended");
    expect(at([task("failed")], [makeWorkerLine({ id: 3, conversationId: 1, line: { event: "worktree_failed" } })])).toBe("ended");
    expect(at([task("queued")], [], "ended")).toBe("ended");
    // 正在跑准备命令（PR #47）
    expect(at([task("delivered")], [], "idle", "preparing")).toBe("preparing");
  });

  it("listConversations 不含 kind worker 的对话", () => {
    expect(listConversations(loaded(withWorker())).map((e) => e.id)).toEqual([1]);
  });

  it("quotaUsage：厂商 → 窗口；每个窗口各取最新的那个值（重置时间晚的）；没有数据的窗口、厂商不返回", () => {
    const state = loaded(
      withWorker({
        sessions: [
          makeSession({
            sessionId: 1,
            conversationId: 1,
            lastEventAt: 100,
            rateLimit: { status: "allowed", resetsAt: null, windows: { five_hour: { utilization: 0.2, resetsAt: 1, status: "allowed" } } },
          }),
          makeSession({
            sessionId: 2,
            conversationId: 30,
            lastEventAt: 200,
            rateLimit: { status: "allowed", resetsAt: null, windows: { five_hour: { utilization: 0.3, resetsAt: 7, status: "allowed" } } },
          }),
          makeSession({ sessionId: 3, conversationId: 31, lastEventAt: 300, rateLimit: null }),
        ],
      }),
    );
    expect(quotaUsage(state, 0)).toEqual([
      { id: "claude", name: "Claude", exhausted: false, windows: [{ key: "five_hour", short: "5h", percent: 30, resetsAt: 7, warning: false }] },
    ]);
    expect(quotaUsage(loaded(withWorker()), 0)).toEqual([]);
  });

  it("fetchedQuotaUsage：服务端回的每一组是一块（name 是厂商名，group 是组名，都按 vendor + 组 id 从 spec 取，不拼“·”），窗口按 5 小时、7 天；已过重置时间的算 0%；认不出的组、厂商跳过", () => {
    const res: QuotaResponse = {
      groups: [
        { vendor: "agy", id: "gemini", windows: { seven_day: { utilization: 0.1, resetsAt: 9_000, status: "allowed" }, five_hour: { utilization: 0.85, resetsAt: 5_000, status: "allowed" } } },
        { vendor: "agy", id: "不认识的组", windows: { five_hour: { utilization: 0.5, resetsAt: 9_000, status: "allowed" } } },
        // 同一个组 id 但这家没有按需查的额度（不是 agy 的组）：不当成 agy 的
        { vendor: "codex", id: "gemini", windows: { five_hour: { utilization: 0.5, resetsAt: 9_000, status: "allowed" } } },
        { vendor: "不认识的厂商" as AgentVendor, id: "gemini", windows: { five_hour: { utilization: 0.5, resetsAt: 9_000, status: "allowed" } } },
      ],
    };
    expect(fetchedQuotaUsage(res, 0)).toEqual([
      {
        id: "gemini",
        name: "Antigravity",
        group: "Gemini",
        exhausted: false,
        windows: [
          { key: "five_hour", short: "5h", percent: 85, resetsAt: 5_000, warning: true },
          { key: "seven_day", short: "7d", percent: 10, resetsAt: 9_000, warning: false },
        ],
      },
    ]);
    expect(fetchedQuotaUsage(res, 6_000_000)[0]!.windows[0]).toMatchObject({ percent: 0, resetsAt: null, warning: false });
    expect(fetchedQuotaUsage({ groups: [] }, 0)).toEqual([]);
  });

  it("新网页兼容旧后台不带 vendor 的 quota；旧网页按组 id 仍能读新响应", () => {
    const windows = { five_hour: { utilization: 0.85, resetsAt: 5000, status: "allowed" as const } };
    const legacy = { groups: [{ id: "gemini", name: "Gemini", windows }] };
    const current: QuotaResponse = { groups: [{ vendor: "agy", id: "gemini", windows }] };
    expect(fetchedQuotaUsage(legacy, 0)).toEqual(fetchedQuotaUsage(current, 0));
    expect(fetchedQuotaUsage(legacy, 0)[0]).toMatchObject({ name: "Antigravity", group: "Gemini" });
    // 旧网页只读取 id/windows，再从本地 spec 取组名。
    const oldGroup = vendorSpec("agy").quota!.fetched!.groups.find((g) => g.key === current.groups[0]!.id);
    expect(oldGroup?.name).toBe("Gemini");
  });

  // 真实数据（2026-11-07 21:04）：codex 会话的 30 天窗口 resetsAt 1796193545（12/2 14:39）比 claude 会话的 5 小时窗口 1794070800 晚，
  // 以前各家的会话混着挑“重置时间晚的”，claude 的 5 小时就显示成了 codex 的时间。
  it("quotaUsage：每家厂商只看自己会话的额度，不混", () => {
    const state = loaded(
      withWorker({
        sessions: [
          makeSession({
            sessionId: 1,
            conversationId: 1,
            vendor: "claude",
            lastEventAt: 100,
            rateLimit: { status: "allowed", resetsAt: null, windows: { five_hour: { utilization: 0.06, resetsAt: 1_794_070_800, status: "allowed" } } },
          }),
          makeSession({
            sessionId: 2,
            conversationId: 30,
            vendor: "codex",
            lastEventAt: 200,
            rateLimit: { status: "allowed", resetsAt: null, windows: { thirty_day: { utilization: 0.19, resetsAt: 1_796_193_545, status: "allowed" } } },
          }),
        ],
      }),
    );
    expect(quotaUsage(state, 0)).toEqual([
      { id: "claude", name: "Claude", exhausted: false, windows: [{ key: "five_hour", short: "5h", percent: 6, resetsAt: 1_794_070_800, warning: false }] },
      { id: "codex", name: "Codex", exhausted: false, windows: [{ key: "thirty_day", short: "30d", percent: 19, resetsAt: 1_796_193_545, warning: false }] },
    ]);
  });

  // 真实数据（2026-11-09 16:42）：
  // 1) 旧会话 159（11-07，PR #170 前）把 30 天窗口 resetsAt 1796193546（12/2 14:39，距事件 592 小时）误写进 five_hour（26%）；
  // 2) 旧会话 201（11-08，free 套餐）只有 thirty_day（40%，resetsAt 1796193546）；
  // 3) 新会话 306、309（11-09，切到 plus 套餐）只有 five_hour（resetsAt 1794219196，18:13）和 seven_day（16%，resetsAt 1794805996，11/16 13:13）；
  // 4) 16:37 会话 309（Worker #266，对话 275）因 5 小时额度耗尽 turn_failed（You’ve hit your usage limit ... try again at 6:13 PM.）。
  it("quotaUsage：2026-11-09 真实数据：过滤跨度超出窗口时长的旧脏数据与旧套餐残留的 30 天窗口，并在会话因额度 turn_failed 时反映 100% 耗尽", () => {
    const now = 1_794_213_754_000; // 2026-11-09 16:42:34
    const state = loaded(
      withWorker({
        conversations: [
          makeConvSnapshot(
            [
              makeWorkerLine({
                id: 26171,
                conversationId: 1,
                createdAt: 1_794_213_423_022,
                line: {
                  workerId: 266,
                  workerConversationId: 275,
                  title: "审查 PR #196",
                  event: "turn_failed",
                  status: null,
                  summary:
                    "failed: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 6:13 PM.",
                },
              }),
            ],
            { conversation: { id: 1, pmId: 1, title: "小林" } },
          ),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 275, pmId: 1, title: "审查 PR #196" }) }),
        ],
        sessions: [
          makeSession({
            sessionId: 159,
            conversationId: 150,
            vendor: "codex",
            lastEventAt: 1_794_059_960_242,
            rateLimit: {
              status: "allowed",
              resetsAt: 1_796_193_546,
              windows: { five_hour: { utilization: 0.26, resetsAt: 1_796_193_546, status: "allowed" } },
            },
          }),
          makeSession({
            sessionId: 201,
            conversationId: 190,
            vendor: "codex",
            lastEventAt: 1_794_118_727_948,
            rateLimit: {
              status: "allowed",
              resetsAt: 1_796_193_546,
              windows: { thirty_day: { utilization: 0.4, resetsAt: 1_796_193_546, status: "allowed" } },
            },
          }),
          makeSession({
            sessionId: 306,
            conversationId: 272,
            vendor: "codex",
            lastEventAt: 1_794_212_831_606,
            rateLimit: {
              status: "allowed",
              resetsAt: 1_794_219_196,
              windows: {
                five_hour: { utilization: 0.88, resetsAt: 1_794_219_196, status: "allowed" },
                seven_day: { utilization: 0.14, resetsAt: 1_794_805_996, status: "allowed" },
              },
            },
          }),
          makeSession({
            sessionId: 309,
            conversationId: 275,
            vendor: "codex",
            lastEventAt: 1_794_213_440_509,
            rateLimit: {
              status: "allowed",
              resetsAt: 1_794_219_196,
              windows: {
                five_hour: { utilization: 0.99, resetsAt: 1_794_219_196, status: "allowed" },
                seven_day: { utilization: 0.16, resetsAt: 1_794_805_996, status: "allowed" },
              },
            },
          }),
        ],
      }),
    );
    expect(quotaUsage(state, now)).toEqual([
      {
        id: "codex",
        name: "Codex",
        exhausted: true,
        windows: [
          { key: "five_hour", short: "5h", percent: 100, resetsAt: 1_794_219_196, warning: true },
          { key: "seven_day", short: "7d", percent: 16, resetsAt: 1_794_805_996, warning: false },
        ],
      },
    ]);
  });

  // 2026-11-18 对话 #205：会话 #867 12:25 因额度失败，12:26 切到另一个模型后发“继续”，新一轮正常在跑
  describe("quotaUsage：会话因额度失败后又开始了新一轮", () => {
    const RESET = 1_794_990_000;
    const now = (RESET - 3600) * 1000;
    const quotaFailed = (id: number) =>
      makeUserMessage({ id, conversationId: 205, sessionId: 867, status: "failed", failureReason: "failed: You’ve hit your usage limit. Try again at 3:48 PM.", updatedAt: now - 120_000 });
    const stateOf = (messages: Message[]) =>
      loaded(
        withWorker({
          conversations: [makeConvSnapshot(messages, { conversation: { id: 205, pmId: 1, title: "PM" } })],
          sessions: [
            makeSession({
              sessionId: 867,
              conversationId: 205,
              vendor: "codex",
              lastEventAt: now - 60_000,
              rateLimit: { status: "allowed", resetsAt: null, windows: { five_hour: { utilization: 1, resetsAt: RESET, status: "allowed" } } },
            }),
          ],
        }),
      );

    it("最近一轮就是这次额度失败：标用完", () => {
      expect(quotaUsage(stateOf([quotaFailed(1)]), now)[0]!.exhausted).toBe(true);
    });

    it("失败之后又有一条开始处理了：旧的失败不再把它标回用完", () => {
      const state = stateOf([quotaFailed(1), makeMessage({ id: 2, conversationId: 205, sessionId: 867 }), makeUserMessage({ id: 3, conversationId: 205, sessionId: 867, status: "processing", text: "继续" })]);
      expect(quotaUsage(state, now)[0]!.exhausted).toBe(false);
    });

    it("失败之后只是又排了一条（还没开始）：仍是用完", () => {
      const state = stateOf([quotaFailed(1), makeUserMessage({ id: 3, conversationId: 205, sessionId: 867, status: "queued", text: "继续" })]);
      expect(quotaUsage(state, now)[0]!.exhausted).toBe(true);
    });
  });

  // 真实日志（2026-11-04）：5 小时窗口 14:30 重置（resetsAt 1793773800），重置前 0.96~0.99；重置后第一条事件 14:3x 才带来新窗口 resetsAt 1793791800
  describe("quotaUsage：重置前后的真实序列", () => {
    const RESET = 1_793_773_800;
    const NEXT_RESET = 1_793_791_800;
    const SEVEN_DAY_RESET = 1_794_250_800;
    const rl = (five: number, fiveReset: number, seven: number, status = "allowed") => ({
      status,
      resetsAt: fiveReset,
      windows: {
        five_hour: { utilization: five, resetsAt: fiveReset, status },
        seven_day: { utilization: seven, resetsAt: SEVEN_DAY_RESET, status: "allowed" },
      },
    });
    const stateOf = (sessions: ReturnType<typeof makeSession>[]) => loaded(withWorker({ sessions }));
    const five = (state: ReturnType<typeof stateOf>, now: number) => quotaUsage(state, now)[0]?.windows.find((w) => w.key === "five_hour");
    const before = (RESET - 600) * 1000;
    const after = (RESET + 600) * 1000;

    it("重置前：照常显示 99%、带重置时间、快用完", () => {
      const state = stateOf([makeSession({ sessionId: 18, conversationId: 30, lastEventAt: 100, rateLimit: rl(0.99, RESET, 0.31, "allowed_warning") })]);
      expect(five(state, before)).toEqual({ key: "five_hour", short: "5h", percent: 99, resetsAt: RESET, warning: true });
    });

    it("过了 resetsAt 还没有新事件：5 小时窗口算已重置，显示 0%、没有重置时间、不标快用完；7 天窗口不受影响", () => {
      const state = stateOf([makeSession({ sessionId: 18, conversationId: 30, lastEventAt: 100, rateLimit: rl(0.99, RESET, 0.31, "allowed_warning") })]);
      expect(five(state, after)).toEqual({ key: "five_hour", short: "5h", percent: 0, resetsAt: null, warning: false });
      expect(quotaUsage(state, after)[0]!.windows.find((w) => w.key === "seven_day")).toMatchObject({ percent: 31, resetsAt: SEVEN_DAY_RESET });
    });

    it("重置后第一条新事件到了（新 resetsAt、utilization 0）：显示新窗口的值和新的重置时间", () => {
      const state = stateOf([makeSession({ sessionId: 1, conversationId: 1, lastEventAt: 200, rateLimit: rl(0, NEXT_RESET, 0.31) })]);
      expect(five(state, after)).toEqual({ key: "five_hour", short: "5h", percent: 0, resetsAt: NEXT_RESET, warning: false });
    });

    it("旧会话（重置前的 99%，lastEventAt 更新）和新会话（重置后的 3%）并存：取新窗口的，不按 lastEventAt 选", () => {
      const state = stateOf([
        makeSession({ sessionId: 3, conversationId: 30, lastEventAt: 900, rateLimit: rl(0.98, RESET, 0.31, "allowed_warning") }),
        makeSession({ sessionId: 21, conversationId: 31, lastEventAt: 300, rateLimit: rl(0.03, NEXT_RESET, 0.31) }),
      ]);
      expect(five(state, after)).toMatchObject({ percent: 3, resetsAt: NEXT_RESET, warning: false });
    });

    it("同一个窗口里几个会话的值不一样：取最高的（窗口里只增不减，高的是最新的），不管 lastEventAt", () => {
      const state = stateOf([
        makeSession({ sessionId: 17, conversationId: 30, lastEventAt: 900, rateLimit: rl(0.96, RESET, 0.31) }),
        makeSession({ sessionId: 18, conversationId: 31, lastEventAt: 100, rateLimit: rl(0.99, RESET, 0.31) }),
      ]);
      expect(five(state, before)).toMatchObject({ percent: 99 });
    });

    it("用完（rejected）：重置前是已用完；过了 resetsAt 不再是已用完", () => {
      const state = stateOf([makeSession({ sessionId: 3, conversationId: 30, lastEventAt: 100, rateLimit: rl(1, RESET, 0.31, "rejected") })]);
      expect(quotaUsage(state, before)[0]!.exhausted).toBe(true);
      expect(quotaUsage(state, after)[0]!.exhausted).toBe(false);
    });

    it("isWaitingForQuota：rejected 且 resetsAt 已过，不再算等额度", () => {
      const session = makeSession({ rateLimit: rl(1, RESET, 0.31, "rejected") });
      expect(isWaitingForQuota(session, before)).toBe(true);
      expect(isWaitingForQuota(session, after)).toBe(false);
    });
  });

  it("runningWorkerCount：只数这个项目经理派的 Worker 对话里最新一代会话不是 idle 的", () => {
    const state = loaded(
      withWorker({
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1 }) }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 31, pmId: 1 }) }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 40, pmId: 2 }) }),
        ],
        sessions: [
          makeSession({ sessionId: 2, conversationId: 30, generation: 1, activity: "working" }),
          // 31：旧一代在跑，最新一代空闲 → 不算
          makeSession({ sessionId: 3, conversationId: 31, generation: 1, activity: "working" }),
          makeSession({ sessionId: 4, conversationId: 31, generation: 2, activity: "idle" }),
          makeSession({ sessionId: 5, conversationId: 40, activity: "working" }),
        ],
      }),
    );
    expect(runningWorkerCount(state, 1)).toBe(1);
    expect(runningWorkerCount(state, 2)).toBe(1);
    expect(runningWorkerCount(state, 3)).toBe(0);
  });

  it("31b runningWorkerCount：准备中的 Worker 也算在跑", () => {
    const state = loaded(
      withWorker({
        conversations: [
          makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1 }) }),
        ],
        sessions: [makeSession({ sessionId: 2, conversationId: 30, activity: "preparing" })],
      }),
    );
    expect(runningWorkerCount(state, 1)).toBe(1);
  });
});

describe("在 Worker 页面直接对它说话", () => {
  async function openWorker(snapshot?: StateSnapshot) {
    const user = userEvent.setup();
    const active = withWorker({ sessions: [makeSession({ conversationId: 1, pmId: 1 }), makeSession({ sessionId: 2, conversationId: 30, status: "running", activity: "working" })] });
    const ws = await boot(snapshot ?? active);
    await showWorker();
    const section = screen.getByRole("region", { name: /修 X$/ });
    return { user, ws, section, box: () => within(worker()).getByRole("textbox", { name: "Message" }) };
  }

  it("有和项目经理页面一样的输入框；回车发到 Worker 的对话，先乐观显示成我的气泡，真消息到了不重复", async () => {
    const { user, ws, section, box } = await openWorker();
    expect(box()).toHaveAttribute("placeholder", "Message");
    const gate = deferred<{ status: number; body: unknown }>();
    api.postMessage = () => gate.promise;
    await user.type(box(), "顺便改 README{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /messages$/)).toHaveLength(1));
    const call = api.callsTo("POST", /messages$/)[0]!;
    expect(call.path).toBe("/api/conversations/30/messages");
    expect(call.body).toMatchObject({ text: "顺便改 README" });
    expect(box()).toHaveValue("");
    const mine = within(section).getByText("顺便改 README").closest<HTMLElement>(".t-own")!;
    expect(mine).toHaveAttribute("data-waiting", "true");
    expect(within(mine).queryByText("Queued")).toBeNull();
    const clientId = (call.body as { clientId: string }).clientId;
    push(
      ws,
      messageChange(11, "message.created", makeUserMessage({ id: 40, conversationId: 30, workerId: 3, text: "顺便改 README", status: "queued", dedupeKey: `client:30:${clientId}` })),
    );
    gate.resolve({ status: 200, body: { messageId: 40 } });
    await act(async () => {});
    expect(within(section).getAllByText("顺便改 README")).toHaveLength(1);
    expect(within(within(section).getByText("顺便改 README").closest<HTMLElement>(".t-own")!).queryByText("Queued")).toBeNull();
  });

  it("distinguishes my messages from those sent by the project manager", async () => {
    const { section } = await openWorker(
      withWorker({
        conversations: [
          makeConvSnapshot([makeWorkerLine({ id: 2, conversationId: 1 })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot(
            [
              makeMessage({ id: 10, conversationId: 30, sender: "pm", sessionId: null, status: "replied", text: "任务：修 X" }),
              makeUserMessage({ id: 11, conversationId: 30, workerId: 3, text: "我插一句" }),
            ],
            { conversation: makeWorkerConversation() },
          ),
        ],
      }),
    );
    expect(within(section).getByText("任务：修 X").closest(".t-own")).toBeNull();
    expect(within(section).getByText("我插一句")).toHaveClass("t-own");
  });

  it("草稿按对话分开：Worker 页面打了一半回到项目经理，项目经理的输入框是空的；再回来草稿还在", async () => {
    const { user, box } = await openWorker();
    await user.type(box(), "写了一半");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(within(screen.getByRole("region", { name: "小林" })).getByRole("textbox")).toHaveValue("");
    await showWorker();
    expect(box()).toHaveValue("写了一半");
  });

  it("Worker 正忙：输入框照样能发，和项目经理页面一样", async () => {
    const { user, ws, box } = await openWorker();
    push(ws, sessionChange(11, makeSession({ sessionId: 2, conversationId: 30, status: "running", activity: "working", currentTool: "Bash" })));
    expect(box()).toBeEnabled();
    await user.type(box(), "忙完看一下这个{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /messages$/)).toHaveLength(1));
  });

  it("Worker 已收工（会话 ended）：不显示输入框", async () => {
    const { ws, section } = await openWorker();
    expect(within(section).getByRole("textbox")).toBeInTheDocument();
    push(ws, sessionChange(11, makeSession({ sessionId: 2, conversationId: 30, status: "ended" })));
    expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(section).getByText("已经修好了")).toBeInTheDocument();
  });

  it("项目经理已经让它收工（有“已收工”那一行），会话还在跑完这一轮：Worker 页面不显示输入框，工作面板也算收工", async () => {
    const user = userEvent.setup();
    const { ws, section } = await openWorker();
    push(ws, sessionChange(11, makeSession({ sessionId: 2, conversationId: 30, status: "running", activity: "working" })));
    push(ws, messageChange(12, "message.created", makeWorkerLine({ id: 20, conversationId: 1, line: { event: "ended" } })));
    expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    // Nothing left running, so the panel may have folded away; the toggle still brings it back.
    if (screen.queryByRole("region", { name: "Work" }) === null) await user.click(screen.getByRole("button", { name: "Work" }));
    const aside = await screen.findByRole("region", { name: "Work" });
    expect(within(aside).getByText("Nothing running")).toBeInTheDocument();
  });

  it("建 worktree 失败（worktree_failed 那一行）：不显示输入框，显示失败原因而非 Completed", async () => {
    const { ws, section } = await openWorker();
    push(ws, messageChange(12, "message.created", makeWorkerLine({ id: 20, conversationId: 1, line: { event: "worktree_failed", summary: "目录被占用" } })));
    expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
    expect(section).toHaveTextContent("Couldn’t create its worktree");
    expect(within(section).queryByText("Completed")).not.toBeInTheDocument();
  });

  it("keeps a draft through setup and blocks sending until delivery", async () => {
    const { ws, box, section } = await openWorker(
      withWorker({
        conversations: [
          makeConvSnapshot([makeWorkerLine({ id: 2, conversationId: 1 })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
          makeConvSnapshot([makeMessage({ id: 10, conversationId: 30, sender: "pm", status: "queued", text: "任务：修 X" })], {
            conversation: makeWorkerConversation(),
          }),
        ],
      }),
    );
    await userEvent.type(box(), "draft{Enter}");
    expect(box()).toHaveValue("draft");
    expect(api.callsTo("POST", /messages$/)).toHaveLength(0);
    expect(within(section).getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
    push(ws, messageChange(11, "message.updated", makeMessage({ id: 10, conversationId: 30, sender: "pm", status: "delivered", text: "任务：修 X" })));
    expect(within(section).getByText("Waiting for 小林")).toBeVisible();
    expect(within(section).getByText("Not sent: draft")).toBeVisible();
    push(ws, sessionChange(12, makeSession({ sessionId: 2, conversationId: 30, status: "running", activity: "working" })));
    expect(box()).toHaveValue("draft");
    expect(box()).toBeEnabled();
    expect(box()).toHaveAttribute("placeholder", "Message");
  });

  it("和项目经理页面一样能带文件：回形针选文件，先上传、再发到 Worker 的对话；草稿和待发文件按对话分开", async () => {
    const { user, section, box } = await openWorker();
    await user.type(box(), "看这个");
    await user.upload(within(section).getByLabelText("Choose files") as HTMLInputElement, [new File(["内容"], "日志.txt", { type: "text/plain" })]);
    expect(within(within(section).getByRole("list", { name: "Files to send" })).getByText("日志.txt")).toBeInTheDocument();
    // 回到项目经理：它的输入框上没有这份待发文件
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(within(screen.getByRole("region", { name: "小林" })).queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
    await showWorker();
    const again = screen.getByRole("region", { name: /修 X$/ });
    await pointerClick(within(again).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(api.callsTo("POST", /messages$/)).toHaveLength(1));
    const call = api.callsTo("POST", /messages$/)[0]!;
    expect(call.path).toBe("/api/conversations/30/messages");
    expect(call.body).toMatchObject({ text: "看这个", attachmentIds: [expect.any(String)] });
    expect(api.uploads.map((u) => u.name)).toEqual(["日志.txt"]);
  });

  it("切对话不重复发：Worker 页面带文件发出去以后回到项目经理再发，只多一条发给项目经理的、不带那份文件，也不再上传", async () => {
    const { user, section, box } = await openWorker();
    await user.upload(within(section).getByLabelText("Choose files") as HTMLInputElement, [new File(["内容"], "日志.txt", { type: "text/plain" })]);
    await user.type(box(), "看这个{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /messages$/)).toHaveLength(1));
    await waitFor(() => expect(within(section).queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Close" }));
    const pm = screen.getByRole("region", { name: "小林" });
    expect(within(pm).queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
    await user.type(within(pm).getByRole("textbox", { name: "Message" }), "收到了吗{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /messages$/)).toHaveLength(2));
    const [toWorker, toPm] = api.callsTo("POST", /messages$/);
    expect(toWorker!.path).toBe("/api/conversations/30/messages");
    expect(toPm!.path).toBe("/api/conversations/1/messages");
    expect(toPm!.body).not.toHaveProperty("attachmentIds");
    expect(api.uploads).toHaveLength(1);
    // 再回 Worker：输入框和待发列表是空的
    await showWorker();
    const again = screen.getByRole("region", { name: /修 X$/ });
    expect(within(again).getByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(within(again).queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
  });

  it("retries an interrupted send to the same Worker with the same client id", async () => {
    const { user, section, box } = await openWorker();
    const post = api.postMessage;
    api.postMessage = () => { throw new TypeError("Failed to fetch"); };
    await user.type(box(), "还在吗{Enter}");
    const retry = await within(section).findByRole("button", { name: "Try again" });
    api.postMessage = post;
    await settle();
    await pointerClick(retry);
    const posts = api.callsTo("POST", /messages$/);
    expect(posts.map(p => p.path)).toEqual(["/api/conversations/30/messages", "/api/conversations/30/messages"]);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });

  it("已收工的历史 Worker 对话（初始快照 messages 为空、hasMore 为 true）：点开详情时自动按需拉取历史消息并展示", async () => {
    await boot(
      withWorker({
        sessions: [
          makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
          makeSession({ sessionId: 2, conversationId: 30, status: "ended", activity: "idle" }),
        ],
        conversations: [
          makeConvSnapshot(
            [
              makeWorkerLine({ id: 2, conversationId: 1 }),
              makeWorkerLine({ id: 3, conversationId: 1, line: { event: "ended", summary: "搞定" } }),
            ],
            {
              conversation: { id: 1, pmId: 1, title: "小林" },
            },
          ),
          makeConvSnapshot([], { conversation: makeWorkerConversation(), hasMore: true }),
        ],
      }),
    );
    api.older = (conversationId, before) => {
      expect(conversationId).toBe(30);
      expect(before).toBe(Number.MAX_SAFE_INTEGER);
      return {
        status: 200,
        body: {
          messages: [
            makeMessage({ id: 10, conversationId: 30, sender: "pm", text: "任务：压缩状态快照" }),
            makeMessage({ id: 11, conversationId: 30, sender: "agent", text: "已完成快照瘦身与 gzip 压缩" }),
          ],
          hasMore: false,
        },
      };
    };
    await showWorker();
    const section = screen.getByRole("region", { name: /修 X$/ });
    expect(await within(section).findByText("任务：压缩状态快照")).toBeInTheDocument();
    expect(within(section).getByText("已完成快照瘦身与 gzip 压缩")).toBeInTheDocument();
    expect(within(section).queryByRole("textbox")).not.toBeInTheDocument();
  });
});
