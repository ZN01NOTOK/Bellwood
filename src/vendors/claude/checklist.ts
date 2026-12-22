import { z } from "zod";
import {
  clipChecklistTitle,
  normalizeChecklistStatus,
  type AgentChecklistEvent,
  type AgentToolEvent,
  type ChecklistActivity,
  type ChecklistItemPatch,
  type ChecklistUpdate,
} from "../../shared/index.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { toolAction } from "../../shared/step-labels.ts";
import { checklistFromTodoList } from "../_common/checklist.ts";

/** What happened to a task before its step is published. */
interface HeldTask {
  /** Combined updates; null means deleted. */
  patch: ChecklistItemPatch | null;
  /** Tool ranges that ran while the task was in progress. */
  activity: ChecklistActivity[];
}

interface PendingCreate {
  kind: "create";
  title: string;
  activeTitle: string | null;
  confirmed: { taskId: string; uuid: string; at: number } | null;
  /** Tasks named since this call. Parallel calls can name a task before its create is confirmed; confirmation keeps only its own. */
  tasks: Map<string, HeldTask>;
}

interface PendingReplace {
  kind: "replace";
  confirmed: AgentChecklistEvent | null;
}

export interface ClaudeChecklistState {
  /** Calls in issue order. A confirmed call stays only while an earlier one is unresolved, so a later step never takes its number. */
  pending: Map<string, PendingCreate | PendingReplace>;
}

export function createClaudeChecklistState(): ClaudeChecklistState {
  return { pending: new Map() };
}

const taskInput = z.object({ taskId: z.unknown().optional(), subject: z.unknown().optional(), activeForm: z.unknown().optional(), status: z.unknown().optional() });
const taskResult = z.object({ task: z.object({ id: z.string().min(1) }).optional(), newTodos: z.unknown().optional() });

const checklistEvent = (uuid: string, at: number, update: ChecklistUpdate): AgentChecklistEvent => ({ type: "agent.checklist", uuid, update, at });
const pendingCreates = (state: ClaudeChecklistState) => [...state.pending.values()].filter((call) => call.kind === "create");

function createdStep({ title, activeTitle, confirmed, tasks }: PendingCreate): AgentChecklistEvent | null {
  if (confirmed === null) return null;
  const { taskId: id, uuid, at } = confirmed;
  const task = tasks.get(id);
  if (task?.patch === null) return null;
  const event = checklistEvent(uuid, at, { kind: "merge", items: [{ title, activeTitle, status: "pending", ...task?.patch, id }] });
  return task?.activity.length ? { ...event, activity: task.activity } : event;
}

function release(state: ClaudeChecklistState, turnEnded = false): AgentChecklistEvent[] {
  const events: AgentChecklistEvent[] = [];
  for (const [toolUseId, call] of state.pending) {
    if (call.confirmed === null && !turnEnded) break;
    state.pending.delete(toolUseId);
    const event = call.kind === "create" ? createdStep(call) : call.confirmed;
    if (event !== null) events.push(event);
  }
  return events;
}

