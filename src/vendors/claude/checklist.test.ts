import { describe, expect, it } from "vitest";
import { progressFrames } from "../../../test/fixtures/progress/load.ts";
import { applyChecklistUpdate, type ChecklistUpdate } from "../../shared/checklist.ts";
import { claudeChecklistFromToolUse, claudeChecklistOutcome } from "./checklist.ts";
import { parseAssistant, parseToolResults } from "./protocol.ts";

type Frame = Record<string, unknown>;

const updates = (name: string, input: unknown) =>
  claudeChecklistFromToolUse({ uuid: "use", toolUseId: "call", name, input, at: 5 }).map((event) => event.update);

describe("Claude checklist", () => {
  it("reads the requested and confirmed TodoWrite lists", () => {
    const frames = progressFrames<Frame>("claude-todowrite.live.jsonl");
    const requested = frames.filter((frame) => frame.type === "assistant").flatMap((frame) =>
      parseAssistant(frame, "", 0).flatMap((event) => event.type === "agent.tool" ? claudeChecklistFromToolUse(event) : []));
    const lists = requested.map((event) => event.update).filter((update) => update.kind === "replace");
    const requests = requested.map((event) => event.update).filter((update) => update.kind === "request");
    const confirmed = frames.flatMap((frame) => parseToolResults(frame, 0) === null ? [] : [claudeChecklistOutcome(frame.tool_use_result)])
      .filter((outcome) => outcome !== null);
    expect(lists).toHaveLength(3);
    expect(requests).toEqual(lists.map(() => ({ kind: "request", callId: expect.any(String), step: null })));
    expect(lists[0]).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ title: "Read probe", activeTitle: "Reading probe", status: "in_progress" })]),
    });
    expect(confirmed).toEqual(lists.map((update) => ({ update })));
  });

  it("requests a step for each create and names its task from the result", () => {
    expect(claudeChecklistFromToolUse({ uuid: "use", toolUseId: "call", name: "TaskCreate", input: { subject: " Read ", activeForm: "Reading" }, at: 5 })).toEqual([
      { type: "agent.checklist", uuid: "use:call", at: 5, update: { kind: "request", callId: "call", step: { title: "Read", activeTitle: "Reading" } } },
    ]);
    expect(updates("TaskCreate", { subject: "  " })).toEqual([]);
    expect(updates("Read", { subject: "Read" })).toEqual([]);
    expect(claudeChecklistOutcome({ task: { id: "1" } })).toEqual({ id: "1" });
    for (const output of ["Error: denied", undefined, { task: { id: "" } }, { file: {} }]) expect(claudeChecklistOutcome(output)).toBeNull();
  });

  it("turns task updates into partial changes and removals", () => {
    expect(updates("TaskUpdate", { taskId: "1", status: "in_progress" })).toEqual([{ kind: "merge", items: [{ id: "1", status: "in_progress" }] }]);
    expect(updates("TaskUpdate", { taskId: "1", status: "deleted" })).toEqual([{ kind: "remove", ids: ["1"] }]);
    expect(updates("TaskUpdate", { status: "completed" })).toEqual([]);
  });

  it("ignores whitespace-only TaskUpdate subjects and clears activeTitle on explicit null", () => {
    const [update] = updates("TaskUpdate", { taskId: "1", subject: "   ", activeForm: null, status: "completed" });
    expect(update).toEqual({ kind: "merge", items: [{ id: "1", activeTitle: null, status: "completed" }] });
    expect(applyChecklistUpdate([{ id: "1", title: "Read", activeTitle: "Reading", status: "in_progress" }], update as ChecklistUpdate))
      .toEqual([{ id: "1", title: "Read", activeTitle: null, status: "completed" }]);
  });
});
