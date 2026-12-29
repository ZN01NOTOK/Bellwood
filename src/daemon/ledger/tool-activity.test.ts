import { closeOpenTools, handleSessionUpdate } from "../../vendors/_common/acp/turn-stream.ts";
import type { AcpDriverHost, AcpProc, AcpSessionState } from "../../vendors/_common/acp/driver-state.ts";
import { extractCursorToolUse } from "../../vendors/cursor/driver.ts";
import { onToolExecutionStart, onToolExecutionUpdate, onToolExecutionEnd } from "../../vendors/pi/events.ts";
import type { PiDriverHost, SessionState as PiState } from "../../vendors/pi/driver-state.ts";
import { onNotification } from "../../vendors/codex/notifications.ts";
import type { CodexDriverHost, Proc, SessionState } from "../../vendors/codex/driver-state.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Change, DriverEvent } from "../../shared/index.ts";
import { activityFile, activitySite, toolUseCount, toolIdentifier } from "../../shared/tool-activity.ts";
import { claudeUpdate } from "../../vendors/claude/activity.ts";
import { codexFact, codexOutcome } from "../../vendors/codex/activity.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { parseMessageMeta } from "./rows.ts";
import { createLedger } from "./index.ts";

afterEach(() => vi.useRealTimers());

function scenario(vendor: "claude" | "codex" | "agy" | "cursor" | "kimi" | "opencode" | "pi") {
  vi.useFakeTimers();
  const home = mkdtempSync(join(tmpdir(), "activity-"));
  const db = openTestDb();
  const ledger = createLedger(db, { dataHome: home, userHome: home, pmHomeRoot: join(home, "pm") });
  const pm = ledger.createPm({ name: "Lab", persona: "", vendor });
  const changes: Change[] = [];
  ledger.onChange(c => changes.push(c));
  const send = (event: DriverEvent) => ledger.applyDriverEvent(pm.sessionId, event);
  const start = (id: string, name = "snapshot_comparison", input = {}) =>
    send({ type: "agent.tool", at: Date.now(), name, input, uuid: id, toolUseId: id });
  const end = (id: string) => send({ type: "agent.tool_result", at: Date.now(), toolUseIds: [id] });
  const live = () => ledger.snapshot().sessions.find(s => s.sessionId === pm.sessionId)?.toolActivity;
  const history = () => ledger.messagesBefore(pm.conversation.id, Number.MAX_SAFE_INTEGER).messages.filter(m => m.kind === "tool").map(m => m.meta?.activity);
  const next = () => send({ type: "turn.started", at: Date.now() });
  next();
  return { stop: () => ledger.requestStop(pm.conversation.id), send, start, end, live, history, changes, next, snapshot: ledger.snapshot, close() { ledger.close(); db.close(); rmSync(home, { recursive: true, force: true }); } };
}

it("keeps a request tentative, clocks execution once and settles only the matching background run", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  s.start("a", "Bash", { command: "echo PRIVATE", description: "Checking old data" });
  expect(s.live()?.items[0]).toMatchObject({ fact: { action: "command" }, startedAt: null });
  vi.advanceTimersByTime(500);
  const start = Date.now();
  const heartbeat = { type: "tool_progress", tool_use_id: "a" };
  s.send(claudeUpdate(heartbeat, start)!);
  vi.advanceTimersByTime(500);
  s.send(claudeUpdate(heartbeat, Date.now())!);
  expect(s.live()?.items[0]?.startedAt).toBe(start);
  const task = { type: "system", task_id: "job", run_id: "first" };
  s.send(claudeUpdate({ ...task, subtype: "task_started", tool_use_id: "a", is_backgrounded: true }, Date.now())!);
  s.end("a");
  expect(s.history()).toEqual([{ fact: { action: "command" } }]);
  expect(s.live()?.background).toBe(1);
  s.send({ type: "turn.ended", messageIds: [], ok: true, interrupted: false, durationMs: 1000, at: Date.now() });
  s.next();
  s.start("b", "Read", { file_path: "/private/probe.txt" });
  const done = { ...task, subtype: "task_notification", status: "failed" };
  s.send(claudeUpdate({ ...done, run_id: "second" }, Date.now())!);
  expect(s.live()?.background).toBe(1);
  s.send(claudeUpdate(done, Date.now())!);
  expect(s.history()).toEqual([{ fact: { action: "command" }, outcome: "failed" }, { fact: { action: "read", target: "probe.txt" } }]);
  expect(s.live()?.items.map(i => i.fact.target)).toEqual(["probe.txt"]);
});

