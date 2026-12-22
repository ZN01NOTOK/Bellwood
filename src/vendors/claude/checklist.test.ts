import { describe, expect, it } from "vitest";
import { progressFrames } from "../../../test/fixtures/progress/load.ts";
import { applyChecklistUpdate, type ChecklistItem, type ChecklistUpdate } from "../../shared/checklist.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { claudeChecklistFromToolResult, claudeChecklistFromToolUse, createClaudeChecklistState } from "./checklist.ts";
import { parseAssistant, parseToolResults } from "./protocol.ts";

type Frame = Record<string, unknown>;

function session(items: ChecklistItem[] = []) {
  const state = createClaudeChecklistState();
  let list = items;
  const record = (update: ChecklistUpdate | null) => {
    if (update !== null) list = applyChecklistUpdate(list, update);
    return update;
  };
  const call = (toolUseId: string, name: string, input: object) => record(claudeChecklistFromToolUse(state, { toolUseId, name, input }));
  const answer = (id: string, output: unknown) => record(claudeChecklistFromToolResult(state, id, output));
  return {
    state,
    answer,
    create: (...ids: string[]) => ids.forEach((id) => call(id, "TaskCreate", { subject: id })),
    confirm: (id: string, taskId: string) => answer(id, { task: { id: taskId } }),
    update: (taskId: string, input: object) => call("update", "TaskUpdate", { taskId, ...input }),
    todos: (id: string, ...titles: string[]) => call(id, "TodoWrite", { todos: titles.map((content) => ({ content, status: "pending" })) }),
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
        return parseAssistant(frame, "", 0).flatMap((event) => event.type === "agent.tool" ? [claudeChecklistFromToolUse(state, event)] : []);
      }
      const result = parseToolResults(frame, 0);
      return result?.toolUseIds.map((id) => claudeChecklistFromToolResult(state, id, frame.tool_use_result)) ?? [];
    }).filter((update) => update !== null);
    expect(updates).toHaveLength(6);
    expect(updates[0]).toMatchObject({
      kind: "replace",
      items: expect.arrayContaining([expect.objectContaining({ title: "Read probe", activeTitle: "Reading probe", status: "in_progress" })]),
    });
    expect(updates[1]).toEqual(updates[0]);
    expect(updates[5]).toEqual(updates[4]);
    expect(claudeChecklistFromToolResult(state, "unknown", { newTodos: [{ content: "Other tool", status: "pending" }] })).toBeNull();
  });

  it("uses the confirmed task id, applies partial changes, and removes deleted tasks", () => {
    const state = createClaudeChecklistState();
    const create = { name: "TaskCreate", input: { subject: "Read", activeForm: "Reading" }, toolUseId: "call" };
    expect(claudeChecklistFromToolUse(state, create)).toBeNull();
    expect(claudeChecklistFromToolResult(state, "different", { task: { id: "7" } })).toBeNull();
    expect(claudeChecklistFromToolResult(state, "call", { task: { id: "1" } })).toEqual({
      kind: "merge", items: [{ id: "1", title: "Read", activeTitle: "Reading", status: "pending" }],
    });
    expect(state.pending.size).toBe(0);
    const update = { name: "TaskUpdate", toolUseId: "update", input: { taskId: "1", status: "in_progress" } };
    expect(claudeChecklistFromToolUse(state, update)).toEqual({ kind: "merge", items: [{ id: "1", status: "in_progress" }] });
    expect(claudeChecklistFromToolUse(state, { ...update, input: { ...update.input, status: "deleted" } }))
      .toEqual({ kind: "remove", ids: ["1"] });
  });

  it("shows each confirmed create at once and places earlier calls ahead of later ones", () => {
    const s = session([known("9")]);
    s.create("A", "B", "C");
    s.confirm("C", "3");
    expect(s.shown()).toEqual(["9:Old:pending", "3:C:pending"]);
    s.confirm("B", "2");
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["9:Old:pending", "1:A:pending", "2:B:pending", "3:C:pending"]);
    expect(s.state.pending.size).toBe(0);
  });

  it("keeps two creates with the same title apart", () => {
    const s = session();
    s.create("A", "B");
    s.confirm("B", "2");
    s.update("2", { subject: "A" });
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending", "2:A:pending"]);
  });

  it("places an earlier create correctly after the step behind it was deleted", () => {
    const s = session();
    s.create("A", "B", "C");
    s.confirm("B", "2");
    s.confirm("C", "3");
    s.update("2", { status: "deleted" });
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending", "3:C:pending"]);
  });

  it.each([["an error text", "Error: denied"], ["no result data", undefined]])("a create that ends with %s adds nothing and is forgotten", (_, output) => {
    const s = session();
    s.create("A", "B");
    s.confirm("B", "2");
    s.update("2", { status: "in_progress" });
    expect(s.answer("A", output)).toBeNull();
    expect(s.shown()).toEqual(["2:B:in_progress"]);
    expect(s.state.pending.size).toBe(0);
    expect(s.confirm("A", "1")).toBeNull();
  });

  it("applies interleaved updates sent between a create and its confirmation to the task each one names", () => {
    const s = session();
    s.create("A", "B");
    s.update("2", { status: "in_progress" });
    s.update("1", { subject: "A2" });
    s.update("2", { subject: "B2" });
    s.update("1", { status: "in_progress" });
    s.update("2", { status: "completed" });
    expect(s.shown()).toEqual([]);
    s.confirm("B", "2");
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A2:in_progress", "2:B2:completed"]);
  });

  it("binds an update only to creates already sent when it arrived", () => {
    const s = session();
    s.create("A");
    s.update("2", { status: "deleted" });
    s.update("3", { status: "completed" });
    s.create("B", "C");
    s.update("2", { status: "in_progress" });
    s.confirm("A", "1");
    s.confirm("C", "3");
    s.confirm("B", "2");
    expect(s.shown()).toEqual(["1:A:pending", "2:B:in_progress", "3:C:pending"]);
  });

  it("does not add a task deleted between its create and its confirmation", () => {
    const s = session();
    s.create("A", "B");
    s.update("2", { status: "deleted" });
    s.update("2", { subject: "B2", status: "pending" });
    expect(s.confirm("B", "2")).toBeNull();
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending"]);
  });

  it("updates earlier tasks at once while a create is unconfirmed, without inventing unknown ones", () => {
    const s = session([known("9")]);
    s.create("A");
    s.update("9", { subject: "Renamed", status: "in_progress" });
    s.update("1", { subject: "A2", status: "in_progress" });
    expect(s.shown()).toEqual(["9:Renamed:in_progress"]);
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["9:Renamed:in_progress", "1:A2:in_progress"]);
  });

  it("a whole-list update cuts off earlier creates, and its confirmation does not wipe later ones", () => {
    const s = session();
    s.create("A", "B");
    s.confirm("B", "2");
    s.todos("list", "X", "Y");
    expect(s.confirm("A", "1")).toBeNull();
    s.create("C");
    s.confirm("C", "3");
    expect(s.answer("list", { newTodos: [{ content: "X", status: "pending" }] })).toBeNull();
    expect(s.shown()).toEqual(["t:X:X:pending", "t:Y:Y:pending", "3:C:pending"]);
    expect(s.state.pending.size).toBe(0);
  });

  it("forgets the oldest unresolved create and the oldest early update at their limits", () => {
    const s = session();
    const ids = Array.from({ length: CHECKLIST_PENDING_CALLS_MAX }, (_, i) => `c${i}`);
    s.create(...ids);
    s.confirm("c1", "1");
    for (let i = 0; i <= CHECKLIST_MAX_ITEMS; i++) s.update(`unknown-${i}`, { status: "completed" });
    for (const call of s.state.pending.values()) expect(call.kind === "create" ? call.early.size : 0).toBeLessThanOrEqual(CHECKLIST_MAX_ITEMS);
    s.create("next");
    expect([...s.state.pending.keys()]).toEqual([...ids.slice(2), "next"]);
    expect(s.confirm("c0", "lost")).toBeNull();
    expect(s.shown()).toEqual(["1:c1:pending"]);
  });

  it("ignores whitespace-only TaskUpdate subjects and clears activeTitle on explicit null", () => {
    const state = createClaudeChecklistState();
    const prev = [{ id: "1", title: "Read", activeTitle: "Reading", status: "in_progress" as const }];
    const blankSubject = claudeChecklistFromToolUse(state, {
      name: "TaskUpdate",
      toolUseId: "u1",
      input: { taskId: "1", subject: "   ", activeForm: null, status: "completed" },
    });
    expect(blankSubject).toEqual({ kind: "merge", items: [{ id: "1", activeTitle: null, status: "completed" }] });
    expect(applyChecklistUpdate(prev, blankSubject!)).toEqual([{ id: "1", title: "Read", activeTitle: null, status: "completed" }]);
  });
});
