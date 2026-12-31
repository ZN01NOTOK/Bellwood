import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot, WsServerMessage } from "../shared/index.ts";
import { App } from "./App.tsx";
import { parseRoute, routeHash } from "./route.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  messageChange,
  sessionChange,
} from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

async function boot(snapshot: StateSnapshot = three(), { keepEmptyHash = false, managed = false }: { keepEmptyHash?: boolean; managed?: boolean } = {}) {
  if (!keepEmptyHash && (window.location.hash === "" || window.location.hash === "#")) {
    window.history.replaceState(null, "", "/#/c/1");
  }
  const api = new FakeApi(snapshot);
  api.install();
  if (managed) {
    const local = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => new URL(String(input), location.href).pathname === "/api/devices"
      ? Promise.resolve(Response.json({ devices: [local] })) : api.fetch(input, init));
  }
  installFakeWebSocket();
  await act(async () => { render(<App />); });
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("navigation", { name: "Projects" });
  return FakeWebSocket.last;
}

const push = (ws: FakeWebSocket, msg: WsServerMessage) => act(() => ws.push(msg));

/** 小林（对话 1，最新）、老马（对话 2）、新来的（对话 3，没有消息）；小林派了 Worker 修 X（对话 30）。 */
function three(): StateSnapshot {
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" }), makePm({ id: 3, name: "新来的" })],
    conversations: [
      makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "小林你好", createdAt: 30_000 })], { conversation: { id: 1, pmId: 1, title: "小林" } }),
      makeConvSnapshot([makeMessage({ id: 2, conversationId: 2, text: "老马在", createdAt: 20_000 })], { conversation: { id: 2, pmId: 2, title: "老马" } }),
      makeConvSnapshot([], { conversation: { id: 3, pmId: 3, title: "新来的", createdAt: 1_000 } }),
      makeConvSnapshot([makeMessage({ id: 40, conversationId: 30, text: "在干活" })], { workerId: 3, conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "修 X" }) }),
    ],
    sessions: [
      makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
      makeSession({ sessionId: 2, conversationId: 2, pmId: 2 }),
      makeSession({ sessionId: 3, conversationId: 3, pmId: 3 }),
    ],
  });
}

