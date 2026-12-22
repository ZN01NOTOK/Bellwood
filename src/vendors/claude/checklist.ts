import { z } from "zod";
import {
  clipChecklistTitle,
  normalizeChecklistStatus,
  type AgentChecklistEvent,
  type AgentToolEvent,
  type ChecklistOutcome,
} from "../../shared/index.ts";
import { checklistFromTodoList } from "../_common/checklist.ts";

const taskInput = z.object({ taskId: z.unknown().optional(), subject: z.unknown().optional(), activeForm: z.unknown().optional(), status: z.unknown().optional() });
const taskResult = z.object({ task: z.object({ id: z.string().min(1) }).optional(), newTodos: z.unknown().optional() });

type ToolCall = Pick<AgentToolEvent, "uuid" | "toolUseId" | "name" | "input" | "at">;

function changesOf({ toolUseId: callId, name, input: raw }: ToolCall): AgentChecklistEvent["update"][] {
  if (name === "TodoWrite") {
    const update = checklistFromTodoList(raw);
    return [...(update === null ? [] : [update]), { kind: "request", callId, step: null }];
  }
  if (name !== "TaskCreate" && name !== "TaskUpdate") return [];

  const input = taskInput.safeParse(raw).data;
  if (!input) return [];
  const title = typeof input.subject === "string" ? clipChecklistTitle(input.subject) : "";
  const activeTitle = input.activeForm === null
    ? null
    : typeof input.activeForm === "string"
      ? clipChecklistTitle(input.activeForm) || null
      : undefined;
  if (name === "TaskCreate") {
    return title === "" ? [] : [{ kind: "request", callId, step: { title, activeTitle: activeTitle ?? null } }];
  }

  if (typeof input.taskId !== "string" || input.taskId === "") return [];
  if (input.status === "deleted") return [{ kind: "remove", ids: [input.taskId] }];
  const status = normalizeChecklistStatus(input.status);
  return [{ kind: "merge", items: [{
    id: input.taskId,
    ...(title !== "" ? { title } : {}),
    ...(activeTitle !== undefined ? { activeTitle } : {}),
    ...(status !== null ? { status } : {}),
  }] }];
}

export function claudeChecklistFromToolUse(call: ToolCall): AgentChecklistEvent[] {
  return changesOf(call).map((update) => ({ type: "agent.checklist", uuid: `${call.uuid}:${call.toolUseId}`, update, at: call.at }));
}

export function claudeChecklistOutcome(toolUseResult: unknown): ChecklistOutcome | null {
  const result = taskResult.safeParse(toolUseResult).data;
  if (result?.task) return { id: result.task.id };
  const update = checklistFromTodoList({ todos: result?.newTodos });
  return update === null ? null : { update };
}
