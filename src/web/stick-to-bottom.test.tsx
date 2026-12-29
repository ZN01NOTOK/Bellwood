// 贴底：在底部时内容变高（图片加载完、展开、流式长出来）继续贴底；用户往上翻了不被拉回去。
import { userEvent } from "@testing-library/user-event";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, MessageId } from "../shared/index.ts";
import { MessageList } from "./components/MessageList.tsx";
import type { MessageActions } from "./components/Messages.tsx";
import { createLiveStreamStore } from "./stream-store.ts";
import { makeMessage, makeUserMessage } from "./test-utils.ts";

import { defaultLookOf } from "../shared/slimes.ts";
const actions: MessageActions = { retry: {}, onOpenWorker: () => {}, onRetryMessage: () => {}, onRevertPersona: () => Promise.resolve() };

/** 记下所有 ResizeObserver 的回调，测试里手动触发“尺寸变了”。 */
const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
class FakeResizeObserver {
  private entry: { callback: ResizeObserverCallback; targets: Element[] };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: [] };
    observers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.entry.targets = [];
  }
}
const resize = () =>
  act(() => {
    for (const o of observers) if (o.targets.length > 0) o.callback([], {} as ResizeObserver);
  });

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});
afterEach(() => vi.unstubAllGlobals());

/** jsdom 不排版：给滚动区一个可控的 scrollHeight / clientHeight / scrollTop。 */
function fakeLayout(el: HTMLElement, initial: { scrollHeight: number; clientHeight: number }) {
  const box = { clientWidth: 800, ...initial, scrollTop: 0 };
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => box.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => box.clientHeight });
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => box.clientWidth });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => box.scrollTop,
    set: (v: number) => {
      box.scrollTop = Math.max(0, Math.min(v, box.scrollHeight - box.clientHeight));
    },
  });
  return box;
}

const messages: Message[] = [makeUserMessage({ id: 1, text: "看图" }), makeMessage({ id: 2, text: "![图](/files/a.png)" })];

function setup(list: Message[] = messages, streaming = false) {
  const streamSource = streaming ? { id: 1, store: createLiveStreamStore() } : undefined;
  const messageList = (rows: Message[], focus?: { id: MessageId; n: number }) => (
    <MessageList focus={focus} messages={rows} status={streaming ? "Working" : undefined} streamSource={streamSource} pending={[]} agentOf={() => ({ name: "小林", look: defaultLookOf(1) })} hasMore={false} older={undefined} onLoadOlder={() => {}} onRetry={() => {}} actions={actions} />
  );
  const view = render(messageList(list));
  const log = screen.getByRole("log");
  const box = fakeLayout(log, { scrollHeight: 1000, clientHeight: 400 });
  log.scrollTop = 600;
  fireEvent.scroll(log);
  const rerender = (next: Message[], focus?: { id: MessageId; n: number }) => view.rerender(messageList(next, focus));
  return { log, box, rerender };
}

