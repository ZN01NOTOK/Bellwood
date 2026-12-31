import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultLookOf } from "../shared/slimes.ts";
import { UI_TARGET } from "../shared/ui-target.ts";
import { MessageList } from "./components/MessageList.tsx";
import type { MessageActions } from "./components/Messages.tsx";
import type { RouterStreamEntry } from "./router-stream.ts";
import { createLiveStreamStore } from "./stream-store.ts";
import { makeMessage, makeUserMessage } from "./test-utils.ts";
import { useScrollArea } from "./ui/scroll-area.ts";
import { useKeptScroll, type ScrollPosition } from "./use-kept-scroll.ts";
import { useRouterLog } from "./use-router-log.ts";
import { useVirtualRows } from "./useVirtualRows.ts";
import { useWorkPlace } from "./useWorkAnchor.ts";
import { WorkVisit, type WorkAccess } from "./work-visit.ts";

const VIEW_PX = 400;
let measure: (() => void)[] = [];
beforeEach(() => {
  measure = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: (entries: []) => void) { measure.push(() => run([])); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const resize = () => act(() => measure.forEach((run) => run()));

/** A view as WebKit moves it: past both ends while it bounces, and back in range at once when a script writes. */
function bouncing(el: HTMLElement, scrollHeight: number, top = Math.max(0, scrollHeight - VIEW_PX)) {
  const box = { scrollHeight, top, writes: 0 };
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => box.scrollHeight },
    clientHeight: { configurable: true, get: () => VIEW_PX },
    clientWidth: { configurable: true, get: () => 800 },
    scrollTop: {
      configurable: true,
      get: () => box.top,
      set: (value: number) => {
        box.writes++;
        box.top = Math.max(0, Math.min(value, box.scrollHeight - VIEW_PX));
      },
    },
  });
  const move = (...tops: number[]) => tops.forEach((next) => {
    box.top = next;
    fireEvent.scroll(el);
  });
  return { box, move };
}

const actions: MessageActions = { retry: {}, onOpenWorker: () => {}, onRetryMessage: () => {}, onRevertPersona: () => Promise.resolve() };
const said = [makeUserMessage({ id: 1, text: "one" }), makeMessage({ id: 2, text: "two" })];

function openChat({ scrollHeight, streaming = false, onLoadOlder }: { scrollHeight: number; streaming?: boolean; onLoadOlder?: () => void }) {
  const following: boolean[] = [];
  const streamSource = streaming ? { id: 1, store: createLiveStreamStore() } : undefined;
  render(<MessageList messages={said} status={streaming ? "Working" : undefined} streamSource={streamSource} pending={[]} agentOf={() => ({ name: "PM", look: defaultLookOf(1) })} hasMore={onLoadOlder !== undefined} older={undefined} onLoadOlder={onLoadOlder ?? (() => {})} onRetry={() => {}} actions={actions} onFollowingChange={(now) => following.push(now)} />);
  const log = screen.getByRole("log");
  const { box, move } = bouncing(log, scrollHeight);
  move(box.top);
  box.writes = 0;
  return { log, box, move, following, away: () => screen.queryByRole("button", { name: "Scroll to bottom" }) !== null };
}

it.each([false, true])("leaves a bounce at the end to the system and goes on following (streaming: %s)", (streaming) => {
  const { log, box, move, following, away } = openChat({ scrollHeight: 1000, streaming });
  fireEvent.wheel(log, { deltaY: 40 });
  for (const top of [612, 640, 655, 640, 620, 604, 600.4, 600]) {
    move(top);
    resize();
    expect(away()).toBe(false);
  }
  expect(box).toMatchObject({ top: 600, writes: 0 });
  expect(following).toEqual([true]);
  box.scrollHeight += 100;
  resize();
  move(box.top);
  expect(box.top).toBe(700);
});

it("stays at the end when a reply grows during the bounce", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const { log, box, move, following } = openChat({ scrollHeight: 1000, streaming: true });
  const grow = (px: number) => {
    box.scrollHeight += px;
    resize();
    act(() => { vi.advanceTimersToNextFrame(); });
  };
  fireEvent.wheel(log, { deltaY: 40 });
  move(650);
  grow(20);
  move(640);
  fireEvent.wheel(log, { deltaY: -1 });
  grow(10);
  move(632);
  expect(box.writes).toBe(0);
  move(630);
  grow(24);
  expect(box.top).toBe(654);
  expect(following).toEqual([true]);
});

