// Router 工作台 v2（docs/ui-standard.md 第 21 条、docs/router-workbench-v2-design.md）：待拍板托盘 + 指令与简报时间流的端到端行为与守卫测试。
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SANDBOX_APPROVAL } from "../../test/sandbox-approval-fixture.ts";
import {
  DEFAULT_AGENT_VENDOR,
  ROUTER_BRIEFINGS_SNAPSHOT_MAX_BYTES,
  ROUTER_COMMANDS_SNAPSHOT_MAX_BYTES,
  ROUTER_STREAM_PAGE_SIZE,
  VENDOR_LIST,
  bundledModelCatalog,
  effortLabel,
  effortsFor,
  emptyRouterSlice,
  formatSandboxApprovalCardText,
  modelShortLabel,
  WS_UPSTREAM_OPEN_TEXT,
  type DeviceInfo,
  type ModelCatalog,
  type RouterCommandRecord,
  type RouterCommandsPage,
  type RouterDecisionItem,
  type RouterSettings,
  type RouterReportItem,
  type StateSnapshot,
  type TaskGraph,
} from "../shared/index.ts";
import { App } from "./App.tsx";
import { DRAFTS_STORAGE_KEY, resetAutoReloadForTests } from "./auto-reload.ts";
import { OFFLINE_AFTER_MS } from "./devices.ts";
import {
  briefingEntryOfReport,
  mergeRouterStream,
  routerStreamPosOf,
  turnEntryOfCommand,
  type RouterStreamEntry,
  type RouterStreamSource,
} from "./router-stream.ts";
import { resetQueryClient } from "./query-client.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import {
  FakeApi,
  FakeWebSocket,
  changeOf,
  installFakeNotification,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  messageChange,
  sessionChange,
} from "./test-utils.ts";

// 渲染次数守卫（第 5.3 节）：时间流组件每画一次调一次 useStickToBottom；每个回合、每条简报每画一次就会重新调一次这里的 Markdown（不是 memo）。
const renders = vi.hoisted(() => ({ stream: 0, markdown: [] as string[] }));
vi.mock("./useStickToBottom.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./useStickToBottom.ts")>();
  return {
    ...mod,
    useStickToBottom: (...args: Parameters<typeof mod.useStickToBottom>) => {
      renders.stream++;
      return mod.useStickToBottom(...args);
    },
  };
});
vi.mock("./components/Markdown.tsx", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./components/Markdown.tsx")>();
  return {
    ...mod,
    Markdown: (props: Parameters<typeof mod.Markdown>[0]) => {
      renders.markdown.push(props.text);
      return createElement(mod.Markdown, props);
    },
  };
});

const LOCAL_ID = "00000000-0000-4000-8000-000000000001";
const TOKYO_ID = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

function installViewport(mode: "wide" | "mobile") {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mode === "mobile" && query === MOBILE_SHELL_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function makeDecisionItem(over: Partial<RouterDecisionItem> = {}): RouterDecisionItem {
  return {
    id: 101,
    kind: "decision",
    status: "pending",
    pmId: 1,
    projectId: 10,
    conversationId: 1,
    question: "缓存层选哪种淘汰策略？",
    context: "需要同时满足 30 天驻留与引用稳定",
    options: ["(Recommended) WeakMap + 容量上限", "纯定时清理"],
    askMessageId: null,
    resolution: null,
    createdAt: 20_000,
    updatedAt: 20_000,
    ...over,
  };
}

function makeReportItem(over: Partial<RouterReportItem> = {}): RouterReportItem {
  return {
    id: 201,
    kind: "report",
    status: "unread",
    pmId: 1,
    projectId: 10,
    conversationId: 1,
    summary: "已完成第 1 波账本与快照瘦身",
    links: [
      { label: "PR #410", target: "https://github.com/example/agent-hub/pull/410" },
      { label: "Piece #30", target: "#/w/30" },
    ],
    createdAt: 18_000,
    updatedAt: 18_000,
    ...over,
  };
}

function makeCommandRecord(over: Partial<RouterCommandRecord> = {}): RouterCommandRecord {
  return {
    id: 301,
    clientId: "cmd-1",
    inputText: "让小林检查一下缓存上限",
    vendor: DEFAULT_AGENT_VENDOR,
    model: null,
    effort: null,
    status: "dispatched",
    plan: { intent: "dispatch", reply: "已转给本机（MacBook）的小林", actions: [], track: "A" },
    // 守护进程写进账本的是本机的真实设备编号（UUID），不是网页里的 "local"
    dispatched: [
      {
        deviceId: LOCAL_ID,
        deviceName: "MacBook",
        pmId: 1,
        pmName: "小林",
        projectId: 10,
        projectName: "agent-hub",
        conversationId: 1,
        messageId: 88,
        ok: true,
        op: "pm.forward",
      },
    ],
    error: null,
    durationMs: 420,
    createdAt: Date.now() - 25_000,
    updatedAt: Date.now() - 25_000,
    ...over,
  };
}

/** jsdom 不排版：给滚动区一个可控的 scrollHeight / clientHeight / scrollTop。 */
function fakeLayout(el: HTMLElement, initial: { scrollHeight: number; clientHeight: number }) {
  const box = { ...initial, scrollTop: 0 };
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => box.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => box.clientHeight });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => box.scrollTop,
    set: (v: number) => {
      box.scrollTop = Math.max(0, Math.min(v, box.scrollHeight - box.clientHeight));
    },
  });
  return box;
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

function installFleet(opts: {
  local?: StateSnapshot;
  tokyo?: StateSnapshot;
  tokyoOnline?: boolean;
  /** GET /api/router/commands（更早的指令）；不给就回空页。 */
  commandsPage?: (query: URLSearchParams) => RouterCommandsPage;
}) {
  const localSnap =
    opts.local ??
    makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 30, kind: "worker", pmId: 1, projectId: 10, title: "修缓存" } }),
      ],
    });
  const localApi = new FakeApi(localSnap);
  const tokyoApi = opts.tokyo ? new FakeApi(opts.tokyo) : null;
  let tokyoOffline = opts.tokyoOnline === false;
  const devices: DeviceInfo[] = [
    { id: LOCAL_ID, name: "MacBook", self: true, platform: "darwin", online: true, link: "local" as const, fingerprint: null },
    ...(tokyoApi
      ? [{ id: TOKYO_ID, name: "Tokyo", self: false, platform: "linux", online: true, link: "relay" as const, fingerprint: null }]
      : []),
  ];

  const commandPageCalls: URLSearchParams[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://127.0.0.1:1");
    if (url.pathname === "/api/devices" && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ devices }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const peerMatch = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (peerMatch) {
      const peerId = peerMatch[1]!;
      const rest = peerMatch[2]! + url.search;
      if (peerId === TOKYO_ID && tokyoApi) {
        if (tokyoOffline) {
          return new Response(JSON.stringify({ error: "连不上 Tokyo", code: "device_offline" }), {
            status: 502,
            headers: { "content-type": "application/json" },
          });
        }
        return tokyoApi.fetch(rest, init);
      }
      return new Response(JSON.stringify({ error: "not found", code: "device_not_found" }), { status: 404 });
    }
    if (url.pathname === "/api/router/commands" && (init?.method ?? "GET") === "GET") {
      commandPageCalls.push(url.searchParams);
      const page = opts.commandsPage?.(url.searchParams) ?? { commands: [], nextCursor: null, hasMore: false };
      return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json" } });
    }
    return localApi.fetch(input, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    localApi,
    tokyoApi,
    fetchMock,
    commandPageCalls,
    setTokyoOffline: (v: boolean) => {
      tokyoOffline = v;
    },
  };
}

function openSockets() {
  for (const ws of FakeWebSocket.instances) {
    if (ws.readyState === 0) ws.open();
  }
}

/** 入口本机的那条 WebSocket（别的设备的地址带 /d/<设备编号>/）。 */
function localSocket(): FakeWebSocket {
  const ws = FakeWebSocket.instances.findLast((w) => !w.url.includes("/d/"));
  if (!ws) throw new Error("还没有入口本机的 WebSocket");
  return ws;
}

async function openRouter() {
  const view = renderWithQuery(<App />);
  await screen.findByRole("heading", { level: 1, name: "Router" });
  act(openSockets);
  return view;
}

const timeline = () => screen.getByRole("log", { name: "Router timeline" });
/** 时间流里的回合（一条指令一个）。 */
const turns = () => [...timeline().querySelectorAll<HTMLElement>("[data-router-turn]")];
const turnOf = (text: string) => {
  const turn = turns().find((t) => t.querySelector("[data-bubble]")?.textContent === text);
  if (!turn) throw new Error(`时间流里没有这条指令：${text}`);
  return turn;
};

beforeEach(() => {
  resetQueryClient();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  installViewport("wide");
  installFakeWebSocket();
  installFakeNotification("default");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Router 第 2 波：路由与默认落地页", () => {
  it("keeps Open in Settings focused when the selected Router host becomes ready", async () => {
    const { localApi, tokyoApi } = installFleet({ tokyo: makeSnapshot({}) });
    localApi.account = () => ({
      status: 200,
      body: {
        state: "signed_in", login: { provider: "github", userId: "1", login: "alice" },
        accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa", relayUrl: "https://relay.example", relay: "connected",
        devices: [], approvals: [], centerPriority: [TOKYO_ID, LOCAL_ID], feishuHolder: TOKYO_ID,
      },
    });
    let connect = () => {};
    const pending = new Promise<void>((resolve) => { connect = resolve; });
    const state = tokyoApi!.state;
    tokyoApi!.state = () => pending.then(state);
    const user = userEvent.setup();
    await openRouter();
    const trigger = await screen.findByRole("button", { name: "Router capabilities" });
    await within(trigger.closest("header")!).findByText("Connecting…");
    trigger.focus();
    await user.keyboard("{Enter}");
    const popover = within(await screen.findByRole("dialog", { name: "Router capabilities" }));
    const action = () => popover.getByRole("button", { name: "Open in Settings" });
    await waitFor(() => expect(action()).toHaveFocus());
    expect(tokyoApi!.callsTo("GET", /^\/api\/router\/capabilities$/)).toHaveLength(0);
    connect();
    await popover.findByRole("searchbox", { name: "Search capabilities" });
    act(openSockets);
    expect(tokyoApi!.callsTo("GET", /^\/api\/router\/capabilities$/)).toHaveLength(1);
    expect(action()).toHaveFocus();
    await user.keyboard("{Enter}");
    const settings = within(await screen.findByRole("dialog", { name: "Settings" }));
    expect(settings.getByRole("tab", { name: "Router" })).toHaveAttribute("aria-selected", "true");
    expect(await settings.findByText("Hosted on Tokyo")).toBeVisible();
  });

  it("电脑外壳空 hash 展示 Router，网址不变，呈现纯白碳黑中性调、无右栏，全空时居中展示 All clear、不渲染 Needs You 托盘", async () => {
    const { localApi } = installFleet({});
    const beforeLen = window.history.length;
    const { container } = renderWithQuery(<App />);
    await waitFor(() => expect(localApi.callsTo("GET", /^\/api\/state$/).length).toBeGreaterThan(0));
    act(openSockets);

    expect(await screen.findByRole("heading", { level: 1, name: "Router" })).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(window.history.length).toBe(beforeLen);

    // 什么都没有：没有气泡、没有右栏；没有待拍板项时托盘整块不渲染，不留标题
    expect(container.querySelector("[class*='bubble-']")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Work panel" })).toBeNull();
    expect(screen.queryByText("Needs You")).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs You" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();

    // 空态：All clear
    const main = container.querySelector("main")!;
    const allClear = within(main).getByText("All clear");
    expect(allClear).toBeInTheDocument();
    const emptyAvatar = allClear.parentElement?.querySelector("[data-slot='router-avatar']");
    expect(emptyAvatar).toBeNull();
  });

  it("手机外壳空 hash 保持列表页首页（底栏 TabBar 挂 Router 入口且不带激活态），点击进入 #/router，点 Projects 退回列表页", async () => {
    installViewport("mobile");
    const { localApi } = installFleet({});
    const user = userEvent.setup();
    renderWithQuery(<App />);
    await waitFor(() => expect(localApi.callsTo("GET", /^\/api\/state$/).length).toBeGreaterThan(0));
    act(openSockets);

    // 手机首页停在列表页，网址仍是空 hash
    const tabBar = await screen.findByRole("navigation", { name: "Mobile navigation" });
    const routerEntry = within(tabBar).getByRole("button", { name: /Router/ });
    expect(window.location.hash).toBe("");
    expect(routerEntry).not.toHaveAttribute("aria-current");

    await user.click(routerEntry);
    expect(window.location.hash).toBe("#/router");
    expect(await screen.findByRole("heading", { level: 1, name: "Router" })).toBeInTheDocument();
    // 390px 宽放不下长的那句：换短句，不缩字号
    expect(screen.getByPlaceholderText("Tell Router…")).toBeInTheDocument();

    await user.click(within(screen.getByRole("navigation", { name: "Mobile navigation" })).getByRole("button", { name: "Projects" }));
    expect(window.location.hash).toBe("");
    expect(await screen.findByRole("region", { name: "Project managers" })).toBeInTheDocument();
  });
});

describe("最左栏嫩芽铃入口与项目列表去重", () => {
  it("Sidebar 渲染 置顶铃铛 与跨机等待徽标，列表不再重复渲染 Needs You 分组", async () => {
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: {
        ...emptyRouterSlice(),
        items: [makeDecisionItem({ question: "本机拍板问题" }), makeReportItem({ summary: "本机里程碑汇报" })],
      },
    });
    const tokyoGate: TaskGraph = {
      id: 5,
      projectId: 20,
      pmId: 2,
      conversationId: 2,
      title: "远端发布",
      status: "active",
      originMsgId: null,
      nodes: [
        {
          key: "gate-tokyo",
          title: "远端门禁",
          status: "waiting",
          waitingFor: "user",
          skipped: false,
          sortOrder: 0,
          activeWorkerId: null,
          workerIds: [],
          gateQuestion: "Tokyo 要灰度吗？",
          gateOptions: ["灰度", "全量"],
          gateSummaryMd: "指标平稳",
          gateRecommended: "灰度",
          gateAskMessageId: null,
          decision: null,
          artifact: null,
          createdAt: 30_000,
          updatedAt: 30_000,
        },
      ],
      edges: [],
      createdAt: 30_000,
      updatedAt: 30_000,
      completedAt: null,
      readySince: null,
    };
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-svc", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
      activeTaskGraphs: [tokyoGate],
    });

    const { localApi } = installFleet({ local: localSnap, tokyo: tokyoSnap });
    localApi.resources = () => ({ status: 200, body: { attentionCount: 1, held: [], totalDiskBytes: 0 } });
    renderWithQuery(<App />);
    await waitFor(() => expect(localApi.callsTo("GET", /^\/api\/state$/).length).toBeGreaterThan(0));
    act(openSockets);

    const rail = await screen.findByRole("navigation", { name: "Workspace" });
    const routerBtn = await within(rail).findByRole("button", { name: /Router/ });
    expect(routerBtn).toHaveAttribute("aria-current", "page");
    expect(routerBtn.querySelector("[data-slot='router-avatar']")).toBeNull();
    expect(routerBtn.className).not.toContain("jelly");
    await waitFor(() => expect(screen.getByTestId("rail-router-badge")).toHaveTextContent("2"));
    expect(routerBtn.querySelector("span.rounded-full")).toHaveClass("bg-attention");
    const settings = await within(rail).findByRole("button", { name: "Settings (1 to review)" });
    expect(settings.querySelector("span")).toHaveClass("bg-attention");

    await userEvent.click(within(rail).getByRole("button", { name: /MacBook/ }));
    const projectsRegion = await screen.findByRole("region", { name: "Project managers" });
    expect(within(projectsRegion).queryByRole("region", { name: "Needs You" })).toBeNull();
  });
});

