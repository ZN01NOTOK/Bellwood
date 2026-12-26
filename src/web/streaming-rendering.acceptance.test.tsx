import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStreamDeltaMessage, StateSnapshot, WsServerMessage } from "../shared/index.ts";
import * as Input from "./next/chat/box/InputEditor.tsx";
import * as Projects from "./next/workbench/left/ProjectList.tsx";
import * as Work from "./next/workbench/work/WorkHome.tsx";
import { App } from "./App.tsx";

import {
  STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
  STREAM_PACER_DRAIN_MS,
  STREAM_PACER_FLUSH_MS,
  STREAM_PACER_MAX_DT_MS,
  STREAM_PACER_MIN_CHARS_PER_MS,
  STREAM_REVEAL_FADE_MS,
  STREAM_STORE_MAX_CONVERSATIONS,
} from "./limits.ts";
import { createCoalescedBottomScroller, shouldDisengageStick } from "./stick-scroll.ts";
import { advanceGraphemes, computeRevealStep, createStreamPacer } from "./stream-pacer.ts";
import { createLiveStreamStore } from "./stream-store.ts";
import { planCodeHighlightRefresh, splitMarkdownBlocks, stabilizeStreamingTail } from "./streaming-markdown.ts";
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
  makeWorkerLine,
  messageChange,
  openFirstConversation,
  sessionChange,
} from "./test-utils.ts";

beforeAll(async () => { await import("./next/index.tsx"); });
beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1280 });
  localStorage.clear();
});
afterEach(() => {
  Reflect.deleteProperty(document.documentElement, "clientWidth");
  vi.restoreAllMocks();
});

function watchPanels() {
  const composer = vi.spyOn(Input, "InputEditor");
  const sidebar = vi.spyOn(Projects, "ProjectList");
  const work = vi.spyOn(Work, "ProjectWorkHome");
  return [composer, sidebar, work] as const;
}

