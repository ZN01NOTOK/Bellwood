import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Change, SessionStreamDeltaMessage } from "../../shared/api.ts";
import {
  CHANGE_BUFFER_SIZE,
  MAX_ACTIVE_STREAM_BUFFERS,
  MAX_STREAMING_TEXT_CHARS,
  STREAMING_DELTA_COALESCE_MS,
  STREAMING_DELTA_MAX_CHARS_PER_FRAME,
} from "../../shared/limits.ts";
import { AGENT_VENDORS } from "../../shared/vendors.ts";
import { createSessionStore, openStore, type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { createStreamChannel } from "./stream-channel.ts";

describe("daemon stream channel acceptance (new behavior - fails against skeleton)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits the first chunk immediately at 0ms, coalesces bursts within 16ms, and advances streamSeq monotonically", () => {
    let now = 10_000;
    const channel = createStreamChannel({ now: () => now });
    const events: SessionStreamDeltaMessage[] = [];
    const unsub = channel.subscribe((ev) => events.push(ev));

    channel.push({ sessionId: 10, conversationId: 1, delta: "Hello", reset: true });
    expect(events).toEqual([
      { type: "session.stream", sessionId: 10, conversationId: 1, streamSeq: 1, mode: "reset", delta: "Hello" },
    ]);

    now += 4;
    channel.push({ sessionId: 10, conversationId: 1, delta: ", " });
    now += 4;
    channel.push({ sessionId: 10, conversationId: 1, delta: "world!" });
    expect(events).toHaveLength(1);
    expect(channel.previewOf(10)).toBe("Hello, world!");

    now += STREAMING_DELTA_COALESCE_MS;
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      type: "session.stream",
      sessionId: 10,
      conversationId: 1,
      streamSeq: 2,
      mode: "append",
      delta: ", world!",
    });

    unsub();
    channel.close();
  });

  it("advances each probing subscriber independently without changing the shared batch or its deadline", () => {
    const channel = createStreamChannel({ maxFrameChars: 3 });
    function observe() {
      const frames: SessionStreamDeltaMessage[] = [];
      const subscription = channel.subscribe((frame) => frames.push(frame), true);
      return { frames, subscription, text: () => frames.map((frame) => frame.delta) };
    }
    const legacy = observe();
    const a = observe();
    const push = (delta: string) => channel.push({ sessionId: 10, conversationId: 1, delta });
    push("one");
    push("a🌲bc");
    const b = observe();
    for (let i = 0; i < 1000; i++) a.subscription.flushPending();
    expect(a.text()).toEqual(["one", "a🌲b", "c"]);
    expect(b.text()).toEqual(["one"]);
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS - 1);
    push("d");
    b.subscription.flushPending();
    expect(b.text()).toEqual(["one", "a🌲b", "cd"]);
    a.subscription.flushPending();
    expect(a.text()).toEqual(["one", "a🌲b", "c", "d"]);
    push("efg");
    b.subscription.flushPending();
    expect(legacy.text()).toEqual(["one"]);
    vi.advanceTimersByTime(1);
    expect(legacy.text()).toEqual(["one", "a🌲b", "cde", "fg"]);
    expect(a.text()).toEqual(["one", "a🌲b", "c", "d", "e", "fg"]);
    expect(b.text()).toEqual(["one", "a🌲b", "cd", "efg"]);
    for (const { frames } of [legacy, a, b]) {
      expect(frames.every((frame, i) => frame.streamSeq > (frames[i - 1]?.streamSeq ?? 0))).toBe(true);
    }
    channel.close();
  });

  it("drops private progress on reset, eviction, clear and unsubscribe", () => {
    const channel = createStreamChannel({ maxBuffers: 2 });
    const frames: SessionStreamDeltaMessage[] = [];
    const sub = channel.subscribe((frame) => frames.push(frame), true);
    const push = (id: number, delta: string, reset = false) => channel.push({ sessionId: id, conversationId: id, delta, reset });
    for (const id of [1, 2]) {
      push(id, "start");
      push(id, "pending");
    }
    sub.flushPending();
    push(3, "third");
    push(2, "restart", true);
    push(2, "new");
    sub.flushPending();
    channel.clear(2);
    push(2, "next");
    push(2, "tail");
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS);
    expect(frames.map(({ sessionId, mode, delta }) => [sessionId, delta ?? mode])).toEqual([
      [1, "start"], [2, "start"], [1, "pending"], [2, "pending"], [1, "clear"], [3, "third"],
      [2, "restart"], [2, "new"], [2, "clear"], [2, "next"], [2, "tail"],
    ]);
    sub();
    push(2, "ignored");
    sub.flushPending();
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS);
    expect(frames).toHaveLength(11);
    channel.close();
  });

  it("handles two consecutive turns with atomic clear between turns and zero stale bleed", () => {
    let now = 20_000;
    const channel = createStreamChannel({ now: () => now });
    const events: SessionStreamDeltaMessage[] = [];
    channel.subscribe((ev) => events.push(ev));

    channel.push({ sessionId: 10, conversationId: 1, delta: "Turn one", reset: true });
    channel.push({ sessionId: 10, conversationId: 1, delta: " trailing" });
    channel.clear(10, 1);

    // Pending coalescing timer from turn 1 must never fire after clear.
    now += STREAMING_DELTA_COALESCE_MS * 3;
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS * 3);
    expect(channel.previewOf(10)).toBeUndefined();
    expect(events.map((e) => ({ mode: e.mode, seq: e.streamSeq }))).toEqual([
      { mode: "reset", seq: 1 },
      { mode: "clear", seq: 2 },
    ]);

    channel.push({ sessionId: 10, conversationId: 1, delta: "Turn two", reset: true });
    expect(channel.previewOf(10)).toBe("Turn two");
    expect(events.at(-1)).toEqual({
      type: "session.stream",
      sessionId: 10,
      conversationId: 1,
      streamSeq: 3,
      mode: "reset",
      delta: "Turn two",
    });

    channel.close();
  });

  it("chunks oversized bursts at STREAMING_DELTA_MAX_CHARS_PER_FRAME and caps accumulated preview at MAX_STREAMING_TEXT_CHARS without splitting surrogate pairs", () => {
    let now = 30_000;
    const channel = createStreamChannel({ now: () => now });
    const events: SessionStreamDeltaMessage[] = [];
    channel.subscribe((ev) => events.push(ev));

    const oversized = "a".repeat(STREAMING_DELTA_MAX_CHARS_PER_FRAME * 2 + 50);
    channel.push({ sessionId: 20, conversationId: 2, delta: oversized, reset: true });
    expect(events.length).toBeGreaterThanOrEqual(3);
    for (const ev of events) {
      expect([...(ev.delta ?? "")].length).toBeLessThanOrEqual(STREAMING_DELTA_MAX_CHARS_PER_FRAME);
    }

    const emojiBoundary = "b".repeat(MAX_STREAMING_TEXT_CHARS - 1) + "😀tail";
    channel.push({ sessionId: 21, conversationId: 3, delta: emojiBoundary, reset: true });
    const preview = channel.previewOf(21) ?? "";
    expect([...preview].length).toBe(MAX_STREAMING_TEXT_CHARS);
    expect(preview.endsWith("😀")).toBe(true);

    channel.close();
  });

  it("enforces MAX_ACTIVE_STREAM_BUFFERS under one-month concurrency and cancels all timers on close", () => {
    let now = 40_000;
    const channel = createStreamChannel({ now: () => now });
    const events: SessionStreamDeltaMessage[] = [];
    channel.subscribe((ev) => events.push(ev));

    for (let i = 1; i <= MAX_ACTIVE_STREAM_BUFFERS + 20; i++) {
      channel.push({ sessionId: i, conversationId: i, delta: `s${i}`, reset: true });
      channel.push({ sessionId: i, conversationId: i, delta: "-pending" });
    }
    expect(channel.activeCount()).toBeLessThanOrEqual(MAX_ACTIVE_STREAM_BUFFERS);

    const emittedBeforeClose = events.length;
    channel.close();
    now += STREAMING_DELTA_COALESCE_MS * 4;
    vi.advanceTimersByTime(STREAMING_DELTA_COALESCE_MS * 4);
    channel.push({ sessionId: 999, conversationId: 999, delta: "after-close", reset: true });
    expect(events).toHaveLength(emittedBeforeClose);
    expect(channel.activeCount()).toBe(0);
  });

  it("handles corrupt or abnormal vendor delta events (empty deltas, lone surrogates, redundant clears) without throwing", () => {
    const channel = createStreamChannel();
    const events: SessionStreamDeltaMessage[] = [];
    channel.subscribe((ev) => events.push(ev));

    channel.push({ sessionId: 50, conversationId: 5, delta: "" });
    expect(events).toHaveLength(0);

    channel.clear(50, 5);
    expect(events).toHaveLength(0);

    channel.push({ sessionId: 50, conversationId: 5, delta: "prefix\uD83Dsuffix", reset: true });
    expect(channel.previewOf(50)).toContain("prefix");
    expect(events).toHaveLength(1);

    channel.close();
  });

  it("keeps ChangeLog capacity intact across 1,500 streaming deltas and survives daemon restart mid-stream on real SQLite", () => {
    const home = mkdtempSync(join(tmpdir(), "bw-stream-restart-"));
    try {
      const dbFile = join(home, "hub.db");
      const { db } = openStore({ stateDir: home, dbFile });
      let now = 50_000;
      const ledger = createLedger(db, { now: () => now, pmHomeRoot: join(home, "pms") });
      const pm = ledger.createPm({ name: "RestartPM", persona: "" });
      createSessionStore(db, { now: () => now }).update(pm.sessionId, { status: "running" });

      const durableSeqBefore = ledger.snapshot().seq;
      const channel = createStreamChannel({ now: () => now });
      for (let i = 0; i < CHANGE_BUFFER_SIZE + 500; i++) {
        now += 5;
        channel.push({ sessionId: pm.sessionId, conversationId: pm.conversation.id, delta: "x", ...(i === 0 ? { reset: true } : {}) });
      }
      // Ephemeral stream deltas never consume ChangeLog slots.
      expect(ledger.snapshot().seq).toBe(durableSeqBefore);
      expect(ledger.changesSince(durableSeqBefore)).toEqual({ kind: "ok", changes: [] });

      // Simulate daemon restart mid-stream: close channel + ledger + db, then reopen the same SQLite file.
      channel.close();
      ledger.close();
      db.close();

      const reopened = openStore({ stateDir: home, dbFile });
      const ledger2 = createLedger(reopened.db, { now: () => now + 1_000, pmHomeRoot: join(home, "pms") });
      const snap = ledger2.snapshot();
      const session = snap.sessions.find((s) => s.sessionId === pm.sessionId);
      expect(session?.streamingText).toBeUndefined();

      ledger2.close();
      reopened.db.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("daemon ledger streaming unchanged-rule regressions (must pass on baseline)", () => {
  let db: Db;
  let home: string;
  let ledger: SqliteLedger;
  let now: number;
  let changes: Change[];

  beforeEach(() => {
    vi.useFakeTimers();
    db = openTestDb();
    home = mkdtempSync(join(tmpdir(), "bw-stream-reg-"));
    now = 1_000;
    ledger = createLedger(db, { now: () => now, pmHomeRoot: home });
    changes = [];
    ledger.onChange((c) => changes.push(c));
  });

  afterEach(() => {
    ledger.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("persists agent.text for every registered vendor while keeping agent.text_delta free of SQLite message rows", () => {
    for (const vendor of AGENT_VENDORS) {
      const pm = ledger.createPm({ name: `PM-${vendor}`, vendor, persona: "" });
      createSessionStore(db, { now: () => now }).update(pm.sessionId, { status: "running" });
      const beforeRows = db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = ?", pm.conversation.id)!.n;

      ledger.applyDriverEvent(pm.sessionId, { type: "agent.text_delta", delta: `hello-${vendor}`, reset: true, at: ++now });
      const midRows = db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = ?", pm.conversation.id)!.n;
      expect(midRows).toBe(beforeRows);

      ledger.applyDriverEvent(pm.sessionId, { type: "agent.text", uuid: `u-${vendor}`, text: `hello-${vendor}`, at: ++now });
      const afterRows = db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = ?", pm.conversation.id)!.n;
      expect(afterRows).toBe(beforeRows + 1);
      expect(ledger.snapshot().sessions.find((s) => s.sessionId === pm.sessionId)?.streamingText).toBeUndefined();
    }
  });
});