describe("贴底", () => {
  it("在底部时内容变高（比如图片加载完）：继续贴底", () => {
    const { log, box } = setup();
    expect(observers.some((o) => o.targets.length > 0)).toBe(true);
    box.scrollHeight = 1500;
    resize();
    expect(log.scrollTop).toBe(1100);
  });

  it("a scroll event that reports content grown under a pinned position (rows measured taller after mount) re-pins instead of leaving the bottom", () => {
    const { log, box } = setup();
    box.scrollHeight = 5000;
    fireEvent.scroll(log);
    expect(log.scrollTop).toBe(4600);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).not.toBeInTheDocument();
    box.scrollHeight = 5200;
    resize();
    expect(log.scrollTop).toBe(4800);
  });

  it("滚动区本身变矮（输入框长高）：也贴底", () => {
    const { log, box } = setup();
    box.clientHeight = 300;
    resize();
    expect(log.scrollTop).toBe(700);
  });

  it("贴底时没有“回到底部”，消息区只有上边渐隐（.messages-fade，内容上内边距 pt-8 一样高），内容底部留白 pb-12 补偿输入框向上叠盖的 26px", () => {
    const { log } = setup();
    expect(log).toHaveClass("messages-fade");
    expect((log.firstElementChild as HTMLElement).className).toContain("pt-8");
    expect(log).not.toHaveAttribute("data-away");
    expect((log.firstElementChild as HTMLElement).className).toContain("pb-12");
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).not.toBeInTheDocument();
  });

  it("用户往上翻了：内容变高不拉回去，“回到底部”浮在消息列水平正中（立体小图标按钮、不带字），点了回到底部", () => {
    const { log, box } = setup();
    log.scrollTop = 100;
    fireEvent.scroll(log);
    box.scrollHeight = 1500;
    resize();
    expect(log.scrollTop).toBe(100);
    const back = screen.getByRole("button", { name: "Scroll to bottom" });
    expect(back).toHaveClass("btn-raised", "size-8", "rounded-pill");
    expect(back).toHaveTextContent("");
    // 浮在输入框上方一点、消息列正中；外层不挡鼠标，只有按钮自己能点；消息区的高度不跟着变（不让出一条、不加蒙版）
    expect(log).not.toContainElement(back);
    expect(log.className).not.toMatch(/mask|shadow/);
    const holder = back.closest("[data-back-to-bottom]") as HTMLElement;
    expect(holder.className).toContain("messages");
    expect(holder.className).toContain("justify-center");
    expect(holder.className).toContain("absolute");
    expect(holder.className).toContain("bottom-9");
    expect(holder.className).toContain("pointer-events-none");
    expect(back.className).toContain("pointer-events-auto");
    fireEvent.click(back);
    expect(log.scrollTop).toBe(1100);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).not.toBeInTheDocument();
    // 回到底部后又贴底
    box.scrollHeight = 1800;
    resize();
    expect(log.scrollTop).toBe(1400);
  });

  it("写交接的来往（不显示）进来不算新消息：不跟着滚；显示出来的消息照常算（审查 #113 第 6 条）", () => {
    const { log, box, rerender } = setup();
    box.scrollHeight += 100;
    const hidden = [
      ...messages,
      makeMessage({ id: 3, sender: "system", status: "processing", text: "【系统】请写交接", meta: { event: "handover.requested", sessionId: 1 } }),
      makeMessage({ id: 4, text: "交接全文", meta: { handover: true } }),
    ];
    rerender(hidden);
    expect(log.scrollTop).toBe(600);
    rerender([...hidden, makeMessage({ id: 5, text: "新的回复" })]);
    expect(log.scrollTop).toBe(700);
  });
});

it("receives ArrowUp after the reader clicks message text while the reply grows", async () => {
  const { log, box } = setup(messages, true);
  const user = userEvent.setup();
  await user.click(screen.getByText("看图"));
  await user.keyboard("{ArrowUp}");
  box.scrollHeight += 24;
  resize();
  expect(log.querySelector("[data-stream-follow]")).toBeNull();
});

it.each(["scrollbar", "keyboard"])("preserves an upward %s move while the reply grows", (input) => {
  const { log, box } = setup();
  if (input === "scrollbar") fireEvent.pointerDown(log);
  else fireEvent.keyDown(log, { key: "ArrowUp" });
  box.scrollHeight += 200;
  log.scrollTop -= 120;
  fireEvent.scroll(log);
  resize();
  expect(log.scrollTop).toBe(480);
  expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeVisible();
});

it("keeps auto-follow after gestures in a conversation without overflow", () => {
  const { log, box } = setup();
  box.scrollHeight = box.clientHeight;
  log.scrollTop = 0;
  fireEvent.scroll(log);
  fireEvent.wheel(log, { deltaY: -1 });
  fireEvent.touchStart(log, { touches: [{ clientY: 100 }] });
  fireEvent.touchMove(log, { touches: [{ clientY: 101 }] });
  log.scrollTop -= 1;
  fireEvent.scroll(log);
  expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  box.scrollHeight += 100;
  resize();
  expect(log.scrollTop).toBe(100);
});

