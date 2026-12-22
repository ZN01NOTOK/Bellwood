import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checklistOf, MIN_TOOL_STEP_VISIBLE_MS, PM_ARCHIVE_RETENTION_MS, PM_TOOL_MESSAGE_RETENTION_MS, PM_TOOL_MESSAGES_MAX_PER_CONV, type ChecklistUpdate, type Change, type DriverEvent } from "../../shared/index.ts";
import { claudeChecklistFromToolResult, claudeChecklistFromToolUse, createClaudeChecklistState } from "../../vendors/claude/checklist.ts";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { createSessionStore, type Db } from "../store/index.ts";
import { insertTestSession, openTestDb } from "../store/test-helpers.ts";
import { createLedgerContext } from "./context.ts";
import { createDbTableRetention } from "./db-table-retention.ts";
import { createLedger, type SqliteLedger } from "./index.ts";

let db: Db;
let ledger: SqliteLedger;
let dir: string;
let now: number;
let pm: ReturnType<SqliteLedger["createPm"]>;
let changes: Change[];

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "bellwood-checklist-"));
  db = openTestDb();
  now = 10_000;
  changes = [];
  ledger = createLedger(db, { now: () => now, pmHomeRoot: join(dir, "state", "pm-home"), dataHome: join(dir, "state"), userHome: dir });
  pm = ledger.createPm({ name: "Checklist test", persona: "" });
  ledger.onChange((change) => changes.push(change));
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

const advance = (ms: number) => {
  now += ms;
  vi.advanceTimersByTime(ms);
};
const emit = (event: DriverEvent) => ledger.applyDriverEvent(pm.sessionId, event);
const setChecklist = (uuid: string, update: ChecklistUpdate) => emit({ type: "agent.checklist", uuid, update, at: now });
const checklistRows = () => ledger.messagesBefore(pm.conversation.id, Number.MAX_SAFE_INTEGER).messages.filter((message) => message.kind === "checklist");
const live = () => ledger.snapshot().sessions.find((row) => row.sessionId === pm.sessionId);
const tool = (toolUseId: string, timing: { pending?: true; startedAt?: number } = {}, name = "Read") =>
  ({ type: "agent.tool", at: now, uuid: toolUseId, name, toolUseId, input: {}, ...timing }) satisfies DriverEvent;

const first: ChecklistUpdate = {
  kind: "replace",
  items: [{ id: "step", title: "Read probe", status: "in_progress" }],
};