it("coalesces progress without new messages, removes corrections and never revives held steps", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  s.start("first");
  s.send(claudeUpdate({ type: "tool_progress", tool_use_id: "first" }, Date.now())!);
  s.start("second", "Agent");
  const update = (tool_uses: number | null) => s.send(claudeUpdate({
    type: "system", subtype: "task_progress", task_id: "task", tool_use_id: "second",
    usage: { tool_uses }, summary: "Reading payroll for alice",
  }, Date.now())!);
  update(1);
  vi.advanceTimersByTime(300);
  const initial = s.live()!.items[0]!;
  s.changes.length = 0;
  for (let i = 2; i <= 100; i++) update(i);
  update(20);
  vi.advanceTimersByTime(300);
  expect(s.changes).toMatchObject([{ type: "session.activity" }]);
  expect(s.live()).toMatchObject({ total: 2, items: [{ ...initial, toolUses: 100 }, { fact: { name: "snapshot_comparison" } }] });
  update(null);
  expect(s.live()?.items[0]?.toolUses).toBeUndefined();
  expect(s.live()?.items[0]?.startedAt).toEqual(initial.startedAt);
  s.end("second");
  expect(s.live()?.total).toBe(1);
  s.end("first");
  s.send({ type: "agent.tool_update", toolUseId: "first", toolUses: 2, at: Date.now() });
  expect(s.live()?.items).toEqual([]);
  expect(s.history()).toHaveLength(2);
});

it("uses only the actual web action and corrects the same message at completion", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  s.start("a", "webSearch", { query: "example.com" });
  expect(s.live()?.items[0]?.fact.action).toBe("web");
  const fact = codexFact({ type: "webSearch", action: { type: "findInPage", url: "https://example.com/hidden?q=secret" } });
  s.send({ type: "agent.tool_result", toolUseIds: ["a"], fact, at: Date.now() });
  expect(s.history()).toEqual([{ fact: { action: "find", target: "example.com" }, outcome: "received" }]);
  s.end("a");
  expect(s.changes.filter(c => c.type === "tool.updated")).toHaveLength(1);
  expect(codexFact({ type: "webSearch", action: { type: "search", url: "https://example.com" } })).toEqual({ action: "query" });
  expect(codexFact({ type: "commandExecution", commandActions: [{ type: "read", path: "C:\\private\\notes.ts" }] })).toEqual({ action: "read", target: "notes.ts" });
  expect(codexOutcome({ status: "completed", exitCode: 1 })).toBe("failed");
});

it("rejects private targets, output and invalid progress as a whole", () => {
  for (const value of ["https://github.com.evil.com", "https://bob@github.com", "http://localhost", "http://127.0.0.1", "https://tenant.github.io"]) expect(activitySite(value)).toBeUndefined();
  for (const value of ["secret_token", "db\nname", "echo hi", "sk-live", "unsafe\u202ename"]) expect(toolIdentifier(value)).toBeUndefined();
  for (const value of [".env", "/a/passwords.txt", "/a/private.pem", "/a/\u202efile"]) expect(activityFile(value)).toBeUndefined();
  for (const value of ["3", -1, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) expect(toolUseCount(value)).toBeNull();
});

it("scopes native progress by thread, turn and item and routes late completion back to its command", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  const host = { vendor: "codex", emit: (_st: SessionState, event: DriverEvent) => s.send(event) } as CodexDriverHost;
  const state = { uuidScope: "one", activeTurnId: "first" } as SessionState;
  const proc = { threadId: "thread" } as Proc;
  const emit = (method: string, data: object) =>
    onNotification(host, state, proc, method, { threadId: "thread", turnId: state.activeTurnId, ...data }, "", Date.now());
  const id = "shared";
  const command = { id, type: "commandExecution", command: "cat /sensitive/source.ts", commandActions: [{ type: "read", path: "/sensitive/source.ts" }] };
  emit("item/started", { item: command });
  expect(s.live()?.items[0]?.fact.target).toBe("source.ts");
  s.send({ type: "turn.ended", messageIds: [], ok: true, interrupted: false, durationMs: 100, at: Date.now() });
  s.next();
  state.activeTurnId = "second";
  emit("item/started", { item: { id, type: "mcpToolCall", server: "reports", tool: "compare" } });
  const update = (data: object) => emit("item/mcpToolCall/progress", { itemId: id, message: "Reading private data", ...data });
  for (const n of [3, 3, 2]) update({ message: `Comparing snapshot ${n} of 4` });
  for (const message of ["Validating", "70%", "70%", "20%", "110%", "private 99%"]) update({ message });
  expect(s.live()?.items[0]).toMatchObject({ phase: "Validating", percent: 70 });
  update({ threadId: "elsewhere" });
  update({ turnId: "first" });
  update({ itemId: "other" });
  emit("item/completed", { turnId: "first", item: { ...command, status: "failed", commandActions: [{ type: "listFiles" }] } });
  expect(s.live()?.items.map(c => c.fact.tool)).toEqual(["compare"]);
  expect(s.history()[0]).toEqual({ fact: { action: "list" }, outcome: "failed" });
  update({ message: "Reading /sensitive/target" });
  expect(s.live()?.items[0]?.fact.server).toBe("reports");
  expect(JSON.stringify(s.live())).not.toContain("sensitive");
});

