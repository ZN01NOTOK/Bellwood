import { describe, expect, it } from "vitest";
import { applyChecklistUpdate, type ChecklistItem, type ChecklistItemPatch, type ChecklistOutcome, type ChecklistUpdate } from "../../shared/checklist.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { noteTool, releaseAllCalls, requestCall, routeUpdate, settleCalls, type ChecklistCalls, type ListedChange } from "./checklist-calls.ts";

function session(items: ChecklistItem[] = []) {
  const calls: ChecklistCalls = new Map();
  let list = items;
  const record = (changes: ListedChange[]) => {
    for (const { update } of changes) list = applyChecklistUpdate(list, update);
    return changes;
  };
  const route = (update: ChecklistUpdate) => {
    const listed = routeUpdate(calls, update);
    return record(listed === null ? [] : [{ uuid: "update", update: listed }]);
  };
  const whole = (titles: string[]): ChecklistUpdate =>
    ({ kind: "replace", items: titles.map((title) => ({ id: null, title, status: "pending" })) });
  const answer = (callId: string, outcome?: ChecklistOutcome) => record(settleCalls(calls, [callId], outcome));
  return {
    calls,
    create: (callId: string, title = callId) => record(requestCall(calls, { kind: "request", callId, step: { title, activeTitle: null } })),
    update: (id: string, patch: Omit<ChecklistItemPatch, "id">) => route({ kind: "merge", items: [{ id, ...patch }] }),
    drop: (...ids: string[]) => route({ kind: "remove", ids }),
    set: (...titles: string[]) => route(whole(titles)),
    requestList: (callId: string) => record(requestCall(calls, { kind: "request", callId, step: null })),
    answerList: (callId: string, ...titles: string[]) => answer(callId, { update: whole(titles) }),
    confirm: (callId: string, id: string) => answer(callId, { id }),
    fail: (callId: string) => answer(callId),
    tool: (id: string) => noteTool(calls, id),
    end: () => record(releaseAllCalls(calls)),
    shown: () => list.map(({ id, title, status }) => `${id}:${title}:${status}`),
  };
}

const known = (id: string): ChecklistItem => ({ id, title: "Old", activeTitle: null, status: "pending" });

