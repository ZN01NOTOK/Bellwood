import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationId, SessionId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { MIN_TOOL_STEP_VISIBLE_MS } from "../../shared/limits.ts";
import { createSessionStore, type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger, type SqliteLedger } from "./index.ts";

let db: Db;
let home: string;
let ledger: SqliteLedger;
let now: number;
let conversationId: ConversationId;
let sessionId: SessionId;

beforeEach(() => {
  vi.useFakeTimers();
  db = openTestDb();
  home = mkdtempSync(join(tmpdir(), "ledger-steer-bg-"));
  now = 10_000;
  const initLedger = createLedger(db, { now: () => now, pmHomeRoot: home });
  const created = initLedger.createPm({ name: "PM", persona: "" });
  initLedger.close();
  ledger = createLedger(db, { now: () => now, pmHomeRoot: home });
  conversationId = created.conversation.id;
  sessionId = created.sessionId;
  createSessionStore(db, { now: () => now }).update(sessionId, { status: "running" });
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
});

const ev = (event: DriverEvent) => ledger.applyDriverEvent(sessionId, event);
const sessionOf = () => ledger.snapshot().sessions.find((s) => s.sessionId === sessionId)!;
const steerNotices = () =>
  ledger
    .messagesBefore(conversationId, Number.MAX_SAFE_INTEGER)
    .messages.filter((m) => m.sender === "system" && m.meta?.event === "turn.steer_interrupted");

describe("ledger turn.steer_interrupted persistence", () => {
  it("persists one deduplicated turn.steer_interrupted notice on turn.ended and ignores duplicate session.exited", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "m1", text: "run aws login" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ev({
      type: "turn.ended",
      ok: false,
      interrupted: true,
      supersededBySteer: true,
      interruptedTools: ["aws login"],
      messageIds: [m1],
      durationMs: 500,
      at: (now += 500),
    });
    ev({
      type: "session.exited",
      reason: "interrupt",
      exitCode: 0,
      signal: null,
      hadResult: false,
      supersededBySteer: true,
      interruptedTools: ["aws login"],
      messageIds: [m1],
      at: (now += 10),
    });

    const notices = steerNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      sender: "system",
      text: "Stopped running command (aws login) after new message",
      meta: {
        event: "turn.steer_interrupted",
        sessionId,
        triggerMessageId: m1,
        tools: ["aws login"],
      },
    });
  });

  it("persists turn.steer_interrupted on session.exited when SIGINT escalation supersedes turn", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "m-exit", text: "run login" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ev({
      type: "session.exited",
      reason: "interrupt",
      exitCode: null,
      signal: "SIGINT",
      hadResult: false,
      supersededBySteer: true,
      interruptedTools: ["aws login", "npm run dev"],
      messageIds: [m1],
      at: (now += 200),
    });

    const notices = steerNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      text: "Stopped running commands (aws login, npm run dev) after new message",
      meta: {
        event: "turn.steer_interrupted",
        sessionId,
        triggerMessageId: m1,
        tools: ["aws login", "npm run dev"],
      },
    });
  });

  it("never inserts a notice when interruptedTools is absent/empty or supersededBySteer is false", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "m-no-tools", text: "chat" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ev({
      type: "turn.ended",
      ok: false,
      interrupted: true,
      supersededBySteer: true,
      messageIds: [m1],
      durationMs: 100,
      at: (now += 100),
    });

    const m2 = ledger.postUserMessage({ conversationId, clientId: "m-manual-stop", text: "stop me" }).messageId;
    ev({ type: "message.delivered", messageIds: [m2], at: now });
    ev({ type: "message.processing", messageIds: [m2], at: now });
    ev({
      type: "turn.ended",
      ok: false,
      interrupted: true,
      interruptedTools: ["aws login"],
      messageIds: [m2],
      durationMs: 100,
      at: (now += 100),
    });

    expect(steerNotices()).toHaveLength(0);
  });
});