it("keeps an early result terminal, isolates children, and bounds the wire list", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  s.end("early");
  s.start("early");
  expect(s.live()?.items).toEqual([]);
  s.start("parent");
  s.send({ type: "agent.tool", name: "commandExecution", input: {}, fact: { action: "read", target: "child.ts" }, at: Date.now(), toolUseId: "child", uuid: "child", parentToolUseId: "parent" });
  expect(s.live()?.total).toBe(1);
  expect(s.live()?.items[0]?.fact.target).toBe("child.ts");
  s.send({ type: "agent.tool_result", toolUseIds: ["child"], parentToolUseId: "parent", at: Date.now() });
  expect(s.live()?.items[0]?.fact.name).toBe("snapshot_comparison");
  for (let i = 1; i <= 20; i++) s.start(String(i));
  expect(s.live()?.items).toHaveLength(16);
  expect(s.live()?.total).toBe(21);
  s.send({ type: "session.exited", reason: "crash", hadResult: false, exitCode: 1, signal: null, messageIds: [], at: Date.now() });
  expect(s.live()).toBeUndefined();
});

it("settles only the matching parent even when siblings reuse a child id", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  for (const parent of ["one", "two"]) {
    s.start(parent, "Agent");
    s.send({ type: "agent.tool", parentToolUseId: parent, toolUseId: "child", name: "Read", input: { file_path: parent + ".ts" }, at: Date.now(), uuid: parent + "-read" });
    s.send(claudeUpdate({ type: "tool_progress", tool_use_id: "child", parent_tool_use_id: parent }, Date.now())!);
  }
  expect(s.live()?.total).toBe(2);
  s.send({ type: "agent.tool_result", parentToolUseId: "two", toolUseIds: ["child"], at: Date.now() });
  expect(s.history()[1]).toEqual({ fact: { action: "read", target: "one.ts" } });
  expect(s.history()[3]).toEqual({ fact: { action: "read", target: "two.ts" }, outcome: "received" });
  expect(s.live()?.items[0]?.fact.target).toBe("one.ts");
});

it("does not promote free text in requests, task updates or stored results", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  const phrase = "Reading payroll for alice";
  s.start("a", "Agent", { description: phrase });
  const tick = { type: "system", subtype: "task_progress", tool_use_id: "a", task_id: "job", summary: "Running git status" };
  s.send(claudeUpdate(tick, Date.now())!);
  vi.advanceTimersByTime(300);
  s.end("a");
  const summary = claudeUpdate({ type: "tool_use_summary", preceding_tool_use_ids: ["a"], summary: phrase }, Date.now());
  if (summary) s.send(summary);
  expect(JSON.stringify([s.changes, s.history(), s.snapshot()])).not.toMatch(/payroll|git status/);
});

it("rejects ordinary MCP titles even when the text looks like progress", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  const host = { vendor: "codex", emit: (_st: SessionState, event: DriverEvent) => s.send(event) } as CodexDriverHost;
  const state = { uuidScope: "scope", activeTurnId: "turn" } as SessionState;
  const proc = { threadId: "thread" } as Proc;
  const id = "item";
  const emit = (method: string, data: object) => onNotification(host, state, proc, method, { threadId: "thread", turnId: "turn", ...data }, "", Date.now());
  emit("item/started", { item: { id, type: "mcpToolCall", server: "lab", tool: "check" } });
  for (const message of ["Reading payroll for alice", "Running git status", "Comparing snapshot 3 of 12", ""]) {
    emit("item/mcpToolCall/progress", { itemId: id, message });
    vi.advanceTimersByTime(300);
  }
  emit("item/completed", { item: { id, type: "mcpToolCall" } });
  expect(JSON.stringify([s.changes, s.history(), s.snapshot()])).not.toMatch(/payroll|git status|Comparing snapshot/);
});