describe("Needs You 托盘", () => {
  it("shows one sandbox approval for a waiting graph step and no generic decision", async () => {
    const approval = {
      ...SANDBOX_APPROVAL, conversationId: 1, status: "pending", decidedBy: null, decisionClientId: null, decidedAt: null,
    } as const;
    const graph: TaskGraph = {
      id: 7, projectId: 10, pmId: 1, conversationId: 1, title: "Desktop check", status: "active",
      originMsgId: null, edges: [], createdAt: 1, updatedAt: 1, completedAt: null, readySince: null,
      nodes: [{
        key: "run", title: "Inspect Calculator", status: "waiting", waitingFor: "user", skipped: false, sortOrder: 0,
        activeWorkerId: approval.workerId, workerIds: [approval.workerId], artifact: null, decision: null,
        gateQuestion: null, gateOptions: [], gateSummaryMd: null, gateRecommended: null, gateAskMessageId: null,
        sandboxApproval: { id: approval.id, text: formatSandboxApprovalCardText(approval) }, createdAt: 1, updatedAt: 1,
      }],
    };
    installFleet({ local: makeSnapshot({
      pms: [makePm({ id: 1 })],
      projects: [makeProject({ id: 10, pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10 } })],
      activeTaskGraphs: [graph],
      pendingSandboxApprovals: [approval],
    }) });
    await openRouter();
    const tray = await screen.findByRole("region", { name: "Needs You" });
    expect(within(tray).getAllByRole("article")).toHaveLength(1);
    expect(within(tray).getByRole("article", { name: "Worker sandbox approval" })).toBeInTheDocument();
    expect(within(tray).getByRole("button", { name: /^Needs You\s*1$/ })).toBeInTheDocument();
  });

  it("第一张完整展开、其余收成一行；三合一拍板、失败回滚保留草稿、拍掉一张下一张自动展开、点一行换它展开、离线设备灰态禁用，不用拼接符", async () => {
    const measure = new WeakMap<Element, () => void>();
    class ResizeProbe extends ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        this.observe = (target) => measure.set(target, () => callback([], this));
      }
    }
    vi.spyOn(globalThis, "ResizeObserver").mockImplementation(ResizeProbe);
    const now = Date.now();
    const d1 = makeDecisionItem({ id: 101, question: "接口节流窗口设多少？", options: ["(Recommended) 70ms", "150ms"], createdAt: now - 60_000 });
    const d2 = makeDecisionItem({ id: 102, question: "是否同步更新文档？", options: ["立即更新", "下轮再补"], createdAt: now - 120_000 });
    const d3 = makeDecisionItem({ id: 103, question: "保留多少天历史？", options: ["30 天", "90 天"], createdAt: now - 180_000 });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [d1, d2, d3] },
    });
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-api", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
      router: {
        ...emptyRouterSlice(),
        items: [makeDecisionItem({ id: 901, pmId: 2, projectId: 20, conversationId: 2, question: "远端离线时的待决卡", options: ["方案甲", "方案乙"], createdAt: now - 48 * 60 * 60_000 })],
      },
    });

    const { localApi, setTokyoOffline } = installFleet({ local: localSnap, tokyo: tokyoSnap, tokyoOnline: true });
    let failNext = false;
    localApi.resolveRouterItem = (_id, _body) => {
      if (failNext) {
        failNext = false;
        return { status: 409, body: { error: "该待决项已被其他终端处理", code: "conflict" } };
      }
      return { status: 200, body: { item: { ...d1, status: "resolved" }, messageId: 501 } };
    };

    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    await waitFor(() => expect(within(tray).getByText("远端离线时的待决卡")).toBeInTheDocument());
    const dateLabel = /^(?:\d{4}\/)?\d{1,2}\/\d{1,2}$/;
    expect(within(tray).queryAllByText((text) => /[·|/]/.test(text) && !dateLabel.test(text))).toHaveLength(0);
    // 数量在托盘标题上，顶栏不再重复
    expect(within(tray).getByRole("button", { name: /Needs You/ })).toHaveTextContent("4");
    const routerHeader = screen.getByRole("heading", { level: 1, name: "Router" }).closest("header")!;
    expect(within(routerHeader).queryByText("4")).toBeNull();
    expect(within(routerHeader).queryByText(/Needs You/i)).toBeNull();
    // 托盘和时间流、输入框左右对齐，收敛为单一纵向滚动区（零 50dvh 嵌套滚动裁剪）
    expect(tray.className).toMatch(/chat-column/);
    expect(tray.querySelector("[class*='max-h-[50dvh]']")).toBeNull();
    expect(tray.querySelector("[class*='max-h-[45dvh]']")).toBeNull();
    expect(tray.querySelector(".router-tray-scroll")).toBeNull();
    const routerScroll = document.querySelector<HTMLElement>("[data-router-scroll]");
    expect(routerScroll).not.toBeNull();
    expect(routerScroll!.contains(tray)).toBe(true);
    expect(routerScroll!.contains(timeline())).toBe(true);
    expect(timeline().className).not.toContain("overflow-y-auto");

    expect(tray.querySelectorAll("article")).toHaveLength(1);
    const rows = within(tray).getAllByRole("button", { expanded: false });
    const questions = ["是否同步更新文档？", "保留多少天历史？", "远端离线时的待决卡"];
    const labels = rows.map((row, index) => within(row).getByText(questions[index]!));
    expect(labels.map((label) => label.textContent)).toEqual(questions);
    const resize = (width: number) => act(() => {
      for (const label of labels) {
        Object.defineProperty(label, "scrollWidth", { value: 160, configurable: true });
        Object.defineProperty(label, "clientWidth", { value: width, configurable: true });
        measure.get(label)!();
      }
    });
    resize(120);
    expect(labels.map((label) => label.getAttribute("title"))).toEqual(questions);
    resize(160);
    for (const row of rows) expect(row.querySelector("[title]")).toBeNull();
    expect(rows[0]).toHaveClass("min-h-11");
    expect(rows[0]!.querySelector(".truncate")).toHaveTextContent("是否同步更新文档？");
    expect(within(tray).queryByRole("button", { name: "Show more" })).toBeNull();

    // 路径 A：一键纯点选秒定（乐观隐藏），下一张自动展开
    const card1 = within(tray).getByText("接口节流窗口设多少？").closest("article")!;
    expect(within(card1).getByText("Recommended")).toBeInTheDocument();
    expect(within(card1).getByRole("button", { name: "小林" })).toBeInTheDocument();
    expect(within(card1).queryByText("agent-hub")).toBeNull();
    await user.click(within(card1).getByRole("button", { name: /70ms/ }));
    expect(within(tray).queryByText("接口节流窗口设多少？")).toBeNull();
    expect(localApi.callsTo("POST", /^\/api\/router\/items\/101\/resolve$/)[0]?.body).toMatchObject({ optionIndex: 0 });
    const card2 = within(tray).getByText("是否同步更新文档？").closest("article")!;
    expect(card2).not.toBeNull();
    expect(tray.querySelectorAll("article")).toHaveLength(1);

    // 路径 B + 失败回滚：输入备注后点击选项，接口报错时卡片回弹且保留输入的备注并显示中文错误
    failNext = true;
    await user.type(within(card2).getByLabelText("Your reply"), "补在第 21 节末尾");
    await user.click(within(card2).getByRole("button", { name: /立即更新/ }));
    await waitFor(() => expect(within(tray).getByRole("alert")).toHaveTextContent("该待决项已被其他终端处理"));
    const restored = within(tray).getByText("是否同步更新文档？").closest("article")!;
    expect(within(restored).getByDisplayValue("补在第 21 节末尾")).toBeInTheDocument();

    // 按键展开下一张卡时，焦点跟随问题；路径 C：不点选项，纯文字回车提交（optionIndex: null）。
    within(tray).getByRole("button", { name: /保留多少天历史？/ }).focus();
    await user.keyboard("{Enter}");
    expect(tray.querySelectorAll("article")).toHaveLength(1);
    const card3 = within(tray).getByText("保留多少天历史？").closest("article")!;
    expect(within(card3).getByRole("heading", { name: "保留多少天历史？" })).toHaveFocus();
    await user.type(within(card3).getByLabelText("Your reply"), "改成 45 天折中{Enter}");
    await waitFor(() =>
      expect(localApi.callsTo("POST", /^\/api\/router\/items\/103\/resolve$/)[0]?.body).toMatchObject({ optionIndex: null, note: "改成 45 天折中" }),
    );

    // 远端设备断线超过 OFFLINE_AFTER_MS：那一行切到实色离线底；点开是实色离线底 + Offline 的卡，按钮禁用
    const tokyoWs = FakeWebSocket.instances.find((w) => w.url.includes(`/d/${TOKYO_ID}/`));
    expect(tokyoWs).toBeDefined();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    setTokyoOffline(true);
    act(() => tokyoWs!.drop());
    act(() => void vi.advanceTimersByTime(OFFLINE_AFTER_MS + 1_000));
    vi.useRealTimers();
    await waitFor(() => expect(within(tray).getByRole("button", { name: /远端离线时的待决卡/ })).toHaveAttribute("data-offline", "true"));
    expect(within(tray).getByRole("button", { name: /远端离线时的待决卡/ })).toHaveClass("bg-panel");
    expect(within(tray).getByRole("button", { name: /远端离线时的待决卡/ }).className).not.toContain("opacity-");
    await user.click(within(tray).getByRole("button", { name: /远端离线时的待决卡/ }));
    const offlineCard = within(tray).getByText("远端离线时的待决卡").closest("article")!;
    expect(within(offlineCard).getByText("Offline")).toBeInTheDocument();
    // 离线态使用 100% 实色中性底与 Offline 徽标，绝不用半透明淡化
    expect(offlineCard).toHaveAttribute("data-offline", "true");
    expect(offlineCard).toHaveClass("bg-chat-wait");
    expect(offlineCard.className).not.toContain("opacity-");
    expect(within(offlineCard).getByRole("button", { name: /方案甲/ })).toBeDisabled();
  });

  it("远端设备（Tokyo）confirm 检查点卡多次打回循环：直接发自定义意见路由至 /d/<tokyo>/decide，同节点二次出新检查点卡即使跳过中间帧也立即可见可点", async () => {
    const makeTokyoCheckpointGraph = (askMessageId: number, summaryMd: string, updatedAt: number): TaskGraph => ({
      id: 5,
      projectId: 20,
      pmId: 2,
      conversationId: 2,
      title: "东京检查点流水线",
      status: "active",
      originMsgId: null,
      nodes: [
        {
          key: "design",
          title: "架构方案",
          status: "waiting",
          waitingFor: "user",
          skipped: false,
          sortOrder: 0,
          activeWorkerId: 31,
          workerIds: [31],
          artifact: { summary: summaryMd },
          gateQuestion: "请确认步骤「架构方案」的结果",
          gateOptions: ["通过", "打回"],
          gateSummaryMd: summaryMd,
          gateRecommended: "通过",
          gateAskMessageId: askMessageId,
          gateCheckpoint: true,
          decision: null,
          createdAt: 1_000,
          updatedAt,
        },
      ],
      edges: [],
      createdAt: 1_000,
      updatedAt,
      completedAt: null,
      readySince: null,
    });

    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-api", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
      activeTaskGraphs: [makeTokyoCheckpointGraph(201, "第一版方案初稿", 2_000)],
    });

    const { localApi, tokyoApi } = installFleet({ tokyo: tokyoSnap, tokyoOnline: true });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const card1 = await waitFor(() => within(tray).getByText("请确认步骤「架构方案」的结果").closest("article")!);
    expect(within(card1).getByText("Recommended")).toBeInTheDocument();

    // 1. 直接输入自定义修改意见并点发送箭头（未选「通过」/「打回」）：路由到远端 Tokyo /decide，本机零请求
    await user.type(within(card1).getByLabelText("Your reply"), "缓存改用 lru-cache");
    await user.click(within(card1).getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(tokyoApi!.callsTo("POST", /^\/api\/task-graphs\/5\/nodes\/design\/decide$/)).toHaveLength(1),
    );
    expect(tokyoApi!.callsTo("POST", /^\/api\/task-graphs\/5\/nodes\/design\/decide$/)[0]!.body).toMatchObject({
      choice: null,
      note: "缓存改用 lru-cache",
    });
    expect(localApi.callsTo("POST", /^\/api\/task-graphs\//)).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "Needs You" })).toBeNull();

    // 2. 远端直接推送同一节点第二轮检查点卡（跳过中间 running 帧，askMessageId=202, updatedAt=5000）：新卡立即展示且可点「通过」
    const tokyoWs = FakeWebSocket.instances.find((w) => w.url.includes(`/d/${TOKYO_ID}/`))!;
    act(() =>
      tokyoWs.push(
        changeOf(11, "task_graph.updated", {
          graph: makeTokyoCheckpointGraph(202, "第二版已改用 lru-cache", 5_000),
        }),
      ),
    );

    const tray2 = await screen.findByRole("region", { name: "Needs You" });
    const card2 = within(tray2).getByText("请确认步骤「架构方案」的结果").closest("article")!;
    expect(within(card2).getByText("第二版已改用 lru-cache")).toBeInTheDocument();
    await user.click(within(card2).getByRole("button", { name: /通过/ }));
    await waitFor(() =>
      expect(tokyoApi!.callsTo("POST", /^\/api\/task-graphs\/5\/nodes\/design\/decide$/)).toHaveLength(2),
    );
    expect(tokyoApi!.callsTo("POST", /^\/api\/task-graphs\/5\/nodes\/design\/decide$/)[1]!.body).toMatchObject({
      choice: "通过",
    });
  });

  it("草稿保活与防串卡：在默认展开卡编辑期间新卡插入不抢焦点不切卡，且继续回车提交给原卡而非新卡", async () => {
    const item1 = makeDecisionItem({
      id: 101,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "小林：缓存层用什么？",
      options: ["lru-cache", "Map"],
      askMessageId: 501,
      createdAt: 20_000,
      updatedAt: 20_000,
    });
    const item2 = makeDecisionItem({
      id: 102,
      pmId: 2,
      projectId: 11,
      conversationId: 2,
      question: "老马：数据库迁移立即执行吗？",
      options: ["执行", "暂缓"],
      askMessageId: 502,
      createdAt: 30_000,
      updatedAt: 30_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
      projects: [
        makeProject({ id: 10, name: "web", pmId: 1, conversationId: 1 }),
        makeProject({ id: 11, name: "db", pmId: 2, conversationId: 2 }),
      ],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 11, title: "老马" } }),
      ],
      router: { ...emptyRouterSlice(), items: [item1] },
    });
    const { localApi } = installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const card1 = within(tray).getByText("小林：缓存层用什么？").closest("article")!;
    const replyBox = within(card1).getByLabelText("Your reply") as HTMLTextAreaElement;
    await user.type(replyBox, "给小林的意见：用 lru-cache");
    expect(document.activeElement).toBe(replyBox);

    act(() => localSocket().push(changeOf(20, "router.item.created", { item: item2 })));

    await waitFor(() => expect(within(tray).getByRole("button", { name: /老马：数据库迁移立即执行吗？/ })).toBeInTheDocument());
    expect(within(tray).getByText("小林：缓存层用什么？").closest("article")).toBe(card1);
    expect(replyBox.value).toBe("给小林的意见：用 lru-cache");
    expect(document.activeElement).toBe(replyBox);

    await user.type(replyBox, "！{Enter}");
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/items\/101\/resolve$/)).toHaveLength(1));
    expect(localApi.callsTo("POST", /^\/api\/router\/items\/101\/resolve$/)[0]!.body).toMatchObject({
      optionIndex: null,
      note: "给小林的意见：用 lru-cache！",
    });
    expect(localApi.callsTo("POST", /^\/api\/router\/items\/102\/resolve$/)).toHaveLength(0);
  });

  it("草稿保活与防串卡：当前卡被远端定案/替换时保留只读可复制草稿且绝不把焦点移给下一张卡；空草稿切卡亦不串焦", async () => {
    const item1 = makeDecisionItem({
      id: 101,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "小林：现在发版吗？",
      options: ["发版", "再等等"],
      askMessageId: 601,
      createdAt: 30_000,
      updatedAt: 30_000,
    });
    const item2 = makeDecisionItem({
      id: 102,
      pmId: 2,
      projectId: 11,
      conversationId: 2,
      question: "老马：删掉旧索引吗？",
      options: ["删", "留着"],
      askMessageId: 602,
      createdAt: 20_000,
      updatedAt: 20_000,
    });
    const item3 = makeDecisionItem({
      id: 103,
      pmId: 2,
      projectId: 11,
      conversationId: 2,
      question: "老马：改端口吗？",
      options: ["改", "不改"],
      askMessageId: 603,
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
      projects: [
        makeProject({ id: 10, name: "web", pmId: 1, conversationId: 1 }),
        makeProject({ id: 11, name: "db", pmId: 2, conversationId: 2 }),
      ],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 11, title: "老马" } }),
      ],
      router: { ...emptyRouterSlice(), items: [item1, item2, item3] },
    });
    const { localApi } = installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const card1 = within(tray).getByText("小林：现在发版吗？").closest("article")!;
    await user.type(within(card1).getByLabelText("Your reply"), "马上执行");

    act(() => localSocket().push(changeOf(21, "router.item.updated", { item: { ...item1, status: "superseded" } })));

    const closedCard = await waitFor(() => {
      const el = tray.querySelector<HTMLElement>("[data-closed-draft-card]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(within(closedCard).getByText("Closed")).toBeInTheDocument();
    expect(within(closedCard).getByText("Unsent reply")).toBeInTheDocument();
    expect(within(closedCard).getByText("马上执行")).toBeInTheDocument();
    expect(within(closedCard).getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
    await user.keyboard("吧{Enter}");
    expect(localApi.callsTo("POST", /^\/api\/router\/items\/102\/resolve$/)).toHaveLength(0);

    // 点 Dismiss 后展开下一张卡；即使空草稿聚焦 item2，item2 被远端关闭后焦点也绝不落到 item3
    await user.click(within(closedCard).getByRole("button", { name: "Dismiss" }));
    const card2 = await waitFor(() => within(tray).getByText("老马：删掉旧索引吗？").closest("article")!);
    const box2 = within(card2).getByLabelText("Your reply");
    await user.click(box2);
    expect(document.activeElement).toBe(box2);

    act(() => localSocket().push(changeOf(22, "router.item.updated", { item: { ...item2, status: "superseded" } })));

    const card3 = await waitFor(() => within(tray).getByText("老马：改端口吗？").closest("article")!);
    expect(document.activeElement).not.toBe(within(card3).getByLabelText("Your reply"));
    await user.keyboard("误发{Enter}");
    expect(localApi.callsTo("POST", /^\/api\/router\/items\/103\/resolve$/)).toHaveLength(0);
  });

  it("同一张拍板卡在 Router 与 PM 对话 AskCard 之间共享草稿", async () => {
    const askMsg = makeMessage({
      id: 701,
      conversationId: 1,
      text: "确认 API 版本",
      meta: { needsUser: true, options: ["v1", "v2"] },
      dedupeKey: "ask:1:701",
    });
    const item = makeDecisionItem({
      id: 101,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "确认 API 版本",
      options: ["v1", "v2"],
      askMessageId: 701,
      createdAt: 20_000,
      updatedAt: 20_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "web", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([askMsg], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [item] },
    });
    installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const card = within(tray).getByText("确认 API 版本").closest("article")!;
    await user.type(within(card).getByLabelText("Your reply"), "先发 v2 并保留 v1 兼容");

    await user.click(within(card).getByRole("button", { name: "小林" }));
    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-message-id="701"] [data-ask-card]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect((within(askCard).getByRole("textbox", { name: "Your reply" }) as HTMLTextAreaElement).value).toBe("先发 v2 并保留 v1 兼容");
  });

  it("收起的行超过 3 条出 Show more；标题整行可点收起，收起后时间流照常；防重入：同一帧连点同一张卡只提交一次", async () => {
    const now = Date.now();
    const decisions = Array.from({ length: 6 }, (_, i) => makeDecisionItem({ id: 111 + i, question: `第 ${i + 1} 个问题`, options: ["好", "不好"], createdAt: now - (i + 1) * 1_000 }));
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: decisions, commands: [makeCommandRecord()] },
    });
    const { localApi } = installFleet({ local: localSnap });
    let releaseResolve: (() => void) | null = null;
    localApi.resolveRouterItem = () =>
      new Promise((resolve) => {
        releaseResolve = () => resolve({ status: 200, body: { item: { ...decisions[0]!, status: "resolved" }, messageId: 502 } });
      });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    expect(tray.querySelectorAll("article")).toHaveLength(1);
    expect(within(tray).getAllByRole("button", { expanded: false }).filter((b) => /个问题/.test(b.textContent ?? ""))).toHaveLength(3);
    await user.click(within(tray).getByRole("button", { name: "Show more" }));
    expect(within(tray).getAllByRole("button", { expanded: false }).filter((b) => /个问题/.test(b.textContent ?? ""))).toHaveLength(5);
    const showLess = within(tray).getByRole("button", { name: "Show less" });
    expect(showLess).toBeInTheDocument();
    expect(showLess).toHaveClass("-mx-1", "px-1");

    const composerDock = screen.getByPlaceholderText(/Tell Router/).closest(".composer-dock") as HTMLElement;
    expect(composerDock).toHaveClass("bg-background", "pt-2");
    expect(composerDock).not.toHaveClass("-mt-6.5");
    expect(composerDock).not.toHaveClass("pointer-events-none");

    // 收起托盘：只剩标题一行，时间流和输入框都在
    const title = within(tray).getByRole("button", { name: /Needs You/ });
    expect(title).toHaveAttribute("aria-expanded", "true");
    await user.click(title);
    expect(title).toHaveAttribute("aria-expanded", "false");
    expect(tray.querySelector("article")).toBeNull();
    expect(turnOf("让小林检查一下缓存上限")).toBeInTheDocument();
    await user.click(title);

    const option = within(tray.querySelector("article")!).getByRole("button", { name: /^A好$/ });
    act(() => {
      fireEvent.click(option);
      fireEvent.click(option);
    });
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/items\/111\/resolve$/)).toHaveLength(1));
    await act(async () => releaseResolve!());
  });

  it("补充依据按 Markdown 完整展开（段落、编号、子列表、行内代码），不折叠、不出 Show more；托盘不画全宽分割线、滚动区留底边、时间流顶边渐隐；长选项和 Recommended 分开排", async () => {
    const longContext = [
      "方案文档：`docs/orchestration-skill-design.md`",
      "",
      "核心结论：",
      "",
      "1. 拆不拆只看会不会产生大量新上下文，分三档：",
      "   - 直接做",
      "   - 派 1 个 Worker 不建图",
      "2. 建图手册拆成 `fusa-task-graph`",
    ].join("\n");
    const longOption = "按推荐采纳：先打小补丁撤掉一步也建图并上三档判断，等验证第一版合入后落地技能与 5 个防过度建图场景";
    const now = Date.now();
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: {
        ...emptyRouterSlice(),
        items: [
          makeDecisionItem({ id: 101, question: "方案怎么推进？", context: longContext, options: [`(Recommended) ${longOption}`, "合并成一步做"], createdAt: now - 60_000 }),
          makeDecisionItem({ id: 102, question: "要不要覆盖手机？", context: "只差手机外壳", options: ["要", "不要"], createdAt: now - 120_000 }),
          makeDecisionItem({ id: 103, question: "首页改版要不要上？", context: "首页改版".repeat(45), options: ["上", "不上"], createdAt: now - 180_000 }),
        ],
        commands: [makeCommandRecord()],
      },
    });
    installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();
    const tray = await screen.findByRole("region", { name: "Needs You" });

    // 托盘本身不画横贯主区的线：线在对话列宽的内层；与时间流共享单一纵向滚动，无内部嵌套裁剪
    expect(tray.className).not.toMatch(/\bborder-b\b/);
    expect(tray.firstElementChild!.className).toContain("border-b");
    expect(tray.querySelector(".router-tray-scroll")).toBeNull();
    expect(timeline().className).toContain("router-timeline");
    expect(timeline().className).not.toContain("overflow-y-auto");
    // 窄屏表格：最宽是消息列（长说明在列内折行，不在滚动边上切半个字），时间流里前几列短词不折；行内代码折行时两段各自带圆角
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\n\.markdown table\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.router-timeline \.markdown :is\(th, td\):not\(:last-child\)\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\n\.markdown code\s*\{[^}]*(?<!-webkit-)box-decoration-break:\s*clone/);

    const card = tray.querySelector("article")!;
    const body = card.querySelector<HTMLElement>("[data-card-body]")!;
    expect(body).toHaveTextContent("方案文档：docs/orchestration-skill-design.md");
    expect(within(card).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    // Markdown：段落、编号列表、子列表、行内代码完整展开，不折叠
    expect(body.querySelector("ol > li")).toHaveTextContent(/拆不拆只看/);
    expect(body.querySelectorAll("ol > li > ul > li")).toHaveLength(2);
    expect([...card.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["docs/orchestration-skill-design.md", "fusa-task-graph"]);

    // 长选项：字母、文字、Recommended 按首行基线对齐，Recommended 和文字分开（放得下在右边，放不下换到下面）
    const recOption = within(card).getByRole("button", { name: new RegExp(longOption) });
    expect(recOption.className).toContain("items-baseline");
    const rec = within(recOption).getByText("Recommended");
    expect(rec.parentElement!.className).toContain("flex-wrap");
    expect(rec.previousElementSibling).toHaveTextContent(longOption);

    // 短卡与长卡都完整展示，不出折叠按钮
    await user.click(within(tray).getByRole("button", { name: /要不要覆盖手机？/ }));
    const shortCard = tray.querySelector("article")!;
    expect(within(shortCard).getByText("只差手机外壳")).toBeInTheDocument();
    expect(within(shortCard).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();

    await user.click(within(tray).getByRole("button", { name: /首页改版要不要上？/ }));
    const longCard = tray.querySelector("article")!;
    expect(longCard.querySelector<HTMLElement>("[data-card-body]")).toHaveTextContent("首页改版".repeat(45));
    expect(within(longCard).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
  });

  it("手机外壳下取消 45dvh 内部裁剪，让待决卡与时间流共享单一纵向滚动并完整展示全部选项与回复框", async () => {
    installViewport("mobile");
    window.history.replaceState(null, "", "#/router");
    const now = Date.now();
    const decisions = [
      makeDecisionItem({
        id: 101,
        question: "缓存层选哪种淘汰策略？",
        options: ["(Recommended) WeakMap + 容量上限", "纯定时清理", "双层 LRU + TTL"],
        createdAt: now - 60_000,
      }),
      makeDecisionItem({ id: 102, question: "文档站搜索用 Algolia 还是自建索引？", options: ["Algolia", "自建索引"], createdAt: now - 120_000 }),
      makeDecisionItem({ id: 103, question: "健康检查间隔改成多少？", options: ["10 秒", "30 秒"], createdAt: now - 180_000 }),
    ];
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: decisions, commands: [makeCommandRecord()] },
    });
    installFleet({ local: localSnap });
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    expect(tray.querySelector("[class*='max-h-[45dvh]']")).toBeNull();
    expect(tray.querySelector("[class*='max-h-[50dvh]']")).toBeNull();
    expect(tray.querySelector(".router-tray-scroll")).toBeNull();
    const routerScroll = document.querySelector<HTMLElement>("[data-router-scroll]");
    expect(routerScroll).not.toBeNull();
    expect(routerScroll!.contains(tray)).toBe(true);
    expect(routerScroll!.contains(timeline())).toBe(true);
    expect(timeline().className).toContain("chat-column");
    expect(timeline().className).not.toContain("overflow-y-auto");

    // 第一张照常完整展开（包含全部选项和回复框），其余两条保持单行
    expect(tray.querySelectorAll("article")).toHaveLength(1);
    const card = tray.querySelector("article")!;
    expect(within(card).getByText("缓存层选哪种淘汰策略？")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /双层 LRU/ })).toBeInTheDocument();
    expect(within(card).getByLabelText("Your reply")).toBeInTheDocument();
    const rows = within(tray).getAllByRole("button", { expanded: false });
    expect(rows.map((r) => r.querySelector("[title]")?.getAttribute("title"))).toEqual([
      "文档站搜索用 Algolia 还是自建索引？",
      "健康检查间隔改成多少？",
    ]);
    expect(turnOf("让小林检查一下缓存上限")).toBeInTheDocument();
  });

  it("single-scroll Router keeps scrollTop when focusing the reply input on initial and post-submit fallback first cards, and still resets to top on explicit card switch", async () => {
    const item1 = makeDecisionItem({
      id: 201,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "First tall decision card",
      options: ["Approve first", "Hold first"],
      askMessageId: 801,
      createdAt: 30_000,
      updatedAt: 30_000,
    });
    const item2 = makeDecisionItem({
      id: 202,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "Second tall decision card",
      options: ["Approve second", "Hold second"],
      askMessageId: 802,
      createdAt: 20_000,
      updatedAt: 20_000,
    });
    const item3 = makeDecisionItem({
      id: 203,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "Third decision card",
      options: ["Approve third", "Hold third"],
      askMessageId: 803,
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [item1, item2, item3], commands: [makeCommandRecord()] },
    });
    const { localApi } = installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const scroller = document.querySelector<HTMLElement>("[data-router-scroll]")!;
    fakeLayout(scroller, { scrollHeight: 2_400, clientHeight: 500 });

    const card1 = within(tray).getByText("First tall decision card").closest("article")!;
    scroller.scrollTop = 420;
    fireEvent.scroll(scroller);

    const reply1 = within(card1).getByLabelText("Your reply") as HTMLTextAreaElement;
    await user.click(reply1);
    expect(scroller.scrollTop).toBe(420);
    await user.type(reply1, "Note on first card");
    expect(scroller.scrollTop).toBe(420);

    await user.click(within(card1).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/items\/201\/resolve$/)).toHaveLength(1));

    const card2 = await waitFor(() => within(tray).getByText("Second tall decision card").closest("article")!);
    scroller.scrollTop = 540;
    fireEvent.scroll(scroller);

    const reply2 = within(card2).getByLabelText("Your reply") as HTMLTextAreaElement;
    await user.click(reply2);
    expect(scroller.scrollTop).toBe(540);
    await user.type(reply2, "Note on second card");
    expect(scroller.scrollTop).toBe(540);

    await user.click(within(tray).getByRole("button", { name: /Third decision card/ }));
    await waitFor(() => expect(within(tray).getByText("Third decision card").closest("article")).not.toBeNull());
    expect(scroller.scrollTop).toBe(0);

    const card3 = within(tray).getByText("Third decision card").closest("article")!;
    scroller.scrollTop = 310;
    fireEvent.scroll(scroller);
    await user.click(within(card3).getByLabelText("Your reply"));
    expect(scroller.scrollTop).toBe(310);
  });

  it("single-scroll Router hides Scroll to bottom while viewing Needs You at top or reading a tall card, and shows it after scrolling into the timeline below", async () => {
    const decision = makeDecisionItem({
      id: 210,
      pmId: 1,
      projectId: 10,
      conversationId: 1,
      question: "Tall decision above Router timeline",
      options: ["Approve", "Reject"],
      createdAt: 30_000,
      updatedAt: 30_000,
    });
    const commands = Array.from({ length: 4 }, (_, i) =>
      makeCommandRecord({
        id: 500 + i,
        clientId: `c-tray-${i}`,
        inputText: `Timeline command ${i}`,
        createdAt: 10_000 + i * 1_000,
        updatedAt: 10_000 + i * 1_000,
      }),
    );
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [decision], commands },
    });
    installFleet({ local: localSnap });
    await openRouter();

    const tray = await screen.findByRole("region", { name: "Needs You" });
    const scroller = document.querySelector<HTMLElement>("[data-router-scroll]")!;
    fakeLayout(scroller, { scrollHeight: 2_600, clientHeight: 500 });
    Object.defineProperty(tray, "offsetHeight", { configurable: true, get: () => 900 });

    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();

    scroller.scrollTop = 450;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();

    scroller.scrollTop = 1_000;
    fireEvent.scroll(scroller);
    const backBtn = screen.getByRole("button", { name: "Scroll to bottom" });
    expect(backBtn).toBeInTheDocument();

    fireEvent.click(backBtn);
    expect(scroller.scrollTop).toBe(2_100);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();

    scroller.scrollTop = 1_100;
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeInTheDocument();

    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  });
});

