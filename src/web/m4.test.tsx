// M4 网页：左栏的“等你”、标签页标题、浏览器通知、点通知回到会话、申请通知权限。接口、WebSocket、Notification 都是假的。
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateSnapshot } from "../shared/index.ts";
import { PRODUCT_NAME } from "../shared/names.ts";
import { App } from "./App.tsx";
import { LAST_SEEN_KEY, NOTIFY_ENABLED_KEY, WAITING_SETTLE_MS } from "./notify.ts";
import {
  FakeApi,
  FakeNotification,
  FakeWebSocket,
  installFakeNotification,
  installFakeWebSocket,
  makeConvSnapshot,
  makeMessage,
  makePm,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  messageChange,
  openFirstConversation,
  sessionChange,
  setForeground,
} from "./test-utils.ts";

let unmountApp: () => void;

/** 起网页：假接口 + 假 WebSocket，等首屏出来、WebSocket 接上。 */
async function boot(snapshot: StateSnapshot) {
  await import("./next/index.tsx");
  openFirstConversation(snapshot);
  new FakeApi(snapshot).install();
  installFakeWebSocket();
  await act(async () => { unmountApp = render(<App />).unmount; });
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  act(() => FakeWebSocket.last.open());
  await screen.findByRole("navigation", { name: "Projects" });
  return FakeWebSocket.last;
}

/**
 * 小林（对话 1）在上面，有一个 Worker（对话 30）；老马（对话 2）在下面。
 * busy：两个项目经理都在干活；否则都停了，最后一条是 agent 的话。
 */
function twoPms(busy: boolean): StateSnapshot {
  const activity = busy ? "working" : "idle";
  return makeSnapshot({
    pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "老马" })],
    conversations: [
      makeConvSnapshot([makeUserMessage({ id: 1, createdAt: 5_000 }), makeMessage({ id: 2, text: "小林做完了", createdAt: 9_000 })], {
        conversation: { id: 1, pmId: 1, title: "小林" },
      }),
      makeConvSnapshot(
        [makeUserMessage({ id: 20, conversationId: 2, createdAt: 4_000 }), makeMessage({ id: 21, conversationId: 2, text: "老马做完了", createdAt: 8_000 })],
        { conversation: { id: 2, pmId: 2, title: "老马" } },
      ),
      makeConvSnapshot([], { conversation: makeWorkerConversation() }),
    ],
    sessions: [
      makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity }),
      makeSession({ sessionId: 2, conversationId: 2, pmId: 2, activity }),
      makeSession({ sessionId: 3, conversationId: 30, activity: "idle" }),
    ],
  });
}

const nav = () => screen.getByRole("navigation", { name: "Projects" });
const row = (name: string) => within(nav()).getByText(name).closest("button")!;
const hasMark = (name: string) => within(row(name)).queryByRole("img", { name: "Needs you" }) !== null;
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