it("keeps case and language only from the registered file action and strips pre-upgrade labels", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  const file_path = "/workspace/导出API.ts";
  s.start("real", "Read", { file_path });
  s.end("real");
  s.start("other", "read_file", { file_path, title: "Reading payroll for alice" });
  expect(s.history()).toEqual([
    { fact: { action: "read", target: "导出API.ts" }, outcome: "received" },
    { fact: { action: "tool", name: "read_file" } },
  ]);
  const old = { activity: { label: "Running git status", outcome: "failed" } };
  expect(parseMessageMeta("tool", JSON.stringify(old))).toEqual({ activity: { outcome: "failed" } });
});

it.for(["notification first", "result first", "stop after result", "after idle"])("keeps a matched cancellation with %s", (order, { onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  s.start("a", "Bash");
  const task = { type: "system", task_id: "job", tool_use_id: "a", run_id: "run" };
  const notify = (status: string, run_id = "run") => s.send(claudeUpdate({ ...task, subtype: "task_notification", status, run_id }, Date.now())!);
  s.send(claudeUpdate({ ...task, subtype: "task_started" }, Date.now())!);
  const fail = () => s.send({ type: "agent.tool_result", at: Date.now(), toolUseIds: ["a"], outcomes: { a: "failed" } });
  if (order === "stop after result") fail();
  expect(s.stop()).not.toBeNull();
  if (order === "result first" || order === "after idle") fail();
  if (order === "after idle") {
    s.send({ type: "turn.ended", ok: false, interrupted: true, messageIds: [], durationMs: 1, at: Date.now() });
    expect(s.live()).toBeUndefined();
    expect(s.history()[0]).toHaveProperty("outcome", "failed");
    s.changes.length = 0;
  }
  notify("stopped", "other");
  expect(s.history()[0]).not.toHaveProperty("outcome", "cancelled");
  notify("stopped");
  if (order === "notification first") fail();
  notify("failed");
  s.send(claudeUpdate({ ...task, subtype: "task_progress", usage: { tool_uses: 3 } }, Date.now())!);
  expect(s.live()).toBeUndefined();
  expect(s.history()).toEqual([{ fact: { action: "command" }, outcome: "cancelled" }]);
  if (order === "after idle") expect(s.changes.map(c => c.type)).toEqual(["tool.updated"]);
});

it("corrects only the old task when a new turn reuses an unbound call ID", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  const task = (id: string) => ({ type: "agent.tool_update", toolUseId: id, taskId: "task-" + id, at: Date.now() } as const);
  for (const id of ["a", "b"]) {
    s.start(id, "Bash");
    s.send(task(id));
  }
  s.stop();
  s.send({ type: "agent.tool_result", toolUseIds: ["a", "b"], outcomes: { a: "failed", b: "failed" }, at: Date.now() });
  s.send({ ...task("b"), outcome: "failed" });
  s.send({ type: "turn.ended", ok: false, interrupted: true, messageIds: [], durationMs: 1, at: Date.now() });
  s.next();
  s.send({ type: "agent.tool", name: "Bash", toolUseId: "a", uuid: "next", input: {}, at: Date.now() });
  const live = s.live();
  expect(live?.items).toHaveLength(1);
  s.send({ ...task("a"), outcome: "cancelled" });
  s.send({ ...task("b"), outcome: "cancelled" });
  expect(s.live()).toEqual(live);
  expect(s.history()).toEqual([
    { fact: { action: "command" }, outcome: "cancelled" },
    { fact: { action: "command" }, outcome: "failed" },
    { fact: { action: "command" } },
  ]);
});

it("does not infer cancellation for a failed sibling or a command without results", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  for (const parentToolUseId of ["one", "two"]) {
    s.start(parentToolUseId, "Agent");
    s.send({ type: "agent.tool", at: Date.now(), name: "Bash", input: {}, uuid: parentToolUseId, toolUseId: "a", parentToolUseId });
    s.send({ type: "agent.tool_update", at: Date.now(), toolUseId: "a", parentToolUseId, taskId: parentToolUseId });
  }
  s.start("pending", "Bash");
  s.stop();
  for (const parentToolUseId of ["one", "two"]) {
    s.send({ type: "agent.tool_result", at: Date.now(), toolUseIds: ["a"], outcomes: { a: "failed" }, parentToolUseId });
  }
  s.send({ type: "agent.tool_update", at: Date.now(), toolUseId: "a", taskId: "two", outcome: "cancelled" });
  const parent = { fact: { action: "tool", name: "Agent" } };
  expect(s.history()).toEqual([
    parent,
    { fact: { action: "command" }, outcome: "failed" },
    parent,
    { fact: { action: "command" }, outcome: "cancelled" },
    { fact: { action: "command" } },
  ]);
});