describe("pending checklist calls", () => {
  it("lists confirmed steps in request order, once each", () => {
    const s = session();
    for (const id of ["A", "B", "C"]) s.create(id);
    expect(s.confirm("C", "3")).toEqual([]);
    expect(s.confirm("B", "2")).toEqual([]);
    expect(s.confirm("A", "1").map(({ uuid }) => uuid)).toEqual(["A", "B", "C"]);
    expect(s.shown()).toEqual(["1:A:pending", "2:B:pending", "3:C:pending"]);
    expect(s.confirm("B", "2")).toEqual([]);
    expect(s.confirm("unknown", "9")).toEqual([]);
    expect(s.calls.size).toBe(0);
  });

  it("keeps two creates with the same title apart", () => {
    const s = session();
    s.create("first", "Same");
    s.create("second", "Same");
    s.confirm("second", "2");
    s.confirm("first", "1");
    expect(s.shown()).toEqual(["1:Same:pending", "2:Same:pending"]);
  });

  it.each([
    ["fails", (s: ReturnType<typeof session>) => s.fail("A")],
    ["answers with a whole list", (s: ReturnType<typeof session>) => s.answerList("A", "X")],
  ])("a create that %s releases the ones behind it", (_, settle) => {
    const s = session();
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    expect(settle(s)).toHaveLength(1);
    expect(s.shown()).toEqual(["2:B:pending"]);
  });

  it("lists confirmed steps at the end of a turn and ignores results that arrive later", () => {
    const s = session();
    for (const id of ["A", "B", "C"]) s.create(id);
    s.confirm("B", "2");
    s.update("2", { status: "in_progress" });
    expect(s.end()).toHaveLength(1);
    expect(s.shown()).toEqual(["2:B:in_progress"]);
    expect(s.confirm("A", "1")).toEqual([]);
    s.create("D");
    s.confirm("D", "4");
    expect(s.shown()).toEqual(["2:B:in_progress", "4:D:pending"]);
  });

  it("applies updates sent before a step is listed once it is", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.update("1", { status: "in_progress" });
    s.confirm("B", "2");
    expect(s.update("2", { title: "B2", status: "in_progress" })).toEqual([]);
    expect(s.update("2", { status: "completed" })).toEqual([]);
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:in_progress", "2:B2:completed"]);
  });

  it("does not bring back a held step after it is deleted", () => {
    const s = session([known("9")]);
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    expect(s.drop("2", "9").map(({ update }) => update)).toEqual([{ kind: "remove", ids: ["9"] }]);
    s.update("2", { title: "B2", status: "pending" });
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending"]);
  });

  it("updates listed steps at once while creates are outstanding, without inventing unknown ones", () => {
    const s = session([known("9")]);
    s.create("A");
    s.update("9", { title: "Old renamed", status: "in_progress" });
    s.update("1", { title: "A2", status: "in_progress" });
    expect(s.shown()).toEqual(["9:Old renamed:in_progress"]);
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["9:Old renamed:in_progress", "1:A2:in_progress"]);
  });

  it("binds an update only to creates already requested when it arrived", () => {
    const s = session();
    s.create("A");
    s.drop("2");
    s.update("3", { status: "completed" });
    s.create("B");
    s.create("C");
    s.update("2", { status: "in_progress" });
    s.confirm("C", "3");
    s.confirm("A", "1");
    s.confirm("B", "2");
    expect(s.shown()).toEqual(["1:A:pending", "2:B:in_progress", "3:C:pending"]);
  });

  it("does not list a task deleted before its own confirmation", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.drop("2");
    s.confirm("B", "2");
    s.confirm("A", "1");
    expect(s.shown()).toEqual(["1:A:pending"]);
  });

  it("lists a held step with the tools that ran while it was in progress", () => {
    const s = session([known("9")]);
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    s.tool("before");
    s.update("2", { status: "in_progress" });
    s.tool("first");
    s.tool("second");
    s.update("2", { status: "pending" });
    s.tool("idle");
    s.update("2", { status: "in_progress" });
    s.tool("third");
    expect(s.shown()).toEqual(["9:Old:pending"]);
    expect(s.confirm("A", "1").map((change) => change.activity)).toEqual([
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
    s.update("2", { status: "in_progress" });
    s.tool("one");
    s.update("2", { status: "completed" });
    s.update("3", { status: "in_progress" });
    s.tool("two");
    expect(s.confirm("A", "1").flatMap((change) => change.activity ?? [])).toEqual([
      { stepId: "2", from: "one", to: "two" }, { stepId: "3", from: "two", to: null },
    ]);
    expect(s.shown()).toEqual(["1:A:pending", "2:Same:completed", "3:Same:in_progress"]);
  });

  it("a new whole list drops every earlier call and leads later ones", () => {
    const s = session();
    s.create("A");
    s.create("B");
    s.confirm("B", "2");
    s.requestList("old");
    s.set("X", "Y");
    s.requestList("new");
    s.confirm("A", "1");
    s.answerList("old", "Old");
    expect(s.shown()).toEqual(["t:X:X:pending", "t:Y:Y:pending"]);
    s.create("C");
    s.confirm("C", "3");
    s.answerList("new", "Y", "X");
    expect(s.shown()).toEqual(["t:Y:Y:pending", "t:X:X:pending", "3:C:pending"]);
  });

  it("bounds outstanding calls, remembered tasks and tool ranges, and gives up on the oldest unresolved create first", () => {
    const s = session();
    const ids = Array.from({ length: CHECKLIST_PENDING_CALLS_MAX }, (_, i) => `c${i}`);
    for (const id of ids) s.create(id);
    s.confirm("c1", "1");
    for (let i = 0; i <= CHECKLIST_MAX_ITEMS; i++) {
      s.update("1", { status: "in_progress" });
      s.tool(`run-${i}`);
      s.update("1", { status: "pending" });
      s.tool(`idle-${i}`);
      s.update(`unknown-${i}`, { status: "completed" });
    }
    for (const call of s.calls.values()) expect(call.tasks.size).toBeLessThanOrEqual(CHECKLIST_MAX_ITEMS);
    expect(s.shown()).toEqual([]);
    const changes = s.create("next");
    expect(changes).toHaveLength(1);
    expect(changes[0]?.activity).toHaveLength(CHECKLIST_MAX_ITEMS);
    expect(changes[0]?.activity?.at(-1)).toEqual({ stepId: "1", from: `run-${CHECKLIST_MAX_ITEMS}`, to: `idle-${CHECKLIST_MAX_ITEMS}` });
    expect([...s.calls.keys()]).toEqual([...ids.slice(2), "next"]);
    expect(s.confirm("c0", "lost")).toEqual([]);
    expect(s.shown()).toEqual(["1:c1:pending"]);
  });
});
