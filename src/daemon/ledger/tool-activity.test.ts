import { onNotification } from "../../vendors/codex/notifications.ts";
import type { CodexDriverHost, Proc, SessionState } from "../../vendors/codex/driver-state.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Change, DriverEvent } from "../../shared/index.ts";
import { activityFile, activitySite, activityTitle, toolIdentifier } from "../../shared/tool-activity.ts";
import { claudeUpdate } from "../../vendors/claude/activity.ts";
import { codexFact, codexOutcome } from "../../vendors/codex/activity.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger } from "./index.ts";

afterEach(() => vi.useRealTimers());

function scenario(vendor: "claude" | "codex") {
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
  return { send, start, end, live, history, changes, next, close() { ledger.close(); db.close(); rmSync(home, { recursive: true, force: true }); } };
}

it("keeps a request tentative, clocks execution once and settles only the matching background run", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  s.start("a", "Bash", { command: "echo PRIVATE", description: "Checking old data" });
  expect(s.live()?.items[0]).toMatchObject({ label: "Checking old data", startedAt: null });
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
  expect(s.history()).toEqual([{ label: "Checking old data" }]);
  expect(s.live()?.background).toBe(1);
  s.send({ type: "turn.ended", messageIds: [], ok: true, interrupted: false, durationMs: 1000, at: Date.now() });
  s.next();
  s.start("b", "Read", { file_path: "/private/probe.txt" });
  const done = { ...task, subtype: "task_notification", status: "failed" };
  s.send(claudeUpdate({ ...done, run_id: "second" }, Date.now())!);
  expect(s.live()?.background).toBe(1);
  s.send(claudeUpdate(done, Date.now())!);
  expect(s.history()).toEqual([{ label: "Checking old data", outcome: "failed" }, { label: "Reading probe.txt" }]);
  expect(s.live()?.items.map(i => i.label)).toEqual(["Reading probe.txt"]);
});

it("coalesces progress without new messages, removes corrections and never revives held steps", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  s.start("first");
  s.start("second", "mcpToolCall", { server: "comparison", tool: "review" });
  const initial = s.live()!.items[0]!;
  s.changes.length = 0;
  for (let i = 1; i <= 100; i++) {
    s.send({ type: "agent.tool_update", toolUseId: "second", title: activityTitle(`Comparing snapshot ${i} of 100`), at: Date.now() });
  }
  vi.advanceTimersByTime(300);
  expect(s.changes).toMatchObject([{ type: "session.status", data: { activityOnly: true } }]);
  expect(s.live()).toMatchObject({ total: 2, items: [{ ...initial, label: "Comparing snapshot 100 of 100" }, { label: "Using snapshot comparison" }] });
  s.send({ type: "agent.tool_update", toolUseId: "second", title: null, at: Date.now() });
  expect(s.live()?.items[0]).toEqual(initial);
  s.end("second");
  expect(s.live()?.total).toBe(1);
  s.end("first");
  s.send({ type: "agent.tool_update", toolUseId: "first", title: "Comparing snapshots", at: Date.now() });
  expect(s.live()?.items).toEqual([]);
  expect(s.history()).toHaveLength(2);
});

it("uses only the actual web action and corrects the same message at completion", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  s.start("a", "webSearch", { query: "example.com" });
  expect(s.live()?.items[0]?.label).toBe("Working with the web");
  const fact = codexFact({ type: "webSearch", action: { type: "findInPage", url: "https://example.com/hidden?q=secret" } });
  s.send({ type: "agent.tool_result", toolUseIds: ["a"], fact, at: Date.now() });
  expect(s.history()).toEqual([{ label: "Finding text on example.com", outcome: "received" }]);
  s.end("a");
  expect(s.changes.filter(c => c.type === "message.updated")).toHaveLength(1);
  expect(codexFact({ type: "webSearch", action: { type: "search", url: "https://example.com" } })).toEqual({ action: "query" });
  expect(codexFact({ type: "commandExecution", commandActions: [{ type: "read", path: "C:\\private\\notes.ts" }] })).toEqual({ action: "read", target: "notes.ts" });
  expect(codexOutcome({ status: "completed", exitCode: 1 })).toBe("failed");
});