function dropOldest(map: Map<string, unknown>): void {
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function rememberCall(state: ClaudeChecklistState, toolUseId: string, call: PendingCreate | PendingReplace): AgentChecklistEvent[] {
  if (state.pending.has(toolUseId)) return [];
  let released: AgentChecklistEvent[] = [];
  if (state.pending.size >= CHECKLIST_PENDING_CALLS_MAX) {
    dropOldest(state.pending);
    released = release(state);
  }
  state.pending.set(toolUseId, call);
  return released;
}

function rememberPatch({ tasks }: PendingCreate, id: string, patch: ChecklistItemPatch | null): void {
  const task = tasks.get(id);
  if (task) {
    if (task.patch !== null) task.patch = patch && { ...task.patch, ...patch };
    return;
  }
  if (tasks.size >= CHECKLIST_MAX_ITEMS) dropOldest(tasks);
  tasks.set(id, { patch, activity: [] });
}

function rememberTool(state: ClaudeChecklistState, toolUseId: string): void {
  for (const call of pendingCreates(state)) {
    for (const [stepId, { patch, activity }] of call.tasks) {
      const last = activity.at(-1);
      const open = last?.to === null;
      if (patch?.status === "in_progress") {
        if (open) continue;
        if (activity.length >= CHECKLIST_MAX_ITEMS) activity.shift();
        activity.push({ stepId, from: toolUseId, to: null });
      } else if (last && open) {
        last.to = toolUseId;
      }
    }
  }
}

function updateTask(state: ClaudeChecklistState, id: string, patch: ChecklistItemPatch | null): ChecklistUpdate | null {
  const creates = pendingCreates(state);
  const held = creates.find((call) => call.confirmed?.taskId === id);
  if (held) {
    rememberPatch(held, id, patch);
    return null;
  }
  const unconfirmed = creates.filter((call) => call.confirmed === null);
  for (const call of unconfirmed) rememberPatch(call, id, patch);
  if (patch === null) return { kind: "remove", ids: [id] };
  if (unconfirmed.length === 0 || patch.title === undefined || patch.status === undefined) return { kind: "merge", items: [patch] };
  // A title with a status would add an unknown task before its create is confirmed; split, they only change a known one.
  const { title, ...rest } = patch;
  return { kind: "merge", items: [rest, { id, title }] };
}

export function claudeChecklistFromToolUse(
  state: ClaudeChecklistState,
  call: Pick<AgentToolEvent, "uuid" | "toolUseId" | "name" | "input" | "at">,
): AgentChecklistEvent[] {
  const uuid = `${call.uuid}:${call.toolUseId}`;
  if (call.name === "TodoWrite") {
    const update = checklistFromTodoList(call.input);
    if (update !== null) state.pending.clear();
    const released = rememberCall(state, call.toolUseId, { kind: "replace", confirmed: null });
    return update === null ? released : [checklistEvent(uuid, call.at, update)];
  }
  if (call.name !== "TaskCreate" && call.name !== "TaskUpdate") {
    // Checklist reads leave no message for a range to point at.
    if (toolAction(call.name) !== "todo_read") rememberTool(state, call.toolUseId);
    return [];
  }

  const input = taskInput.safeParse(call.input).data;
  if (!input) return [];
  const title = typeof input.subject === "string" ? clipChecklistTitle(input.subject) : "";
  const activeTitle = input.activeForm === null
    ? null
    : typeof input.activeForm === "string"
      ? clipChecklistTitle(input.activeForm) || null
      : undefined;
  if (call.name === "TaskCreate") {
    return title === "" ? [] : rememberCall(state, call.toolUseId, { kind: "create", title, activeTitle: activeTitle ?? null, confirmed: null, tasks: new Map() });
  }

  if (typeof input.taskId !== "string" || input.taskId === "") return [];
  const status = normalizeChecklistStatus(input.status);
  const update = updateTask(state, input.taskId, input.status === "deleted" ? null : {
    id: input.taskId,
    ...(title !== "" ? { title } : {}),
    ...(activeTitle !== undefined ? { activeTitle } : {}),
    ...(status !== null ? { status } : {}),
  });
  return update === null ? [] : [checklistEvent(uuid, call.at, update)];
}

export function claudeChecklistFromToolResult(
  state: ClaudeChecklistState,
  result: { uuid: string; toolUseId: string; output: unknown; at: number },
): AgentChecklistEvent[] {
  const { toolUseId, at } = result;
  const call = state.pending.get(toolUseId);
  if (!call || call.confirmed !== null) return [];
  const output = taskResult.safeParse(result.output).data;
  const uuid = `${result.uuid}:${toolUseId}`;
  if (call.kind === "replace") {
    const update = checklistFromTodoList({ todos: output?.newTodos });
    if (update !== null) call.confirmed = checklistEvent(uuid, at, update);
  } else if (output?.task) {
    const taskId = output.task.id;
    const task = call.tasks.get(taskId);
    call.confirmed = { taskId, uuid, at };
    call.tasks = new Map(task && [[taskId, task]]);
  }
  if (call.confirmed === null) state.pending.delete(toolUseId);
  return release(state);
}

/** Release every confirmed step and forget the rest, so a late result cannot reach the next turn. */
export function endClaudeChecklistTurn(state: ClaudeChecklistState): AgentChecklistEvent[] {
  return release(state, true);
}