describe("web smooth streaming acceptance (new behavior - fails against skeleton)", () => {

  it("LiveStreamStore applies reset/append/clear, rejects stale streamSeq, preserves reference stability, and bounds conversation entries", () => {
    const store = createLiveStreamStore();
    const conv1Hits = vi.fn();
    const conv2Hits = vi.fn();
    const off1 = store.subscribe(1, conv1Hits);
    const off2 = store.subscribe(2, conv2Hits);

    const idle1 = store.getSnapshot(1);
    const idle2 = store.getSnapshot(2);
    expect(store.getSnapshot(1)).toBe(idle1);

    const resetEv: SessionStreamDeltaMessage = {
      type: "session.stream",
      sessionId: 10,
      conversationId: 1,
      streamSeq: 1,
      mode: "reset",
      delta: "First ",
    };
    store.applyStreamEvent(resetEv);
    expect(store.getSnapshot(1)).toEqual({ sessionId: 10, streamSeq: 1, text: "First ", active: true });
    expect(store.getSnapshot(2)).toBe(idle2);
    expect(conv1Hits).toHaveBeenCalledTimes(1);
    expect(conv2Hits).toHaveBeenCalledTimes(0);

    // Stale streamSeq is ignored without notifying listeners or mutating snapshot reference.
    const afterReset = store.getSnapshot(1);
    store.applyStreamEvent({ ...resetEv, streamSeq: 1, mode: "append", delta: "stale" });
    expect(store.getSnapshot(1)).toBe(afterReset);
    expect(conv1Hits).toHaveBeenCalledTimes(1);

    store.applyStreamEvent({
      type: "session.stream",
      sessionId: 10,
      conversationId: 1,
      streamSeq: 2,
      mode: "append",
      delta: "sentence.",
    });
    expect(store.getSnapshot(1).text).toBe("First sentence.");

    store.clearConversation(1, 10);
    expect(store.getSnapshot(1).active).toBe(false);
    expect(store.getSnapshot(1).text).toBe("");

    // Stale snapshot hydration must not regress or resurrect cleared text when session matches, and cap stays bounded.
    for (let id = 1; id <= STREAM_STORE_MAX_CONVERSATIONS + 15; id++) {
      store.applyStreamEvent({
        type: "session.stream",
        sessionId: 100 + id,
        conversationId: id,
        streamSeq: 1,
        mode: "reset",
        delta: `conv-${id}`,
      });
    }
    expect(store.size()).toBeLessThanOrEqual(STREAM_STORE_MAX_CONVERSATIONS);

    off1();
    off2();
    store.clearAll();
    expect(store.size()).toBe(0);
  });

  it("LiveStreamStore hydrates from snapshot on reconnect and supports legacy session.status.streamingText fallback", () => {
    const store = createLiveStreamStore();
    store.hydrateFromSnapshot([
      makeSession({ sessionId: 10, conversationId: 1, status: "running", activity: "working", streamingText: "Recovered draft" }),
    ]);
    expect(store.getSnapshot(1).text).toBe("Recovered draft");
    expect(store.getSnapshot(1).active).toBe(true);

    store.applyLegacySessionStatus(
      makeSession({ sessionId: 11, conversationId: 2, status: "running", activity: "working", streamingText: "Legacy remote stream" }),
    );
    expect(store.getSnapshot(2).text).toBe("Legacy remote stream");
  });

  it("StreamPacer paces bursty arrivals smoothly across frames, preserves ZWJ emoji graphemes, and snaps immediately under prefers-reduced-motion or hidden tab", () => {
    const step = computeRevealStep({
      backlogChars: 80,
      dtMs: 16.7,
      ewmaCharsPerMs: STREAM_PACER_MIN_CHARS_PER_MS * 2,
      draining: false,
    });
    expect(step).toBeGreaterThanOrEqual(1);
    expect(step).toBeLessThan(80);
    // Clamping dtMs at STREAM_PACER_MAX_DT_MS prevents an oversized frame jump after a tab hitch.
    const clampedStep = computeRevealStep({
      backlogChars: 500,
      dtMs: STREAM_PACER_MAX_DT_MS * 5,
      ewmaCharsPerMs: STREAM_PACER_MIN_CHARS_PER_MS,
      draining: false,
    });
    const atCapStep = computeRevealStep({
      backlogChars: 500,
      dtMs: STREAM_PACER_MAX_DT_MS,
      ewmaCharsPerMs: STREAM_PACER_MIN_CHARS_PER_MS,
      draining: false,
    });
    expect(clampedStep).toBe(atCapStep);
    // Draining mode empties faster (STREAM_PACER_FLUSH_MS < STREAM_PACER_DRAIN_MS).
    const drainingStep = computeRevealStep({
      backlogChars: 80,
      dtMs: 16.7,
      ewmaCharsPerMs: STREAM_PACER_MIN_CHARS_PER_MS,
      draining: true,
    });
    expect(drainingStep).toBeGreaterThanOrEqual(step);
    expect(STREAM_PACER_FLUSH_MS).toBeLessThan(STREAM_PACER_DRAIN_MS);
    expect(STREAM_REVEAL_FADE_MS).toBeLessThanOrEqual(120);
    expect(computeRevealStep({ backlogChars: 0, dtMs: 16.7, ewmaCharsPerMs: 0.1, draining: false })).toBe(0);

    // Grapheme cluster safety: family ZWJ emoji and Chinese text must never split mid-cluster.
    const text = "你好👨‍👩‍👧‍👦世界";
    const afterTwo = advanceGraphemes(text, 0, 2);
    expect(text.slice(0, afterTwo)).toBe("你好");
    const afterThree = advanceGraphemes(text, afterTwo, 1);
    expect(text.slice(0, afterThree)).toBe("你好👨‍👩‍👧‍👦");

    // Normal mode paces via rAF frames.
    const queue = new Map<number, (nowMs: number) => void>();
    let nextRafId = 1;
    let fakeNow = 100;
    const revealedHistory: string[] = [];
    const pacer = createStreamPacer({
      reducedMotion: () => false,
      isHidden: () => false,
      now: () => fakeNow,
      requestFrame: (cb) => {
        const id = nextRafId++;
        queue.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        queue.delete(id);
      },
      onUpdate: (t) => revealedHistory.push(t),
    });

    const burst = "这是一段一次性突发到达的长文本用于验证平滑帧同步吐字效果。".repeat(3);
    pacer.setTarget(burst, false);
    expect(queue.size).toBe(1);

    // Run frames across STREAM_PACER_DRAIN_MS and verify multi-frame smooth progression.
    let safety = 0;
    while (queue.size > 0 && safety < 40) {
      safety++;
      fakeNow += 16.7;
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb(fakeNow);
    }
    expect(revealedHistory.length).toBeGreaterThan(3);
    expect(pacer.currentText()).toBe(burst);
    expect(STREAM_PACER_DRAIN_MS).toBeGreaterThan(0);
    pacer.dispose();

    // prefers-reduced-motion: reduce snaps immediately with zero scheduled rAF callbacks.
    const reducedRaf = vi.fn(() => 1);
    const reducedUpdates: string[] = [];
    const reducedPacer = createStreamPacer({
      reducedMotion: () => true,
      isHidden: () => false,
      requestFrame: reducedRaf,
      cancelFrame: () => {},
      onUpdate: (t) => reducedUpdates.push(t),
    });
    reducedPacer.setTarget(burst, false);
    expect(reducedRaf).toHaveBeenCalledTimes(0);
    expect(reducedUpdates.at(-1)).toBe(burst);
    reducedPacer.dispose();

    // Hidden tab also snaps immediately with zero rAF callbacks.
    const hiddenRaf = vi.fn(() => 1);
    const hiddenPacer = createStreamPacer({
      reducedMotion: () => false,
      isHidden: () => true,
      requestFrame: hiddenRaf,
      cancelFrame: () => {},
      onUpdate: () => {},
    });
    hiddenPacer.setTarget(burst, false);
    expect(hiddenRaf).toHaveBeenCalledTimes(0);
    expect(hiddenPacer.currentText()).toBe(burst);
    hiddenPacer.dispose();
  });

  it("splitMarkdownBlocks freezes completed blocks stably, keeps unclosed fences and tables intact, and stabilizeStreamingTail prevents raw inline syntax flicker", () => {
    const part1 = "## Overview\n\nFirst paragraph completed.\n\n```ts\nconst x = 1;\n```\n\n";
    const openTail = "Streaming **bold text and `inline";
    const split1 = splitMarkdownBlocks(part1 + openTail);
    const split2 = splitMarkdownBlocks(part1 + openTail + " code");

    expect(split1.frozen.length).toBeGreaterThanOrEqual(3);
    expect(split1.frozen).toEqual(split2.frozen);
    expect(split1.frozen.join("") + split1.tail).toBe(part1 + openTail);

    // Unclosed fenced code block must remain in tail (never split across frozen/tail).
    const unclosedFence = "Intro.\n\n```ts\nfunction a() {\n\n  return 1;\n";
    const fenceSplit = splitMarkdownBlocks(unclosedFence);
    expect(fenceSplit.frozen).toEqual(["Intro.\n\n"]);
    expect(fenceSplit.tail).toBe("```ts\nfunction a() {\n\n  return 1;\n");

    // Inline stabilization closes dangling markers outside fences, but never mutates open code fences.
    expect(stabilizeStreamingTail("Hello **world")).toBe("Hello **world**");
    expect(stabilizeStreamingTail("Call `runStep")).toBe("Call `runStep`");
    expect(stabilizeStreamingTail("Old ~~text")).toBe("Old ~~text~~");
    expect(stabilizeStreamingTail("```ts\nconst a = **unclosed")).toBe("```ts\nconst a = **unclosed");
  });

  it("planCodeHighlightRefresh never starves syntax highlighting under continuous 60 FPS ticks", () => {
    // First update runs immediately.
    expect(
      planCodeHighlightRefresh({
        nowMs: 1_000,
        lastRunAtMs: 0,
        throttleMs: STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
        pendingTimer: false,
      }),
    ).toEqual({ action: "run_now" });

    // 16.7ms later, schedules one trailing refresh for the remaining throttle window.
    const second = planCodeHighlightRefresh({
      nowMs: 1_017,
      lastRunAtMs: 1_000,
      throttleMs: STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
      pendingTimer: false,
    });
    expect(second.action).toBe("schedule");
    if (second.action === "schedule") expect(second.delayMs).toBe(STREAM_CODE_HIGHLIGHT_THROTTLE_MS - 17);

    // Subsequent 60 FPS frames keep the armed timer instead of resetting it (no debounce starvation).
    expect(
      planCodeHighlightRefresh({
        nowMs: 1_034,
        lastRunAtMs: 1_000,
        throttleMs: STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
        pendingTimer: true,
      }),
    ).toEqual({ action: "keep_pending" });

    // Once throttleMs has elapsed, runs immediately again.
    expect(
      planCodeHighlightRefresh({
        nowMs: 1_000 + STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
        lastRunAtMs: 1_000,
        throttleMs: STREAM_CODE_HIGHLIGHT_THROTTLE_MS,
        pendingTimer: false,
      }),
    ).toEqual({ action: "run_now" });
  });

  it("stick-scroll disengages immediately on upward user scroll even while content grows, and coalesces multi-resize pins into one rAF", () => {
    const upward = shouldDisengageStick({
      scrollTop: 890,
      prevScrollTop: 900,
      scrollHeight: 1_720,
      clientHeight: 800,
      stickDistancePx: 80,
      userScrolledUp: true,
    });
    expect(upward.stick).toBe(false);

    const pinned = shouldDisengageStick({
      scrollTop: 900,
      prevScrollTop: 880,
      scrollHeight: 1_720,
      clientHeight: 800,
      stickDistancePx: 80,
      userScrolledUp: false,
    });
    expect(pinned.stick).toBe(true);
    expect(pinned.nearBottom).toBe(true);

    const rafQueue: Array<() => void> = [];
    const pin = vi.fn();
    const scroller = createCoalescedBottomScroller(
      pin,
      (cb) => rafQueue.push(cb),
      () => {
        rafQueue.length = 0;
      },
    );
    scroller.schedule();
    scroller.schedule();
    scroller.schedule();
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!();
    expect(pin).toHaveBeenCalledTimes(1);

    scroller.schedule();
    scroller.cancel();
    expect(rafQueue).toHaveLength(0);
  });

  it("delivers session.stream deltas through App with zero re-renders of the editor, projects or Work", async () => {
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "StreamPM" })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "Stream smoothly" }),
            makeWorkerLine({ id: 2, conversationId: 1, line: { workerId: 3, workerConversationId: 30, title: "SideWork", event: "started" } }),
          ],
          { conversation: { id: 1, pmId: 1, title: "StreamPM" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "SideWork" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" } }),
        makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "working" }),
      ],
    });

    const panels = watchPanels();

    openFirstConversation(snapshot);
    const api = new FakeApi(snapshot);
    api.install();
    installFakeWebSocket();
    await act(async () => render(<App />));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.last;
    act(() => ws.open());
    await screen.findByRole("log");

    for (const draw of panels) {
      expect(draw).toHaveBeenCalled();
      draw.mockClear();
    }

    const chunks = ["Live ", "ephemeral ", "**delta** ", "stream ", "text."];
    chunks.forEach((delta, index) => {
      act(() =>
        ws.push({
          type: "session.stream",
          sessionId: 10,
          conversationId: 1,
          streamSeq: index + 1,
          mode: index === 0 ? "reset" : "append",
          delta,
        }),
      );
    });

    await waitFor(() => expect(screen.getByText("delta").tagName).toBe("STRONG"));
    for (const draw of panels) expect(draw).not.toHaveBeenCalled();

  });
});

