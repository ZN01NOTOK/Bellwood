import { useState, type ComponentProps } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, MessageId } from "../shared/index.ts";
import { defaultLookOf } from "../shared/slimes.ts";
import { MessageList } from "./components/MessageList.tsx";
import type { MessageActions } from "./components/Messages.tsx";
import { makeMessage, makeUserMessage } from "./test-utils.ts";

const actions: MessageActions = { retry: {}, onOpenWorker: () => {}, onRetryMessage: () => {}, onRevertPersona: () => Promise.resolve() };
const ROW_PX = 100;

let viewportPx = 400;
const scrollTops = new WeakMap<Element, number>();
const isLog = (el: Element) => el.getAttribute("role") === "log";
const listHeight = (el: Element) => Number.parseFloat((el.querySelector("[data-index]")?.parentElement as HTMLElement | null)?.style.height ?? "0");

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return isLog(this) ? viewportPx : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-index") ? ROW_PX : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return isLog(this) ? listHeight(this) : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return scrollTops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    scrollTops.set(this, Math.max(0, Math.min(value, max)));
  });
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
    this.dispatchEvent(new Event("scroll"));
  } as Element["scrollTo"];
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  viewportPx = 400;
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).scrollTo;
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

/** Alternating user and agent messages, so every message is its own row (a user bubble or a one-reply turn). */
const conversation = (rows: number): Message[] =>
  Array.from({ length: rows }, (_, i) => (i % 2 === 0 ? makeUserMessage({ id: i + 1, text: `question ${i + 1}` }) : makeMessage({ id: i + 1, text: `answer ${i + 1}` })));

function list(messages: Message[], focus: { id: MessageId; n: number } | null = null, options: Partial<ComponentProps<typeof MessageList>> = {}) {
  return (
    <MessageList
      messages={messages}
      pending={[]}
      agentOf={() => ({ name: "Lin", look: defaultLookOf(1) })}
      hasMore={false}
      older={undefined}
      onLoadOlder={() => {}}
      onRetry={() => {}}
      actions={actions}
      focus={focus}
      onFocusDone={() => {}}
      {...options}
    />
  );
}

const mountedRows = () => document.querySelectorAll("[data-index]").length;

