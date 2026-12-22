import { z } from "zod";
import { clipChecklistTitle, normalizeChecklistStatus, type ChecklistItemPatch, type ChecklistUpdate } from "../../shared/index.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";
import { checklistFromTodoList } from "../_common/checklist.ts";

interface PendingCreate {
  kind: "create";
  title: string;
  activeTitle: string | null;
  /** Null until the result names the task. */
  taskId: string | null;
  /** Combined updates sent since this call, by task id; null means deleted. Parallel calls can name a task before its create is confirmed. */
  early: Map<string, ChecklistItemPatch | null>;
}

export interface ClaudeChecklistState {
  /** Calls in issue order. A confirmed create stays only while an earlier call is unresolved, to place that one ahead of it. */
  pending: Map<string, PendingCreate | { kind: "replace" }>;
}

export function createClaudeChecklistState(): ClaudeChecklistState {
  return { pending: new Map() };
}

const taskInput = z.object({ taskId: z.unknown().optional(), subject: z.unknown().optional(), activeForm: z.unknown().optional(), status: z.unknown().optional() });
const taskResult = z.object({ task: z.object({ id: z.string().min(1) }).optional(), newTodos: z.unknown().optional() });

const isConfirmed = (call: PendingCreate | { kind: "replace" }) => call.kind === "create" && call.taskId !== null;

function dropSettled(state: ClaudeChecklistState): void {
  for (const [id, call] of state.pending) {
    if (!isConfirmed(call)) return;
    state.pending.delete(id);
  }
}

function dropOldest(map: Map<string, unknown>): void {
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function rememberCall(state: ClaudeChecklistState, id: string, call: PendingCreate | { kind: "replace" }): void {
  if (state.pending.has(id)) return;
  if (state.pending.size >= CHECKLIST_PENDING_CALLS_MAX) {
    dropOldest(state.pending);
    dropSettled(state);
  }
  state.pending.set(id, call);
}

function rememberEarly({ early }: PendingCreate, id: string, patch: ChecklistItemPatch | null): void {
  const known = early.get(id);
  if (known === null) return;
  if (known === undefined && early.size >= CHECKLIST_MAX_ITEMS) dropOldest(early);
  early.set(id, patch && { ...known, ...patch });
}

function updateTask(state: ClaudeChecklistState, id: string, patch: ChecklistItemPatch | null): ChecklistUpdate {
  const creates = [...state.pending.values()].filter((call) => call.kind === "create");
  const unconfirmed = creates.some((call) => call.taskId === id) ? [] : creates.filter((call) => call.taskId === null);
  for (const call of unconfirmed) rememberEarly(call, id, patch);
  if (patch === null) return { kind: "remove", ids: [id] };
  if (unconfirmed.length === 0 || patch.title === undefined || patch.status === undefined) return { kind: "merge", items: [patch] };
  // A title with a status would add an unknown task before its create is confirmed; split, they only change a known one.
  const { title, ...rest } = patch;
  return { kind: "merge", items: [rest, { id, title }] };
}

export function claudeChecklistFromToolUse(state: ClaudeChecklistState, block: { toolUseId: string; name: string; input: unknown }): ChecklistUpdate | null {
  if (block.name === "TodoWrite") {
    const update = checklistFromTodoList(block.input);
    if (update !== null) state.pending.clear();
    rememberCall(state, block.toolUseId, { kind: "replace" });
    return update;
  }
  if (block.name !== "TaskCreate" && block.name !== "TaskUpdate") return null;

  const input = taskInput.safeParse(block.input).data;
  if (!input) return null;
  const title = typeof input.subject === "string" ? clipChecklistTitle(input.subject) : "";
  const activeTitle = input.activeForm === null
    ? null
    : typeof input.activeForm === "string"
      ? clipChecklistTitle(input.activeForm) || null
      : undefined;
  if (block.name === "TaskCreate") {
    if (title === "") return null;
    rememberCall(state, block.toolUseId, { kind: "create", title, activeTitle: activeTitle ?? null, taskId: null, early: new Map() });
    return null;
  }

  if (typeof input.taskId !== "string" || input.taskId === "") return null;
  if (input.status === "deleted") return updateTask(state, input.taskId, null);
  const status = normalizeChecklistStatus(input.status);
  return updateTask(state, input.taskId, {
    id: input.taskId,
    ...(title !== "" ? { title } : {}),
    ...(activeTitle !== undefined ? { activeTitle } : {}),
    ...(status !== null ? { status } : {}),
  });
}

export function claudeChecklistFromToolResult(state: ClaudeChecklistState, toolUseId: string, toolUseResult: unknown): ChecklistUpdate | null {
  const call = state.pending.get(toolUseId);
  if (!call || isConfirmed(call)) return null;
  const result = taskResult.safeParse(toolUseResult).data;
  const calls = [...state.pending];
  const later = calls.slice(calls.findIndex(([id]) => id === toolUseId) + 1)
    .flatMap(([, other]) => other.kind === "create" && other.taskId !== null ? [other.taskId] : []);
  if (call.kind === "replace" || !result?.task) {
    state.pending.delete(toolUseId);
    dropSettled(state);
    // The requested list is already shown, so confirming it again would only wipe steps created since.
    return call.kind === "replace" && later.length === 0 ? checklistFromTodoList({ todos: result?.newTodos }) : null;
  }
  const { id } = result.task;
  const early = call.early.get(id);
  call.taskId = id;
  call.early.clear();
  dropSettled(state);
  if (early === null) return null;
  const item = { title: call.title, activeTitle: call.activeTitle, status: "pending" as const, ...early, id };
  return { kind: "merge", items: [item], ...(later.length > 0 ? { before: later } : {}) };
}