describe("web streaming unchanged-rule regressions (must pass on baseline)", () => {
  async function bootApp(snapshot: StateSnapshot) {
    openFirstConversation(snapshot);
    const api = new FakeApi(snapshot);
    api.install();
    installFakeWebSocket();
    const view = await act(async () => render(<App />));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    await screen.findByRole("log");
    return { ws: FakeWebSocket.last, ...view };
  }

  function push(ws: FakeWebSocket, msg: WsServerMessage) {
    act(() => ws.push(msg));
  }

  it.each(["session.stream", "session.status"])("commits %s text without a duplicate flash or entry replay", async source => {
    const snapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "RegPM" })],
      conversations: [
        makeConvSnapshot(
          [
            makeUserMessage({ id: 1, conversationId: 1, text: "Check streaming" }),
            makeWorkerLine({ id: 2, conversationId: 1, line: { workerId: 3, workerConversationId: 30, title: "SideWork", event: "started" } }),
          ],
          { conversation: { id: 1, pmId: 1, title: "RegPM" } },
        ),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, pmId: 1, title: "SideWork" }) }),
      ],
      sessions: [
        makeSession({ sessionId: 10, conversationId: 1, pmId: 1, status: "running", activity: "working", step: { type: "text" } }),
        makeSession({ sessionId: 300, conversationId: 30, status: "running", activity: "working" }),
      ],
    });

    const { ws, container } = await bootApp(snapshot);

    const text = "Checking **boundary** now.";
    push(ws, source === "session.stream"
      ? { type: "session.stream", sessionId: 10, conversationId: 1, streamSeq: 1, mode: "reset", delta: text }
      : sessionChange(11, makeSession({ ...snapshot.sessions[0]!, streamingText: text })));
    const live = await screen.findByText("boundary");
    expect(live.tagName).toBe("STRONG");
    expect(live.closest(".nc-playing")).not.toBeNull();

    push(
      ws,
      messageChange(
        12,
        "message.created",
        makeMessage({ id: 3, conversationId: 1, sessionId: 10, text }),
      ),
    );
    expect(screen.getAllByText("boundary").filter(node => !node.closest('[style*="display: none"]'))).toEqual([container.querySelector('[data-message-id="3"] strong')]);
    await act(async () => {});
    expect(screen.getAllByText("boundary")).toHaveLength(1);
    await waitFor(() => expect(container.querySelector(".nc-playing")).toBeNull());
    expect(screen.getAllByText("boundary")).toHaveLength(1);
    expect(container.querySelector(".message-enter")).toBeNull();
  });
});
