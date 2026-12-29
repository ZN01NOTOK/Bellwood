import { describe, expect, it } from "vitest";
import { makeMessage } from "../daemon/ui-server/fake-ledger.ts";
import type { ChecklistItem, ChecklistStatus, Message } from "../shared/index.ts";
import { desktopTurnProgress, turnProgress } from "./turn-progress.ts";

const item = (id: string, status: ChecklistStatus = "pending", title = id): ChecklistItem => ({ id, title, status, activeTitle: null });
const snap = (id: number, checklist: ChecklistItem[]): Message => ({ ...makeMessage(id, 1), kind: "checklist", meta: { checklist } });
const work = (...ids: number[]): Message[] => ids.map((id) => ({ ...makeMessage(id, 1), kind: "tool" }));

describe("turnProgress", () => {
  it("keeps replaced and unowned desktop activity out of the new checklist", () => {
    const rows = work(1, 3, 5);
    const lists = [snap(2, [item("old", "in_progress")]), snap(4, [item("new", "in_progress")])];
    const progress = desktopTurnProgress(rows, lists);
    expect(progress.unassigned).toEqual(rows.slice(0, 2));
    expect(progress.steps?.[0]?.process).toEqual(rows.slice(2));
    expect(turnProgress(rows, lists).steps?.[0]?.process).toEqual(rows);
  });

  it("preserves process when a turn has no checklist or the checklist was cleared", () => {
    const rows = work(1);
    expect(turnProgress(rows, [])).toEqual({ steps: null, unassigned: rows });
    expect(turnProgress(rows, [snap(2, [])])).toEqual({ steps: [], unassigned: rows });
  });

  it("attributes each message once while using the newest checklist labels and statuses", () => {
    const rows = work(1, 3, 5, 7, 9);
    const checklists = [
      snap(2, [item("A", "in_progress"), item("B"), item("C")]),
      snap(4, [item("A", "completed"), item("B", "in_progress"), item("C")]),
      snap(6, [item("A", "completed"), item("B", "completed"), item("C")]),
      snap(8, [item("A", "completed", "First"), item("C", "completed")]),
    ];
    expect(turnProgress(rows, checklists)).toEqual({
      steps: [{ item: item("A", "completed", "First"), process: rows }, { item: item("C", "completed"), process: [] }],
      unassigned: [],
    });
    expect(turnProgress(rows, checklists.slice(0, -1)).steps?.map((step) => step.process.map(({ id }) => id)))
      .toEqual([[1, 3], [5, 7, 9], []]);
  });

  it("lists completed steps first and keeps creation order inside both groups", () => {
    const shown = (...states: ChecklistStatus[]) => {
      const checklist = ["A", "B", "C", "D"].slice(0, states.length).map((id, i) => item(id, states[i]));
      const message = snap(1, checklist);
      const order = turnProgress([], [message]).steps?.map((step) => step.item.id).join("");
      expect(message.meta).toEqual({ checklist });
      expect(checklist.map(({ id }) => id).join("")).toBe("ABCD".slice(0, states.length));
      return order;
    };
    expect(shown("in_progress", "in_progress", "completed")).toBe("CAB");
    expect(shown("pending", "in_progress", "completed")).toBe("CAB");
    expect(shown("in_progress", "completed", "completed")).toBe("BCA");
    expect(shown("in_progress", "completed", "in_progress")).toBe("BAC");
    expect(shown("cancelled", "pending", "completed", "in_progress")).toBe("CABD");
    const reordered = [item("C"), item("A", "completed"), item("B", "completed")];
    expect(turnProgress([], [snap(2, reordered)]).steps?.map((step) => step.item.id)).toEqual(["A", "B", "C"]);
  });

  it("attributes work by step id before completed steps move up", () => {
    const rows = work(1, 3, 5);
    const checklists = [
      snap(2, [item("A", "in_progress"), item("B"), item("C")]),
      snap(4, [item("A"), item("B"), item("C", "in_progress")]),
      snap(6, [item("A", "in_progress"), item("B", "in_progress"), item("C", "completed")]),
    ];
    expect(turnProgress(rows, checklists).steps?.map((step) => [step.item.id, step.process.map(({ id }) => id)]))
      .toEqual([["C", [5]], ["A", [1, 3]], ["B", []]]);
  });

  it("gives a step the work done before it was listed, without taking work from a step already listed as active", () => {
    const tools = (...ids: number[]): Message[] => work(...ids).map((row) => ({ ...row, meta: { toolUseId: `t${row.id}`, name: "Read" } }));
    const listing = (id: number, checklist: ChecklistItem[], activity: unknown): Message => ({ ...snap(id, checklist), meta: { checklist, activity } });
    const owners = (rows: Message[], checklists: Message[]) =>
      turnProgress(rows, checklists).steps?.map((step) => [step.item.id, step.process.map(({ id }) => id)]);
    const held = [item("A"), item("B", "completed"), item("C", "in_progress")];
    const ranges = [{ stepId: "B", from: "t2", to: "t4" }, { stepId: "C", from: "t4", to: null }];
    expect(owners(tools(1, 2, 3, 4, 5, 7), [listing(6, held, ranges)])).toEqual([["B", [2, 3]], ["A", [1]], ["C", [4, 5, 7]]]);
    expect(owners(tools(2, 3, 5), [snap(1, [item("A", "in_progress")]), listing(4, [item("A", "in_progress"), item("B", "in_progress")], [{ stepId: "B", from: "t2", to: null }])]))
      .toEqual([["A", [2, 3, 5]], ["B", []]]);
    expect(owners(tools(1, 3), [listing(2, held, [{ stepId: 1 }])])).toEqual([["B", []], ["A", [1]], ["C", [3]]]);
  });

  it("keeps the reference when arrays are recreated with the same messages", () => {
    const rows = work(1);
    const checklists = [snap(2, [item("A")])];
    const model = turnProgress(rows, checklists);
    expect(turnProgress([...rows], [...checklists])).toBe(model);
    expect(turnProgress(rows, [...checklists, snap(3, [])])).not.toBe(model);
  });
});