describe("scrolling through a growing reply", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const frame = () => act(() => { vi.advanceTimersToNextFrame(); });
  const button = () => screen.queryByRole("button", { name: "Scroll to bottom" });

  it("preserves a near-bottom reading position when a row above the viewport grows", () => {
    const { log, box } = setup(messages, true);
    log.scrollTop -= 35;
    fireEvent.scroll(log);
    box.scrollHeight += 20;
    log.scrollTop += 20;
    fireEvent.scroll(log);
    resize();
    frame();
    expect(log.scrollTop).toBe(585);
    expect(log.querySelector("[data-stream-follow]")).toBeNull();
  });

  it.each([1, 20, 80])("resumes on a downward scroll to a %ipx gap and follows subsequent growth", (gap) => {
    const { log, box } = setup(messages, true);
    log.scrollTop -= 150;
    fireEvent.scroll(log);
    expect(button()).toBeVisible();
    log.scrollTop = 600 - gap;
    fireEvent.scroll(log);
    box.scrollHeight += 150;
    resize();
    frame();
    expect(log.scrollTop).toBe(750);
    expect(button()).toBeNull();
  });

  it("keeps a queued resize from interrupting a smooth message jump before its first scroll event", () => {
    const { log, box, rerender } = setup(messages, true);
    const target = log.querySelector('[data-message-id="2"]')!;
    const scroll = vi.spyOn(target, "scrollIntoView");
    resize();
    rerender(messages, { id: 2, n: 1 });
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
    fireEvent.scroll(log);
    box.scrollHeight += 35;
    frame();
    expect(log.scrollTop).toBe(600);
    log.scrollTop = 200;
    fireEvent.scroll(log);
    box.scrollHeight += 150;
    resize();
    frame();
    expect(log.scrollTop).toBe(200);
    expect(button()).toBeVisible();
  });

  it("ignores activity scrolling even at its top edge", () => {
    const { log, box } = setup(messages, true);
    log.dataset.scrolls = "";
    const area = document.createElement("div");
    area.dataset.scrolls = "";
    area.setAttribute("role", "region");
    log.append(area);
    fireEvent.wheel(area, { deltaY: -35 });
    fireEvent.keyDown(area, { key: "Home" });
    box.scrollHeight += 35;
    resize();
    frame();
    expect(log.scrollTop).toBe(635);
  });

  it("releases a pinned viewport before the browser applies an upward wheel step", () => {
    const { log, box } = setup(messages, true);
    fireEvent.wheel(log, { deltaY: -35 });
    box.scrollHeight += 35;
    resize();
    frame();
    expect(log.scrollTop).toBe(600);
    expect(log.querySelector("[data-stream-follow]")).toBeNull();
  });

  it.each(["wheel", "touch", "keyboard", "scrollbar"])("honors a single upward %s step while a row shrinks", (input) => {
    const { log, box } = setup(messages, true);
    if (input === "wheel") fireEvent.wheel(log, { deltaY: -1 });
    if (input === "touch") {
      fireEvent.touchStart(log, { touches: [{ clientY: 100 }] });
      fireEvent.touchMove(log, { touches: [{ clientY: 101 }] });
    }
    if (input === "keyboard") fireEvent.keyDown(log, { key: "ArrowUp" });
    if (input === "scrollbar") fireEvent.pointerDown(log, { clientX: log.clientWidth });
    box.scrollHeight -= 10;
    log.scrollTop = 589;
    resize();
    frame();
    expect(log.scrollTop).toBe(589);
    expect(log.querySelector("[data-stream-follow]")).toBeNull();
  });

  it.each(["ArrowUp", "wheel"])("keeps reading after a single %s ends and a measured row shifts the near-bottom offset", (input) => {
    const { log, box } = setup(messages, true);
    if (input === "wheel") fireEvent.wheel(log, { deltaY: -4 });
    else fireEvent.keyDown(log, { key: "ArrowUp" });
    log.scrollTop -= 4;
    fireEvent.scroll(log);
    fireEvent(log, new Event("scrollend"));
    box.scrollHeight += 24;
    log.scrollTop += 28;
    fireEvent.scroll(log);
    box.scrollHeight += 24;
    resize();
    frame();
    expect(log.scrollTop).toBe(624);
    expect(log.querySelector("[data-stream-follow]")).toBeNull();
    fireEvent.wheel(log, { deltaY: 4 });
    log.scrollTop += 4;
    fireEvent.scroll(log);
    expect(log.querySelector("[data-stream-follow]")).toBeInTheDocument();
  });

  it("ignores a downward wheel at the bottom when the browser subsequently clamps the offset", () => {
    const { log, box } = setup(messages, true);
    fireEvent.wheel(log, { deltaY: 20 });
    box.scrollHeight -= 10;
    log.scrollTop = 590;
    box.scrollHeight += 5;
    resize();
    frame();
    expect(log.scrollTop).toBe(595);
    expect(log.querySelector("[data-stream-follow]")).toBeInTheDocument();
  });

  it.each(["resize", "scroll"])("follows a measured row that shrinks before the first stream block (%s first)", (first) => {
    const { log, box } = setup(messages, true);
    box.clientHeight = 615;
    box.scrollHeight = 2465;
    resize();
    frame();
    expect(log.scrollTop).toBe(1850);
    box.scrollHeight -= 88;
    log.scrollTop = 1850;
    expect(log.scrollTop).toBe(1762);
    box.scrollHeight += 34;
    if (first === "scroll") fireEvent.scroll(log);
    resize();
    frame();
    fireEvent.scroll(log);
    expect(log.scrollTop).toBe(1796);
    box.scrollHeight += 120;
    resize();
    frame();
    expect(log.scrollTop).toBe(1916);
    expect(button()).toBeNull();
  });

  it("preserves a message jump when a new message commits before the scroll event", () => {
    const { log, rerender } = setup(messages, true);
    const anchor = log.querySelector("[data-stream-anchor]");
    expect(anchor).toBeInTheDocument();
    log.scrollTop -= 2;
    rerender([...messages, makeMessage({ id: 3 })]);
    expect(log.scrollTop).toBe(598);
    expect(button()).toBeNull();
    expect(log.querySelector("[data-stream-anchor]")).toBe(anchor);
  });

  it.each(["before", "after"] as const)("preserves small upward scrollbar steps when the scroll event arrives %s the resize frame", (order) => {
    const { log, box } = setup(messages, true);
    fireEvent.pointerDown(log);
    for (const top of [584, 568, 552, 536]) {
      log.scrollTop = top;
      box.scrollHeight += 4;
      resize();
      if (order === "before") fireEvent.scroll(log);
      frame();
      expect(log.scrollTop).toBe(top);
      if (order === "after") fireEvent.scroll(log);
      expect(log.querySelector("[data-stream-follow]")).toBeNull();
      expect(button()).toBeNull();
    }
    box.scrollHeight++;
    resize();
    frame();
    expect(log.scrollTop).toBe(536);
    expect(button()).toBeVisible();

    log.scrollTop++;
    fireEvent.scroll(log);
    expect(log.querySelector("[data-stream-follow]")).toBeInTheDocument();
    box.scrollHeight += 20;
    resize();
    frame();
    expect(log.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  });
});

