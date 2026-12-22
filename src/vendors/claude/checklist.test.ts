import { describe, expect, it } from "vitest";
import { progressFrames } from "../../../test/fixtures/progress/load.ts";
import { applyChecklistUpdate, type ChecklistItem } from "../../shared/checklist.ts";
import type { AgentChecklistEvent } from "../../shared/driver.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { claudeChecklistFromToolResult, claudeChecklistFromToolUse, createClaudeChecklistState, endClaudeChecklistTurn } from "./checklist.ts";
import { parseAssistant, parseToolResults } from "./protocol.ts";

type Frame = Record<string, unknown>;

function session(items: ChecklistItem[] = []) {
  const state = createClaudeChecklistState();
  let list = items;
  let clock = 0;
  const record = (events: AgentChecklistEvent[]) => {
    for (const { update } of events) list = applyChecklistUpdate(list, update);
    return events;
  };
  const call = (id: string, name: string, input: object) =>
    record(claudeChecklistFromToolUse(state, { uuid: `use-${id}`, toolUseId: id, name, input, at: ++clock }));
  const answer = (id: string, output: unknown) =>
    record(claudeChecklistFromToolResult(state, { uuid: `result-${id}`, toolUseId: id, output, at: ++clock }));
  return {
    state,
    create: (id: string, subject = id) => call(id, "TaskCreate", { subject }),
    update: (id: string, taskId: string, input: object) => call(id, "TaskUpdate", { taskId, ...input }),
    todos: (id: string, ...titles: string[]) => call(id, "TodoWrite", { todos: titles.map((content) => ({ content, status: "pending" })) }),
    confirm: (id: string, taskId: string) => answer(id, { task: { id: taskId } }),
    answer,
    tool: (id: string, name = "Read") => call(id, name, {}),
    end: () => record(endClaudeChecklistTurn(state)),
    shown: () => list.map(({ id, title, status }) => `${id}:${title}:${status}`),
  };
}

const known = (id: string): ChecklistItem => ({ id, title: "Old", activeTitle: null, status: "pending" });

