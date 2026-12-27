import type { ChangeDataMap, IdleGroupChange, TaskGroup } from "../shared/index.ts";
import type { ConversationView, HubState } from "./state.ts";
import { MAX_PENDING_GROUP_CHANGES, WORKER_GROUP_MAX_CHARS } from "./limits.ts";

export interface WithWorkerGroup {
  readonly workerGroup?: string;
  readonly taskGroup?: TaskGroup;
}

/** Reads `workerGroup` structurally so older daemons, which omit it, read as ungrouped. Only an explicit non-blank name groups. */
export function workerGroupOf(source: object | null | undefined): string | undefined {
  if (source == null || !("workerGroup" in source)) return undefined;
  const raw = (source as { workerGroup?: unknown }).workerGroup;
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return name === "" ? undefined : name.slice(0, WORKER_GROUP_MAX_CHARS);
}

export function workerGroupField(source: WithWorkerGroup): WithWorkerGroup {
  if (source.taskGroup) return { taskGroup: source.taskGroup };
  const workerGroup = workerGroupOf(source);
  return workerGroup === undefined ? {} : { workerGroup };
}

export function withWorkerGroup(view: ConversationView, fields: WithWorkerGroup): ConversationView {
  if (view.workerGroup === fields.workerGroup && view.taskGroup?.id === fields.taskGroup?.id &&
      view.taskGroup?.name === fields.taskGroup?.name) return view;
  const { taskGroup: _task, workerGroup: _legacy, ...rest } = view;
  return { ...rest, ...fields };
}

export function updateWorkerGroups(views: HubState["conversations"], data: ChangeDataMap["project.updated"]) {
  if (!data.taskGroupsChanged) return views;
  const { workerIds, current } = data.taskGroupsChanged;
  const changed = new Set(workerIds);
  let result = views;
  for (const view of Object.values(views)) {
    if (view.conversation.pmId !== data.project.pmId || view.workerId === undefined) continue;
    if (changed.size ? !changed.has(view.workerId) : !current || view.taskGroup?.id !== current.id) continue;
    const next = withWorkerGroup(view, current ? { taskGroup: current } : {});
    if (view === next) continue;
    if (result === views) result = { ...views };
    result[view.conversation.id] = next;
  }
  return result;
}

export function pendingGroups(previous: readonly IdleGroupChange[] = [], updates: readonly IdleGroupChange[]) {
  const replaced = new Set(updates.map(group => group.id));
  return [...updates, ...previous.filter(group => !replaced.has(group.id))].slice(0, MAX_PENDING_GROUP_CHANGES);
}