describe("layout changes under a pinned list", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] }); });
  afterEach(() => { vi.useRealTimers(); });

  type Box = ReturnType<typeof fakeLayout>;
  // Each change lowers the offset the way the browser does on its own: clamping to a shorter range or scroll anchoring after text re-wraps.
  const changes: Record<string, (box: Box) => number> = {
    "window gets shorter": (box) => { box.clientHeight = 240; box.clientWidth = 560; box.scrollHeight = 1400; return 541; },
    "window gets taller": (box) => { box.clientHeight = 560; box.clientWidth = 1040; box.scrollHeight = 900; return 200; },
    "side panel toggles": (box) => { box.clientWidth = 1040; box.scrollHeight = 860; return 330; },
    "font size changes": (box) => { box.scrollHeight = 1300; return 541; },
  };

  it.each(Object.keys(changes).flatMap((change) => [false, true].flatMap((streaming) => ["scroll", "resize"].map((first) => [change, streaming, first] as const))))(
    "stays pinned when the %s (streaming %s, %s observed first)",
    (change, streaming, first) => {
      const { log, box } = setup(messages, streaming);
      const top = changes[change]!(box);
      log.scrollTop = top;
      expect(log.scrollTop).toBe(top);
      if (first === "scroll") fireEvent.scroll(log);
      resize();
      act(() => { vi.advanceTimersToNextFrame(); });
      fireEvent.scroll(log);
      expect(log.scrollTop).toBe(box.scrollHeight - box.clientHeight);
      expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
      if (streaming) expect(log.querySelector("[data-stream-follow]")).toBeInTheDocument();
      box.scrollHeight += 120;
      resize();
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(log.scrollTop).toBe(box.scrollHeight - box.clientHeight);
    },
  );

  it.each([false, true])("ignores a 1px offset rounding under an unchanged layout (streaming %s)", (streaming) => {
    const { log, box } = setup(messages, streaming);
    log.scrollTop = 599;
    fireEvent.scroll(log);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(log.scrollTop).toBe(600);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
    if (streaming) expect(log.querySelector("[data-stream-follow]")).toBeInTheDocument();
    box.scrollHeight += 120;
    resize();
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(log.scrollTop).toBe(720);
  });

  it("keeps following an idle conversation that drifts up inside the stick distance without input", () => {
    const { log, box } = setup(messages, false);
    log.scrollTop = 580;
    fireEvent.scroll(log);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(log.scrollTop).toBe(600);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
    box.scrollHeight += 120;
    resize();
    expect(log.scrollTop).toBe(720);
  });

  it("releases an idle conversation that jumps beyond the stick distance without input", () => {
    const { log } = setup(messages, false);
    log.scrollTop = 400;
    fireEvent.scroll(log);
    expect(log.scrollTop).toBe(400);
    expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeVisible();
  });

  it("still releases the bottom when the reader scrolls up while the window resizes", () => {
    const { log, box } = setup(messages, true);
    fireEvent.wheel(log, { deltaY: -40 });
    box.clientHeight = 240;
    box.scrollHeight = 1400;
    log.scrollTop = 500;
    fireEvent.scroll(log);
    resize();
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(log.scrollTop).toBe(500);
    expect(log.querySelector("[data-stream-follow]")).toBeNull();
    expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeVisible();
  });
});