describe("ledger checklists", () => {
  it("applies hub updates to the session selected by the PM or read-only Worker token", async () => {
    vi.useRealTimers();
    const folder = join(dir, "project");
    mkdirSync(folder);
    ledger.hubCall(pm.sessionId, "project.create", { folder });
    const { worker } = ledger.hubCall(pm.sessionId, "worker.start", {
      title: "Read settings", task: "Compare the settings.", vendor: "pi", readonly: true, noWorktree: true,
    }).data;
    const session = db.get<{ id: number; conversation_id: number }>("SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ?", worker.id)!;
    const tokens = createSessionTokens();
    const pmToken = tokens.issue(pm.sessionId);
    const workerToken = tokens.issue(session.id);
    const app = createAgentApi({ ledger, tokens });
    const post = (token: string, payload: object) =>
      app.inject({ method: "POST", url: "/v1/checklist", headers: { authorization: `Bearer ${token}` }, payload });
    try {
      expect((await post(pmToken, { kind: "set", titles: ["PM work"] })).statusCode).toBe(200);
      expect((await post(workerToken, { kind: "set", titles: ["Read", "Compare"] })).statusCode).toBe(200);
      expect((await post(workerToken, { kind: "done", position: 1 })).statusCode).toBe(200);
      const absent = await post(workerToken, { kind: "done", position: 3 });
      expect(absent.statusCode).toBe(400);
      expect(absent.json()).toMatchObject({ ok: false, code: "invalid" });
      expect(absent.body).toContain("hub checklist done");
      expect((await post(workerToken, { kind: "done", position: 1, sessionId: pm.sessionId })).statusCode).toBe(400);
      expect((await post("invalid", { kind: "done", position: 1 })).statusCode).toBe(401);
      expect(checklistRows().map(checklistOf)).toMatchObject([[{ title: "PM work", status: "in_progress" }]]);
      const rows = ledger.messagesBefore(session.conversation_id, Number.MAX_SAFE_INTEGER).messages
        .filter((message) => message.kind === "checklist").map(checklistOf);
      expect(rows).toMatchObject([
        [{ title: "Read", status: "in_progress" }, { title: "Compare", status: "pending" }],
        [{ title: "Read", status: "completed" }, { title: "Compare", status: "in_progress" }],
      ]);
    } finally {
      await app.close();
    }
  });

  it("stores immutable snapshots, deduplicates updates and ignores subagent checklists", () => {
    setChecklist("first", first);
    setChecklist("same", first);
    emit({ type: "agent.checklist", parentToolUseId: "sub", uuid: "sub", update: { kind: "replace", items: [] }, at: now });
    const detached = insertTestSession(db);
    ledger.applyDriverEvent(detached, { type: "agent.checklist", uuid: "detached", update: first, at: now });
    expect(db.get<{ count: number }>("SELECT count(*) AS count FROM messages WHERE kind = 'checklist'")?.count).toBe(1);
    expect(checklistRows()).toHaveLength(1);
    const row = checklistRows()[0]!;
    expect(row).toMatchObject({ sender: "agent", collapsed: true, text: "", meta: {
      checklist: [{ id: "step", title: "Read probe", status: "in_progress", activeTitle: null }],
    } });
    expect(changes).toContainEqual(expect.objectContaining({ type: "message.created", data: { message: row } }));
    setChecklist("clear", { kind: "replace", items: [] });
    setChecklist("first", first);
    setChecklist("finish", { kind: "merge", items: [{ id: "step", status: "completed" }] });
    expect(checklistRows().map(checklistOf)).toEqual([checklistOf(row), []]);
  });

  it("restores a merge baseline across turns and a ledger restart", () => {
    setChecklist("first", first);
    emit({ type: "turn.ended", at: now, messageIds: [], ok: true, interrupted: false, durationMs: 1 });
    ledger.close();
    ledger = createLedger(db, { now: () => now, pmHomeRoot: join(dir, "state", "pm-home"), dataHome: join(dir, "state"), userHome: dir });
    setChecklist("finish", { kind: "merge", items: [{ id: "step", status: "completed" }] });
    expect(checklistRows().map(checklistOf)).toMatchObject([
      [{ title: "Read probe", status: "in_progress" }],
      [{ title: "Read probe", status: "completed" }],
    ]);
  });

  it("keeps checklist numbers in creation order when a later step finishes first, across a restart and an explicit reorder", () => {
    const titles = () => checklistOf(checklistRows().at(-1)!)?.map(({ title, status }) => `${title}:${status}`);
    ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles: ["A", "B", "C"] });
    ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 3 });
    expect(titles()).toEqual(["A:in_progress", "B:pending", "C:completed"]);
    ledger.close();
    ledger = createLedger(db, { now: () => now, pmHomeRoot: join(dir, "state", "pm-home"), dataHome: join(dir, "state"), userHome: dir });
    ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 2 });
    expect(titles()).toEqual(["A:in_progress", "B:completed", "C:completed"]);
    ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles: ["C", "A", "B"] });
    ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
    expect(titles()?.[0]).toBe("C:completed");
    expect(titles()?.map((row) => row[0])).toEqual(["C", "A", "B"]);
  });

  it.each([
    { outcome: "is confirmed", output: { task: { id: "1" } }, listed: ["A:pending", "B:in_progress"], done: ["A:completed", "B:in_progress"] },
    { outcome: "fails", output: "Error: denied", listed: ["B:in_progress"], done: ["B:completed"] },
  ])("never lends a held step's place to a numbered command before the earlier create $outcome", ({ output, listed, done }) => {
    const claude = createClaudeChecklistState();
    const use = (toolUseId: string, name: string, input: object) =>
      claudeChecklistFromToolUse(claude, { uuid: `use-${toolUseId}`, toolUseId, name, input, at: now }).forEach(emit);
    const answer = (toolUseId: string, result: unknown) =>
      claudeChecklistFromToolResult(claude, { uuid: `result-${toolUseId}`, toolUseId, output: result, at: now }).forEach(emit);
    const finishFirst = () => ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
    const steps = () => checklistRows().map((row) => checklistOf(row)?.map(({ title, status }) => `${title}:${status}`));

    use("A", "TaskCreate", { subject: "A" });
    use("B", "TaskCreate", { subject: "B" });
    answer("B", { task: { id: "2" } });
    use("start", "TaskUpdate", { taskId: "2", status: "in_progress" });
    use("work", "Read", {});
    emit(tool("work"));
    expect(finishFirst).toThrow("编号 1 不在清单里");
    expect(steps()).toEqual([]);

    answer("A", output);
    expect(steps().at(-1)).toEqual(listed);
    expect(checklistRows().at(-1)?.meta?.activity).toEqual([{ stepId: "2", from: "work", to: null }]);
    finishFirst();
    expect(steps().at(-1)).toEqual(done);
  });

  it("answers numbered commands for listed steps while a later create is held", () => {
    const claude = createClaudeChecklistState();
    const steps = () => checklistOf(checklistRows().at(-1)!)?.map(({ title, status }) => `${title}:${status}`);
    ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles: ["Old"] });
    for (const id of ["A", "B"]) claudeChecklistFromToolUse(claude, { uuid: id, toolUseId: id, name: "TaskCreate", input: { subject: id }, at: now }).forEach(emit);
    claudeChecklistFromToolResult(claude, { uuid: "b", toolUseId: "B", output: { task: { id: "2" } }, at: now }).forEach(emit);
    expect(() => ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 2 })).toThrow("编号 2 不在清单里");
    ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
    expect(steps()).toEqual(["Old:completed"]);
    claudeChecklistFromToolResult(claude, { uuid: "a", toolUseId: "A", output: { task: { id: "1" } }, at: now }).forEach(emit);
    expect(steps()).toEqual(["Old:completed", "A:pending", "B:pending"]);
  });

  it.each(["age", "count"])("applies a status-only update after PM history is pruned by %s", (limit) => {
    const retention = createDbTableRetention(createLedgerContext(db, { now: () => now }));
    const claude = createClaudeChecklistState();
    claudeChecklistFromToolUse(claude, { uuid: "use", toolUseId: "create", name: "TaskCreate", input: { subject: "Read probe" }, at: now });
    claudeChecklistFromToolResult(claude, { uuid: "result", toolUseId: "create", output: { task: { id: "1" } }, at: now }).forEach(emit);
    expect(checklistRows().map(checklistOf)).toMatchObject([[{ id: "1", title: "Read probe", status: "pending" }]]);

    if (limit === "age") {
      now += PM_TOOL_MESSAGE_RETENTION_MS + 1;
    } else {
      for (let i = 0; i < PM_TOOL_MESSAGES_MAX_PER_CONV; i++) emit(tool(`read-${i}`));
    }
    expect(retention.purgePmToolMessagesBatch(now, 10)).toEqual({ rows: 1, more: false });
    expect(checklistRows()).toEqual([]);

    claudeChecklistFromToolUse(claude, { uuid: "use", toolUseId: "start", name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, at: now }).forEach(emit);
    expect(checklistRows().map(checklistOf)).toMatchObject([[{ id: "1", title: "Read probe", status: "in_progress" }]]);
  });

  it("keeps one baseline per session and deletes it when the archived PM is purged", () => {
    setChecklist("first", first);
    setChecklist("finish", { kind: "merge", items: [{ id: "step", status: "completed" }] });
    expect(db.all("SELECT session_id FROM session_checklists")).toEqual([{ session_id: pm.sessionId }]);
    emit({ type: "turn.ended", messageIds: [], at: now, ok: true, interrupted: false, durationMs: 1 });
    expect(db.all("SELECT session_id FROM session_checklist_turns")).toEqual([{ session_id: pm.sessionId }]);

    ledger.archivePm(pm.pm.id);
    expect(ledger.purgeExpiredArchivedPms(now + PM_ARCHIVE_RETENTION_MS)).toEqual([pm.pm.id]);
    expect(db.all("SELECT session_id FROM session_checklists")).toEqual([]);
    expect(db.all("SELECT session_id FROM session_checklist_turns")).toEqual([]);
  });

  it("clears the baseline when a session ends and keeps its history", () => {
    setChecklist("first", first);
    createSessionStore(db).update(pm.sessionId, { status: "ended" });
    setChecklist("late", first);
    expect(db.all("SELECT session_id FROM session_checklists")).toEqual([]);
    expect(checklistRows().map(checklistOf)).toMatchObject([[{ title: "Read probe", status: "in_progress" }]]);
  });

  it("does not log a todo tool, preview, or result as Worker process", () => {
    const folder = join(dir, "project");
    mkdirSync(folder);
    ledger.hubCall(pm.sessionId, "project.create", { folder });
    const { worker } = ledger.hubCall(pm.sessionId, "worker.start", {
      title: "Read probe", task: "Check the probe.", vendor: "claude", noWorktree: true,
    }).data;
    const workerSession = db.get<{ id: number; conversation_id: number }>("SELECT id, conversation_id FROM agent_sessions WHERE worker_id = ?", worker.id)!;
    const send = (event: DriverEvent) => ledger.applyDriverEvent(workerSession.id, event);
    send({ type: "turn.started", at: now });
    send({ type: "agent.tool_preview", name: "TaskUpdate", at: now });
    send(tool("todo", { pending: true }, "TaskUpdate"));
    send({ type: "agent.tool_running", toolUseId: "todo", at: now });
    send({ type: "agent.tool_result", toolUseIds: ["todo"], at: now });
    expect(ledger.snapshot().sessions.find(({ sessionId }) => sessionId === workerSession.id)?.step).toEqual({ type: "thinking" });

    send({ type: "agent.checklist", uuid: "worker-list", update: first, at: now });
    send(tool("real"));
    send({ type: "agent.tool_result", toolUseIds: ["todo", "real"], at: now });
    expect(ledger.messagesBefore(workerSession.conversation_id, Number.MAX_SAFE_INTEGER).messages.filter((m) => m.sender === "agent")
      .map(({ kind }) => kind)).toEqual(["checklist", "tool"]);
    expect(db.all(
      "SELECT tt.tool_use_id, tt.status FROM turn_tools tt JOIN turns t ON t.id = tt.turn_id WHERE t.session_id = ?",
      workerSession.id,
    )).toEqual([{ tool_use_id: "real", status: "done" }]);
  });
});