describe("时间流：指令回合", () => {
  it("回答用 Markdown 完整渲染（**加粗** 是 <strong>、全文在 DOM 里、不截断），用户原话在右边的气泡里；没有 Dismiss、关闭键和通知式分区", async () => {
    const longTail = `结尾标记-${"很长的回答".repeat(120)}`;
    const answered = makeCommandRecord({
      id: 310,
      clientId: "c-answer",
      inputText: "现在谁在干活？",
      status: "answered",
      plan: { intent: "answer", reply: `目前没有正在干活的 PM。\n\n**本机（MacBook）**\n\n- 小林（agent-hub）：空闲\n\n${longTail}`, actions: [], track: "B" },
      dispatched: null,
    });
    const truncated = makeCommandRecord({
      id: 311,
      clientId: "c-truncated",
      inputText: "把所有项目的状态都列出来",
      status: "answered",
      plan: { intent: "answer", reply: "太长被截了", actions: [], track: "B", replyTruncated: true },
      dispatched: null,
      createdAt: Date.now() - 10_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), commands: [truncated, answered] },
    });
    installFleet({ local: localSnap });
    await openRouter();

    const turn = await waitFor(() => turnOf("现在谁在干活？"));
    // 用户说的话：靠右的气泡，和项目经理对话里的用户气泡同一套
    const bubble = turn.querySelector("[data-bubble]")!;
    expect(bubble.className).toContain("bg-bubble-me");
    expect(bubble).toHaveClass("rounded-bubble");
    expect(bubble.closest("[data-side='right']")).not.toBeNull();
    // 总助的结果：嫩芽铃头像 + Router，Markdown 全文
    expect(within(turn).getByText("Router")).toBeInTheDocument();
    expect(turn.querySelector("[data-slot='router-avatar']")).toBeNull();
    const reply = turn.querySelector(".markdown")!;
    expect(reply.querySelector("strong")).toHaveTextContent("本机（MacBook）");
    expect(reply.textContent).not.toContain("**");
    expect(reply.querySelector("li")).toHaveTextContent("小林（agent-hub）：空闲");
    expect(reply.textContent).toContain(longTail);
    expect(reply.closest(".truncate, [class*='line-clamp']")).toBeNull();
    expect(reply.querySelector(".truncate, [class*='line-clamp']")).toBeNull();
    expect(within(turn).getByRole("button", { name: "Copy" })).toBeInTheDocument();
    // 回合没有外框和底色
    expect(turn.className).not.toMatch(/border|bg-sidebar|rounded-/);

    expect(within(turnOf("把所有项目的状态都列出来")).getByText("Reply truncated")).toHaveClass("text-muted-foreground");
    expect(within(turn).queryByText("Reply truncated")).toBeNull();

    // 通知式的家务都没了
    for (const name of ["Dismiss", "Done", "Archive all", "Close", "Retry"]) expect(screen.queryByRole("button", { name })).toBeNull();
    for (const word of ["Recent", "Updates", "Archived", "Dispatching…", "Needs You"]) expect(screen.queryByText(word)).toBeNull();
    expect(within(timeline()).queryByText("All clear")).toBeNull();
  });

  it("去向行直接用分派记录里的对话编号：本机真实设备编号（UUID）的分派点了进项目经理对话，Piece 进 Piece 对话，远端进那台设备；轨道 A 成功不画冗余回复", async () => {
    const now = Date.now();
    const toPm = makeCommandRecord({ id: 311, clientId: "c-pm", createdAt: now - 30_000 });
    const toPiece = makeCommandRecord({
      id: 312,
      clientId: "c-piece",
      inputText: "开个 Piece 查慢测",
      plan: { intent: "dispatch", reply: "先查 CI 缓存，再看并发数。", actions: [], track: "B" },
      dispatched: [
        { deviceId: LOCAL_ID, deviceName: "MacBook", pmId: 1, pmName: "小林", projectId: 10, projectName: "agent-hub", workerId: 7, workerConversationId: 30, title: "排查 vitest 慢测", messageId: 90, ok: true, op: "worker.start" },
        { deviceId: LOCAL_ID, deviceName: "MacBook", pmId: 1, messageId: 0, ok: false, error: "没投出去", op: "pm.forward" },
      ],
      createdAt: now - 20_000,
    });
    const toTokyo = makeCommandRecord({
      id: 313,
      clientId: "c-tokyo",
      inputText: "让阿青回滚",
      dispatched: [{ deviceId: TOKYO_ID, deviceName: "Tokyo", pmId: 2, pmName: "阿青", projectId: 20, projectName: "tokyo-svc", conversationId: 2, messageId: 91, ok: true, op: "pm.forward" }],
      createdAt: now - 10_000,
    });
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-svc", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 30, kind: "worker", pmId: 1, projectId: 10, title: "排查 vitest 慢测" } }),
      ],
      router: { ...emptyRouterSlice(), commands: [toTokyo, toPiece, toPm] },
    });
    installFleet({ local: localSnap, tokyo: tokyoSnap });
    const user = userEvent.setup();
    await openRouter();
    const backToRouter = () => user.click(within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("button", { name: /Router/ }));

    // 按时间从上到下
    await waitFor(() => expect(turns().map((t) => t.querySelector("[data-bubble]")!.textContent)).toEqual(["让小林检查一下缓存上限", "开个 Piece 查慢测", "让阿青回滚"]));

    // 项目经理：整行是一个按钮，名字、项目名、设备名用间距隔开，不用拼接符
    const pmTurn = turnOf("让小林检查一下缓存上限");
    const pmRow = within(pmTurn).getByRole("button", { name: /小林/ });
    expect(pmRow).toHaveTextContent("agent-hub");
    expect(pmRow).toHaveTextContent("MacBook");
    expect(pmRow.textContent).not.toMatch(/[·|/]/);
    expect(pmRow.className).toContain("pointer-coarse:min-h-11");
    expect(pmRow.className).toContain("hover:bg-hover");
    // 轨道 A 成功：回执那句话和去向行重复，不画；也就没有复制键
    expect(within(pmTurn).queryByText(/已转给本机/)).toBeNull();
    expect(within(pmTurn).queryByRole("button", { name: "Copy" })).toBeNull();
    await user.click(pmRow);
    expect(window.location.hash).toBe("#/c/1");
    await backToRouter();

    // Piece：果瓣头像、标题、状态词；没投出去的目标不画行；轨道 B 的补充说明照常是 Markdown
    const pieceTurn = turnOf("开个 Piece 查慢测");
    const rows = within(pieceTurn).getAllByRole("button").filter((b) => b.hasAttribute("data-destination"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("排查 vitest 慢测");
    expect(rows[0]).toHaveTextContent("Started");
    expect(rows[0]!.querySelector("[data-neutral='true']")).toBeNull();
    expect(within(pieceTurn).getByText("先查 CI 缓存，再看并发数。")).toBeInTheDocument();
    await user.click(rows[0]!);
    expect(window.location.hash).toBe("#/w/30");
    await backToRouter();

    // 远端设备
    await user.click(within(turnOf("让阿青回滚")).getByRole("button", { name: /阿青/ }));
    expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/2`);
  });

  it("失败回合留在时间流里：人话原因（原文在 title）+ Retry，点了回到 Working…、不新开回合，连点只发一次，请求失败就地报错；已有目标成功又没有明确失败项的不给 Retry", async () => {
    const now = Date.now();
    const failed = makeCommandRecord({
      id: 350,
      clientId: "c-failed",
      inputText: "把刚才那个停掉",
      status: "failed",
      error: "总助这次没能完成，请重试",
      plan: { intent: "ambiguous", reply: "", actions: [], track: "B", errorRaw: "session_ended: session 512 has been ended" },
      dispatched: null,
      createdAt: now - 20_000,
    });
    const partial = makeCommandRecord({
      id: 351,
      clientId: "c-partial",
      inputText: "两个项目都说一声",
      status: "failed",
      error: "还有没交代到的请重新发一条",
      plan: { intent: "dispatch", reply: "", actions: [], track: "B" },
      createdAt: now - 10_000,
    });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), commands: [partial, failed] },
    });
    const { localApi } = installFleet({ local: localSnap });
    let settleRetry: ((reply: { status: number; body: unknown }) => void) | null = null;
    localApi.retryRouterCommand = () =>
      new Promise((resolve) => {
        settleRetry = resolve;
      });
    await openRouter();

    const turn = await waitFor(() => turnOf("把刚才那个停掉"));
    expect(turn).toHaveAttribute("data-status", "failed");
    const reason = within(turn).getByText("总助这次没能完成，请重试");
    expect(reason).toHaveAttribute("title", "session_ended: session 512 has been ended");
    expect(reason.className).toContain("text-minor");
    expect(turn.querySelector("svg.text-danger")).not.toBeNull();
    expect(within(turn).queryByRole("button", { name: "Dismiss" })).toBeNull();

    // 已成功的去向行照常；这种情况不给 Retry
    const partialTurn = turnOf("两个项目都说一声");
    expect(within(partialTurn).getByRole("button", { name: /小林/ })).toBeInTheDocument();
    expect(within(partialTurn).getByText("还有没交代到的请重新发一条")).toBeInTheDocument();
    expect(within(partialTurn).queryByRole("button", { name: "Retry" })).toBeNull();

    const retry = within(turn).getByRole("button", { name: "Retry" });
    act(() => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/commands\/350\/retry$/)).toHaveLength(1));
    expect(within(turn).getByText("Working…")).toHaveClass("status-shimmer");
    expect(within(turn).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(turns()).toHaveLength(2);

    // 重试请求本身失败（规划器正忙）：就地报错，还能再点
    await act(async () => settleRetry!({ status: 409, body: { error: "规划器正忙，稍后再试", code: "conflict" } }));
    expect(await within(turn).findByText(/规划器正忙，稍后再试/)).toBeInTheDocument();
    expect(within(turn).getByRole("button", { name: "Retry" })).toBeEnabled();

    // 再点一次成功：服务端把这一行改回 planning，再改成 answered，同一个回合原地更新
    fireEvent.click(within(turn).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/commands\/350\/retry$/)).toHaveLength(2));
    await act(async () => settleRetry!({ status: 200, body: { command: { ...failed, status: "planning", error: null } } }));
    expect(within(turn).getByText("Working…")).toBeInTheDocument();
    act(() => localSocket().push(changeOf(11, "router.command.updated", { command: { ...failed, status: "planning", error: null, updatedAt: now } })));
    expect(within(turn).getByText("Working…")).toBeInTheDocument();
    act(() =>
      localSocket().push(
        changeOf(12, "router.command.updated", {
          command: { ...failed, status: "answered", error: null, plan: { intent: "answer", reply: "已经停掉了。", actions: [], track: "B" }, updatedAt: now },
        }),
      ),
    );
    expect(await within(turn).findByText("已经停掉了。")).toBeInTheDocument();
    expect(within(turn).queryByText("Working…")).toBeNull();
    expect(turns()).toHaveLength(2);
  });

  it("底部复用 DraftComposer：@ 选了目标也走 postRouterCommand 并带 target（不再直接发到目标对话），不带 @ 走自然语言发令；发出去立刻有气泡，切换路由保留草稿", async () => {
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
    });
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-core", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
    });

    const { localApi, tokyoApi } = installFleet({ local: localSnap, tokyo: tokyoSnap });
    const user = userEvent.setup();
    await openRouter();
    const commandCalls = () => localApi.callsTo("POST", /^\/api\/router\/commands$/);

    const input = screen.getByPlaceholderText("Tell Router, or type @ to pick a project…");

    // 1. 输入 @ 唤起跨设备候选菜单，选中远端 tokyo-core：指令经入口本机的 /api/router/commands 落库，带显式目标
    await user.type(input, "@tokyo");
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /tokyo-core/ }));
    await user.type(input, "把健康检查间隔改成 10 秒{Enter}");
    await waitFor(() => expect(commandCalls()).toHaveLength(1));
    expect(commandCalls()[0]?.body).toMatchObject({ text: "把健康检查间隔改成 10 秒", target: { deviceId: TOKYO_ID, pmId: 2, projectId: 20 } });
    expect((commandCalls()[0]?.body as { clientId: string }).clientId).not.toBe("");
    expect(tokyoApi!.callsTo("POST", /^\/api\/conversations\/2\/messages$/)).toHaveLength(0);
    // 时间流里立刻有自己的气泡；服务端确认后是 Working…
    const sent = await waitFor(() => turnOf("把健康检查间隔改成 10 秒"));
    expect(await within(sent).findByText("Working…")).toHaveClass("status-shimmer");
    // 目标胶囊用完就收起
    expect(screen.queryByRole("button", { name: /Remove target/ })).toBeNull();

    // 2. 本机目标也显式携带真实 DeviceId（确保远端 Router Host 不会误判为 Host 自身）
    await user.type(input, "@agent");
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /agent-hub/ }));
    await user.type(input, "跑一遍全量测试{Enter}");
    await waitFor(() => expect(commandCalls()).toHaveLength(2));
    expect((commandCalls()[1]?.body as { target: unknown }).target).toEqual({
      deviceId: "00000000-0000-4000-8000-000000000001",
      pmId: 1,
      projectId: 10,
    });

    // 3. 不带 @ 直接输入自然语言发令：没有 target
    await user.type(input, "帮我看看哪台机器在忙{Enter}");
    await waitFor(() => expect(commandCalls()).toHaveLength(3));
    expect(commandCalls()[2]?.body).toMatchObject({ text: "帮我看看哪台机器在忙" });
    expect(commandCalls()[2]?.body).not.toHaveProperty("target");
    expect(turns().map((t) => t.querySelector("[data-bubble]")!.textContent)).toEqual(["把健康检查间隔改成 10 秒", "跑一遍全量测试", "帮我看看哪台机器在忙"]);

    // 4. 在 Router 输入草稿后切去具体 PM 对话再切回 Router，草稿不丢失
    await user.type(input, "未发完的跨项目想法");
    const railNav = () => screen.getByRole("navigation", { name: "Workspace" });
    act(() => {
      window.history.pushState(null, "", "/#/c/1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByRole("heading", { level: 1, name: "小林" })).toBeInTheDocument();
    await user.click(within(railNav()).getByRole("button", { name: /Router/ }));
    expect(await screen.findByDisplayValue("未发完的跨项目想法")).toBeInTheDocument();
  });

  it("没确认的发送放在 react-query 的 mutation 缓存里：切到别的对话再回来还在；发送中不写状态字，没发出去是气泡左边的红色感叹号，点了用同一个 clientId 重发", async () => {
    const { localApi } = installFleet({});
    const user = userEvent.setup();
    await openRouter();
    const railNav = () => screen.getByRole("navigation", { name: "Workspace" });
    const leaveAndComeBack = async () => {
      act(() => {
        window.history.pushState(null, "", "/#/c/1");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(await screen.findByRole("heading", { level: 1, name: "小林" })).toBeInTheDocument();
      await user.click(within(railNav()).getByRole("button", { name: /Router/ }));
      await screen.findByRole("heading", { level: 1, name: "Router" });
    };
    const commandCalls = () => localApi.callsTo("POST", /^\/api\/router\/commands$/);
    const planning = (clientId: string, text: string, id: number): RouterCommandRecord =>
      makeCommandRecord({ id, clientId, inputText: text, status: "planning", plan: null, dispatched: null, createdAt: Date.now(), updatedAt: Date.now() });

    // 在途：请求还没回来
    let release: (() => void) | null = null;
    localApi.postRouterCommand = (body) =>
      new Promise((resolve) => {
        release = () => resolve({ status: 200, body: { command: planning(body.clientId, body.text, 801) } });
      });
    const input = () => screen.getByPlaceholderText("Tell Router, or type @ to pick a project…");
    await user.type(input(), "在途的指令{Enter}");
    await waitFor(() => expect(commandCalls()).toHaveLength(1));
    let turn = turnOf("在途的指令");
    expect(turn).toHaveAttribute("data-status", "sending");
    expect(within(turn).queryByText("Working…")).toBeNull();
    expect(turn.querySelector("[data-unsent]")).toBeNull();
    expect(within(timeline()).queryByText("All clear")).toBeNull();

    await leaveAndComeBack();
    turn = turnOf("在途的指令");
    expect(turn).toHaveAttribute("data-status", "sending");
    await act(async () => release!());
    expect(await within(turnOf("在途的指令")).findByText("Working…")).toBeInTheDocument();

    // 没发出去：红色感叹号，切走再回来还在
    localApi.postRouterCommand = () => ({ status: 503, body: { error: "守护进程暂时不可用", code: "unavailable" } });
    await user.type(input(), "发不出去的指令{Enter}");
    await waitFor(() => expect(commandCalls()).toHaveLength(2));
    const failedClientId = (commandCalls()[1]!.body as { clientId: string }).clientId;
    expect(await within(turnOf("发不出去的指令")).findByRole("button", { name: "Not sent. Click to resend" })).toBeInTheDocument();
    // 文字不退回输入框（发送被拦才留在输入框里）
    expect(input()).toHaveValue("");
    await leaveAndComeBack();
    const unsent = within(turnOf("发不出去的指令")).getByRole("button", { name: "Not sent. Click to resend" });

    // 重发：同一个 clientId（router_commands.client_id 唯一，服务端命中就返回已有记录）
    localApi.postRouterCommand = (body) => ({ status: 200, body: { command: planning(body.clientId, body.text, 802) } });
    await user.click(unsent);
    await waitFor(() => expect(commandCalls()).toHaveLength(3));
    expect((commandCalls()[2]!.body as { clientId: string }).clientId).toBe(failedClientId);
    await waitFor(() => expect(turnOf("发不出去的指令").querySelector("[data-unsent]")).toBeNull());
    expect(turns().filter((t) => t.querySelector("[data-bubble]")?.textContent === "发不出去的指令")).toHaveLength(1);

    // 服务端的行到了近窗：以它为准，同一个回合原地更新，不多出一个
    act(() =>
      localSocket().push(
        changeOf(11, "router.command.created", {
          command: { ...planning(failedClientId, "发不出去的指令", 802), status: "answered", plan: { intent: "answer", reply: "收到。", actions: [], track: "B" } },
        }),
      ),
    );
    expect(await within(turnOf("发不出去的指令")).findByText("收到。")).toBeInTheDocument();
    expect(turns().filter((t) => t.querySelector("[data-bubble]")?.textContent === "发不出去的指令")).toHaveLength(1);
  });
});

describe("a Router message for a project on another computer", () => {
  const tokyoSnap = () =>
    makeSnapshot({
      pms: [makePm({ id: 2, name: "Aqing" })],
      projects: [makeProject({ id: 20, name: "tokyo-core", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "Aqing" } })],
    });
  const target = { deviceId: TOKYO_ID, pmId: 2, projectId: 20 };
  const input = () => screen.getByPlaceholderText("Tell Router, or type @ to pick a project…");
  const chip = () => screen.queryByRole("button", { name: /Remove target/ });
  const unsent = (text: string) => within(turnOf(text)).findByRole("button", { name: "Not sent. Click to resend" });

  /** Starts the page the way a reload does, with the project already picked. */
  function restoreDraft(): void {
    const draft = { key: "router", text: "deploy this", pick: null, target: `${TOKYO_ID}:2`, savedAt: Date.now() };
    window.sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ drafts: [draft] }));
    resetAutoReloadForTests();
  }

  /** Holds the matching requests of one computer until the returned release runs. */
  function hold(api: FakeApi, method: string, path: string): () => void {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = api.fetch.getMockImplementation()!;
    api.fetch.mockImplementation(async (at, init) => {
      if ((init?.method ?? "GET") === method && new URL(String(at), "http://localhost").pathname === path) await gate;
      return real(at, init);
    });
    return () => release();
  }

  it("is not sent when that computer needs checking during the upload, and keeps the text, file and project for a manual resend", async () => {
    const { localApi, tokyoApi } = installFleet({ tokyo: tokyoSnap() });
    const user = userEvent.setup();
    await openRouter();
    const commands = () => localApi.callsTo("POST", /^\/api\/router\/commands$/);
    const uploads = () => localApi.callsTo("POST", /^\/api\/uploads/);
    const finishUpload = hold(localApi, "POST", "/api/uploads");
    await user.type(input(), "@tokyo");
    await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /tokyo-core/ }));
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["demo"], "spec.txt", { type: "text/plain" }));
    await user.type(input(), "deploy this");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const finishCheck = hold(tokyoApi!, "GET", "/api/state");
    act(() => FakeWebSocket.instances.findLast((ws) => ws.url.includes(TOKYO_ID))!.push({ type: "resync" }));
    await act(async () => finishUpload());
    const resend = await unsent("deploy this");
    expect(within(turnOf("deploy this")).getByText("spec.txt")).toBeInTheDocument();
    expect([commands().length, uploads().length]).toEqual([0, 1]);
    await user.click(resend);
    await unsent("deploy this");
    expect(commands()).toHaveLength(0);

    await act(async () => finishCheck());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(commands()).toHaveLength(0);
    await user.click(await unsent("deploy this"));
    await waitFor(() => expect(commands()).toHaveLength(1));
    expect(commands()[0]!.body).toMatchObject({ text: "deploy this", target, attachmentIds: [expect.any(String)] });
    expect(uploads()).toHaveLength(1);
  });

  it("is not sent to Router instead when its project is not loaded, and goes to that project once it is", async () => {
    const { localApi, tokyoApi } = installFleet({ tokyo: tokyoSnap() });
    const user = userEvent.setup();
    const finishLoading = hold(tokyoApi!, "GET", "/api/state");
    restoreDraft();
    await openRouter();
    const commands = () => localApi.callsTo("POST", /^\/api\/router\/commands$/);
    expect(input()).toHaveValue("deploy this");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
    expect(input()).toHaveValue("deploy this");
    expect([commands().length, chip() !== null]).toEqual([0, true]);

    await act(async () => finishLoading());
    await waitFor(() => expect(chip()).toHaveAccessibleName("Remove target tokyo-core"));
    act(openSockets);
    await waitFor(() => expect(FakeWebSocket.instances.filter((ws) => ws.url.includes(TOKYO_ID))).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commands()).toHaveLength(1));
    expect(commands()[0]!.body).toMatchObject({ text: "deploy this", target });
    expect(chip()).toBeNull();
  });

  it("lets a project that never loads be removed from the message", async () => {
    const { localApi, tokyoApi } = installFleet({ tokyo: tokyoSnap() });
    const user = userEvent.setup();
    hold(tokyoApi!, "GET", "/api/state");
    restoreDraft();
    await openRouter();
    await user.click(screen.getByRole("button", { name: "Remove target Selected project" }));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(localApi.callsTo("POST", /^\/api\/router\/commands$/)).toHaveLength(1));
    expect(localApi.callsTo("POST", /^\/api\/router\/commands$/)[0]!.body).not.toHaveProperty("target");
  });

  describe("once that project ended", () => {
    const replaced = () => makeSnapshot({ ...tokyoSnap(), pms: [makePm({ id: 2, name: "Newcomer", createdAt: 9_999 })], projects: [makeProject({ id: 20, name: "newcomer-core", pmId: 2, conversationId: 2 })] });
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    /** The number of the project now belongs to another one, and the open page hears of it. */
    async function replaceProject(tokyoApi: FakeApi) {
      tokyoApi.state = () => ({ status: 200, body: replaced() });
      act(() => FakeWebSocket.instances.findLast((ws) => ws.url.includes(TOKYO_ID))!.push({ type: "resync" }));
      await waitFor(() => expect(document.body).toHaveTextContent("Newcomer"));
    }
    async function openWithTarget() {
      const fleet = installFleet({ tokyo: tokyoSnap() });
      const user = userEvent.setup();
      await openRouter();
      await user.type(input(), "@tokyo");
      await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /tokyo-core/ }));
      return { ...fleet, tokyoApi: fleet.tokyoApi!, user, commands: () => fleet.localApi.callsTo("POST", /^\/api\/router\/commands$/).map(({ body }) => body) };
    }

    it("sends nothing to a new one or to Router until the user removes it", async () => {
      const { tokyoApi, user, commands } = await openWithTarget();
      await user.type(input(), "deploy this");
      await replaceProject(tokyoApi);
      expect(chip()).toHaveAccessibleName("Remove target Selected project");
      await user.click(screen.getByRole("button", { name: "Send" }));
      expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
      expect([input(), chip()]).toEqual([expect.objectContaining({ value: "deploy this" }), expect.anything()]);
      await user.click(chip()!);
      await settle();
      expect(commands()).toEqual([]);
      await user.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(commands()).toEqual([{ clientId: expect.any(String), text: "deploy this" }]));
    });

    it("sends to the project the user picks instead", async () => {
      const { tokyoApi, user, commands } = await openWithTarget();
      await user.type(input(), "deploy this");
      await replaceProject(tokyoApi);
      await user.type(input(), " @hub");
      await user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /agent-hub/ }));
      await settle();
      expect(commands()).toEqual([]);
      await user.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(commands()).toMatchObject([{ text: "deploy this", target: { pmId: 1, projectId: 10 } }]));
    });

    it("keeps the text and the file of a message whose upload was still running", async () => {
      const { localApi, tokyoApi, user, commands } = await openWithTarget();
      const finishUpload = hold(localApi, "POST", "/api/uploads");
      await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["demo"], "spec.txt", { type: "text/plain" }));
      await user.type(input(), "deploy this");
      await user.click(screen.getByRole("button", { name: "Send" }));
      await replaceProject(tokyoApi);
      await act(async () => finishUpload());
      expect(await screen.findByText(/isn't available right now/)).toBeInTheDocument();
      expect(input()).toHaveValue("deploy this");
      expect(screen.getByRole("button", { name: "Remove spec.txt" })).toBeInTheDocument();
      expect(chip()).toHaveAccessibleName("Remove target Selected project");
      expect(commands()).toEqual([]);
    });

    it("does not resend an unsent message to the new one, and keeps its text", async () => {
      const { localApi, tokyoApi, user, commands } = await openWithTarget();
      localApi.postRouterCommand = () => ({ status: 503, body: { error: "busy" } });
      await user.type(input(), "deploy this{Enter}");
      await unsent("deploy this");
      expect(commands()).toMatchObject([{ target }]);
      await user.click(await unsent("deploy this"));
      await waitFor(() => expect(commands()).toHaveLength(2));
      await replaceProject(tokyoApi);
      await user.click(await unsent("deploy this"));
      await settle();
      expect(await unsent("deploy this")).toHaveAttribute("title", expect.stringContaining("isn't available right now"));
      expect(commands()).toHaveLength(2);
    });
  });

  it.each([["had failed", true], ["was still being sent", false]])("keeps an unsent message for Router when a project on its computer ends after it %s", async (_when, failedFirst) => {
    const { localApi } = installFleet({ tokyo: tokyoSnap() });
    localApi.postRouterCommand = () => ({ status: 503, body: { error: "busy" } });
    const finish = failedFirst ? () => {} : hold(localApi, "POST", "/api/router/commands");
    const user = userEvent.setup();
    await openRouter();
    await user.type(input(), "how is it going{Enter}");
    if (failedFirst) await unsent("how is it going");
    act(() => localSocket().push(changeOf(11, "pm.removed", { pmId: 1 })));
    await act(async () => finish());
    localApi.postRouterCommand = (body) => ({ status: 200, body: { command: makeCommandRecord({ id: 9, clientId: body.clientId, inputText: body.text }) } });
    await user.click(await unsent("how is it going"));
    await waitFor(() => expect(turnOf("how is it going").querySelector("[data-unsent]")).toBeNull());
  });
});

describe("时间流：转交回复", () => {
  const forwardTo = (deviceId: string, deviceName: string, pmId: number, pmName: string, conversationId: number, messageId: number) => [
    { deviceId, deviceName, pmId, pmName, projectId: pmId * 10, projectName: pmId === 1 ? "agent-hub" : "tokyo-svc", conversationId, messageId, ok: true, op: "pm.forward" as const },
  ];
  const command = (id: number, inputText: string, dispatched: RouterCommandRecord["dispatched"], createdAt: number) =>
    makeCommandRecord({ id, clientId: `fr-${id}`, inputText, dispatched, createdAt });
  const pmSnapshot = (pmId: number, name: string, conversationId: number, messages: ReturnType<typeof makeMessage>[], router = emptyRouterSlice()) =>
    makeSnapshot({
      pms: [makePm({ id: pmId, name })],
      projects: [makeProject({ id: pmId * 10, name: pmId === 1 ? "agent-hub" : "tokyo-svc", pmId, conversationId })],
      conversations: [makeConvSnapshot(messages, { conversation: { id: conversationId, pmId, projectId: pmId * 10, title: name } })],
      router,
    });
  const replyUnder = (text: string) => within(turnOf(text)).getByText(/./, { selector: "[data-forward-reply] [data-message-id] p" });

  it("同一个项目经理先后收到两条相近的转交：各自回合下只出现自己那一轮的回复，直发给项目经理的话和别的轮次不串进来", async () => {
    const now = Date.now();
    const messages = [
      makeUserMessage({ id: 88, text: "飞书接入做到哪里了", meta: { replyId: 89 } }),
      makeMessage({ id: 89, text: "飞书接入：扫码建应用已完成" }),
      // 你在项目经理对话里直接说的话，不是总助转的
      makeUserMessage({ id: 90, text: "顺便看下 CI", meta: { replyId: 91 } }),
      makeMessage({ id: 91, text: "CI 绿了，直接对话里的回答" }),
      makeUserMessage({ id: 92, text: "飞书接入的 PR 合了吗", meta: { replyId: 94 } }),
      makeMessage({ id: 93, kind: "tool", text: "Bash: gh pr view" }),
      makeMessage({ id: 94, text: "飞书接入的 PR 还没合，在审查" }),
    ];
    const commands = [
      command(321, "飞书接入的 PR 合了吗", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 92), now - 10_000),
      command(320, "飞书接入做到哪里了", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 88), now - 30_000),
    ];
    installFleet({ local: pmSnapshot(1, "小林", 1, messages, { ...emptyRouterSlice(), commands }) });
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(2));

    expect(replyUnder("飞书接入做到哪里了")).toHaveTextContent("飞书接入：扫码建应用已完成");
    expect(replyUnder("飞书接入的 PR 合了吗")).toHaveTextContent("飞书接入的 PR 还没合，在审查");
    const text = timeline().textContent ?? "";
    expect(text).not.toContain("CI 绿了");
    expect(within(turnOf("飞书接入做到哪里了")).queryByText("飞书接入的 PR 还没合，在审查")).toBeNull();
    expect(within(turnOf("飞书接入的 PR 合了吗")).queryByText("飞书接入：扫码建应用已完成")).toBeNull();
  });

  it("本机和配对设备上编号相同的两条消息互不串；点回复的头像进那台设备上的项目经理对话；项目经理新说的话推来时已画的回复不重画", async () => {
    const now = Date.now();
    const localMessages = [makeUserMessage({ id: 88, text: "本机的问题", meta: { replyId: 89 } }), makeMessage({ id: 89, text: "本机项目经理的回答" })];
    const tokyoMessages = [makeUserMessage({ id: 88, conversationId: 2, text: "东京的问题", meta: { replyId: 89 } }), makeMessage({ id: 89, conversationId: 2, text: "东京项目经理的回答" })];
    const commands = [
      command(331, "东京的问题", forwardTo(TOKYO_ID, "Tokyo", 2, "阿青", 2, 88), now - 10_000),
      command(330, "本机的问题", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 88), now - 30_000),
    ];
    installFleet({ local: pmSnapshot(1, "小林", 1, localMessages, { ...emptyRouterSlice(), commands }), tokyo: pmSnapshot(2, "阿青", 2, tokyoMessages) });
    const user = userEvent.setup();
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(2));
    await waitFor(() => expect(replyUnder("东京的问题")).toHaveTextContent("东京项目经理的回答"));
    expect(replyUnder("本机的问题")).toHaveTextContent("本机项目经理的回答");

    // 本机项目经理流式打字、又来了无关的新消息：已画的两条回复一次也不重画
    const before = renders.markdown.filter((t) => t.includes("项目经理的回答")).length;
    act(() => localSocket().push(messageChange(40, "message.created", makeMessage({ id: 120, text: "无关的新消息" }))));
    expect(renders.markdown.filter((t) => t.includes("项目经理的回答")).length - before).toBe(0);

    const head = within(turnOf("东京的问题")).getAllByRole("button", { name: /阿青/ }).find((b) => !b.hasAttribute("data-destination"))!;
    await user.click(head);
    expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/2`);
  });

  it("复现 #76089：转交后项目经理只说一句就被打断，总助里显示 Stopped，不出现那半句话和下一轮的回答", async () => {
    const now = Date.now();
    const messages = [
      makeUserMessage({ id: 76089, text: "飞书接入做到哪里了", status: "stopped" }),
      makeMessage({ id: 76090, text: "我查一下飞书任务图和 PR……" }),
      makeUserMessage({ id: 76102, text: "我只是测试一下总助", meta: { replyId: 76103 } }),
      makeMessage({ id: 76103, text: "收到，总助测试正常" }),
    ];
    const commands = [command(311, "飞书接入做到哪里了", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 76089), now - 20_000)];
    installFleet({ local: pmSnapshot(1, "小林", 1, messages, { ...emptyRouterSlice(), commands }) });
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(1));
    const turn = turnOf("飞书接入做到哪里了");
    expect(await within(turn).findByText("Stopped")).toBeInTheDocument();
    expect(turn.textContent).not.toContain("我查一下");
    expect(turn.textContent).not.toContain("总助测试正常");
  });

  it("投递记录里消息编号不是正整数（异常或旧记录的 0）：不当成转交，不去补取回复", () => {
    const entry = turnEntryOfCommand(command(350, "异常记录", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 0), Date.now()), undefined, false);
    expect(entry.destinations).toHaveLength(1);
    expect(entry.destinations[0]!.forwardMessageId).toBeNull();
  });

  it("项目经理还在处理时显示 Working…，答完推来原消息和回复后换成回复正文", async () => {
    const now = Date.now();
    const asked = makeUserMessage({ id: 88, text: "还在处理的问题", status: "processing" });
    const commands = [command(340, "还在处理的问题", forwardTo(LOCAL_ID, "MacBook", 1, "小林", 1, 88), now - 5_000)];
    installFleet({ local: pmSnapshot(1, "小林", 1, [asked], { ...emptyRouterSlice(), commands }) });
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(1));
    expect(await within(turnOf("还在处理的问题")).findByText("Working…")).toBeInTheDocument();

    act(() => {
      localSocket().push(messageChange(41, "message.created", makeMessage({ id: 89, text: "答完了" })));
      localSocket().push(messageChange(42, "message.updated", { ...asked, status: "replied", meta: { replyId: 89 } }));
    });
    expect(await within(turnOf("还在处理的问题")).findByText("答完了")).toBeInTheDocument();
    expect(within(turnOf("还在处理的问题")).queryByText("Working…")).toBeNull();
  });
});