describe("MessageList virtual rows", () => {
  it("defers chart row growth until after resize delivery", async () => {
    const callbacks = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal("ResizeObserver", class {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element) { callbacks.set(target, this.callback); }
      unobserve(target: Element) { callbacks.delete(target); }
      disconnect() {}
    });
    try {
      render(list(conversation(4)));
      const log = screen.getByRole("log");
      const row = log.querySelector("[data-index]")!;
      const height = listHeight(log);
      const entry = { target: row, borderBoxSize: [{ blockSize: ROW_PX + 150 }] } as unknown as ResizeObserverEntry;
      act(() => callbacks.get(row)!([entry], {} as ResizeObserver));
      expect(listHeight(log)).toBe(height);
      await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      expect(listHeight(log)).toBeGreaterThan(height);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mounts only the rows around the bottom of a long conversation", () => {
    render(list(conversation(300)));
    expect(mountedRows()).toBeGreaterThan(0);
    expect(mountedRows()).toBeLessThan(30);
    expect(screen.getByText("answer 300")).toBeInTheDocument();
    expect(screen.queryByText("question 1")).not.toBeInTheDocument();
  });

  it("keeps the measured outgoing row when its server confirmation arrives", () => {
    const history = conversation(50);
    const sent = makeUserMessage({ id: 51, text: "Stream the code" });
    const view = render(list(history, null, {
      pending: [{ conversationId: sent.conversationId, pmId: 1, clientId: "c51", text: sent.text, attachments: [], createdAt: sent.createdAt, phase: "sending" }],
    }));
    const measured = screen.getByText(sent.text).closest("[data-index]");
    expect(measured).toBeInTheDocument();
    view.rerender(list([...history, sent]));
    expect(screen.getByText(sent.text).closest("[data-index]")).toBe(measured);
  });

  it.each([0, 20])("centers and highlights an unmounted message with %ipx of the log behind the composer", (overlap) => {
    const messages = conversation(300);
    const view = render(list(messages));
    const log = screen.getByRole("log");
    log.style.paddingBottom = `${overlap}px`;
    expect(document.querySelector('[data-message-id="150"]')).toBeNull();
    view.rerender(list(messages, { id: 150, n: 1 }));
    const target = document.querySelector('[data-message-id="150"]');
    expect(target).not.toBeNull();
    expect(target).toHaveAttribute("data-highlighted", "true");
    const rowTop = Number.parseFloat(/translateY\((.+)px\)/.exec(target!.closest<HTMLElement>("[data-index]")!.style.transform)![1]!);
    expect(rowTop - log.scrollTop).toBe((viewportPx - overlap) / 2);
  });

  it("centers the first unmounted ask after the earlier page shifts its row index", () => {
    const history = conversation(75);
    const ask = makeMessage({ id: 35, text: "Review checkpoint?", meta: { needsUser: true } });
    history[34] = ask;
    const newest = history.slice(34);
    const load = vi.fn();
    const focus = { id: ask.id, n: 1 };
    function PagedConversation({ loaded }: { loaded: boolean }) {
      const [request, setRequest] = useState<typeof focus | null>(null);
      return <>
        <button onClick={() => setRequest(focus)}>Review checkpoint</button>
        {list(loaded ? history : newest, request, { hasMore: !loaded, onLoadOlder: load, onFocusDone: () => setRequest(null) })}
      </>;
    }
    const view = render(<PagedConversation loaded={false} />);
    expect(document.querySelector('[data-message-id="35"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review checkpoint" }));
    expect(load).toHaveBeenCalled();
    view.rerender(<PagedConversation loaded />);
    const row = document.querySelector('[data-message-id="35"]')?.closest<HTMLElement>("[data-index]");
    expect(row).toBeInTheDocument();
    const start = Number.parseFloat(/translateY\((.+)px\)/.exec(row!.style.transform)![1]!);
    expect(start - screen.getByRole("log").scrollTop).toBe(viewportPx / 2);
  });

  it("keeps the bottom button's destination when a page requested by a card jump arrives", () => {
    const history = conversation(75);
    history[34] = makeMessage({ id: 35, text: "Review?", meta: { needsUser: true } });
    const newest = history.slice(34);
    const load = vi.fn();
    const view = render(list(newest, null, { hasMore: true, onLoadOlder: load }));
    view.rerender(list(newest, { id: 35, n: 1 }, { hasMore: true, onLoadOlder: load }));
    expect(load).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
    const log = screen.getByRole("log");
    fireEvent.scroll(log);
    view.rerender(list(history));
    fireEvent.scroll(log);
    expect(log.scrollTop + log.clientHeight).toBe(log.scrollHeight);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  });

  it("a viewport without layout renders a bounded tail instead of a single row", () => {
    viewportPx = 0;
    render(list(conversation(250)));
    expect(mountedRows()).toBe(200);
    expect(screen.getByText("answer 250")).toBeInTheDocument();
    expect(screen.queryByText("question 1")).not.toBeInTheDocument();
  });

  it("keeps the row holding keyboard focus mounted after scrolling away", () => {
    render(list(conversation(300)));
    const lastRow = document.querySelector('[data-index="299"]')!;
    const focusable = lastRow.querySelector("button")!;
    act(() => focusable.focus());
    const log = screen.getByRole("log");
    act(() => {
      fireEvent.wheel(log, { deltaY: -48_000 });
      log.scrollTop = 0;
      fireEvent.scroll(log);
    });
    expect(screen.getByText("question 1")).toBeInTheDocument();
    expect(lastRow.isConnected).toBe(true);
    expect(document.activeElement).toBe(focusable);
  });
});

it("resumes following when row measurements clamp a downward scroll to the end of joined history", () => {
  const options = { onReturnToLive: vi.fn() };
  const view = render(list(conversation(40), null, options));
  const log = screen.getByRole("log");
  let height = 65674;
  Object.defineProperty(log, "scrollHeight", { get: () => height });
  fireEvent.wheel(log, { deltaY: -1200 });
  log.scrollTop = 59012;
  fireEvent.scroll(log);
  fireEvent.wheel(log, { deltaY: 50000 });
  log.scrollTop = height - viewportPx - 86;
  fireEvent.scroll(log);
  fireEvent(log, new Event("scrollend"));
  height -= 282;
  log.scrollTop = height - viewportPx;
  fireEvent.scroll(log);
  height += 330;
  view.rerender(list(conversation(45), null, options));
  expect(log.scrollTop).toBe(height - viewportPx);
});

it("holds the first visible history row while equally many rows leave the far end", () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(70);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(66);
  const messages = conversation(400);
  const options = { hasMore: true, onReturnToLive: vi.fn() };
  const view = render(list(messages.slice(100), null, options));
  const log = screen.getByRole("log");
  fireEvent.wheel(log, { deltaY: -50000 });
  log.scrollTop = 0;
  fireEvent.scroll(log);
  const offset = () => {
    const row = screen.getByText("question 101").closest<HTMLElement>("[data-index]")!;
    return Number.parseFloat(/translateY\((.+)px\)/.exec(row.style.transform)![1]!) - log.scrollTop;
  };
  view.rerender(list(messages.slice(100), null, { ...options, older: "loading" }));
  act(() => { vi.advanceTimersByTime(200); });
  vi.useRealTimers();
  const top = offset();
  log.scrollTo = ((options: ScrollToOptions) => { log.scrollTop = options.top!; }) as typeof log.scrollTo;
  view.rerender(list(messages.slice(0, 300), null, { ...options, older: "loading" }));
  view.rerender(list(messages.slice(0, 300), null, options));
  expect(offset()).toBe(top);
});