describe("ledger live activity transitions for active background tasks", () => {
  it("switches to background after tool_result + background.changed and returns to background after agent.text instead of sticking on Writing", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "bg-1", text: "aws login" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ev({ type: "agent.tool", uuid: "t1", toolUseId: "tu1", name: "run_command", input: { CommandLine: "aws login" }, at: now });
    expect(sessionOf().activity).toBe("working");

    now += 50;
    ev({ type: "agent.tool_result", toolUseIds: ["tu1"], at: now });
    ev({
      type: "background.changed",
      count: 1,
      tasks: [{ id: "bg-1", label: "aws login", startedAt: now }],
      at: now,
    });
    expect(sessionOf()).toMatchObject({ activity: "background", step: null });

    now += 20;
    ev({ type: "agent.text_delta", delta: "Open the browser URL to sign in.", at: now });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "text" } });

    now += 20;
    ev({ type: "agent.text", uuid: "msg-1", text: "Open the browser URL to sign in.", at: now });
    expect(sessionOf()).toMatchObject({ activity: "background", step: null });

    const m2 = ledger.postUserMessage({ conversationId, clientId: "bg-2", text: "screenshot" }).messageId;
    expect(ledger.getMessage(m2)?.meta?.sentWhileBusy).toBe(true);
  });

  it("switches back to working on thinking or foreground tool, returns to background after tool finishes, and resumes working when background count drops to 0 mid-turn", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "bg-flow", text: "start" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ev({
      type: "background.changed",
      count: 1,
      tasks: [{ id: "bg-1", label: "aws login", startedAt: now }],
      at: now,
    });
    expect(sessionOf().activity).toBe("background");

    ev({ type: "agent.thinking", uuid: "th-1", at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "thinking" } });

    ev({ type: "agent.thinking_done", at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "background", step: null });

    ev({ type: "agent.thinking", uuid: "th-2", at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "thinking" } });

    ev({
      type: "background.changed",
      count: 2,
      tasks: [
        { id: "bg-1", label: "aws login", startedAt: now - 10 },
        { id: "bg-2", label: "dev server", startedAt: now },
      ],
      at: (now += 10),
    });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "thinking" } });

    ev({ type: "agent.tool", uuid: "t2", toolUseId: "tu2", name: "manage_task", input: { Action: "status" }, at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "tool_use", name: "manage_task" } });

    now += MIN_TOOL_STEP_VISIBLE_MS + 50;
    ev({ type: "agent.tool_result", toolUseIds: ["tu2"], at: now });
    expect(sessionOf()).toMatchObject({ activity: "background", step: null });

    ev({ type: "agent.tool", uuid: "t3", toolUseId: "tu3", name: "read_file", input: { Path: "/a.ts" }, at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "tool_use", name: "read_file" } });
    now += 20;
    ev({ type: "agent.tool_result", toolUseIds: ["tu3"], at: now });
    expect(sessionOf().activity).toBe("working");
    now += MIN_TOOL_STEP_VISIBLE_MS;
    vi.advanceTimersByTime(MIN_TOOL_STEP_VISIBLE_MS);
    expect(sessionOf()).toMatchObject({ activity: "background", step: null });

    ev({ type: "background.changed", count: 0, tasks: [], at: (now += 10) });
    expect(sessionOf()).toMatchObject({ activity: "working", step: { type: "thinking" } });
  });

  it("never overwrites stopping activity when background.changed arrives", () => {
    const m1 = ledger.postUserMessage({ conversationId, clientId: "bg-stop", text: "start" }).messageId;
    ev({ type: "message.delivered", messageIds: [m1], at: now });
    ev({ type: "message.processing", messageIds: [m1], at: now });
    ledger.requestStop(conversationId);
    expect(sessionOf().activity).toBe("stopping");

    ev({
      type: "background.changed",
      count: 1,
      tasks: [{ id: "bg-1", label: "aws login", startedAt: now }],
      at: (now += 10),
    });
    expect(sessionOf().activity).toBe("stopping");
  });
});