const nav = () => screen.getByRole("navigation", { name: "Projects" });
const row = (name: string) => within(nav()).getByRole("button", { name });
const title = () => document.querySelector('[data-place="chat"] h2')?.textContent;
const profile = () => within(screen.getByRole("region", { name: "小林" })).getByRole("button", { name: "小林" });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("URL", () => {
  it("routeHash / parseRoute 来回一致；认不出来的是 null", () => {
    for (const route of [{ view: "router" }, { view: "conversation", id: 12 }, { view: "worker", id: 30 }, { view: "profile", pmId: 3 }] as const) {
      expect(parseRoute(routeHash(route))).toEqual(route);
    }
    expect(routeHash({ view: "router" })).toBe("#/router");
    expect(routeHash({ view: "conversation", id: 12 })).toBe("#/c/12");
    for (const bad of ["", "#", "#/c/", "#/c/0", "#/c/-1", "#/c/1.5", "#/x/1", "#/c/1/2", "#/c/99999999999999999999"]) expect(parseRoute(bad)).toBeNull();
  });

  it("第一次打开（没写网址）：电脑外壳展示 Router，网址和历史不变", async () => {
    window.history.replaceState(null, "", "/");
    const length = window.history.length;
    await boot(three(), { keepEmptyHash: true });
    expect(title()).toBe("Router");
    expect(window.location.hash).toBe("");
    expect(window.history.length).toBe(length);
  });

  it("刷新：网址写着哪个对话就回到哪个，不跳回第一个", async () => {
    window.history.replaceState(null, "", "/#/c/2");
    await boot();
    expect(title()).toBe("老马");
    expect(row("老马")).toHaveAttribute("aria-current", "true");
  });

  it("刷新：Worker 的对话、资料页也回到原来那个", async () => {
    window.history.replaceState(null, "", "/#/w/30");
    await boot();
    const panel = await screen.findByRole("region", { name: /#3 修 X/ });
    expect(within(panel).getByText("在干活")).toBeInTheDocument();
    // 对话与左栏仍停在派它的项目经理上
    expect(title()).toBe("小林");
    expect(row("小林")).toHaveAttribute("aria-current", "true");
  });

  it("keeps an unresolved desktop link without selecting another recipient", async () => {
    window.history.replaceState(null, "", "/#/c/999");
    await boot();
    expect(screen.getByRole("alert")).toHaveTextContent("Project not available yet");
    expect(location.hash).toBe("#/c/999");
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByLabelText("Choose files")).toBeNull();
    expect(row("小林")).not.toHaveAttribute("aria-current");
    await userEvent.click(row("小林"));
    expect(title()).toBe("小林");
    expect(location.hash).toBe("#/c/1");
  });

  it("点左栏换对话：网址跟着变；浏览器后退回到上一个", async () => {
    const user = userEvent.setup();
    await boot();
    await user.click(row("老马"));
    expect(window.location.hash).toBe("#/c/2");
    expect(title()).toBe("老马");
    act(() => {
      window.history.replaceState(null, "", "/#/c/1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(title()).toBe("小林");
  });

  it("opens the project menu without leaving the chat", async () => {
    const user = userEvent.setup();
    await boot();
    await user.click(profile());
    expect(await screen.findByRole("menu", { name: "Project" })).toBeVisible();
    expect(window.location.hash).toBe("#/c/1");
  });
});

describe("焦点", () => {
  it("打开、切换对话时焦点在输入框里", async () => {
    const user = userEvent.setup();
    await boot();
    await waitFor(() => expect(screen.getByPlaceholderText("Message 小林")).toHaveFocus());
    await user.click(row("老马"));
    expect(screen.getByPlaceholderText("Message 老马")).toHaveFocus();
  });
});

describe("Projects", () => {
  it("marks the selected project and keeps names separate from message previews", async () => {
    await boot();
    expect(row("小林")).toHaveAttribute("aria-current", "true");
    expect(row("老马")).not.toHaveAttribute("aria-current");
    for (const name of ["小林", "老马", "新来的"]) {
      expect(row(name)).toHaveTextContent(name);
      expect(row(name).closest("li")).toHaveTextContent(new RegExp(`^${name}$`));
      expect(row(name).closest("[data-scrolls]")).toHaveAttribute("data-scrolls", "projects");
    }
    expect(nav()).not.toHaveTextContent("小林你好");
    expect(nav()).not.toHaveTextContent("老马在");
  });

  it("keeps the project actions and quota reading available when opening a profile", async () => {
    const user = userEvent.setup();
    const ws = await boot(three(), { managed: true });
    const rail = nav();
    const settingsBtn = within(rail).getByRole("button", { name: "Settings" });
    expect(settingsBtn).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Account" })).toBeInTheDocument();
    push(
      ws,
      sessionChange(
        11,
        makeSession({
          sessionId: 1,
          conversationId: 1,
          pmId: 1,
          lastEventAt: 5,
          rateLimit: {
            status: "allowed",
            resetsAt: null,
            windows: { five_hour: { utilization: 0.37, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: "allowed" } },
          },
        }),
      ),
    );
    const usage = within(rail).getByRole("button", { name: "Usage" });
    expect(within(rail).getByRole("button", { name: /^New project manager on / })).toBeVisible();
    await user.click(profile());
    expect(within(rail).getByRole("button", { name: "Usage" })).toBe(usage);
    await user.click(usage);
    expect(await screen.findByRole("progressbar", { name: /^Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "37");
    await user.keyboard("{Escape}");
    await user.click(settingsBtn);
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeVisible();
  });

  it("shows a reconnecting notice in the conversation", async () => {
    const ws = await boot();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => ws.drop());
    expect(within(document.getElementById("chat")!).getByText("Reconnecting")).toBeVisible();
  });
});

describe("对话列的宽度（docs/ui-standard.md 第 8 条，照 t3code）", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  /** 样式块：selector 是正则源码（不带前后的空白）。 */
  const body = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  const value = (block: string, prop: string) => block.match(new RegExp(`${prop}:\\s*([^;]+);`))?.[1]?.replace(/\s+/g, " ").trim();
  /** 每一档：主区宽度到了 min-width（rem）时，对话列最宽是 max（rem）（只改边距的那一档不算）。 */
  const tiers = [...css.matchAll(/@container chat \(min-width: ([\d.]+)rem\)\s*\{([^}]*\{[^}]*\})\s*\}/g)].map((m) => ({
    min: Number(m[1]),
    max: Number(value(m[2]!, "--chat-max")?.replace("rem", "")),
  })).filter((t) => !Number.isNaN(t.max));

  it("默认 46rem（t3code 的 --chat-content-max-width），主区越宽越宽、分几档，有最大值；数字全用 rem，不写 px", () => {
    expect(value(body("\\.messages,\\s*\\.chat-column"), "--chat-max")).toBe("46rem");
    expect(tiers.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < tiers.length; i++) {
      expect(tiers[i]!.min).toBeGreaterThan(tiers[i - 1]!.min);
      expect(tiers[i]!.max).toBeGreaterThan(tiers[i - 1]!.max);
    }
    expect(tiers.at(-1)!.max).toBeLessThanOrEqual(64);
    const lengths = [...css.matchAll(/(--chat-[\w-]+|--header-gutter[\w-]*):\s*([^;]+);/g)].map((m) => m[2]!);
    expect(lengths.length).toBeGreaterThan(4);
    for (const v of lengths) expect(v).not.toMatch(/\d\s*px/);
  });

  it("主区是容器（按主区宽度分档，不按窗口宽度）；列在主区里居中：两边内边距相等，至少一个 gutter", () => {
    expect(value(body("\\.chat-main"), "container")).toBe("chat / inline-size");
    const column = body("\\.messages,\\s*\\.chat-column");
    expect(value(column, "padding-inline")).toBe("max(var(--chat-gutter), calc((100% - var(--chat-max)) / 2))");
    expect(value(column, "padding-left")).toBeUndefined();
    expect(value(column, "padding-right")).toBeUndefined();
  });

  it("uses body size for reading and keeps the smaller explicit prose role on phones", () => {
    expect(value(body("body"), "font-size")).toBe("var(--text-body)");
    expect(value(body("@utility type-prose"), "font-size")).toBe("var(--text-body)");
    const phone = css.match(/@media ([^{]+)\{\s*:where\(:root:not\(\[data-start-shell="desktop"\]\)\) (\.type-prose\s*\{[^}]*\}\s*):where\(:root:not\(\[data-start-shell="desktop"\]\)\) (body\s*\{[^}]*\})\s*\}/);
    expect(phone?.[1]?.trim()).toBe(MOBILE_SHELL_QUERY);
    expect(phone?.[2]).toContain("font-size: var(--text-minor);");
    const fixed = css.match(/:where\(\[data-start-shell="mobile"\]\) (\.type-prose\s*\{[^}]*\}\s*):where\(\[data-start-shell="mobile"\]\) (body\s*\{[^}]*\})/);
    const plain = (text?: string) => text?.replace(/\s+/g, " ").trim();
    expect([plain(fixed?.[1]), plain(fixed?.[2])]).toEqual([plain(phone?.[2]), plain(phone?.[3])]);
    expect(css).not.toMatch(/\.chat-text\s*\{[^}]*--text-body/);
    expect(css).not.toMatch(/\[data-router-quick\]\s*\{[^}]*--text-body/);
  });

});

