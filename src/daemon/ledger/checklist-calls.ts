import type { ChecklistActivity, ChecklistItemPatch, ChecklistOutcome, ChecklistRequest, ChecklistUpdate } from "../../shared/checklist.ts";
import { CHECKLIST_MAX_ITEMS, CHECKLIST_PENDING_CALLS_MAX } from "../../shared/limits.ts";

/** What happened to a task before its step is listed. */
interface HeldTask {
  /** Combined updates; null means deleted. */
  patch: ChecklistItemPatch | null;
  /** Tool ranges that ran while the task was in progress. */
  activity: ChecklistActivity[];
}

interface PendingCall {
  step: ChecklistRequest["step"];
  outcome: ChecklistOutcome | null;
  /** Tasks named since this call. Parallel calls can name a task before its create is confirmed; confirmation keeps only its own. */
  tasks: Map<string, HeldTask>;
}

/** Calls in request order. A confirmed call stays only while an earlier one is unresolved, so a later step never takes its number. */
export type ChecklistCalls = Map<string, PendingCall>;

export interface ListedChange {
  uuid: string;
  update: ChecklistUpdate;
  activity?: ChecklistActivity[];
}

const heldId = ({ outcome }: PendingCall) => (outcome !== null && "id" in outcome ? outcome.id : null);

function listedChange(uuid: string, { step, outcome, tasks }: PendingCall): ListedChange | null {
  if (outcome === null) return null;
  if ("update" in outcome) return { uuid, update: outcome.update };
  const task = tasks.get(outcome.id);
  if (step === null || task?.patch === null) return null;
  return {
    uuid,
    update: { kind: "merge", items: [{ ...step, status: "pending", ...task?.patch, id: outcome.id }] },
    ...(task?.activity.length ? { activity: task.activity } : {}),
  };
}

function release(calls: ChecklistCalls, all = false): ListedChange[] {
  const changes: ListedChange[] = [];
  for (const [callId, call] of calls) {
    if (call.outcome === null && !all) break;
    calls.delete(callId);
    const change = listedChange(callId, call);
    if (change !== null) changes.push(change);
  }
  return changes;
}

export const releaseAllCalls = (calls: ChecklistCalls): ListedChange[] => release(calls, true);

/** What `releaseAllCalls` would list, without releasing it. */
export const heldChanges = (calls: ChecklistCalls): ListedChange[] => release(new Map(calls), true);

function dropOldest(map: Map<string, unknown>): void {
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

export function requestCall(calls: ChecklistCalls, { callId, step }: ChecklistRequest): ListedChange[] {
  if (calls.has(callId)) return [];
  let released: ListedChange[] = [];
  if (calls.size >= CHECKLIST_PENDING_CALLS_MAX) {
    dropOldest(calls);
    released = release(calls);
  }
  calls.set(callId, { step, outcome: null, tasks: new Map() });
  return released;
}

/** Without an outcome that fits the request, the call failed. */
export function settleCalls(calls: ChecklistCalls, callIds: readonly string[], outcome: ChecklistOutcome | undefined): ListedChange[] {
  for (const callId of callIds) {
    const call = calls.get(callId);
    if (call === undefined || call.outcome !== null) continue;
    if (outcome === undefined || "id" in outcome !== (call.step !== null)) {
      calls.delete(callId);
      continue;
    }
    call.outcome = outcome;
    const id = heldId(call);
    const task = id === null ? undefined : call.tasks.get(id);
    call.tasks = new Map(id !== null && task ? [[id, task]] : []);
  }
  return release(calls);
}

function rememberPatch({ tasks }: PendingCall, id: string, patch: ChecklistItemPatch | null): void {
  const task = tasks.get(id);
  if (task) {
    if (task.patch !== null) task.patch = patch && { ...task.patch, ...patch };
    return;
  }
  if (tasks.size >= CHECKLIST_MAX_ITEMS) dropOldest(tasks);
  tasks.set(id, { patch, activity: [] });
}

/** Records a change on the calls it may concern. Returns false when its step is held, so the change must wait with it. */
function noteTask(calls: ChecklistCalls, id: string, patch: ChecklistItemPatch | null): boolean {
  const steps = [...calls.values()].filter((call) => call.step !== null);
  const held = steps.find((call) => heldId(call) === id);
  for (const call of held ? [held] : steps.filter((call) => call.outcome === null)) rememberPatch(call, id, patch);
  return held === undefined;
}

/** Returns what changes in the listed steps now. A new whole list drops every earlier call, whoever sent it. */
export function routeUpdate(calls: ChecklistCalls, update: ChecklistUpdate): ChecklistUpdate | null {
  if (update.kind === "replace") {
    calls.clear();
    return update;
  }
  if (calls.size === 0) return update;
  if (update.kind === "remove") {
    const ids = update.ids.filter((id) => noteTask(calls, id, null));
    return ids.length === 0 ? null : { kind: "remove", ids };
  }
  const items = update.items.filter((patch) => noteTask(calls, patch.id, patch)).flatMap((patch) => {
    if (patch.title === undefined || patch.status === undefined) return [patch];
    // A title with a status would add an unknown task before its create is confirmed; split, they only change a known one.
    const { title, ...rest } = patch;
    return [rest, { id: patch.id, title }];
  });
  return items.length === 0 ? null : { kind: "merge", items };
}

export function noteTool(calls: ChecklistCalls, toolUseId: string): void {
  for (const { tasks } of calls.values()) {
    for (const [stepId, { patch, activity }] of tasks) {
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