describe("时间流：简报、已读、贴底和历史", () => {
  it("简报是安静的条目：Markdown 正文、可点的名字、连着几条同一个项目经理只有第一条带头像；打开就标已读（按未读集合去重、每台在线设备一次），New 分隔线冻结在最早一条未读上面", async () => {
    const now = Date.now();
    const read = makeReportItem({ id: 201, status: "archived", summary: "旧简报：上周已经看过", links: [], createdAt: now - 50_000 });
    const unread1 = makeReportItem({
      id: 202,
      summary: "PR #398 **已合并**，回归全绿",
      links: [
        { label: "PR #398", target: "https://github.com/example/agent-hub/pull/398" },
        { label: "Piece #30", target: "worker:30" },
        { label: "回归报告", target: "/Users/me/agent-hub/report.md" },
      ],
      createdAt: now - 40_000,
    });
    const unread2 = makeReportItem({ id: 203, summary: "第二条未读", links: [], createdAt: now - 30_000 });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 30, kind: "worker", pmId: 1, projectId: 10, title: "修缓存" } }),
      ],
      router: { ...emptyRouterSlice(), items: [unread2, unread1, read] },
    });
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "阿青" })],
      projects: [makeProject({ id: 20, name: "tokyo-svc", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "阿青" } })],
      router: { ...emptyRouterSlice(), items: [makeReportItem({ id: 301, pmId: 2, projectId: 20, conversationId: 2, summary: "Tokyo 部署完成", links: [], createdAt: now - 20_000 })] },
    });
    const { localApi, tokyoApi } = installFleet({ local: localSnap, tokyo: tokyoSnap });
    const user = userEvent.setup();
    await openRouter();
    const archiveCalls = (api: FakeApi) => api.callsTo("POST", /^\/api\/router\/reports\/archive-all$/);

    const briefings = () => [...timeline().querySelectorAll<HTMLElement>("[data-router-briefing]")];
    await waitFor(() => expect(briefings().map((b) => b.querySelector(".markdown")!.textContent)).toEqual(["旧简报：上周已经看过", "PR #398 已合并，回归全绿", "第二条未读", "Tokyo 部署完成"]));

    // 没有容器、没有 Done
    expect(briefings()[1]!.className).not.toMatch(/border|bg-sidebar|bg-background|rounded-/);
    expect(briefings()[1]!.querySelector("strong")).toHaveTextContent("已合并");
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive all" })).toBeNull();

    // 同一个项目经理连着三条：只有第一条带头像和名字；换了项目经理（另一台设备）重新带，后面是项目名、设备名
    expect(within(timeline()).getAllByRole("button", { name: "小林" })).toHaveLength(1);
    expect(briefings()[0]!.querySelector("[data-slot='agent-head']")).not.toBeNull();
    expect(briefings()[1]!.querySelector("[data-slot='agent-head']")).toBeNull();
    const tokyoHead = briefings()[3]!.querySelector("[data-slot='agent-head']")!;
    expect(tokyoHead).toHaveTextContent("阿青");
    expect(tokyoHead).toHaveTextContent("tokyo-svc");
    expect(tokyoHead).toHaveTextContent("Tokyo");
    expect(tokyoHead.textContent).not.toMatch(/[·|/]/);

    // 链接行直接展示在正文下，不再折叠到 Show more。外链是蓝色行内链接（不带图标，不用胶囊）；worker:N 可点；文件路径没有可预览的副本，画成普通文字
    expect(within(briefings()[1]!).queryByRole("button", { name: "Show more" })).toBeNull();
    const external = within(briefings()[1]!).getByRole("link", { name: /PR #398/ });
    expect(external).toHaveAttribute("href", "https://github.com/example/agent-hub/pull/398");
    expect(external).toHaveAttribute("target", "_blank");
    expect(external.className).not.toMatch(/rounded-full|bg-sidebar/);
    expect(external.querySelector("svg")).toBeNull();
    expect(external).toHaveClass("text-link");
    const fileLabel = within(briefings()[1]!).getByText("回归报告");
    expect(fileLabel.closest("a, button")).toBeNull();

    // 看到就算已读：每台有未读简报的在线设备各调一次 archive-all
    await waitFor(() => expect(archiveCalls(localApi)).toHaveLength(1));
    act(openSockets);
    await waitFor(() => expect(archiveCalls(tokyoApi!)).toHaveLength(1));
    // New 分隔线在最早一条未读上面
    const dividers = () => [...timeline().querySelectorAll("[data-new-divider]")];
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0]).toHaveTextContent("New");
    expect(dividers()[0]!.closest("[data-stream-entry]")).toContainElement(briefings()[1]!);

    // 标成已读之后：简报留在时间流里，分隔线不动，也不重复发请求
    act(() => localSocket().push(changeOf(11, "router.reports.archived_all", { archivedIds: [202, 203], updatedAt: now })));
    expect(briefings()).toHaveLength(4);
    expect(dividers()[0]!.closest("[data-stream-entry]")).toContainElement(briefings()[1]!);
    expect(archiveCalls(localApi)).toHaveLength(1);

    // 工作台开着时进来的新简报：直接出现在底部并标已读，不再多画分隔线
    act(() => localSocket().push(changeOf(12, "router.item.created", { item: makeReportItem({ id: 204, summary: "开着时进来的新简报", links: [], createdAt: now }) })));
    expect(await within(timeline()).findByText("开着时进来的新简报")).toBeInTheDocument();
    await waitFor(() => expect(archiveCalls(localApi)).toHaveLength(2));
    expect(dividers()).toHaveLength(1);
    expect(archiveCalls(tokyoApi!)).toHaveLength(1);

    // 链接和名字都能跳
    await user.click(within(briefings()[1]!).getByRole("button", { name: "Piece #30" }));
    expect(window.location.hash).toBe("#/w/30");
    await user.click(within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("button", { name: /Router/ }));
    // 离开再回来：都读过了，分隔线没了
    await waitFor(() => expect(timeline().querySelector("[data-new-divider]")).toBeNull());
    await user.click(within(timeline()).getByRole("button", { name: "阿青" }));
    expect(window.location.hash).toBe(`#/d/${TOKYO_ID}/c/2`);
  });

  it("贴底：往上翻超过 80px 出“回到底部”，自己发一条一定滚到底", async () => {
    const commands = Array.from({ length: 6 }, (_, i) =>
      makeCommandRecord({ id: 400 + i, clientId: `s-${i}`, inputText: `指令 ${i}`, status: "answered", plan: { intent: "answer", reply: `回答 ${i}`, actions: [], track: "B" }, dispatched: null, createdAt: Date.now() - (i + 1) * 60_000 }),
    );
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } })],
      router: { ...emptyRouterSlice(), commands },
    });
    installFleet({ local: localSnap });
    const user = userEvent.setup();
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(6));

    const scroller = document.querySelector<HTMLElement>("[data-router-scroll]")!;
    const box = fakeLayout(scroller, { scrollHeight: 2_000, clientHeight: 400 });
    scroller.scrollTop = 1_600;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
    scroller.scrollTop = 1_000;
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeInTheDocument();

    box.scrollHeight = 2_200;
    await user.type(screen.getByPlaceholderText("Tell Router, or type @ to pick a project…"), "我自己发的{Enter}");
    await waitFor(() => expect(turnOf("我自己发的")).toBeInTheDocument());
    await waitFor(() => expect(scroller.scrollTop).toBe(1_800));
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  });

  it("Load earlier：各来源按近窗最旧一条的游标往前各翻一页，按水位线合并（更早的条目不插到看过的内容中间）；旧版设备回的非简报项被滤掉；翻出来的失败回合不能 Retry；失败可重试", async () => {
    const now = Date.now();
    // 近窗：10 条指令（够一页快照，前面可能还有）、1 条比它们都早的简报
    const commands = Array.from({ length: 10 }, (_, i) =>
      makeCommandRecord({ id: 500 - i, clientId: `w-${i}`, inputText: `近窗指令 ${i}`, status: "answered", plan: { intent: "answer", reply: `近窗回答 ${i}`, actions: [], track: "B" }, dispatched: null, createdAt: now - (i + 1) * 60_000 }),
    );
    const oldBriefing = makeReportItem({ id: 210, status: "archived", summary: "一小时前的简报", links: [], createdAt: now - 3_600_000 });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [oldBriefing], briefingsHasMore: true, commands, commandsHasMore: true },
    });
    const olderFailed = makeCommandRecord({ id: 480, clientId: "h-failed", inputText: "更早的失败指令", status: "failed", error: "模型响应超时，请稍后重试", plan: null, dispatched: null, createdAt: now - 1_800_000 });
    const olderAnswered = makeCommandRecord({ id: 470, clientId: "h-ok", inputText: "两小时前的指令", status: "answered", plan: { intent: "answer", reply: "两小时前的回答", actions: [], track: "B" }, dispatched: null, createdAt: now - 7_200_000 });
    const { localApi, commandPageCalls } = installFleet({
      local: localSnap,
      commandsPage: () => ({ commands: [olderFailed, olderAnswered], nextCursor: null, hasMore: false }),
    });
    let failItems = true;
    localApi.routerItems = () => {
      if (failItems) {
        failItems = false;
        return { status: 500, body: { error: "内部错误", code: "internal" } };
      }
      return {
        status: 200,
        body: {
          items: [
            makeReportItem({ id: 205, status: "archived", summary: "三小时前的简报", links: [], createdAt: now - 10_800_000 }),
            // 旧版设备不认识 kind=report，会把已拍板的也回来：网页再滤一次
            makeDecisionItem({ id: 190, status: "resolved", question: "早就拍过板的问题", createdAt: now - 10_900_000 }),
          ],
          nextCursor: null,
          hasMore: false,
        },
      };
    };
    const user = userEvent.setup();
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(10));
    const itemCalls = () => localApi.callsTo("GET", /^\/api\/router\/items$/);

    // 打开工作台不多发请求；比指令近窗更早的简报先不显示（指令前面可能还有，显示了以后翻页会插到它后面）
    expect(commandPageCalls).toHaveLength(0);
    expect(itemCalls()).toHaveLength(0);
    expect(within(timeline()).queryByText("一小时前的简报")).toBeNull();

    await user.click(within(timeline()).getByRole("button", { name: "Load earlier" }));
    await waitFor(() => expect(commandPageCalls).toHaveLength(1));
    expect(commandPageCalls[0]!.get("cursor")).toBe(`${commands[9]!.createdAt}:${commands[9]!.id}`);
    expect(commandPageCalls[0]!.get("limit")).toBe(String(ROUTER_STREAM_PAGE_SIZE));
    await waitFor(() => expect(itemCalls()).toHaveLength(1));
    expect(itemCalls()[0]!.query.get("kind")).toBe("report");
    expect(itemCalls()[0]!.query.get("cursor")).toBe(`${oldBriefing.createdAt}:${oldBriefing.id}`);
    expect(itemCalls()[0]!.query.get("limit")).toBe(String(ROUTER_STREAM_PAGE_SIZE));

    // 指令翻到头了；简报那一页失败：不缓存空页，原地可重试
    expect(await within(timeline()).findByText("更早的失败指令")).toBeInTheDocument();
    const retryLoad = await within(timeline()).findByRole("button", { name: "Couldn't load. Click to retry" });
    await user.click(retryLoad);
    await waitFor(() => expect(itemCalls()).toHaveLength(2));
    expect(commandPageCalls).toHaveLength(1);
    expect(await within(timeline()).findByText("三小时前的简报")).toBeInTheDocument();
    expect(within(timeline()).queryByText("早就拍过板的问题")).toBeNull();

    // 全部按时间从上到下排
    const order = [...timeline().querySelectorAll<HTMLElement>("[data-stream-entry]")].map(
      (e) => e.querySelector("[data-bubble]")?.textContent ?? e.querySelector(".markdown")?.textContent,
    );
    expect(order.slice(0, 5)).toEqual(["三小时前的简报", "两小时前的指令", "一小时前的简报", "更早的失败指令", "近窗指令 9"]);
    expect(order.at(-1)).toBe("近窗指令 0");

    // 翻历史翻出来的失败回合只显示原因，不能重试；都翻到头了就不再出 Load earlier
    const historyFailed = turnOf("更早的失败指令");
    expect(within(historyFailed).getByText("模型响应超时，请稍后重试")).toBeInTheDocument();
    expect(within(historyFailed).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(within(timeline()).queryByRole("button", { name: /Load earlier|Couldn't load/ })).toBeNull();
  });

  it("长回答把指令快照截到不满 10 条（字节上限）时照样能 Load earlier；附件按 plan.attachments 画在气泡下面", async () => {
    const now = Date.now();
    const longReply = `第一段：${"很长的回答".repeat(400)}\n\n第二段：收尾`;
    const commands = [
      makeCommandRecord({ id: 702, clientId: "t-2", inputText: "最近一条", status: "answered", plan: { intent: "answer", reply: longReply, actions: [], track: "B" }, dispatched: null, createdAt: now - 60_000 }),
      makeCommandRecord({
        id: 701,
        clientId: "t-1",
        inputText: "带附件的一条",
        status: "answered",
        plan: { intent: "answer", reply: longReply, actions: [], track: "B", attachments: [{ id: "u-1", name: "spec.pdf", mime: "application/pdf", size: 2048 }] },
        dispatched: null,
        createdAt: now - 120_000,
      }),
    ];
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "小林" } })],
      router: { ...emptyRouterSlice(), commands, commandsHasMore: true },
    });
    const older = makeCommandRecord({ id: 650, clientId: "t-0", inputText: "被字节上限挤出快照的指令", status: "answered", plan: { intent: "answer", reply: "更早的回答", actions: [], track: "B" }, dispatched: null, createdAt: now - 3_600_000 });
    const { commandPageCalls } = installFleet({
      local: localSnap,
      commandsPage: () => ({ commands: [older], nextCursor: null, hasMore: false }),
    });
    const user = userEvent.setup();
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(within(turnOf("带附件的一条")).getByText("spec.pdf")).toBeInTheDocument();

    await user.click(within(timeline()).getByRole("button", { name: "Load earlier" }));
    await waitFor(() => expect(commandPageCalls).toHaveLength(1));
    expect(commandPageCalls[0]!.get("cursor")).toBe(`${commands[1]!.createdAt}:${commands[1]!.id}`);
    expect(await within(timeline()).findByText("被字节上限挤出快照的指令")).toBeInTheDocument();
    expect(turns()[0]).toBe(turnOf("被字节上限挤出快照的指令"));
    // 服务端说到头了：不再出 Load earlier
    expect(within(timeline()).queryByRole("button", { name: /Load earlier|Couldn't load/ })).toBeNull();
  });

  it("按字节截断的快照（一类被截断、另一类未截断）：水位线挡住更早简报，Load earlier 只翻被截断的一类，翻页不插进已显示记录中间且整个时间流按时间排序", async () => {
    const now = Date.now();
    const longReply = "答".repeat(4_800);
    // 4 条指令按时间从新到旧排列：前 2 条占满 ROUTER_COMMANDS_SNAPSHOT_MAX_BYTES（32 KB），后 2 条被字节上限截在快照外
    const allCommandsNewestFirst = [
      makeCommandRecord({
        id: 714,
        clientId: "b-4",
        inputText: "一分钟前的长指令",
        status: "answered",
        plan: { intent: "answer", reply: longReply, actions: [], track: "B" },
        dispatched: null,
        createdAt: now - 60_000,
      }),
      makeCommandRecord({
        id: 713,
        clientId: "b-3",
        inputText: "两分钟前的长指令",
        status: "answered",
        plan: { intent: "answer", reply: longReply, actions: [], track: "B" },
        dispatched: null,
        createdAt: now - 120_000,
      }),
      makeCommandRecord({
        id: 712,
        clientId: "b-2",
        inputText: "三分钟前的指令",
        status: "answered",
        plan: { intent: "answer", reply: longReply, actions: [], track: "B" },
        dispatched: null,
        createdAt: now - 180_000,
      }),
      makeCommandRecord({
        id: 711,
        clientId: "b-1",
        inputText: "五分钟前的指令",
        status: "answered",
        plan: { intent: "answer", reply: "最早的回答", actions: [], track: "B" },
        dispatched: null,
        createdAt: now - 300_000,
      }),
    ];
    const utf8 = new TextEncoder();
    const snapshotCommands: RouterCommandRecord[] = [];
    let usedBytes = 2;
    for (const cmd of allCommandsNewestFirst) {
      const bytes = utf8.encode(JSON.stringify(cmd)).byteLength + (snapshotCommands.length > 0 ? 1 : 0);
      if (snapshotCommands.length > 0 && usedBytes + bytes > ROUTER_COMMANDS_SNAPSHOT_MAX_BYTES) break;
      snapshotCommands.push(cmd);
      usedBytes += bytes;
    }
    // 确认确实是按字节截断（只留下 2 条 < 10 条），而后 2 条在快照外
    expect(snapshotCommands).toHaveLength(2);
    const truncatedCommands = allCommandsNewestFirst.slice(snapshotCommands.length);

    // 简报共 2 条，既没超条数也没超字节（未截断）：一条在快照指令时间窗内（-90s），一条比快照最老指令更早（-240s）
    const briefings = [
      makeReportItem({ id: 242, status: "archived", summary: "九十秒前的简报", links: [], createdAt: now - 90_000 }),
      makeReportItem({ id: 241, status: "archived", summary: "四分钟前的简报", links: [], createdAt: now - 240_000 }),
    ];

    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: {
        ...emptyRouterSlice(),
        items: briefings,
        briefingsHasMore: false,
        commands: snapshotCommands,
        commandsHasMore: true,
      },
    });
    const { localApi, commandPageCalls } = installFleet({
      local: localSnap,
      commandsPage: () => ({ commands: truncatedCommands, nextCursor: null, hasMore: false }),
    });
    const user = userEvent.setup();
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(2));

    const entryLabels = () =>
      [...timeline().querySelectorAll<HTMLElement>("[data-stream-entry]")].map(
        (e) => e.querySelector("[data-bubble]")?.textContent ?? e.querySelector(".markdown")?.textContent,
      );
    const itemCalls = () => localApi.callsTo("GET", /^\/api\/router\/items$/);

    // 首屏已显示的记录（比最老指令 -120s 更早的「四分钟前的简报」被水位线拦住，绝不提前露出导致翻页后插队）
    const shownBefore = entryLabels();
    expect(shownBefore).toEqual(["两分钟前的长指令", "九十秒前的简报", "一分钟前的长指令"]);

    await user.click(within(timeline()).getByRole("button", { name: "Load earlier" }));
    await waitFor(() => expect(commandPageCalls).toHaveLength(1));
    await waitFor(() => expect(within(timeline()).getByText("五分钟前的指令")).toBeInTheDocument());

    const shownAfter = entryLabels();
    const expectedChronological = [
      "五分钟前的指令",
      "四分钟前的简报",
      "三分钟前的指令",
      "两分钟前的长指令",
      "九十秒前的简报",
      "一分钟前的长指令",
    ];
    // 1) 翻页新加载出的更早记录拼在首屏已显示记录顶部后，整个时间流仍严格按时间从早到晚排序（无插队）
    const newlyPrepended = shownAfter.filter((label) => !shownBefore.includes(label));
    expect([...newlyPrepended, ...shownBefore]).toEqual(expectedChronological);
    expect(shownAfter).toEqual(expectedChronological);
    // 2) 简报没有被截断：不发简报翻页请求；两类都没有更早记录了，翻页结束
    expect(itemCalls()).toHaveLength(0);
    expect(within(timeline()).queryByRole("button", { name: /Load earlier|Couldn't load/ })).toBeNull();
  });

  it("按字节截断的快照（简报被截断、指令未截断，及两类都未截断）：对称翻简报不翻指令，两类都没有更早时不出 Load earlier", async () => {
    const now = Date.now();
    const longSummary = `简报详情：${"里程碑进展".repeat(600)}`;
    const allBriefingsNewestFirst = [
      makeReportItem({ id: 264, status: "archived", summary: `一分钟前的长简报 ${longSummary}`, links: [], createdAt: now - 60_000 }),
      makeReportItem({ id: 263, status: "archived", summary: `两分钟前的长简报 ${longSummary}`, links: [], createdAt: now - 120_000 }),
      makeReportItem({ id: 262, status: "archived", summary: `三分钟前的简报 ${longSummary}`, links: [], createdAt: now - 180_000 }),
      makeReportItem({ id: 261, status: "archived", summary: "五分钟前的简报", links: [], createdAt: now - 300_000 }),
    ];
    const utf8 = new TextEncoder();
    const snapshotBriefings: RouterReportItem[] = [];
    let usedBytes = 2;
    for (const rep of allBriefingsNewestFirst) {
      const bytes = utf8.encode(JSON.stringify(rep)).byteLength + (snapshotBriefings.length > 0 ? 1 : 0);
      if (snapshotBriefings.length > 0 && usedBytes + bytes > ROUTER_BRIEFINGS_SNAPSHOT_MAX_BYTES) break;
      snapshotBriefings.push(rep);
      usedBytes += bytes;
    }
    expect(snapshotBriefings).toHaveLength(2);
    const truncatedBriefings = allBriefingsNewestFirst.slice(snapshotBriefings.length);

    const commands = [
      makeCommandRecord({ id: 732, clientId: "c-90", inputText: "九十秒前的指令", status: "answered", plan: { intent: "answer", reply: "好", actions: [], track: "B" }, dispatched: null, createdAt: now - 90_000 }),
      makeCommandRecord({ id: 731, clientId: "c-240", inputText: "四分钟前的指令", status: "answered", plan: { intent: "answer", reply: "好", actions: [], track: "B" }, dispatched: null, createdAt: now - 240_000 }),
    ];

    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: {
        ...emptyRouterSlice(),
        items: snapshotBriefings,
        briefingsHasMore: true,
        commands,
        commandsHasMore: false,
      },
    });
    const { localApi, commandPageCalls } = installFleet({ local: localSnap });
    localApi.routerItems = () => ({
      status: 200,
      body: { items: truncatedBriefings, nextCursor: null, hasMore: false },
    });
    const user = userEvent.setup();
    const { unmount } = await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(1));

    const entryPrefix = () =>
      [...timeline().querySelectorAll<HTMLElement>("[data-stream-entry]")].map((e) => {
        const text = e.querySelector("[data-bubble]")?.textContent ?? e.querySelector(".markdown")?.textContent ?? "";
        return text.slice(0, 8);
      });
    const itemCalls = () => localApi.callsTo("GET", /^\/api\/router\/items$/);

    // 首屏：比最老简报 -120s 更早的「四分钟前的指令」先被简报水位线拦住
    expect(entryPrefix()).toEqual(["两分钟前的长简报", "九十秒前的指令", "一分钟前的长简报"]);

    await user.click(within(timeline()).getByRole("button", { name: "Load earlier" }));
    await waitFor(() => expect(itemCalls()).toHaveLength(1));
    expect(commandPageCalls).toHaveLength(0);
    await waitFor(() => expect(within(timeline()).getByText("五分钟前的简报")).toBeInTheDocument());

    expect(entryPrefix()).toEqual([
      "五分钟前的简报",
      "四分钟前的指令",
      "三分钟前的简报 ",
      "两分钟前的长简报",
      "九十秒前的指令",
      "一分钟前的长简报",
    ]);
    expect(within(timeline()).queryByRole("button", { name: /Load earlier|Couldn't load/ })).toBeNull();
    unmount();
    resetQueryClient();

    // 两类都未截断（commandsHasMore: false, briefingsHasMore: false）：直接完整展示，不出 Load earlier
    installFleet({
      local: makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
        router: {
          ...emptyRouterSlice(),
          items: [allBriefingsNewestFirst[3]!],
          briefingsHasMore: false,
          commands,
          commandsHasMore: false,
        },
      }),
    });
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(2));
    expect(within(timeline()).getByText("五分钟前的简报")).toBeInTheDocument();
    expect(within(timeline()).queryByRole("button", { name: "Load earlier" })).toBeNull();
  });

  it("标已读失败：不因为别的流更新（指令变了、项目经理改了）重发，页面重新可见或来了新简报才再试", async () => {
    const now = Date.now();
    const unread = makeReportItem({ id: 230, summary: "一条未读简报", links: [], createdAt: now - 30_000 });
    const planning = makeCommandRecord({ id: 720, clientId: "v-1", inputText: "跑一下回归", status: "planning", plan: null, dispatched: null, createdAt: now - 20_000 });
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [unread], commands: [planning] },
    });
    const { localApi } = installFleet({ local: localSnap });
    let failing = true;
    localApi.archiveAllRouterReports = () =>
      failing
        ? { status: 500, body: { error: "内部错误", code: "internal" } }
        : { status: 200, body: { archivedIds: [], updatedAt: Date.now() } };
    const archiveCalls = () => localApi.callsTo("POST", /^\/api\/router\/reports\/archive-all$/);
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    await openRouter();
    await waitFor(() => expect(archiveCalls()).toHaveLength(1));
    // 让失败的那次请求落地
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // 流在更新（指令出结果、项目经理改名），未读集合没变：不重发
    act(() =>
      localSocket().push(
        changeOf(11, "router.command.updated", { command: { ...planning, status: "answered", plan: { intent: "answer", reply: "回归全绿", actions: [], track: "B" }, updatedAt: now } }),
      ),
    );
    expect(await within(timeline()).findByText("回归全绿")).toBeInTheDocument();
    act(() => localSocket().push(changeOf(12, "pm.updated", { pm: makePm({ id: 1, name: "小林二号" }) })));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(archiveCalls()).toHaveLength(1);

    // 切到后台不发；回到前台再试一次
    failing = false;
    visibility = "hidden";
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(archiveCalls()).toHaveLength(1);
    visibility = "visible";
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(archiveCalls()).toHaveLength(2));

    // 来了新简报：未读集合变了，照常发
    act(() => localSocket().push(changeOf(13, "router.item.created", { item: makeReportItem({ id: 231, summary: "又一条", links: [], createdAt: now }) })));
    await waitFor(() => expect(archiveCalls()).toHaveLength(3));
  });

  it("holds a remote read report while that computer is being checked, sends it once afterwards, and never repeats a failed one", async () => {
    const report = (id: number) => makeReportItem({ id, summary: `unread ${id}`, links: [], createdAt: Date.now() - 30_000 });
    const snap = (...ids: number[]) => makeSnapshot({ router: { ...emptyRouterSlice(), items: ids.map(report) } });
    const { localApi, tokyoApi } = installFleet({ local: snap(), tokyo: snap() });
    const settle = () => act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const reports = (api: FakeApi) => api.callsTo("POST", /^\/api\/router\/reports\/archive-all$/);
    await openRouter();
    await waitFor(() => expect(FakeWebSocket.instances.some((ws) => ws.url.includes(`/d/${TOKYO_ID}/`))).toBe(true));
    act(openSockets);
    await settle();
    expect(reports(tokyoApi!)).toHaveLength(0);

    const checks: Array<(reply: { status: number; body: unknown }) => void> = [];
    tokyoApi!.state = () => new Promise((resolve) => checks.push(resolve));
    const socket = FakeWebSocket.instances.findLast((ws) => ws.url.includes(`/d/${TOKYO_ID}/`))!;
    act(() => {
      socket.push(changeOf(11, "router.item.created", { item: report(241) }));
      socket.push({ type: "resync" });
    });
    await waitFor(() => expect(checks).toHaveLength(1));
    await settle();
    expect(reports(tokyoApi!)).toHaveLength(0);

    tokyoApi!.archiveAllRouterReports = () => ({ status: 502, body: { error: "offline", code: "device_offline" } });
    await act(async () => checks[0]!({ status: 200, body: { ...snap(241), seq: 11 } }));
    await waitFor(() => expect(reports(tokyoApi!)).toHaveLength(1));
    await waitFor(() => expect(checks).toHaveLength(2), { timeout: 5_000 });
    await act(async () => checks[1]!({ status: 200, body: { ...snap(241), seq: 11 } }));
    await settle();
    expect(reports(tokyoApi!)).toHaveLength(1);
    expect(reports(localApi)).toHaveLength(0);
  });

  it("reports a remote read once more after a disconnect lost it, but not before that computer has caught up", async () => {
    const report = (id: number) => makeReportItem({ id, summary: `unread ${id}`, links: [], createdAt: Date.now() - 30_000 });
    const snap = () => makeSnapshot({ router: { ...emptyRouterSlice(), items: [report(240)] } });
    const { localApi, tokyoApi } = installFleet({ local: snap(), tokyo: snap() });
    const lost: Array<() => void> = [];
    tokyoApi!.archiveAllRouterReports = () => new Promise((resolve) => lost.push(() => resolve({ status: 502, body: { error: "offline", code: "device_offline" } })));
    const tokyoReports = () => tokyoApi!.callsTo("POST", /^\/api\/router\/reports\/archive-all$/);
    const tokyoSocket = () => FakeWebSocket.instances.findLast((ws) => ws.url.includes(`/d/${TOKYO_ID}/`));
    await openRouter();
    await waitFor(() => expect(tokyoSocket()).toBeDefined());
    act(openSockets);
    await waitFor(() => expect(tokyoReports()).toHaveLength(1));

    const first = tokyoSocket()!;
    act(() => first.drop());
    await act(async () => lost[0]!());
    await waitFor(() => expect(tokyoSocket()).not.toBe(first), { timeout: 3_000 });
    act(() => tokyoSocket()!.accept());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(tokyoReports()).toHaveLength(1);
    act(() => tokyoSocket()!.push(WS_UPSTREAM_OPEN_TEXT));
    await waitFor(() => expect(tokyoReports()).toHaveLength(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(tokyoReports()).toHaveLength(2);
    expect(localApi.callsTo("POST", /^\/api\/router\/reports\/archive-all$/)).toHaveLength(1);
  });

  it("渲染次数守卫（第 5.3 节）：100 次无关的流式更新期间时间流 0 次重画；更新一条指令时只有那一个回合重画一次", async () => {
    const now = Date.now();
    const commands = Array.from({ length: 5 }, (_, i) =>
      makeCommandRecord({ id: 600 + i, clientId: `r-${i}`, inputText: `指令 ${i}`, status: "answered", plan: { intent: "answer", reply: `回答 ${i}`, actions: [], track: "B" }, dispatched: null, createdAt: now - (i + 1) * 60_000 }),
    );
    const briefings = Array.from({ length: 3 }, (_, i) => makeReportItem({ id: 220 + i, status: "archived", summary: `简报 ${i}`, links: [], createdAt: now - (i + 1) * 90_000 }));
    const localSnap = makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" })],
      projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
      router: { ...emptyRouterSlice(), items: [makeDecisionItem({ createdAt: now }), ...briefings], commands },
    });
    installFleet({ local: localSnap });
    await openRouter();
    await waitFor(() => expect(turns()).toHaveLength(5));
    await screen.findByRole("region", { name: "Needs You" });

    const session = makeSession({ sessionId: 9, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" }, streamingText: "片段" });
    act(() => localSocket().push(sessionChange(11, session)));
    const streamBefore = renders.stream;
    const markdownBefore = renders.markdown.length;
    for (let i = 0; i < 100; i++) act(() => localSocket().push(sessionChange(12 + i, { ...session, streamingText: `片段 ${i}` })));
    expect(renders.stream - streamBefore).toBe(0);
    expect(renders.markdown.length - markdownBefore).toBe(0);

    // 一个回合的结果变了：只重画它
    act(() =>
      localSocket().push(
        changeOf(200, "router.command.updated", { command: { ...commands[2]!, plan: { intent: "answer", reply: "改过的回答", actions: [], track: "B" }, updatedAt: now } }),
      ),
    );
    expect(await within(timeline()).findByText("改过的回答")).toBeInTheDocument();
    expect(renders.markdown.slice(markdownBefore)).toEqual(["改过的回答"]);
    expect(renders.stream - streamBefore).toBe(1);
  });
});

