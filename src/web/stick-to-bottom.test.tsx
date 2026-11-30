// 贴底：在底部时内容变高（图片加载完、展开、流式长出来）继续贴底；用户往上翻了不被拉回去。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../shared/index.ts";
import { MessageList } from "./components/MessageList.tsx";
import type { MessageActions } from "./components/Messages.tsx";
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

const messages: Message[] = [makeUserMessage({ id: 1, text: "看图" }), makeMessage({ id: 2, text: "![图](/files/a.png)" })];

function setup(list: Message[] = messages) {
  const view = render(<MessageList messages={list} pending={[]} agentOf={() => ({ name: "小林", look: defaultLookOf(1) })} hasMore={false} older={undefined} onLoadOlder={() => {}} onRetry={() => {}} actions={actions} />);
  const log = screen.getByRole("log");
  const box = fakeLayout(log, { scrollHeight: 1000, clientHeight: 400 });
  log.scrollTop = 600;
  fireEvent.scroll(log);
  const rerender = (next: Message[]) =>
    view.rerender(
      <MessageList messages={next} pending={[]} agentOf={() => ({ name: "小林", look: defaultLookOf(1) })} hasMore={false} older={undefined} onLoadOlder={() => {}} onRetry={() => {}} actions={actions} />,
    );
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
    expect(back).toHaveClass("btn-raised", "size-8", "rounded-sm");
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
    const { log, rerender } = setup();
    // 跳到某条消息这类不经过滚动事件的位置变化：还贴着底，但人在看上面
    log.scrollTop = 100;
    const hidden = [
      ...messages,
      makeMessage({ id: 3, sender: "system", status: "processing", text: "【系统】请写交接", meta: { event: "handover.requested", sessionId: 1 } }),
      makeMessage({ id: 4, text: "交接全文", meta: { handover: true } }),
    ];
    rerender(hidden);
    expect(log.scrollTop).toBe(100);
    rerender([...hidden, makeMessage({ id: 5, text: "新的回复" })]);
    expect(log.scrollTop).toBe(600);
  });
});

it("preserves an upward scrollbar or keyboard move while the reply grows", () => {
  const { log, box } = setup();
  box.scrollHeight += 200;
  log.scrollTop -= 120;
  fireEvent.scroll(log);
  resize();
  expect(log.scrollTop).toBe(480);
  expect(screen.getByRole("button", { name: "Scroll to bottom" })).toBeVisible();
});

it.each([400, 1000])("keeps auto-follow after tiny upward gestures at content height %i", (height) => {
  const { log, box } = setup();
  box.scrollHeight = height;
  log.scrollTop = height;
  fireEvent.scroll(log);
  fireEvent.wheel(log, { deltaY: -1 });
  fireEvent.touchStart(log, { touches: [{ clientY: 100 }] });
  fireEvent.touchMove(log, { touches: [{ clientY: 101 }] });
  log.scrollTop -= 1;
  fireEvent.scroll(log);
  expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  box.scrollHeight += 100;
  resize();
  expect(log.scrollTop).toBe(height + 100 - box.clientHeight);
});