describe("Claude checklist", () => {
  it("replays the requested and confirmed TodoWrite lists", () => {
    const state = createClaudeChecklistState();
    const frames = progressFrames<Frame>("claude-todowrite.live.jsonl");
    const updates = frames.flatMap((frame) => {
      if (frame.type === "assistant") {
        return parseAssistant(frame, "", 0).flatMap((event) => event.type === "agent.tool" ? claudeChecklistFromToolUse(state, event) : []);
      }
      return parseToolResults(frame, 0)?.toolUseIds.flatMap((toolUseId) =>
        claudeChecklistFromToolResult(state, { uuid: "result", toolUseId, output: frame.tool_use_result, at: 0 })) ?? [];
    }).map((event) => event.update);
    expect(updates).toHaveLength(6);
    expect(updates[0]).toMatchObject({
      kind: "replace",
      items: expect.arrayContaining([expect.objectContaining({ title: "Read probe", activeTitle: "Reading probe", status: "in_progress" })]),
    });
    expect(updates[1]).toEqual(updates[0]);
    expect(updates[5]).toEqual(updates[4]);
    expect(claudeChecklistFromToolResult(state, {
      uuid: "result", toolUseId: "unknown", output: { newTodos: [{ content: "Other tool", status: "pending" }] }, at: 0,
    })).toEqual([]);
  });

  it("uses the confirmed task id, applies partial changes, and removes deleted tasks", () => {
    const s = session();
    expect(s.create("call", "Read")).toEqual([]);
    expect(s.confirm("different", "7")).toEqual([]);
    expect(s.confirm("call", "1")).toEqual([{ type: "agent.checklist", uuid: "result-call:call", at: 3, update: {
      kind: "merge", items: [{ id: "1", title: "Read", activeTitle: null, status: "pending" }],
    } }]);
    expect(s.state.pending.size).toBe(0);
    expect(s.update("start", "1", { status: "in_progress" })).toEqual([{ type: "agent.checklist", uuid: "use-start:start", at: 4, update: {
      kind: "merge", items: [{ id: "1", status: "in_progress" }],
    } }]);
    expect(s.update("drop", "1", { status: "deleted" }).map((event) => event.update)).toEqual([{ kind: "remove", ids: ["1"] }]);
  });

  it("releases confirmations in call order with their own uuid and time", () => {
    const s = session();
    for (const id of ["A", "B", "C"]) s.create(id);
    expect(s.confirm("C", "3")).toEqual([]);
    expect(s.confirm("B", "2")).toEqual([]);
    expect(s.confirm("A", "1").map(({ uuid, at }) => [uuid, at])).toEqual([["result-A:A", 6], ["result-B:B", 5], ["result-C:C", 4]]);
    expect(s.shown()).toEqual(["1:A:pending", "2:B:pending", "3:C:pending"]);
    expect(s.confirm("B", "2")).toEqual([]);
  });

  it("keeps two creates with the same title apart", () => {
    const s = session();
    s.create("first", "Same");
    s.create("second", "Same");
    s.confirm("second", "2");
    s.confirm("first", "1");
    expect(s.shown()).toEqual(["1:Same:pending", "2:Same:pending"]);
  });

  it.each([["an error text", "Error: denied"], ["no result data", undefined]])("a create that ends with %s releases the ones behind it", (_, output) => {
    const s = session();
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    expect(s.answer("A", output)).toHaveLength(1);
    expect(s.shown()).toEqual(["2:B:pending"]);
  });

  it("releases confirmed creates at the end of a turn and ignores results that arrive later", () => {
    const s = session();
    for (const id of ["A", "B", "C"]) s.create(id);
    s.confirm("B", "2");
    s.update("start", "2", { status: "in_progress" });
    expect(s.end()).toHaveLength(1);
    expect(s.shown()).toEqual(["2:B:in_progress"]);
    expect(s.confirm("A", "1")).toEqual([]);
    s.create("D");
    s.confirm("D", "4");
    expect(s.shown()).toEqual(["2:B:in_progress", "4:D:pending"]);
  });

  it("applies updates sent before a create is released right after it", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.update("early", "1", { status: "in_progress" });
    s.confirm("B", "2");
    expect(s.update("rename", "2", { subject: "B2", status: "in_progress" })).toEqual([]);
    expect(s.update("finish", "2", { status: "completed" })).toEqual([]);
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:in_progress", "2:B2:completed"]);
  });

  it("does not bring back a task deleted before its create is released", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    s.update("drop", "2", { status: "deleted" });
    s.update("late", "2", { subject: "B2", status: "pending" });
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending"]);
  });

  it("updates earlier tasks at once while creates are outstanding, without inventing unknown ones", () => {
    const s = session([known("9")]);
    s.create("A");
    s.update("old", "9", { subject: "Old renamed", status: "in_progress" });
    expect(s.shown()).toEqual(["9:Old renamed:in_progress"]);
    s.update("unknown", "1", { subject: "A2", status: "in_progress" });
    expect(s.shown()).toEqual(["9:Old renamed:in_progress"]);
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["9:Old renamed:in_progress", "1:A2:in_progress"]);
  });

  it("binds an update only to creates already sent when it arrived", () => {
    const s = session();
    s.create("A");
    s.update("stray", "2", { status: "deleted" });
    s.update("stray", "3", { status: "completed" });
    s.create("B");
    s.create("C");
    s.update("start", "2", { status: "in_progress" });
    s.confirm("C", "3");
    s.confirm("A", "1");
    s.confirm("B", "2");
    expect(s.shown()).toEqual(["1:A:pending", "2:B:in_progress", "3:C:pending"]);
  });

  it("does not publish a task deleted before its own confirmation", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.update("drop", "2", { status: "deleted" });
    s.confirm("B", "2");
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending"]);
  });

  it("publishes a held step with the tools that ran while it was in progress", () => {
    const s = session([known("9")]);
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    s.tool("before");
    s.update("start", "2", { status: "in_progress" });
    s.tool("list", "TaskList");
    s.tool("first");
    s.tool("second");
    s.update("pause", "2", { status: "pending" });
    s.tool("idle");
    s.update("resume", "2", { status: "in_progress" });
    s.tool("third");
    expect(s.shown()).toEqual(["9:Old:pending"]);
    expect(s.confirm("A", "1").map((event) => event.activity)).toEqual([
      undefined, [{ stepId: "2", from: "first", to: "idle" }, { stepId: "2", from: "third", to: null }],
    ]);
    expect(s.shown()).toEqual(["9:Old:pending", "1:A:pending", "2:B:in_progress"]);
  });

  it("keeps the work of held steps with the same title apart", () => {
    const s = session();
    s.create("A");
    s.create("first", "Same");
    s.create("second", "Same");
    s.confirm("second", "3");
    s.confirm("first", "2");
    s.update("start", "2", { status: "in_progress" });
    s.tool("one");
    s.update("finish", "2", { status: "completed" });
    s.update("start", "3", { status: "in_progress" });
    s.tool("two");
    expect(s.confirm("A", "1").flatMap((event) => event.activity ?? [])).toEqual([
      { stepId: "2", from: "one", to: "two" }, { stepId: "3", from: "two", to: null },
    ]);
    expect(s.shown()).toEqual(["1:A:pending", "2:Same:completed", "3:Same:in_progress"]);
  });

  it("a whole-list update cuts off earlier creates and leads later ones", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    s.todos("list", "X", "Y");
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["t:X:X:pending", "t:Y:Y:pending"]);
    s.create("C");
    s.confirm("C", "3");
    s.answer("list", { newTodos: [{ content: "Y", status: "pending" }, { content: "X", status: "pending" }] });
    expect(s.shown()).toEqual(["t:Y:Y:pending", "t:X:X:pending", "3:C:pending"]);
  });

  it("bounds outstanding calls, remembered tasks and tool ranges, and gives up on the oldest unresolved create first", () => {
    const s = session();
    const ids = Array.from({ length: CHECKLIST_PENDING_CALLS_MAX }, (_, i) => `c${i}`);
    for (const id of ids) s.create(id);
    s.confirm("c1", "1");
    for (let i = 0; i <= CHECKLIST_MAX_ITEMS; i++) {
      s.update("start", "1", { status: "in_progress" });
      s.tool(`run-${i}`);
      s.update("pause", "1", { status: "pending" });
      s.tool(`idle-${i}`);
      s.update("stray", `unknown-${i}`, { status: "completed" });
    }
    for (const call of s.state.pending.values()) expect(call.kind === "create" ? call.tasks.size : 0).toBeLessThanOrEqual(CHECKLIST_MAX_ITEMS);
    expect(s.shown()).toEqual([]);
    const events = s.create("next");
    expect(events).toHaveLength(1);
    expect(events[0]?.activity).toHaveLength(CHECKLIST_MAX_ITEMS);
    expect(events[0]?.activity?.at(-1)).toEqual({ stepId: "1", from: `run-${CHECKLIST_MAX_ITEMS}`, to: `idle-${CHECKLIST_MAX_ITEMS}` });
    expect([...s.state.pending.keys()]).toEqual([...ids.slice(2), "next"]);
    expect(s.confirm("c0", "lost")).toEqual([]);
    expect(s.shown()).toEqual(["1:c1:pending"]);
  });

  it("ignores whitespace-only TaskUpdate subjects and clears activeTitle on explicit null", () => {
    const s = session([{ id: "1", title: "Read", activeTitle: "Reading", status: "in_progress" }]);
    const [event] = s.update("u1", "1", { subject: "   ", activeForm: null, status: "completed" });
    expect(event?.update).toEqual({ kind: "merge", items: [{ id: "1", activeTitle: null, status: "completed" }] });
    expect(s.shown()).toEqual(["1:Read:completed"]);
  });
});