describe("Mac 原生桌面应用适配（docs/ui-standard.md 第 16 条）", () => {
  afterEach(() => {
    delete document.documentElement.dataset.macosApp;
    delete window.webkit;
    window.history.replaceState(null, "", "/");
  });

  it("data-macos-app='true': the sidebar reserves a draggable strip above Router", async () => {
    document.documentElement.dataset.macosApp = "true";
    const user = userEvent.setup();
    await boot();

    const windowDrag = vi.fn();
    window.webkit = { messageHandlers: { windowDrag: { postMessage: windowDrag } } };
    const topBar = document.querySelector(".window-controls-space")!;
    expect(topBar).toHaveAttribute("data-window-drag");
    expect(topBar.nextElementSibling).toBe(nav());
    expect(profile().closest("header")).toHaveAttribute("data-window-drag");
    await user.click(profile());
    await user.click(await screen.findByRole("menuitem", { name: /^Memory/ }));
    const tabs = await screen.findByRole("tablist", { name: "Side panel" });
    expect(tabs).toBeVisible();
    expect(tabs.closest("header")).toHaveAttribute("data-window-drag");
    const memory = within(screen.getByRole("region", { name: "Memory" }));
    expect(memory.queryByRole("heading", { name: "Memory" })).toBeNull();
    const selected = within(tabs).getByRole("tab", { name: "Memory", selected: true });
    const add = memory.getByRole("button", { name: "New file" });
    fireEvent.mouseDown(tabs, { button: 0 });
    expect(windowDrag).toHaveBeenCalledExactlyOnceWith({ doubleClick: false });
    await user.click(selected);
    await user.click(add);
    expect(await screen.findByRole("dialog", { name: "New file" })).toBeVisible();
    expect(windowDrag).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    act(() => {
      window.history.replaceState(null, "", "/#/w/30");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    const workerPanel = await screen.findByRole("region", { name: /#3 修 X/ });
    expect(workerPanel.querySelector("header")).toHaveAttribute("data-window-drag");
  });

  it("webkit.messageHandlers.hubStatus 随状态变化事件驱动上报 runningWorkers、askingCount、waitingCount", async () => {
    document.documentElement.dataset.macosApp = "true";
    const postHubStatus = vi.fn();
    window.webkit = {
      messageHandlers: {
        hubStatus: { postMessage: postHubStatus },
      },
    };

    const ws = await boot();
    expect(postHubStatus).toHaveBeenLastCalledWith({ runningWorkers: 0, askingCount: 0, waitingCount: 0 });

    // Worker 30 开始干活 -> runningWorkers = 1
    push(
      ws,
      sessionChange(
        11,
        makeSession({ sessionId: 30, conversationId: 30, pmId: 1, status: "running", activity: "working" }),
      ),
    );
    expect(postHubStatus).toHaveBeenLastCalledWith({ runningWorkers: 1, askingCount: 0, waitingCount: 0 });

    // 对话 2 收到一条等你确定的提问 -> askingCount = 1
    push(
      ws,
      messageChange(
        12,
        "message.created",
        makeMessage({ id: 99, conversationId: 2, text: "需要确认部署吗？", meta: { needsUser: true }, dedupeKey: "ask:2:99" }),
      ),
    );
    expect(postHubStatus).toHaveBeenLastCalledWith({ runningWorkers: 1, askingCount: 1, waitingCount: 0 });
  });

  it("webkit.messageHandlers.windowDrag：点 [data-window-drag] 空白处触发拖拽或双击缩放，点按钮或输入框不触发", async () => {
    document.documentElement.dataset.macosApp = "true";
    const postWindowDrag = vi.fn();
    window.webkit = {
      messageHandlers: {
        windowDrag: { postMessage: postWindowDrag },
      },
    };

    await boot();
    const convHeader = screen.getByRole("heading", { level: 2, name: "小林" }).closest("header")!;

    // 单击顶栏标题/空白区域 -> 触发拖拽（doubleClick: false）
    act(() => {
      convHeader.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
    });
    expect(postWindowDrag).toHaveBeenCalledTimes(1);
    expect(postWindowDrag).toHaveBeenLastCalledWith({ doubleClick: false });

    // 双击顶栏空白区域 -> 触发缩放（doubleClick: true）
    act(() => {
      convHeader.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2 }));
    });
    expect(postWindowDrag).toHaveBeenCalledTimes(2);
    expect(postWindowDrag).toHaveBeenLastCalledWith({ doubleClick: true });

    // 右键点击不触发
    act(() => {
      convHeader.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2, detail: 1 }));
    });
    expect(postWindowDrag).toHaveBeenCalledTimes(2);

    const avatarBtn = profile();
    const input = screen.getByRole("textbox", { name: "Message" });
    const newPmBtn = screen.getByRole("button", { name: /^New project manager on /  });
    for (const interactive of [avatarBtn, input, newPmBtn]) {
      act(() => {
        interactive.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
      });
    }
    expect(postWindowDrag).toHaveBeenCalledTimes(2);
  });

  it("Settings 打开时标题栏照样拖窗、双击缩放，按在顶栏上不算点了外面，Esc 照样关", async () => {
    const user = userEvent.setup();
    const postWindowDrag = vi.fn();
    window.webkit = { messageHandlers: { windowDrag: { postMessage: postWindowDrag } } };
    await boot();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    // Radix starts listening for outside presses one tick after the page mounts.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    const topBar = settings.querySelector("[data-window-drag]")!;
    for (const detail of [1, 2]) {
      act(() => {
        fireEvent.pointerDown(topBar, { button: 0, pointerType: "mouse" });
        fireEvent.mouseDown(topBar, { button: 0, detail });
        fireEvent.pointerUp(topBar, { button: 0, pointerType: "mouse" });
        fireEvent.mouseUp(topBar, { button: 0, detail });
        fireEvent.click(topBar, { button: 0, detail });
      });
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(postWindowDrag.mock.calls).toEqual([[{ doubleClick: false }], [{ doubleClick: true }]]);
    expect(settings).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Settings" })).toHaveFocus());
  });
});

describe("视口与滚动容器锁定（docs/ui-standard.md 第 19 条）", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  const body = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  const value = (block: string, prop: string) => block.match(new RegExp(`${prop}:\\s*([^;]+);`))?.[1]?.replace(/\s+/g, " ").trim();

  it("styles.css 锁定外层 html, body, #root 不随手势整页晃动，且 .messages 锁死横向溢出与纵向滚动链", () => {
    const rootBlock = body("html,\\s*body,\\s*#root");
    expect(value(rootBlock, "width")).toBe("100%");
    expect(value(rootBlock, "overflow")).toBe("hidden");
    expect(value(rootBlock, "overscroll-behavior")).toBe("none");

    const messagesBlock = body("\\.messages");
    expect(value(messagesBlock, "overflow-x")).toBe("hidden");
    expect(value(messagesBlock, "overscroll-behavior-y")).toBe("contain");
  });

});