it("never replays legacy arguments in progress or settlement", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  for (const [name, input] of [["Read", { file_path: "/HiddenArg/export.ts" }], ["Bash", { command: "echo HiddenArg" }],
    ["WebFetch", { url: "https://example.com/?q=HiddenArg" }]] as const) {
    s.start(name, name, input);
    expect(JSON.stringify(s.changes)).toContain("HiddenArg");
    s.changes.length = 0;
    s.send({ type: "agent.tool_update", at: Date.now(), toolUseId: name, toolUses: 2 });
    vi.advanceTimersByTime(300);
    s.end(name);
    expect(JSON.stringify(s.changes)).not.toContain("HiddenArg");
    expect(s.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "session.activity" }), expect.objectContaining({ type: "tool.updated" }),
    ]));
    s.changes.length = 0;
  }
  expect(JSON.stringify(s.snapshot())).toContain("HiddenArg");
});

function acp(vendor: "agy" | "cursor" | "kimi" | "opencode") {
  const s = scenario(vendor);
  const host = {
    vendor, onBackgroundTasksChanged: () => {},
    config: {
      isBackgroundCommandTool: (name: string) => vendor === "agy" && name === "run_command",
      extractToolUse: vendor === "cursor" ? extractCursorToolUse : undefined,
    },
    busy: () => true, emit: (_: unknown, event: DriverEvent) => s.send(event),
  } as unknown as AcpDriverHost;
  const proc = { acpSessionId: "s", activeTools: new Map(), turnSeq: 1, textBuffer: "", deniedPermission: null, bgTextFlushTimer: null } as AcpProc;
  const st = { proc, inFlight: [], background: { snapshot: () => [] } } as unknown as AcpSessionState;
  function update(toolCallId: string, data: object, start = false) {
    const update = { sessionUpdate: start ? "tool_call" : "tool_call_update", toolCallId, ...data };
    handleSessionUpdate(host, st, proc, { sessionId: "s", update } as Parameters<typeof handleSessionUpdate>[3], Date.now());
  }
  return { ...s, update, closeTurn() { closeOpenTools(host, st, proc, Date.now()); proc.turnSeq++; } };
}

it("changes phase on a title-only update without passing through arbitrary titles or reopening a closed call", ({ onTestFinished }) => {
  const s = acp("cursor");
  onTestFinished(s.close);
  s.update("a", { status: "in_progress", title: "Terminal: git status", kind: "execute" }, true);
  const startedAt = Date.now();
  vi.advanceTimersByTime(500);
  s.update("a", { title: "Testing" });
  expect(s.live()?.items[0]).toMatchObject({ startedAt, phase: "Testing", fact: { action: "command" } });
  s.update("a", { title: "Validating" });
  s.update("a", { title: "Checking payroll" });
  expect(s.live()?.items[0]?.phase).toBe("Validating");
  s.update("a", { status: "failed" });
  s.update("a", { status: "in_progress", title: "Testing" });
  expect(s.live()?.total).toBe(0);
  expect(s.history()).toEqual([{ fact: { action: "command" }, outcome: "failed" }]);
  s.update("b", { title: "payroll" }, true);
  expect(s.live()?.items[0]).toMatchObject({ startedAt: null, fact: { action: "tool" } });
  expect(JSON.stringify([s.live(), s.history()])).not.toMatch(/payroll|git status/);
});

it("keeps the connector identity across sparse updates without copying titles or arguments", ({ onTestFinished }) => {
  const s = acp("cursor");
  onTestFinished(s.close);
  s.update("a", { status: "pending", title: "payroll", _meta: { mcp: { server: "lab", tool: "check" } } }, true);
  s.update("a", { title: "Checking", rawInput: { tool: "payroll" } });
  const fact = { action: "tool", name: "mcpToolCall", server: "lab", tool: "check" };
  expect(s.live()?.items[0]).toMatchObject({ fact, startedAt: null });
  s.update("a", { status: "in_progress" });
  expect(s.live()?.items[0]).toMatchObject({ fact, phase: "Checking", startedAt: Date.now() });
  s.update("a", { status: "completed" });
  expect(s.history()).toEqual([{ fact, outcome: "completed" }]);
});