it("rejects private targets, output and invalid progress as a whole", () => {
  for (const value of ["https://github.com.evil.com", "https://bob@github.com", "http://localhost", "http://127.0.0.1", "https://tenant.github.io"]) expect(activitySite(value)).toBeUndefined();
  for (const value of ["secret_token", "db\nname", "echo hi", "sk-live", "unsafe\u202ename"]) expect(toolIdentifier(value)).toBeUndefined();
  for (const value of [".env", "/a/passwords.txt", "/a/private.pem", "/a/\u202efile"]) expect(activityFile(value)).toBeUndefined();
  for (const value of ["Reading /tmp/foo", "Checking token", "Checking data\n", "Comparing snapshot 4 of 3", "echo $HOME", "Reading data?key=y"]) expect(activityTitle(value)).toBeNull();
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
  expect(s.live()?.items[0]?.label).toBe("Reading source.ts");
  s.send({ type: "turn.ended", messageIds: [], ok: true, interrupted: false, durationMs: 100, at: Date.now() });
  s.next();
  state.activeTurnId = "second";
  emit("item/started", { item: { id, type: "mcpToolCall", server: "reports", tool: "compare" } });
  const update = (data: object) => emit("item/mcpToolCall/progress", { itemId: id, message: "Reading private data", ...data });
  for (const n of [3, 3, 2]) update({ message: `Comparing snapshot ${n} of 4` });
  update({ threadId: "elsewhere" });
  update({ turnId: "first" });
  update({ itemId: "other" });
  emit("item/completed", { turnId: "first", item: { ...command, status: "failed", commandActions: [{ type: "listFiles" }] } });
  expect(s.live()?.items.map(c => c.label)).toEqual(["Comparing snapshot 3 of 4"]);
  expect(s.history()[0]).toEqual({ label: "Listing files", outcome: "failed" });
  update({ message: "Reading /sensitive/target" });
  expect(s.live()?.items[0]?.label).toBe("Calling Reports: compare");
  expect(JSON.stringify(s.live())).not.toContain("sensitive");
});

it("keeps an early result terminal, isolates children, and bounds the wire list", ({ onTestFinished }) => {
  const s = scenario("codex");
  onTestFinished(s.close);
  s.end("early");
  s.start("early");
  expect(s.live()?.items).toEqual([]);
  s.start("parent");
  s.send({ type: "agent.tool", name: "Read", input: { file_path: "child.ts" }, at: Date.now(), toolUseId: "child", uuid: "child", parentToolUseId: "parent" });
  expect(s.live()?.total).toBe(1);
  expect(s.live()?.items[0]?.label).toBe("Reading child.ts");
  s.send({ type: "agent.tool_result", toolUseIds: ["child"], parentToolUseId: "parent", at: Date.now() });
  expect(s.live()?.items[0]?.label).toBe("Using snapshot comparison");
  for (let i = 1; i <= 20; i++) s.start(String(i));
  expect(s.live()?.items).toHaveLength(16);
  expect(s.live()?.total).toBe(21);
  s.send({ type: "session.exited", reason: "crash", hadResult: false, exitCode: 1, signal: null, messageIds: [], at: Date.now() });
  expect(s.live()).toBeUndefined();
});

it("only applies an unambiguous summary to history", ({ onTestFinished }) => {
  const s = scenario("claude");
  onTestFinished(s.close);
  s.start("check");
  s.end("check");
  const summary = { type: "tool_use_summary", summary: "Comparing export snapshots" };
  expect(claudeUpdate({ ...summary, preceding_tool_use_ids: ["check", "other"] }, Date.now())).toBeNull();
  s.send(claudeUpdate({ ...summary, preceding_tool_use_ids: ["check"] }, Date.now())!);
  expect(s.live()?.items).toEqual([]);
  expect(s.history()).toEqual([{ label: summary.summary, outcome: "received" }]);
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
  s.send(claudeUpdate({ type: "tool_use_summary", preceding_tool_use_ids: ["child"], parent_tool_use_id: "two", summary: "Checking second file" }, Date.now())!);
  expect(s.history()[1]).toEqual({ label: "Reading one.ts" });
  expect(s.history()[3]).toEqual({ label: "Checking second file", outcome: "received" });
  expect(s.live()?.items[0]?.label).toBe("Reading one.ts");
});