it("stays at the end when the bounce comes back past an end that has moved on", () => {
  const { log, box, move, following } = openChat({ scrollHeight: 1000, streaming: true });
  fireEvent.wheel(log, { deltaY: 40 });
  move(655);
  box.scrollHeight += 27;
  move(640, 630);
  expect(box.writes).toBe(0);
  move(621);
  expect(box).toMatchObject({ top: 627, writes: 1 });
  fireEvent(log, new Event("scrollend"));
  move(627, 620);
  expect(box).toMatchObject({ top: 627, writes: 2 });
  expect(following).toEqual([true]);
});

it("still lets the reader leave the end from a bounce", () => {
  const { log, box, move, away } = openChat({ scrollHeight: 1000 });
  move(640);
  fireEvent.wheel(log, { deltaY: -200 });
  move(450);
  expect(away()).toBe(true);
  box.scrollHeight += 50;
  resize();
  expect(box).toMatchObject({ top: 450, writes: 0 });
});

it("follows again when the reader who stands at the end pulls past it", () => {
  const { log, box, move } = openChat({ scrollHeight: 1000 });
  fireEvent.wheel(log, { deltaY: -4 });
  move(596);
  fireEvent.wheel(log, { deltaY: -1 });
  box.scrollHeight -= 4;
  move(596);
  fireEvent.wheel(log, { deltaY: 40 });
  move(630, 596);
  box.scrollHeight += 100;
  resize();
  expect(box.top).toBe(696);
});

it.each([
  ["that does not scroll", 400, [-20, -45, -10, 0, 15, 40, 8, 0], true],
  ["that scrolls a little", 470, [-20, -45, -10, 0], false],
] as const)("keeps its state while a conversation %s bounces", (_, scrollHeight, tops, isFollowing) => {
  const { log, box, move, following, away } = openChat({ scrollHeight });
  if (!isFollowing) {
    fireEvent.wheel(log, { deltaY: -90 });
    move(0);
  }
  const before = following.length;
  for (const top of tops) {
    move(top);
    expect(away()).toBe(false);
  }
  expect(box).toMatchObject({ top: 0, writes: 0 });
  expect(following.slice(before)).toEqual([]);
  expect(following.at(-1)).toBe(isFollowing);
});

it("asks for earlier messages before or after a bounce at the top, not for more with each step of it", () => {
  const load = vi.fn();
  const { move } = openChat({ scrollHeight: 2000, onLoadOlder: load });
  move(900, 300);
  move(-10, -30, -50, -20, -4);
  expect(load).not.toHaveBeenCalled();
  move(0);
  expect(load).toHaveBeenCalledOnce();
});

let showPart: (part: Element) => void;
function RouterLog({ first, load }: { first: string; load: () => void }) {
  const entries = [{ key: first, kind: "briefing", report: { updatedAt: 1 } } as RouterStreamEntry];
  const { logRef, contentRef, show } = useRouterLog({ entries, ownCount: 0, hasMore: true, isLoading: false, hasFailed: false, onLoadEarlier: load });
  showPart = show;
  return <div ref={logRef} data-testid="view"><div ref={contentRef} data-testid="content" /></div>;
}

it.each([["goes to a card after the bounce", false, 176], ["stays when that card is gone by then", true, 600]])("%s", (_, isGone, top) => {
  render(<RouterLog first="a" load={() => {}} />);
  const log = screen.getByTestId("view");
  const { box, move } = bouncing(log, 1000, 640);
  const card = log.appendChild(document.createElement("div"));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return DOMRect.fromRect(this === log ? { y: 50, height: VIEW_PX } : this.isConnected ? { y: 250 - box.top, height: 20 } : {});
  });
  showPart(card);
  if (isGone) card.remove();
  move(620);
  expect(box.top).toBe(620);
  move(600);
  expect(box.top).toBe(top);
});