/** 老马停下来，说了一句新的话。 */
function laoMaFinishes(ws: FakeWebSocket, seq: number) {
  act(() => ws.push(messageChange(seq, "message.created", makeMessage({ id: 22 + seq, conversationId: 2, text: "老马又做完了一件", createdAt: Date.now() }))));
  act(() => ws.push(sessionChange(seq + 1, makeSession({ sessionId: 2, conversationId: 2, pmId: 2, activity: "idle" }))));
}
function laoMaWorks(ws: FakeWebSocket, seq: number) {
  act(() => ws.push(sessionChange(seq, makeSession({ sessionId: 2, conversationId: 2, pmId: 2, activity: "working" }))));
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  vi.spyOn(console, "error").mockImplementation(() => {});
  localStorage.clear();
  installFakeNotification("granted");
  setForeground(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("左栏和标题", () => {
  it("counts settled turns in the title and removes a project when work resumes", async () => {
    const ws = await boot(twoPms(true));
    vi.useFakeTimers();
    expect(document.title).toBe(PRODUCT_NAME);
    expect(hasMark("老马")).toBe(false);

    laoMaFinishes(ws, 11);
    wait(WAITING_SETTLE_MS - 1);
    expect(hasMark("老马")).toBe(false);
    expect(document.title).toBe(PRODUCT_NAME);
    wait(1);
    expect(hasMark("小林")).toBe(false);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);

    act(() => ws.push(sessionChange(13, makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle" }))));
    act(() => ws.push(messageChange(14, "message.created", makeMessage({ id: 3, text: "小林也好了", createdAt: Date.now() }))));
    wait(WAITING_SETTLE_MS);
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);

    laoMaWorks(ws, 15);
    expect(hasMark("老马")).toBe(false);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
  });
});

describe("通知和点通知", () => {
  it("停稳了弹一次“<名字> 等你”；点通知回到前台、打开那个会话，“等你”和标题里的数字随之消失", async () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const ws = await boot(twoPms(true));
    vi.useFakeTimers();
    expect(row("小林")).toHaveAttribute("aria-current", "true");

    laoMaFinishes(ws, 11);
    wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.last.title).toBe("老马: Your turn");
    expect(FakeNotification.last.options.body).toBe("老马又做完了一件");
    expect(FakeNotification.last.options.tag).toBe("pm-2");

    act(() => FakeNotification.last.onclick?.());
    act(() => setForeground(true)); // 浏览器听 window.focus() 回到前台
    expect(focus).toHaveBeenCalledOnce();
    expect(row("老马")).toHaveAttribute("aria-current", "true");
    expect(hasMark("老马")).toBe(false);
    expect(document.title).toBe(PRODUCT_NAME);
  });

  it("网页在前台、正看着这个会话：不弹，也不显示", async () => {
    setForeground(true);
    const ws = await boot(twoPms(true));
    vi.useFakeTimers();
    act(() => ws.push(sessionChange(11, makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle" }))));
    act(() => ws.push(messageChange(12, "message.created", makeMessage({ id: 3, text: "小林做完了一件", createdAt: Date.now() }))));
    wait(WAITING_SETTLE_MS * 2);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(hasMark("小林")).toBe(false);
    expect(document.title).toBe(PRODUCT_NAME);
  });

  it("两个项目经理：哪个先停下来，就先弹哪个的通知", async () => {
    const ws = await boot(twoPms(true));
    vi.useFakeTimers();
    laoMaFinishes(ws, 11);
    wait(WAITING_SETTLE_MS);
    act(() => ws.push(sessionChange(13, makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle" }))));
    act(() => ws.push(messageChange(14, "message.created", makeMessage({ id: 3, text: "小林也好了", createdAt: Date.now() }))));
    wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances.map((n) => n.title)).toEqual(["老马: Your turn", "小林: Your turn"]);
  });
});

describe("网页重开", () => {
  it("看过的不会又显示“等你”；没看过的照样显示，但不会补弹通知", async () => {
    setForeground(true);
    await boot(twoPms(false));
    // 小林是默认打开的，看过了；老马没看过，刚打开就显示，不弹
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
    fireEvent.click(row("老马"));
    expect(hasMark("老马")).toBe(false);
    expect(Object.keys(JSON.parse(localStorage.getItem(LAST_SEEN_KEY) ?? "{}")).toSorted()).toEqual(["1", "2"]);
    unmountApp();

    // 关掉再打开（这次网页在后台，什么也不会被看到）：都看过了
    setForeground(false);
    await boot(twoPms(false));
    expect(document.title).toBe(PRODUCT_NAME);
    expect(hasMark("小林")).toBe(false);
    expect(hasMark("老马")).toBe(false);

    // 清掉记录，再打开：都没看过，都显示，但不弹
    unmountApp();
    localStorage.clear();
    await boot(twoPms(false));
    expect(document.title).toBe(`(2) ${PRODUCT_NAME}`);
    expect(FakeNotification.instances).toHaveLength(0);
  });
});

/** 点齿轮，拿到设置面板里的“通知”开关。 */
async function openSettings() {
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  return screen.findByRole("dialog", { name: "Settings" });
}
const notifySwitch = () => within(screen.getByRole("dialog", { name: "Settings" })).getByRole("switch", { name: "Notify me when it’s my turn" });

describe("设置面板里的通知开关", () => {
  it("左栏底部只有齿轮，没有“开启通知”和“＋ 项目经理”；点齿轮打开设置", async () => {
    installFakeNotification("default");
    await boot(twoPms(true));
    expect(screen.queryByRole("button", { name: "开启通知" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "项目经理" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openSettings();
    expect(notifySwitch()).toBeInTheDocument();
  });

  it("权限是 default：开关是关；拨开才申请，批准以后开关是开、存下来", async () => {
    installFakeNotification("default");
    await boot(twoPms(true));
    await openSettings();
    expect(notifySwitch()).toHaveAttribute("aria-checked", "false");
    expect(notifySwitch()).toBeEnabled();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(notifySwitch());
    await waitFor(() => expect(notifySwitch()).toHaveAttribute("aria-checked", "true"));
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(localStorage.getItem(NOTIFY_ENABLED_KEY)).toBe("1");
  });

  it("申请被拒：开关回到关，不能再拨（浏览器拒绝了）", async () => {
    installFakeNotification("default");
    FakeNotification.answer = "denied";
    await boot(twoPms(true));
    await openSettings();
    fireEvent.click(notifySwitch());
    expect(await screen.findByText("Blocked by the browser")).toBeVisible();
    expect(screen.queryByRole("switch", { name: "Notify me when it’s my turn" })).toBeNull();
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    expect(localStorage.getItem(NOTIFY_ENABLED_KEY)).toBe("0");
  });

  it("权限已经是 granted 又没存过偏好（老用户）：开关默认是开，不再申请", async () => {
    await boot(twoPms(true));
    await openSettings();
    expect(notifySwitch()).toHaveAttribute("aria-checked", "true");
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });

  it("权限是 denied：开关是关，用不了", async () => {
    installFakeNotification("denied");
    await boot(twoPms(true));
    await openSettings();
    expect(screen.getByText("Blocked by the browser")).toBeVisible();
    expect(screen.queryByRole("switch", { name: "Notify me when it’s my turn" })).toBeNull();
  });

  it("浏览器没有 Notification：开关是关，用不了，不报错，左栏和标题照常", async () => {
    installFakeNotification(null);
    const ws = await boot(twoPms(true));
    await openSettings();
    expect(screen.getByText("This browser doesn't support notifications")).toBeVisible();
    expect(screen.queryByRole("switch", { name: "Notify me when it’s my turn" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    vi.useFakeTimers();
    laoMaFinishes(ws, 11);
    wait(WAITING_SETTLE_MS);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
  });

  it("关掉以后不再弹，左栏和标题照常；重开网页还是关", async () => {
    const ws = await boot(twoPms(true));
    await openSettings();
    fireEvent.click(notifySwitch());
    expect(notifySwitch()).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(NOTIFY_ENABLED_KEY)).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    vi.useFakeTimers();
    laoMaFinishes(ws, 11);
    wait(WAITING_SETTLE_MS);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);
    unmountApp();

    vi.useRealTimers();
    await boot(twoPms(true));
    await openSettings();
    expect(notifySwitch()).toHaveAttribute("aria-checked", "false");
  });

  it("localStorage 里是脏值：当作没存过，已授权就是开", async () => {
    localStorage.setItem(NOTIFY_ENABLED_KEY, "也许");
    await boot(twoPms(true));
    await openSettings();
    expect(notifySwitch()).toHaveAttribute("aria-checked", "true");
  });
});

it("opens creation for the computer in the project list", async () => {
  await boot(twoPms(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(within(nav()).getByRole("button", { name: /^New project manager on / }));
  expect(await screen.findByRole("dialog", { name: "New project manager" })).toBeVisible();
});

it("marks the project that needs an answer, including its accessible name", async () => {
  const snapshot = twoPms(false);
  const question = makeMessage({ id: 25, conversationId: 2, text: "Approve?", meta: { needsUser: true, options: ["Yes", "No"] } });
  snapshot.conversations[1]!.messages.push(question);
  const ws = await boot(makeSnapshot({ pms: snapshot.pms, conversations: snapshot.conversations, sessions: snapshot.sessions }));
  expect(row("老马")).toHaveAccessibleName(/^Needs you\s*老马$/);
  expect(hasMark("小林")).toBe(false);
  act(() => ws.push(messageChange(11, "message.updated", { ...question, meta: { ...question.meta, answered: true } })));
  await waitFor(() => expect(hasMark("老马")).toBe(false));
});