describe("mergeRouterStream：多来源分别截断、连续翻页不插队", () => {
  /** 一个来源：服务端按 created_at DESC, id DESC 排好的全部原始记录，近窗取前 window 条，之后每页 page 条。 */
  interface SimSource {
    rows: Array<{ createdAt: number; id: number; cancelled: boolean }>;
    toEntry: (row: { createdAt: number; id: number; cancelled: boolean }) => RouterStreamEntry | null;
    kind: "turn" | "briefing";
    deviceKey: string;
    loaded: number;
  }

  function rng(seed: number) {
    let x = seed >>> 0 || 1;
    return (n: number) => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) % n;
    };
  }

  function sourceOf(sim: SimSource): RouterStreamSource {
    const loaded = sim.rows.slice(0, sim.loaded);
    const entries: RouterStreamEntry[] = [];
    for (const row of loaded) {
      const e = sim.toEntry(row);
      if (e !== null) entries.push(e);
    }
    const hasMore = sim.loaded < sim.rows.length;
    const oldest = loaded.at(-1);
    return {
      entries,
      hasMore,
      loadedDownTo:
        hasMore && oldest !== undefined ? { createdAt: oldest.createdAt, kind: sim.kind, deviceKey: sim.deviceKey, id: oldest.id } : null,
    };
  }

  it("同一毫秒挤满指令和多台设备的简报（id 跨位数、含已取消指令）：每页更早记录只接在顶部，整体按时间→类别→设备→id 排序，翻到底按钮消失", () => {
    const pms = new Map();
    const projects = new Map();
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const page = 1 + r(4);
      const sims: SimSource[] = [];
      const makeRows = (n: number, withCancelled: boolean) => {
        // 时间只取 0..4 毫秒，逼出大量同一毫秒；id 从 1 起到两位数，旧比较按字符串会把 10 排在 9 前面
        const rows = Array.from({ length: n }, (_, i) => ({ createdAt: 0, id: i + 1, cancelled: withCancelled && r(5) === 0 }));
        let t = 0;
        for (const row of rows) {
          t += r(3) === 0 ? 1 : 0;
          row.createdAt = Math.min(t, 4);
        }
        return rows.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
      };
      const cmdRows = makeRows(r(16), true);
      sims.push({
        rows: cmdRows,
        kind: "turn",
        deviceKey: "",
        // 近窗：0 条（该类为空）、部分（被条数或字节截断）、全部（没截断）都会抽到
        loaded: r(cmdRows.length + 1),
        toEntry: (row) =>
          row.cancelled
            ? null
            : turnEntryOfCommand(
                makeCommandRecord({ id: row.id, clientId: `c-${seed}-${row.id}`, createdAt: row.createdAt, status: "answered" }),
                undefined,
                false,
              ),
      });
      for (const deviceKey of ["", "peer-b"]) {
        const rows = makeRows(r(16), false);
        sims.push({
          rows,
          kind: "briefing",
          deviceKey,
          loaded: r(rows.length + 1),
          toEntry: (row) =>
            briefingEntryOfReport(makeReportItem({ id: row.id, createdAt: row.createdAt }), {
              deviceKey,
              deviceName: deviceKey || "local",
              self: deviceKey === "",
              pmById: pms,
              projectById: projects,
              live: false,
            }),
        });
      }
      // 近窗为 0 条却还有更多的情况服务端不会给（快照至少留 1 条），这里也不造
      for (const sim of sims) if (sim.loaded === 0) sim.loaded = sim.rows.length === 0 ? 0 : Math.min(1, sim.rows.length);

      const keysOf = (entries: RouterStreamEntry[]) => entries.map((e) => e.key);
      let prev = mergeRouterStream(sims.map(sourceOf));
      for (let click = 0; prev.hasMore; click++) {
        expect(click).toBeLessThan(40);
        for (const sim of sims) if (sim.loaded < sim.rows.length) sim.loaded = Math.min(sim.rows.length, sim.loaded + page);
        const next = mergeRouterStream(sims.map(sourceOf));
        // 已显示的记录原样留在尾部，新翻出来的只拼在顶部
        expect(keysOf(next.entries).slice(next.entries.length - prev.entries.length)).toEqual(keysOf(prev.entries));
        prev = next;
      }
      // 翻到底：全部未取消记录都在，且按 时间 → 指令在前 → 设备 → 数字 id 排好
      const all: RouterStreamEntry[] = [];
      for (const sim of sims) {
        for (const row of sim.rows) {
          const e = sim.toEntry(row);
          if (e !== null) all.push(e);
        }
      }
      const order = (e: RouterStreamEntry) => routerStreamPosOf(e);
      all.sort((a, b) => {
        const pa = order(a);
        const pb = order(b);
        return (
          pa.createdAt - pb.createdAt ||
          (pa.kind === pb.kind ? 0 : pa.kind === "turn" ? -1 : 1) ||
          (pa.deviceKey === pb.deviceKey ? 0 : pa.deviceKey < pb.deviceKey ? -1 : 1) ||
          pa.id - pb.id
        );
      });
      expect(prev.hasMore).toBe(false);
      expect(prev.watermark).toBeNull();
      expect(prev.entries.map((e) => routerStreamPosOf(e))).toEqual(all.map((e) => routerStreamPosOf(e)));
    }
  });
});