it("keeps the line being read when an earlier page arrives during a bounce at the top", () => {
  const load = vi.fn();
  const view = render(<RouterLog first="b" load={load} />);
  const { box, move } = bouncing(screen.getByTestId("view"), 1000, 300);
  fireEvent.wheel(screen.getByTestId("view"), { deltaY: -300 });
  load.mockClear();
  move(300, 20, -30);
  expect(load).toHaveBeenCalledOnce();
  box.writes = 0;
  box.scrollHeight += 500;
  view.rerender(<RouterLog first="a" load={load} />);
  const content = screen.getByTestId("content");
  expect(content.style.translate).toBe("0 -500px");
  move(-20, -5);
  expect(box.writes).toBe(0);
  move(0);
  expect(box).toMatchObject({ top: 500, writes: 1 });
  expect(content.style.translate).toBe("");
  expect(load).toHaveBeenCalledOnce();
});

function Rows({ head }: { head: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useVirtualRows({ scrollRef, listRef, count: 0, getItemKey: String, following: false, prepending: false, seekIndex: -1, headLayoutKey: String(head) });
  return <div ref={scrollRef} data-testid="view"><div ref={(node) => { listRef.current = node; if (node) Object.defineProperty(node, "offsetTop", { configurable: true, value: head }); }} /></div>;
}

it("moves with a head that changes height during a bounce at the top only after it", () => {
  const view = render(<Rows head={40} />);
  const { box, move } = bouncing(screen.getByTestId("view"), 1000, -30);
  view.rerender(<Rows head={100} />);
  move(-10);
  expect(box.writes).toBe(0);
  move(0);
  expect(box).toMatchObject({ top: 60, writes: 1 });
  move(80);
  expect(box.writes).toBe(1);
});

function Work({ access, rows }: { access: WorkAccess; rows: readonly string[] }) {
  const { bodyRef, rowRef } = useWorkPlace(access, true);
  return <div ref={bodyRef} data-testid="view">{rows.map((key, i) => <div key={key} ref={rowRef(key)} data-row={i} />)}</div>;
}

it("leaves a bounce alone when the Work rows are read again", () => {
  const visit = new WorkVisit({ view: "overview" });
  const access = (revision: string) => ({ visit, revision, visible: true, online: true }) as WorkAccess;
  const rows = Array.from({ length: 50 }, (_, i) => `row ${i}`);
  const view = render(<Work access={access("1")} rows={rows} />);
  const { box, move } = bouncing(screen.getByTestId("view"), 1000);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return DOMRect.fromRect(this.dataset.row === undefined ? { height: VIEW_PX } : { y: Number(this.dataset.row) * 20 - box.top, height: 20 });
  });
  move(600, 640);
  box.writes = 0;
  view.rerender(<Work access={access("2")} rows={rows} />);
  expect(box).toMatchObject({ top: 640, writes: 0 });
  box.scrollHeight += 20;
  view.rerender(<Work access={access("3")} rows={["new", ...rows]} />);
  expect(box.writes).toBe(0);
  move(620);
  expect(box.top).toBe(620);
});

function Kept({ position, content }: { position: ScrollPosition; content: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useKeptScroll(ref, position, content);
  return <div ref={ref} data-testid="view" />;
}

it("keeps the place where a bounce ends, not how far it went", () => {
  const position = { top: 0, left: 0 };
  render(<Kept position={position} content={1} />);
  const { move } = bouncing(screen.getByTestId("view"), 1000);
  move(650);
  expect(position.top).toBe(600);
  move(-30);
  expect(position.top).toBe(0);
});

function Area() {
  return <div ref={useScrollArea<HTMLDivElement>(undefined, "projects")} data-testid="view" />;
}

it("keeps the fade at both edges while content that scrolls a little bounces", () => {
  render(<Area />);
  const area = screen.getByTestId("view");
  const fade = UI_TARGET.rhythmRem.scroll.fade * 16;
  const { move } = bouncing(area, VIEW_PX + fade / 2);
  const edges = () => [area.style.getPropertyValue("--more-top"), area.style.getPropertyValue("--more-bottom")];
  for (const top of [fade / 2, fade, fade * 2]) {
    move(top);
    expect(edges()).toEqual(["0.5", "0"]);
  }
  for (const top of [0, -fade]) {
    move(top);
    expect(edges()).toEqual(["0", "0.5"]);
  }
});
