import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECKLIST_PENDING_CALLS_MAX, checklistOf, MIN_TOOL_STEP_VISIBLE_MS, PM_ARCHIVE_RETENTION_MS, PM_TOOL_MESSAGE_RETENTION_MS, PM_TOOL_MESSAGES_MAX_PER_CONV, type ChecklistUpdate, type Change, type DriverEvent } from "../../shared/index.ts";
import { replyIdOf } from "../../shared/turn-reply.ts";
import { claudeChecklistFromToolUse, claudeChecklistOutcome } from "../../vendors/claude/checklist.ts";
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
  ledger = createLedger(db, { osSandboxed: () => true, now: () => now, pmHomeRoot: join(dir, "state", "pm-home"), dataHome: join(dir, "state"), userHome: dir });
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

/** Feeds one Claude tool call or result through the adapter in the order the driver uses. */
const call = (toolUseId: string, name: string, input: object) =>
  [...claudeChecklistFromToolUse({ uuid: `use-${toolUseId}`, toolUseId, name, input, at: now }), tool(toolUseId, {}, name)].forEach(emit);
const answer = (toolUseId: string, output: unknown) => {
  const checklist = claudeChecklistOutcome(output);
  emit({ type: "agent.tool_result", toolUseIds: [toolUseId], at: now, ...(checklist && { checklist }) });
};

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
    const finishFirst = () => ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
    const steps = () => checklistRows().map((row) => checklistOf(row)?.map(({ title, status }) => `${title}:${status}`));

    call("A", "TaskCreate", { subject: "A" });
    call("B", "TaskCreate", { subject: "B" });
    answer("B", { task: { id: "2" } });
    call("start", "TaskUpdate", { taskId: "2", status: "in_progress" });
    call("work", "Read", {});
    expect(finishFirst).toThrow("编号 1 不在清单里");
    expect(steps()).toEqual([]);

    answer("A", output);
    expect(steps().at(-1)).toEqual(listed);
    expect(checklistRows().at(-1)?.meta?.activity).toEqual([{ stepId: "2", from: "work", to: null }]);
    finishFirst();
    expect(steps().at(-1)).toEqual(done);
  });

  it("answers numbered commands for listed steps while a later create is held", () => {
    const steps = () => checklistOf(checklistRows().at(-1)!)?.map(({ title, status }) => `${title}:${status}`);
    ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles: ["Old"] });
    for (const id of ["A", "B"]) call(id, "TaskCreate", { subject: id });
    answer("B", { task: { id: "2" } });
    expect(() => ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 2 })).toThrow("编号 2 不在清单里");
    ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
    expect(steps()).toEqual(["Old:completed"]);
    answer("A", { task: { id: "1" } });
    expect(steps()).toEqual(["Old:completed", "A:pending", "B:pending"]);
  });

  describe("a list replaced while creates are unanswered", () => {
    const list = () => checklistOf(checklistRows().at(-1)!)?.map(({ title, status }) => `${title}:${status}`);
    const set = (...titles: string[]) => ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles });
    const requestTwo = () => {
      for (const id of ["A", "B"]) call(id, "TaskCreate", { subject: id });
      answer("B", { task: { id: "2" } });
      call("start", "TaskUpdate", { taskId: "2", status: "in_progress" });
      call("work", "Read", {});
    };
    const confirmFirst = () => answer("A", { task: { id: "1" } });
    const exit = () => emit({ type: "session.exited", reason: "crash", exitCode: 1, signal: null, hadResult: false, messageIds: [], at: now });
    const end = () => emit({ type: "turn.ended", messageIds: [], at: now, ok: true, interrupted: false, durationMs: 1 });

    it.each([
      { name: "is confirmed", settle: (id: string) => answer(id, { task: { id: id === "A" ? "1" : "3" } }) },
      { name: "fails", settle: (id: string) => answer(id, "Error: denied") },
      { name: "is unanswered when the turn ends", settle: end },
      { name: "is unanswered when the process exits", settle: exit },
    ])("the new list stays alone and the old one is complete when the earlier create $name", ({ settle }) => {
      requestTwo();
      settle("A");
      expect(list()?.at(-1)).toBe("B:in_progress");
      set("New");
      expect(list()).toEqual(["New:in_progress"]);

      for (const id of ["C", "D"]) call(id, "TaskCreate", { subject: id });
      answer("D", { task: { id: "4" } });
      set("Newer");
      settle("C");
      expect(list()).toEqual(["Newer:in_progress"]);
      expect(checklistRows().at(-1)?.meta).not.toHaveProperty("activity");
    });

    it.each([
      ["another list call", () => call("todos", "TodoWrite", { todos: [{ content: "New", status: "in_progress" }] })],
      ["a vendor plan", () => setChecklist("plan", { kind: "replace", items: [{ id: null, title: "New", status: "in_progress" }] })],
    ])("treats %s like a command", (_, replace) => {
      requestTwo();
      replace();
      confirmFirst();
      expect(list()).toEqual(["New:in_progress"]);
    });

    it("counts a replacement that changes nothing visible", () => {
      set("Same");
      requestTwo();
      set("Same");
      confirmFirst();
      expect(checklistRows().map((row) => checklistOf(row)?.map(({ title }) => title))).toEqual([["Same"]]);
    });

    it("drops a whole-list result requested before the command", () => {
      const todos = [{ content: "Old", status: "in_progress" }];
      call("todos", "TodoWrite", { todos });
      set("New");
      answer("todos", { newTodos: todos });
      expect(list()).toEqual(["New:in_progress"]);
    });

    it("lists steps requested after the command in order, with their own work only", () => {
      requestTwo();
      set("New");
      ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 1 });
      for (const id of ["C", "D"]) call(id, "TaskCreate", { subject: id });
      answer("D", { task: { id: "4" } });
      call("start-D", "TaskUpdate", { taskId: "4", status: "in_progress" });
      call("work-D", "Read", {});
      confirmFirst();
      expect(list()).toEqual(["New:completed"]);
      answer("C", { task: { id: "3" } });
      expect(list()).toEqual(["New:completed", "C:pending", "D:in_progress"]);
      expect(checklistRows().at(-1)?.meta?.activity).toEqual([{ stepId: "4", from: "work-D", to: null }]);
    });

    it.each([["start", "in_progress"], ["done", "completed"], ["cancel", "cancelled"]] as const)("keeps held steps after `%s`", (kind, status) => {
      set("First", "Second");
      requestTwo();
      ledger.hubCall(pm.sessionId, "checklist", { kind, position: 2 });
      confirmFirst();
      expect(list()?.slice(1)).toEqual([`Second:${status}`, "A:pending", "B:in_progress"]);
    });

    it("keeps held steps after a command that is rejected or belongs to another session", () => {
      requestTwo();
      expect(() => ledger.hubCall(pm.sessionId, "checklist", { kind: "done", position: 9 })).toThrow("编号 9 不在清单里");
      const other = ledger.createPm({ name: "Other", persona: "" });
      ledger.hubCall(other.sessionId, "checklist", { kind: "set", titles: ["New"] });
      confirmFirst();
      expect(list()).toEqual(["A:pending", "B:in_progress"]);
    });
  });

  it.each([
    ["the turn ends", (): DriverEvent => ({ type: "turn.ended", messageIds: [], at: now, ok: true, interrupted: false, durationMs: 1 })],
    ["the process exits", (): DriverEvent => ({ type: "session.exited", reason: "crash", exitCode: 1, signal: null, hadResult: false, messageIds: [], at: now })],
  ])("lists a confirmed step inside the turn when %s before an earlier create answers", (_, ending) => {
    emit({ type: "turn.started", at: now });
    for (const id of ["A", "B"]) call(id, "TaskCreate", { subject: id });
    answer("B", { task: { id: "2" } });
    expect(checklistRows()).toEqual([]);
    emit(ending());
    const [row] = checklistRows();
    expect(checklistOf(row!)).toMatchObject([{ id: "2", title: "B", status: "pending" }]);
    expect(db.get("SELECT status, first_output_id AS first, last_output_id AS last FROM turns WHERE session_id = ?", pm.sessionId))
      .toEqual({ status: "ended", first: row!.id, last: row!.id });
    answer("A", { task: { id: "1" } });
    expect(checklistRows()).toHaveLength(1);
  });

  describe("who was answered when a turn ends with unlisted steps", () => {
    const question = () => {
      const { messageId } = ledger.postUserMessage({ conversationId: pm.conversation.id, clientId: `question-${now++}`, text: "Question" });
      emit({ type: "message.delivered", messageIds: [messageId], at: now });
      emit({ type: "message.processing", messageIds: [messageId], at: now });
      return messageId;
    };
    const say = (text: string) => emit({ type: "agent.text", uuid: text, text, at: now });
    const update = (key: string, status: string) => call(`${key}-${now++}`, "TaskUpdate", { taskId: "2", status });
    const set = () => ledger.hubCall(pm.sessionId, "checklist", { kind: "set", titles: ["New"] });
    const end = (result: { ok?: boolean; interrupted?: boolean } = {}) =>
      emit({ type: "turn.ended", messageIds: [], at: now, ok: false, interrupted: false, durationMs: 1, ...result });
    const pageOf = () => ledger.messagesBefore(pm.conversation.id, Number.MAX_SAFE_INTEGER);
    const outcomeOf = (id: number) => {
      const message = ledger.getMessage(id)!;
      return [message.status, pageOf().messages.find((m) => m.id === replyIdOf(message))?.text ?? null];
    };
    const steps: Record<string, () => void> = {
      "confirm A": () => answer("A", { task: { id: "1" } }),
      "confirm B": () => answer("B", { task: { id: "2" } }),
      "A fails": () => answer("A", "Error: denied"),
      "start B": () => update("start", "in_progress"),
      "delete B": () => update("drop", "deleted"),
      "fill the call limit": () => {
        for (let n = 1; n < CHECKLIST_PENDING_CALLS_MAX; n++) call(`filler-${n}`, "TaskCreate", { subject: `Filler ${n}` });
      },
      tool: () => call("read", "Read", {}),
      set,
      first: () => say("first"),
      second: () => say("second"),
    };

    it.each([
      { after: ["confirm B", "first"], expected: [["replied", "first"]] },
      { after: ["confirm B", "first", "A fails"], expected: [["replied", "first"]] },
      { after: ["confirm B", "first", "fill the call limit"], expected: [["replied", "first"]] },
      { after: ["confirm B", "first", "ask"], expected: [["replied", "first"], ["failed", null]] },
      { after: ["confirm B", "first", "A fails", "ask"], expected: [["replied", "first"], ["failed", null]] },
      { after: ["confirm B", "first", "ask", "A fails"], expected: [["replied", "first"], ["failed", null]] },
      { after: ["confirm B", "first", "ask", "second"], expected: [["replied", "second"], ["replied", "second"]] },
      { after: ["first", "confirm B", "second"], expected: [["replied", "second"]] },
      { after: ["confirm B", "start B", "first", "start B"], expected: [["replied", "first"]] },
      { after: ["confirm B", "first", "start B", "second"], expected: [["replied", "second"]] },
      { after: ["confirm B"], expected: [["failed", null]] },
      { after: ["first", "confirm B"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "confirm A"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "start B"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "delete B"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "tool"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "A fails", "tool"], expected: [["failed", null]] },
      { after: ["confirm B", "first", "set"], expected: [["failed", null]] },
      { before: set, after: ["confirm B", "first", "set"], expected: [["failed", null]] },
    ])("a failed turn after $after settles its questions as $expected", ({ before, after, expected }) => {
      const asked = [question()];
      before?.();
      for (const id of ["A", "B"]) call(id, "TaskCreate", { subject: id });
      for (const step of after) {
        if (step === "ask") asked.push(question());
        else steps[step]!();
      }
      end();
      expect(asked.map(outcomeOf)).toEqual(expected);
      const { messages, turns } = pageOf();
      expect(turns?.at(-1)?.lastOutputId).toBe(messages.findLast((message) => message.sender === "agent")?.id);
    });

    it.each([
      { result: { ok: true }, expected: ["replied", "first"] },
      { result: { interrupted: true }, expected: ["stopped", null] },
    ])("keeps the usual outcome for $result", ({ result, expected }) => {
      const id = question();
      for (const key of ["A", "B"]) call(key, "TaskCreate", { subject: key });
      steps["confirm B"]!();
      say("first");
      end(result);
      expect(outcomeOf(id)).toEqual(expected);
      expect(checklistOf(pageOf().messages.at(-1)!)?.map(({ title }) => title)).toEqual(["B"]);
    });

    it("keeps the steps and the reply when the first attempt to settle the turn is rolled back", () => {
      const id = question();
      for (const key of ["A", "B"]) call(key, "TaskCreate", { subject: key });
      steps["confirm B"]!();
      say("first");
      db.exec("CREATE TRIGGER fail_reply BEFORE UPDATE OF status ON messages WHEN NEW.status = 'replied' BEGIN SELECT RAISE(ABORT, 'injected'); END");
      const report = vi.spyOn(console, "error").mockImplementation(() => {});
      end();
      expect(checklistRows()).toEqual([]);
      expect(ledger.getMessage(id)?.status).toBe("processing");
      expect(report).toHaveBeenCalled();
      report.mockRestore();
      db.exec("DROP TRIGGER fail_reply");
      advance(60_000);
      expect(outcomeOf(id)).toEqual(["replied", "first"]);
      expect(checklistRows().map((row) => checklistOf(row)?.map(({ title }) => title))).toEqual([["B"]]);
    });
  });

  it.each(["age", "count"])("applies a status-only update after PM history is pruned by %s", (limit) => {
    const retention = createDbTableRetention(createLedgerContext(db, { now: () => now }));
    call("create", "TaskCreate", { subject: "Read probe" });
    answer("create", { task: { id: "1" } });
    expect(checklistRows().map(checklistOf)).toMatchObject([[{ id: "1", title: "Read probe", status: "pending" }]]);

    if (limit === "age") {
      now += PM_TOOL_MESSAGE_RETENTION_MS + 1;
    } else {
      for (let i = 0; i < PM_TOOL_MESSAGES_MAX_PER_CONV; i++) emit(tool(`read-${i}`));
    }
    expect(retention.purgePmToolMessagesBatch(now, 10)).toEqual({ rows: 1, more: false });
    expect(checklistRows()).toEqual([]);

    call("start", "TaskUpdate", { taskId: "1", status: "in_progress" });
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