describe("顶栏模型选择入口（RouterModelPicker）", () => {
  beforeAll(() => {
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
  });

  function buildTestCatalogs(): {
    catalogs: ModelCatalog[];
    firstSpec: (typeof VENDOR_LIST)[number];
    secondSpec: (typeof VENDOR_LIST)[number];
    signedOutSpec: (typeof VENDOR_LIST)[number];
    altModelId: string;
    altModelLabel: string;
    altEffort: string;
  } {
    const firstSpec = VENDOR_LIST[0]!;
    const secondSpec = VENDOR_LIST.find((s, i) => i > 0 && s.models.bundled.length >= 2 && s.models.efforts.length >= 2) ?? VENDOR_LIST[1]!;
    const signedOutSpec = VENDOR_LIST.find((s) => s.id !== firstSpec.id && s.id !== secondSpec.id)!;
    const catalogs: ModelCatalog[] = VENDOR_LIST.map((spec) => {
      const base = bundledModelCatalog(spec.id);
      if (spec.id === firstSpec.id || spec.id === secondSpec.id) {
        return { ...base, source: "vendor", availability: "available" };
      }
      if (spec.id === signedOutSpec.id) {
        return { ...base, source: "vendor", availability: "signed_out" };
      }
      return { ...base, source: "vendor", availability: "not_installed" };
    });
    const secondCat = catalogs.find((c) => c.vendor === secondSpec.id)!;
    const altModel = secondCat.models.find((m) => m.id !== secondSpec.models.routerDefault.model) ?? secondCat.models[0]!;
    const supported = effortsFor(secondCat, altModel.id);
    const altEffort = supported.find((e) => e !== secondSpec.models.routerDefault.effort) ?? supported[0]!;
    return {
      catalogs,
      firstSpec,
      secondSpec,
      signedOutSpec,
      altModelId: altModel.id,
      altModelLabel: altModel.label,
      altEffort,
    };
  }

  it("desktop picker shows model controls for explicit providers and rolls back failed changes", async () => {
    const { catalogs, firstSpec, secondSpec, signedOutSpec, altModelId, altModelLabel, altEffort } = buildTestCatalogs();
    const firstCat = catalogs.find((c) => c.vendor === firstSpec.id)!;
    const secondCat = catalogs.find((c) => c.vendor === secondSpec.id)!;
    const firstPresetShort = modelShortLabel(firstSpec.id, firstSpec.models.routerDefault.model, firstCat);
    const secondPresetShort = modelShortLabel(secondSpec.id, secondSpec.models.routerDefault.model, secondCat);

    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    // 1. 默认 vendor === null：显示 Auto + 第一家可用厂商的 routerDefault 短名，无 · 拼接，按钮为 ghost 无胶囊实底
    const trigger = await screen.findByRole("button", { name: new RegExp(`Router model: Auto ${firstPresetShort}`) });
    expect(trigger).toHaveTextContent("Auto");
    expect(trigger).toHaveTextContent(firstPresetShort);
    expect(trigger.textContent).not.toMatch(/[·|/]/);
    expect(trigger.className).not.toContain("bg-muted");

    // 2. 点开桌面端 Popover：Auto 选中，只列可用厂商；未登录与未安装厂商都不出现
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    expect(popover).toHaveAttribute("data-slot", "popover-content");
    expect(popover.textContent).not.toMatch(/[·|/]/);

    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    // Keep a stable default width, but let the panel shrink below 280px when the viewport needs it.
    expect(popover).toHaveClass("w-88", "min-w-0", "max-w-(--radix-popover-content-available-width)");
    expect(within(popover).queryByRole("heading")).toBeNull();
    expect(group).not.toHaveClass("bg-panel");
    expect(group).toHaveClass("grid-cols-1", "desktop-model-choices");
    expect(group.parentElement).toHaveClass("grid-cols-1");
    expect(within(group).getByRole("radio", { name: new RegExp(`Auto.*${firstPresetShort}`) })).toHaveAttribute("aria-checked", "true");
    expect(within(group).queryByRole("radio", { name: new RegExp(signedOutSpec.label) })).toBeNull();
    for (const spec of VENDOR_LIST) {
      if (spec.id !== firstSpec.id && spec.id !== secondSpec.id) {
        expect(within(group).queryByRole("radio", { name: new RegExp(spec.label) })).toBeNull();
      }
    }
    expect(within(popover).queryByRole("combobox", { name: "Model" })).toBeNull();

    await user.click(within(group).getByRole("radio", { name: new RegExp(secondSpec.label) }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({
      vendor: secondSpec.id,
      model: secondSpec.models.routerDefault.model,
      effort: secondSpec.models.routerDefault.effort,
    });
    expect(screen.getByRole("button", { name: new RegExp(`Router model: ${secondSpec.label} ${secondPresetShort}`) })).toBeInTheDocument();

    expect(within(popover).queryByRole("button", { name: /Model & effort/ })).toBeNull();
    expect(within(popover).getByRole("combobox", { name: "Model" })).toBeVisible();
    const pickOption = async (name: string, label: RegExp | string) => {
      await user.click(within(popover).getByRole("combobox", { name }));
      expect(await screen.findByRole("listbox")).toHaveClass("desktop-model-choices");
      await user.click(await screen.findByRole("option", { name: label }));
    };
    await pickOption("Model", altModelLabel);
    await waitFor(() => expect(putCalls()).toHaveLength(2));
    expect(putCalls()[1]!.body).toMatchObject({
      vendor: secondSpec.id,
      model: altModelId,
    });
    expect(screen.getByRole("button", { name: new RegExp(`Router model: ${secondSpec.label} ${altModelLabel}`) })).toBeInTheDocument();

    await pickOption("Effort", effortLabel(altEffort, secondSpec.id, secondCat));
    await waitFor(() => expect(putCalls()).toHaveLength(3));
    expect(putCalls()[2]!.body).toEqual({
      vendor: secondSpec.id,
      model: altModelId,
      effort: altEffort,
    });

    // 5. 保存失败回滚并在浮层内显示中文报错，不崩溃
    act(() =>
      localSocket().push(
        changeOf(50, "router.settings.updated", {
          settings: { vendor: secondSpec.id, model: altModelId, effort: altEffort, updatedAt: 5_000 },
        }),
      ),
    );
    localApi.putRouterSettings = () => ({ status: 500, body: { error: "数据库写入繁忙", code: "internal" } });
    await user.click(within(group).getByRole("radio", { name: /^Auto/ }));
    expect(await within(popover).findByRole("alert")).toHaveTextContent("数据库写入繁忙");
    expect(within(group).getByRole("radio", { name: new RegExp(secondSpec.label) })).toHaveAttribute("aria-checked", "true");

    // 6. 恢复正常后一键切回 Auto：清空自定义偏好（vendor/model/effort 全为 null）
    localApi.putRouterSettings = (body) => ({
      status: 200,
      body: { settings: { vendor: body.vendor, model: body.model, effort: body.effort, updatedAt: 6_000 } },
    });
    await user.click(within(group).getByRole("radio", { name: /^Auto/ }));
    await waitFor(() => expect(putCalls()).toHaveLength(5));
    expect(putCalls()[4]!.body).toEqual({ vendor: null, model: null, effort: null });
    expect(screen.getByRole("button", { name: new RegExp(`Router model: Auto ${firstPresetShort}`) })).toBeInTheDocument();

    await user.click(within(popover).getByRole("button", { name: "Add provider…" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Router model" })).toBeNull());
    const settingsDialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(settingsDialog).getByRole("tab", { name: "Providers" })).toHaveAttribute("aria-selected", "true");
  });

  it("连着改两次：前一次的回声在第二次请求还没回来时到达，界面不闪回前一次的值；确认后别处的改动照常跟进", async () => {
    const { catalogs, firstSpec, secondSpec, altModelId, altModelLabel } = buildTestCatalogs();
    const firstCat = catalogs.find((c) => c.vendor === firstSpec.id)!;
    const secondCat = catalogs.find((c) => c.vendor === secondSpec.id)!;
    const firstPresetShort = modelShortLabel(firstSpec.id, firstSpec.models.routerDefault.model, firstCat);
    const secondPresetShort = modelShortLabel(secondSpec.id, secondSpec.models.routerDefault.model, secondCat);
    const preset = { vendor: secondSpec.id, ...secondSpec.models.routerDefault };

    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });
    // 每次保存都挂起，由测试决定什么时候回
    const replies: ((updatedAt: number) => void)[] = [];
    localApi.putRouterSettings = (body) =>
      new Promise((resolve) => {
        replies.push((updatedAt) => resolve({ status: 200, body: { settings: { ...body, updatedAt } } }));
      });

    const user = userEvent.setup();
    await openRouter();
    await user.click(await screen.findByRole("button", { name: new RegExp(`Router model: Auto ${firstPresetShort}`) }));
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const presetTrigger = () => screen.queryByRole("button", { name: new RegExp(`Router model: ${secondSpec.label} ${secondPresetShort}$`) });
    const altTrigger = () => screen.queryByRole("button", { name: new RegExp(`Router model: ${secondSpec.label} ${altModelLabel}$`) });

    // 第一次：选厂商，请求没回来就先显示
    await user.click(within(popover).getByRole("radio", { name: new RegExp(secondSpec.label) }));
    await waitFor(() => expect(replies).toHaveLength(1));
    expect(presetTrigger()).toBeInTheDocument();
    await act(async () => replies[0]!(1_000));

    // 第二次：换模型，请求挂着时第一次的回声才到
    await user.click(within(popover).getByRole("combobox", { name: "Model" }));
    await user.click(await screen.findByRole("option", { name: altModelLabel }));
    await waitFor(() => expect(replies).toHaveLength(2));
    expect(altTrigger()).toBeInTheDocument();
    act(() => localSocket().push(changeOf(60, "router.settings.updated", { settings: { ...preset, updatedAt: 1_000 } })));
    expect(altTrigger()).toBeInTheDocument();
    expect(within(popover).getByRole("combobox", { name: "Model" })).toHaveTextContent(altModelLabel);

    // 第二次确认、回声到达：一直是第二次的值
    await act(async () => replies[1]!(2_000));
    expect(altTrigger()).toBeInTheDocument();
    const saved = localApi.callsTo("PUT", /^\/api\/router\/settings$/)[1]!.body as Omit<RouterSettings, "updatedAt">;
    expect(saved).toMatchObject({ vendor: secondSpec.id, model: altModelId });
    act(() => localSocket().push(changeOf(61, "router.settings.updated", { settings: { ...saved, updatedAt: 2_000 } })));
    expect(altTrigger()).toBeInTheDocument();

    // 之后别的浏览器改回 Auto：照常跟进，不被旧的乐观值压住
    act(() =>
      localSocket().push(changeOf(62, "router.settings.updated", { settings: { vendor: null, model: null, effort: null, updatedAt: 3_000 } })),
    );
    expect(screen.getByRole("button", { name: new RegExp(`Router model: Auto ${firstPresetShort}`) })).toBeInTheDocument();
    expect(within(popover).getByRole("radio", { name: /^Auto/ })).toHaveAttribute("aria-checked", "true");
  });

  it("手机端底部 Drawer 与窄窗防溢出守卫：顶栏按优先级优雅收起前缀绝不溢出，点击弹出 Drawer 并可跳转 #/settings/providers", async () => {
    installViewport("mobile");
    window.history.replaceState(null, "", "#/router");
    const { catalogs, firstSpec, secondSpec } = buildTestCatalogs();
    const firstCat = catalogs.find((c) => c.vendor === firstSpec.id)!;
    const secondCat = catalogs.find((c) => c.vendor === secondSpec.id)!;
    const firstPresetShort = modelShortLabel(firstSpec.id, firstSpec.models.routerDefault.model, firstCat);
    const secondPresetShort = modelShortLabel(secondSpec.id, secondSpec.models.routerDefault.model, secondCat);

    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    // 窄窗防溢出结构校验：header 带 min-w-0 overflow-hidden justify-between，左侧组 min-w-0 flex-1（h1 shrink-0），右侧模型按钮受视口宽度约束，长名称只截断文本
    const heading = screen.getByRole("heading", { level: 1, name: "Router" });
    const header = heading.closest("header")!;
    expect(header).toHaveClass("min-w-0", "overflow-hidden", "justify-between");
    expect(heading.parentElement).toHaveClass("min-w-0", "flex-1");
    expect(heading).toHaveClass("shrink-0");

    const trigger = await screen.findByRole("button", { name: new RegExp(`Router model: Auto ${firstPresetShort}`) });
    expect(trigger).toHaveClass("min-w-0", "max-w-[min(18rem,50vw)]", "overflow-hidden");
    expect(within(trigger).getByText("Auto")).toHaveClass("@max-[19rem]/chat:hidden");
    expect(within(trigger).getByText(firstPresetShort)).toHaveClass("min-w-0", "truncate");

    // 手机外壳点击触发底部 Drawer（而非桌面 Popover）
    await user.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "Router model" });
    expect(drawer).toHaveAttribute("data-slot", "drawer-content");
    const group = within(drawer).getByRole("radiogroup", { name: "Router provider" });
    expect(group).not.toHaveClass("desktop-model-choices");
    const secondRadio = within(group).getByRole("radio", { name: new RegExp(secondSpec.label) });
    expect(secondRadio.className).toContain("pointer-coarse:min-h-11");

    // 切换厂商：手动模式下顶栏厂商名前缀挂 @max-[25rem]/chat:hidden 在手机端自动收起，仅保留简短模型名防拥挤
    await user.click(secondRadio);
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({
      vendor: secondSpec.id,
      model: secondSpec.models.routerDefault.model,
      effort: secondSpec.models.routerDefault.effort,
    });
    const updatedTrigger = screen.getByRole("button", {
      name: new RegExp(`Router model: ${secondSpec.label} ${secondPresetShort}`),
      hidden: true,
    });
    expect(within(updatedTrigger).getByText(secondSpec.label)).toHaveClass("@max-[25rem]/chat:hidden");
    expect(within(updatedTrigger).getByText(secondPresetShort)).toHaveClass("min-w-0", "truncate");

    await user.click(within(drawer).getByRole("button", { name: /Model & effort/ }));
    await user.click(within(drawer).getByRole("combobox", { name: "Model" }));
    expect(await screen.findByRole("listbox")).not.toHaveClass("desktop-model-choices");
    await user.keyboard("{Escape}");

    // 手机端点击 Add provider… 关闭抽屉并钻取进入 #/settings/providers
    await user.click(within(drawer).getByRole("button", { name: "Add provider…" }));
    await waitFor(() => expect(window.location.hash).toBe("#/settings/providers"));
  });

  it("多设备选远端 Host 时顶栏常态不挂 Hosted on 副标题、仅断线重连时提示 Connecting…、旧版 Host 回 403 forbidden_peer 展示升级提示，且上传附件期间切换 Host 不丢稿也不混发旧附件", async () => {
    const tokyoSnap = makeSnapshot({
      pms: [makePm({ id: 2, name: "东京PM" })],
      projects: [makeProject({ id: 20, name: "tokyo-app", pmId: 2, conversationId: 2 })],
      conversations: [makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 20, title: "东京PM" } })],
      router: {
        ...emptyRouterSlice(),
        commands: [
          {
            id: 7,
            clientId: "tokyo-cmd-7",
            inputText: "来自东京主控的历史指令",
            vendor: DEFAULT_AGENT_VENDOR,
            model: null,
            effort: null,
            status: "answered",
            plan: { intent: "answer", reply: "东京在线", actions: [] },
            dispatched: null,
            error: null,
            durationMs: 20,
            createdAt: 500,
            updatedAt: 520,
          },
        ],
      },
    });

    const localApi = new FakeApi(
      makeSnapshot({
        pms: [makePm({ id: 1, name: "本机PM" })],
        projects: [makeProject({ id: 10, name: "local-app", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "本机PM" } })],
      }),
    );
    const tokyoApi = new FakeApi(tokyoSnap);
    let currentHolder: string = TOKYO_ID;
    let rejectTokyoCommand = false;
    let releaseUpload: (() => void) | null = null;
    const tokyoUploadCalls: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://127.0.0.1:1");
      if (url.pathname === "/api/devices") {
        return Response.json({
          devices: [
            { id: LOCAL_ID, name: "MacBook", self: true, platform: "darwin", online: true, link: "local", fingerprint: null },
            { id: TOKYO_ID, name: "Tokyo", self: false, platform: "linux", online: true, link: "relay", fingerprint: null },
          ],
        });
      }
      if (url.pathname === "/api/account") {
        return Response.json({
          state: "signed_in",
          login: { provider: "github", userId: "1", login: "alice" },
          accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa",
          relayUrl: "https://relay.example",
          relay: "connected",
          devices: [
            { id: LOCAL_ID, name: "MacBook", platform: "darwin", fingerprint: "a".repeat(64), self: true, online: true, link: "local", lastSeenAt: null },
            { id: TOKYO_ID, name: "Tokyo", platform: "linux", fingerprint: "b".repeat(64), self: false, online: true, link: "relay", lastSeenAt: null },
          ],
          approvals: [],
          centerPriority: [currentHolder, currentHolder === TOKYO_ID ? LOCAL_ID : TOKYO_ID],
          feishuHolder: currentHolder,
        });
      }
      const peerMatch = /^\/d\/([^/]+)(\/.*)$/.exec(url.pathname);
      if (peerMatch?.[1] === TOKYO_ID) {
        const rest = peerMatch[2]!;
        if (rest === "/api/router/commands" && init?.method === "POST" && rejectTokyoCommand) {
          return Response.json({ error: "forbidden", code: "forbidden_peer" }, { status: 403 });
        }
        if (rest === "/api/uploads" && init?.method === "POST") {
          tokyoUploadCalls.push(1);
          await new Promise<void>((resolve) => {
            releaseUpload = resolve;
          });
          return Response.json({
            attachments: [{ id: "tokyo-att-1", name: "spec.txt", mime: "text/plain", size: 4, path: "/tmp/spec.txt" }],
          });
        }
        return tokyoApi.fetch(rest + url.search, init);
      }
      return localApi.fetch(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.history.replaceState(null, "", "/#/router");
    installFakeWebSocket();
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    act(() => {
      for (const ws of FakeWebSocket.instances) ws.open();
    });

    // 1. Hosted on Tokyo: loads Tokyo's command history with a clean top bar (no Hosted on / Connecting subtitle).
    expect(await screen.findByText("来自东京主控的历史指令")).toBeVisible();
    const routerHeader = screen.getByRole("heading", { level: 1, name: "Router" }).closest("header")!;
    expect(within(routerHeader).queryByText(/Hosted on|Connecting/)).toBeNull();

    // 1b. When the remote host drops into reconnecting, the top bar shows Connecting… until it recovers.
    const tokyoWs = FakeWebSocket.instances.find((ws) => ws.url.includes(TOKYO_ID))!;
    const wsBeforeDrop = FakeWebSocket.instances.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => tokyoWs.drop());
      expect(within(routerHeader).getByText("Connecting…")).toBeVisible();
      act(() => void vi.advanceTimersByTime(1_000));
    } finally {
      vi.useRealTimers();
    }
    expect(FakeWebSocket.instances.length).toBeGreaterThan(wsBeforeDrop);
    act(() => {
      for (const ws of FakeWebSocket.instances) {
        if (ws.readyState === 0) ws.open();
      }
    });
    await waitFor(() => expect(within(routerHeader).queryByText("Connecting…")).toBeNull());

    // 2. Legacy remote host returning 403 forbidden_peer shows upgrade banner.
    rejectTokyoCommand = true;
    const composer = screen.getByRole("textbox");
    await user.type(composer, "测试旧版宿主{Enter}");
    expect(await screen.findByText("Update Bellwood on Tokyo to share Router")).toBeVisible();

    // 3. Upload started on Tokyo, then host switches to MacBook before upload finishes -> draft & staged file are preserved, no command sent to MacBook!
    rejectTokyoCommand = false;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["demo"], "spec.txt", { type: "text/plain" });
    await user.upload(fileInput, file);
    await user.type(composer, "带附件的指令");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(tokyoUploadCalls).toHaveLength(1));

    // Switch host to LOCAL_ID while upload to Tokyo is in flight.
    currentHolder = LOCAL_ID;
    const localWs = FakeWebSocket.instances.find((ws) => !ws.url.includes(TOKYO_ID))!;
    act(() => {
      localWs.push({ type: "account.updated" });
    });
    await waitFor(() => expect(screen.queryByText("来自东京主控的历史指令")).toBeNull());
    expect(within(routerHeader).queryByText(/Hosted on|Connecting/)).toBeNull();

    // Finish Tokyo's upload after host switched.
    await act(async () => {
      releaseUpload?.();
    });
    expect(composer).toHaveValue("带附件的指令");
    expect(screen.getByText("spec.txt")).toBeVisible();
    expect(localApi.callsTo("POST", /^\/api\/router\/commands$/)).toHaveLength(0);
  });

  it("一家 available + 一家 unknown 时：Auto 命中 available；点选 unknown 厂商后顶栏按钮与浮层单选一致命中该厂商，无静默回退错位", async () => {
    const availableSpec = VENDOR_LIST[0]!;
    const unknownSpec = VENDOR_LIST.find((s) => s.id === "agy") ?? VENDOR_LIST[1]!;
    const catalogs: ModelCatalog[] = VENDOR_LIST.map((spec) => {
      const base = bundledModelCatalog(spec.id);
      if (spec.id === availableSpec.id) return { ...base, source: "vendor", availability: "available" };
      if (spec.id === unknownSpec.id) return { ...base, source: "vendor", availability: "unknown" };
      return { ...base, source: "vendor", availability: "not_installed" };
    });
    const availableCat = catalogs.find((c) => c.vendor === availableSpec.id)!;
    const unknownCat = catalogs.find((c) => c.vendor === unknownSpec.id)!;
    const availablePresetShort = modelShortLabel(availableSpec.id, availableSpec.models.routerDefault.model, availableCat);
    const unknownPresetShort = modelShortLabel(unknownSpec.id, unknownSpec.models.routerDefault.model, unknownCat);

    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    const trigger = await screen.findByRole("button", { name: new RegExp(`Router model: Auto ${availablePresetShort}`) });
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    expect(within(group).getByRole("radio", { name: new RegExp(`Auto.*${availablePresetShort}`) })).toHaveAttribute("aria-checked", "true");

    await user.click(within(group).getByRole("radio", { name: new RegExp(unknownSpec.label) }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({
      vendor: unknownSpec.id,
      model: unknownSpec.models.routerDefault.model,
      effort: unknownSpec.models.routerDefault.effort,
    });
    const updatedTrigger = screen.getByRole("button", {
      name: new RegExp(`Router model: ${unknownSpec.label} ${unknownPresetShort}`),
    });
    expect(updatedTrigger).toHaveTextContent(unknownSpec.label);
    expect(updatedTrigger).toHaveTextContent(unknownPresetShort);
    expect(within(group).getByRole("radio", { name: new RegExp(unknownSpec.label) })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: new RegExp(availableSpec.label) })).toHaveAttribute("aria-checked", "false");
    expect(within(popover).getByRole("combobox", { name: "Model" })).toBeInTheDocument();
  });

  it("已保存厂商变为 signed_out 时：自动回退态下顶栏与浮层一致指向 Auto 且保留原厂商 Not signed in 说明，零分隔符且不产生静默写入", async () => {
    const availableSpec = VENDOR_LIST[0]!;
    const signedOutSpec = VENDOR_LIST.find((s) => s.id === "agy") ?? VENDOR_LIST[1]!;
    const catalogs: ModelCatalog[] = VENDOR_LIST.map((spec) => {
      const base = bundledModelCatalog(spec.id);
      if (spec.id === availableSpec.id) return { ...base, source: "vendor", availability: "available" };
      if (spec.id === signedOutSpec.id) return { ...base, source: "vendor", availability: "signed_out" };
      return { ...base, source: "vendor", availability: "not_installed" };
    });
    const availableCat = catalogs.find((c) => c.vendor === availableSpec.id)!;
    const availablePresetShort = modelShortLabel(availableSpec.id, availableSpec.models.routerDefault.model, availableCat);

    const { localApi } = installFleet({
      local: makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
        router: {
          ...emptyRouterSlice(),
          settings: {
            vendor: signedOutSpec.id,
            model: signedOutSpec.models.routerDefault.model,
            effort: signedOutSpec.models.routerDefault.effort,
            updatedAt: 1_000,
          },
        },
      }),
    });
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    const trigger = await screen.findByRole("button", { name: new RegExp(`Router model: Auto ${availablePresetShort}`) });
    expect(trigger).toHaveTextContent("Auto");
    expect(trigger).toHaveTextContent(availablePresetShort);
    expect(trigger.textContent).not.toMatch(/[·|/]/);
    expect(trigger.getAttribute("title")).toContain(`${signedOutSpec.label}: Not signed in`);
    expect(trigger.getAttribute("title")).not.toMatch(/[·|/]/);

    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    expect(popover.textContent).not.toMatch(/[·|/]/);
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    const autoRadio = within(group).getByRole("radio", { name: new RegExp(`Auto.*${availablePresetShort}`) });
    expect(autoRadio).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: new RegExp(availableSpec.label) })).toHaveAttribute("aria-checked", "false");
    const signedOutRow = within(group).getByRole("radio", { name: new RegExp(`${signedOutSpec.label}.*Not signed in`) });
    expect(signedOutRow).toBeDisabled();
    expect(within(popover).queryByRole("combobox", { name: "Model" })).toBeNull();
    expect(putCalls()).toHaveLength(0);

    await user.click(autoRadio);
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({ vendor: null, model: null, effort: null });
    expect(within(group).queryByRole("radio", { name: new RegExp(signedOutSpec.label) })).toBeNull();
  });

  it("已保存厂商变为 signed_out 且本机无其他可用厂商时：顶栏与浮层一致显示 Not signed in，可切回 Auto", async () => {
    const signedOutSpec = VENDOR_LIST.find((s) => s.id === "agy") ?? VENDOR_LIST[0]!;
    const noFallbackCatalogs: ModelCatalog[] = VENDOR_LIST.map((spec) => ({
      ...bundledModelCatalog(spec.id),
      source: "vendor",
      availability: spec.id === signedOutSpec.id ? "signed_out" : "not_installed",
    }));

    const { localApi } = installFleet({
      local: makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
        router: {
          ...emptyRouterSlice(),
          settings: {
            vendor: signedOutSpec.id,
            model: signedOutSpec.models.routerDefault.model,
            effort: signedOutSpec.models.routerDefault.effort,
            updatedAt: 1_000,
          },
        },
      }),
    });
    localApi.models = () => ({ status: 200, body: { catalogs: noFallbackCatalogs } });

    const user = userEvent.setup();
    await openRouter();
    await screen.findByRole("dialog", { name: "Settings" });
    await user.keyboard("{Escape}");
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    const trigger = await screen.findByRole("button", { name: `Router model: ${signedOutSpec.label} Not signed in` });
    expect(trigger.textContent).not.toMatch(/[·|/]/);
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    expect(within(group).getByRole("radio", { name: /^Auto/ })).toHaveAttribute("aria-checked", "false");
    expect(within(group).getByRole("radio", { name: new RegExp(`${signedOutSpec.label}.*Not signed in`) })).toBeDisabled();

    await user.click(within(group).getByRole("radio", { name: /^Auto/ }));
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({ vendor: null, model: null, effort: null });
    expect(screen.getByRole("button", { name: "Router model: Auto" })).toBeInTheDocument();
  });

  function settledUnknownCatalogs(): {
    catalogs: ModelCatalog[];
    signedOutSpec: (typeof VENDOR_LIST)[number];
    unknownSpec: (typeof VENDOR_LIST)[number];
    unknownPresetShort: string;
  } {
    const signedOutSpec = VENDOR_LIST[0]!;
    const unknownSpec = VENDOR_LIST.find((s) => s.id === "agy") ?? VENDOR_LIST[1]!;
    const catalogs: ModelCatalog[] = VENDOR_LIST.map((spec) => ({
      ...bundledModelCatalog(spec.id),
      source: "vendor",
      availability: spec.id === signedOutSpec.id ? "signed_out" : spec.id === unknownSpec.id ? "unknown" : "not_installed",
    }));
    const unknownCat = catalogs.find((c) => c.vendor === unknownSpec.id)!;
    return {
      catalogs,
      signedOutSpec,
      unknownSpec,
      unknownPresetShort: modelShortLabel(unknownSpec.id, unknownSpec.models.routerDefault.model, unknownCat),
    };
  }

  it("saved provider signed out with only a settled-unknown provider left: trigger and radios keep Not signed in instead of a fake Auto takeover, and the unknown provider stays selectable", async () => {
    const { catalogs, signedOutSpec, unknownSpec, unknownPresetShort } = settledUnknownCatalogs();
    const { localApi } = installFleet({
      local: makeSnapshot({
        pms: [makePm({ id: 1, name: "小林" })],
        projects: [makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 })],
        conversations: [makeConvSnapshot([], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } })],
        router: {
          ...emptyRouterSlice(),
          settings: {
            vendor: signedOutSpec.id,
            model: signedOutSpec.models.routerDefault.model,
            effort: signedOutSpec.models.routerDefault.effort,
            updatedAt: 1_000,
          },
        },
      }),
    });
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    const trigger = await screen.findByRole("button", { name: `Router model: ${signedOutSpec.label} Not signed in` });
    expect(trigger).toHaveAttribute("title", `${signedOutSpec.label}: Not signed in`);
    expect(trigger).not.toHaveTextContent("Auto");

    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    expect(within(group).getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "false");
    expect(within(group).getByRole("radio", { name: new RegExp(`${signedOutSpec.label}.*Not signed in`) })).toBeDisabled();
    const unknownRadio = within(group).getByRole("radio", { name: new RegExp(`${unknownSpec.label}.*${unknownPresetShort}`) });
    expect(unknownRadio).toBeEnabled();
    expect(unknownRadio).toHaveAttribute("aria-checked", "false");
    expect(within(popover).queryByRole("combobox", { name: "Model" })).toBeNull();
    expect(putCalls()).toHaveLength(0);

    await user.click(unknownRadio);
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({
      vendor: unknownSpec.id,
      model: unknownSpec.models.routerDefault.model,
      effort: unknownSpec.models.routerDefault.effort,
    });
    expect(
      screen.getByRole("button", { name: new RegExp(`Router model: ${unknownSpec.label} ${unknownPresetShort}`) }),
    ).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: new RegExp(unknownSpec.label) })).toHaveAttribute("aria-checked", "true");
    expect(within(popover).getByRole("combobox", { name: "Model" })).toBeInTheDocument();
  });

  it("Auto with only a settled-unknown provider left: trigger and Auto row name no model the runtime would not pick", async () => {
    const { catalogs, unknownSpec, unknownPresetShort } = settledUnknownCatalogs();
    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();

    const unknownRow = new RegExp(`${unknownSpec.label}.*${unknownPresetShort}`);
    const trigger = await screen.findByRole("button", { name: "Router model: Auto" });
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    await within(group).findByRole("radio", { name: unknownRow });
    expect(screen.getByRole("button", { name: "Router model: Auto" })).toHaveAttribute("title", "Auto");
    expect(within(group).getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: unknownRow })).toBeEnabled();
  });

  it("Auto during a cached vendor catalog refresh with unknown availability: trigger and Auto row stay plain Auto while the provider stays selectable", async () => {
    const { catalogs: base, unknownSpec, unknownPresetShort } = settledUnknownCatalogs();
    const catalogs = base.map((c) => (c.vendor === unknownSpec.id ? { ...c, probing: true } : c));
    const { localApi } = installFleet({});
    localApi.models = () => ({ status: 200, body: { catalogs } });

    const user = userEvent.setup();
    await openRouter();
    const putCalls = () => localApi.callsTo("PUT", /^\/api\/router\/settings$/);

    const unknownRow = new RegExp(`${unknownSpec.label}.*${unknownPresetShort}`);
    const trigger = await screen.findByRole("button", { name: "Router model: Auto" });
    await user.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Router model" });
    const group = within(popover).getByRole("radiogroup", { name: "Router provider" });
    const unknownRadio = await within(group).findByRole("radio", { name: unknownRow });
    expect(screen.getByRole("button", { name: "Router model: Auto" })).toHaveAttribute("title", "Auto");
    expect(within(group).getByRole("radio", { name: "Auto" })).toHaveAttribute("aria-checked", "true");
    expect(unknownRadio).toBeEnabled();

    await user.click(unknownRadio);
    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putCalls()[0]!.body).toEqual({
      vendor: unknownSpec.id,
      model: unknownSpec.models.routerDefault.model,
      effort: unknownSpec.models.routerDefault.effort,
    });
    expect(
      screen.getByRole("button", { name: new RegExp(`Router model: ${unknownSpec.label} ${unknownPresetShort}`) }),
    ).toBeInTheDocument();
  });
});