it("requires the structured transition for Kimi and enriches a legacy request only on completion", ({ onTestFinished }) => {
  const s = acp("kimi");
  onTestFinished(s.close);
  const rawInput = { url: "https://github.com/secret" };
  s.update("old", { title: "FetchURL", status: "in_progress" }, true);
  s.update("old", { title: "FetchURL https://github.com/secret", status: "in_progress", rawInput });
  expect(s.live()?.items[0]?.startedAt).toBeNull();
  s.update("old", { status: "completed" });
  expect(s.history()).toEqual([{ fact: { action: "open", target: "github.com" }, outcome: "completed" }]);
  s.update("new", { title: "Read", status: "pending" }, true);
  s.update("new", { status: "in_progress", rawInput: { path: "/repo/example.ts" } });
  expect(s.live()?.items[0]).toMatchObject({ startedAt: Date.now(), fact: { action: "read", target: "example.ts" } });
});

it("counts parallel child calls without their delegation wrappers or a guessed parent ID", ({ onTestFinished }) => {
  const s = acp("opencode");
  onTestFinished(s.close);
  for (const id of ["a", "b"]) {
    s.update(id, { name: "subagent", status: "in_progress" }, true);
    s.update(id + ":read", { name: "read", status: "in_progress", _meta: { "opencode/child-session": { id, parentID: "s" } } }, true);
  }
  expect(s.live()?.total).toBe(2);
  s.update("a:read", { status: "completed", locations: [{ path: "/repo/export.ts" }] });
  expect(s.live()?.total).toBe(2);
  expect(s.history()[1]).toEqual({ fact: { action: "read", target: "export.ts" }, outcome: "completed" });
  s.update("a", { status: "completed" });
  expect(s.live()?.total).toBe(1);
});

it("projects only bounded Pi progress and ignores partial results for unknown and completed calls", ({ onTestFinished }) => {
  const s = scenario("pi");
  onTestFinished(s.close);
  const host = { vendor: "pi", emit: (_: unknown, event: DriverEvent) => s.send(event) } as unknown as PiDriverHost;
  const state = { toolScope: "test", turnSeq: 1, emittedToolIds: new Set<string>(), completedToolIds: new Set<string>() } as PiState;
  const update = (toolCallId: string, percent: number) => onToolExecutionUpdate(host, state, {
    toolCallId, partialResult: { content: [{ text: "payroll" }], details: { percent, message: "payroll" } },
  }, Date.now());
  for (const toolCallId of ["a", "b"]) onToolExecutionStart(host, state, { toolCallId, toolName: "read", args: { path: "sample.ts" } }, Date.now());
  update("a", 60);
  update("b", 101);
  update("unknown", 40);
  expect(s.live()?.items.map(i => i.percent)).toEqual([undefined, 60]);
  onToolExecutionEnd(host, state, { toolCallId: "a", isError: true }, Date.now());
  update("a", 90);
  expect(s.live()?.items.map(i => i.percent)).toEqual([undefined]);
  expect(s.history()[0]).toMatchObject({ outcome: "failed" });
  expect(JSON.stringify([s.changes, s.snapshot()])).not.toContain("payroll");
});

it("routes an asynchronous receipt to the original turn after another command starts", ({ onTestFinished }) => {
  const s = acp("agy");
  onTestFinished(s.close);
  s.update("a", { name: "run_command", status: "in_progress", rawInput: { toolSummary: "Testing" } }, true);
  s.update("", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } });
  expect(s.live()?.items[0]).toMatchObject({ phase: "Testing", background: true });
  s.closeTurn();
  s.send({ type: "turn.ended", messageIds: [], ok: true, interrupted: false, durationMs: 100, at: Date.now() });
  s.next();
  s.update("b", { name: "run_command", status: "in_progress" }, true);
  expect(s.live()).toMatchObject({ total: 1, background: 1 });
  expect(s.history()[0]).toEqual({ fact: { action: "command" } });
  s.update("a", { status: "failed" });
  s.update("a", { status: "completed" });
  expect(s.live()).toMatchObject({ total: 1, background: 0 });
  expect(s.history()).toEqual([{ fact: { action: "command" }, outcome: "failed" }, { fact: { action: "command" } }]);
});