describe("live action timing", () => {
  it("orients the clock to execution and keeps the other tool's time after a parallel result", () => {
    emit(tool("first", { startedAt: now - 400 }, "Bash"));
    expect(live()?.stepStartedAt).toBe(now - 400);
    const firstStart = now - 400;
    advance(100);
    emit(tool("second", { pending: true }));
    expect(live()).toMatchObject({ step: { name: "Bash" }, stepStartedAt: firstStart });
    advance(100);
    emit({ type: "agent.tool_running", toolUseId: "second", at: now });
    expect(live()).toMatchObject({ step: { name: "Read" }, stepStartedAt: now });
    advance(100);
    emit({ type: "agent.tool_result", toolUseIds: ["second"], at: now });
    expect(live()).toMatchObject({ step: { name: "Bash" }, stepStartedAt: firstStart });
  });

  it("resets clocks by action, preserves the held clock, and ignores lastEventAt", () => {
    emit({ type: "turn.started", at: now });
    const thinkingAt = now;
    advance(10);
    emit({ type: "agent.thinking", uuid: "thinking", at: now });
    expect(live()?.stepStartedAt).toBe(thinkingAt);
    emit({ type: "agent.text_delta", delta: "I will check.", at: now });
    expect(live()?.stepStartedAt).toBe(now);

    advance(10);
    emit(tool("waiting", { pending: true }));
    expect(live()?.stepStartedAt).toBeNull();
    advance(10);
    emit({ type: "agent.tool_running", toolUseId: "waiting", at: now });
    const executionAt = now;
    createSessionStore(db).update(pm.sessionId, { lastEventAt: now + 1_000 });
    expect(live()?.stepStartedAt).toBe(executionAt);

    advance(10);
    emit({ type: "agent.tool_result", toolUseIds: ["waiting"], at: now });
    expect(live()?.stepStartedAt).toBe(executionAt);
    advance(MIN_TOOL_STEP_VISIBLE_MS);
    expect(live()).toMatchObject({ step: { type: "thinking" }, stepStartedAt: now });
    emit({ type: "turn.ended", at: now, messageIds: [], ok: true, interrupted: false, durationMs: 1 });
    expect(live()).toMatchObject({ activity: "idle", step: null, stepStartedAt: null });
  });
});

