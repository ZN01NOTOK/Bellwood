import { z } from "zod";
import {
  clipChecklistTitle,
  normalizeChecklistStatus,
  type AgentChecklistEvent,
  type AgentToolEvent,
  type ChecklistItemPatch,
  type ChecklistUpdate,
} from "../../shared/index.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { checklistFromTodoList } from "../_common/checklist.ts";

interface ChecklistCall {
  /** Null for a whole-list call. */
  create: { title: string; activeTitle: string | null } | null;
  confirmed: { event: AgentChecklistEvent; taskId: string | null } | null;
}

export interface ClaudeChecklistState {
  /** Calls in issue order. A confirmed call stays only while an earlier one is unresolved. */
  calls: Map<string, ChecklistCall>;
  /** Combined update per task id, kept while a create is outstanding because parallel calls can name a task before its create is confirmed. */
  patches: Map<string, AgentChecklistEvent>;
}

export function createClaudeChecklistState(): ClaudeChecklistState {
  return { calls: new Map(), patches: new Map() };
}

const taskInput = z.object({ taskId: z.unknown().optional(), subject: z.unknown().optional(), activeForm: z.unknown().optional(), status: z.unknown().optional() });
const taskResult = z.object({ task: z.object({ id: z.string().min(1) }).optional(), newTodos: z.unknown().optional() });

const checklistEvent = (uuid: string, at: number, update: ChecklistUpdate): AgentChecklistEvent => ({ type: "agent.checklist", uuid, update, at });

function release(state: ClaudeChecklistState, turnEnded = false): AgentChecklistEvent[] {
  const events: AgentChecklistEvent[] = [];
  for (const [toolUseId, { confirmed }] of state.calls) {
    if (confirmed === null && !turnEnded) break;
    state.calls.delete(toolUseId);
    if (confirmed === null) continue;
    events.push(confirmed.event);
    const patch = confirmed.taskId === null ? undefined : state.patches.get(confirmed.taskId);
    if (patch) events.push(patch);
  }
  if (![...state.calls.values()].some((call) => call.create !== null)) state.patches.clear();
  return events;
}

function rememberCall(state: ClaudeChecklistState, toolUseId: string, create: ChecklistCall["create"]): AgentChecklistEvent[] {
  if (state.calls.has(toolUseId)) return [];
  let released: AgentChecklistEvent[] = [];
  if (state.calls.size >= CHECKLIST_PENDING_CALLS_MAX) {
    const oldest = state.calls.keys().next().value;
    if (oldest !== undefined) state.calls.delete(oldest);
    released = release(state);
  }
  state.calls.set(toolUseId, { create, confirmed: null });
  return released;
}

function rememberPatch(state: ClaudeChecklistState, id: string, event: AgentChecklistEvent): void {
  const { update } = event;
  const earlier = state.patches.get(id)?.update;
  if (earlier?.kind === "remove") return;
  const combined: ChecklistUpdate = earlier?.kind === "merge" && update.kind === "merge"
    ? { kind: "merge", items: [{ ...earlier.items[0], ...update.items[0]! }] }
    : update;
  if (state.patches.size >= CHECKLIST_MAX_ITEMS && !state.patches.has(id)) {
    const oldest = state.patches.keys().next().value;
    if (oldest !== undefined) state.patches.delete(oldest);
  }
  state.patches.set(id, { ...event, uuid: `${event.uuid}:deferred`, update: combined });
}

function applyPatch(state: ClaudeChecklistState, id: string, event: AgentChecklistEvent): AgentChecklistEvent[] {
  const calls = [...state.calls.values()];
  if (!calls.some((call) => call.create !== null)) return [event];
  rememberPatch(state, id, event);
  if (calls.some((call) => call.confirmed?.taskId === id)) return [];
  const patch = event.update.kind === "merge" ? event.update.items[0] : undefined;
  if (patch?.title === undefined || patch.status === undefined) return [event];
  // A title with a status would add an unknown task ahead of the outstanding creates; either one alone only changes a known task.
  const { title, ...rest } = patch;
  return [
    { ...event, update: { kind: "merge", items: [rest] } },
    { ...event, uuid: `${event.uuid}:title`, update: { kind: "merge", items: [{ id, title }] } },
  ];
}

export function claudeChecklistFromToolUse(
  state: ClaudeChecklistState,
  call: Pick<AgentToolEvent, "uuid" | "toolUseId" | "name" | "input" | "at">,
): AgentChecklistEvent[] {
  const uuid = `${call.uuid}:${call.toolUseId}`;
  if (call.name === "TodoWrite") {
    const update = checklistFromTodoList(call.input);
    if (update !== null) {
      state.calls.clear();
      state.patches.clear();
    }
    const released = rememberCall(state, call.toolUseId, null);
    return update === null ? released : [checklistEvent(uuid, call.at, update)];
  }
  if (call.name !== "TaskCreate" && call.name !== "TaskUpdate") return [];

  const input = taskInput.safeParse(call.input).data;
  if (!input) return [];
  const title = typeof input.subject === "string" ? clipChecklistTitle(input.subject) : "";
  const activeTitle = input.activeForm === null
    ? null
    : typeof input.activeForm === "string"
      ? clipChecklistTitle(input.activeForm) || null
      : undefined;
  if (call.name === "TaskCreate") return title === "" ? [] : rememberCall(state, call.toolUseId, { title, activeTitle: activeTitle ?? null });

  const id = input.taskId;
  if (typeof id !== "string" || id === "") return [];
  if (input.status === "deleted") return applyPatch(state, id, checklistEvent(uuid, call.at, { kind: "remove", ids: [id] }));
  const status = normalizeChecklistStatus(input.status);
  const patch: ChecklistItemPatch = {
    id,
    ...(title !== "" ? { title } : {}),
    ...(activeTitle !== undefined ? { activeTitle } : {}),
    ...(status !== null ? { status } : {}),
  };
  return applyPatch(state, id, checklistEvent(uuid, call.at, { kind: "merge", items: [patch] }));
}

export function claudeChecklistFromToolResult(
  state: ClaudeChecklistState,
  result: { uuid: string; toolUseId: string; output: unknown; at: number },
): AgentChecklistEvent[] {
  const call = state.calls.get(result.toolUseId);
  if (!call || call.confirmed !== null) return [];
  const output = taskResult.safeParse(result.output).data;
  const taskId = call.create === null ? null : output?.task?.id ?? null;
  const update: ChecklistUpdate | null = call.create === null
    ? checklistFromTodoList({ todos: output?.newTodos })
    : taskId === null ? null : { kind: "merge", items: [{ id: taskId, ...call.create, status: "pending" }] };
  if (update === null) state.calls.delete(result.toolUseId);
  else call.confirmed = { event: checklistEvent(`${result.uuid}:${result.toolUseId}`, result.at, update), taskId };
  return release(state);
}

/** Release every confirmed create and forget the rest, so a late result cannot reach the next turn. */
export function endClaudeChecklistTurn(state: ClaudeChecklistState): AgentChecklistEvent[] {
  return release(state, true);
}