describe("checklist messages per turn", () => {
  it("keeps a repeated title checked off until the turn ends, even across a ledger restart", () => {
    const setSteps = (uuid: string, status: "pending" | "completed", extraTitle?: string) => setChecklist(uuid, {
      kind: "replace",
      items: [
        { id: null, title: "Run tests", status },
        { id: null, title: "Read logs", status: "completed" },
        ...(extraTitle ? [{ id: null, title: extraTitle, status: "completed" as const }] : []),
      ],
    });
    const end = () => emit({ type: "turn.ended", messageIds: [], at: now, ok: true, interrupted: false, durationMs: 1 });
    const latest = () => checklistOf(checklistRows().at(-1)!)?.map(({ title, status }) => [title, status]);

    setSteps("first", "completed");
    end();
    setSteps("repeat", "pending");
    expect(latest()).toEqual([["Run tests", "pending"]]);

    ledger.close();
    ledger = createLedger(db, { now: () => now, pmHomeRoot: join(dir, "state", "pm-home"), dataHome: join(dir, "state"), userHome: dir });
    setSteps("complete", "completed");
    expect(latest()).toEqual([["Run tests", "completed"]]);

    end();
    setSteps("third", "completed", "Review results");
    expect(latest()).toEqual([["Review results", "completed"]]);
  });

  it.each([
    { unfinished: false, interrupted: false },
    { unfinished: true, interrupted: false },
    { unfinished: true, interrupted: true },
  ])("keeps unfinished work and drops old completed items ($unfinished, interrupted: $interrupted)", ({ unfinished, interrupted }) => {
    setChecklist("first", { kind: "replace", items: [
      { id: "a", title: "First step", status: "completed" },
      { id: "b", title: "Second step", status: "completed" },
      { id: "c", title: "Third step", status: unfinished ? "pending" : "completed" },
    ] });
    emit({ type: "turn.ended", messageIds: [], at: now, ok: !interrupted, interrupted, durationMs: 1 });
    emit({ type: "turn.started", at: now });
    setChecklist("second", { kind: "merge", items: [
      ...(unfinished ? [{ id: "c", status: "completed" as const }] : []),
      { id: "d", title: "New step", status: "in_progress" },
    ] });
    const [firstTurn, secondTurn] = checklistRows().map(checklistOf);
    expect(firstTurn?.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(secondTurn?.map(({ id, title, status }) => ({ id, title, status }))).toEqual([
      ...(unfinished ? [{ id: "c", title: "Third step", status: "completed" }] : []),
      { id: "d", title: "New step", status: "in_progress" },
    ]);
  });
});
