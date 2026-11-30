import { MAX_OPEN_SIDE_CHATS_PER_PM, type PmId } from "../shared/index.ts";
import { workersOf, type WorkerEntry } from "./selectors.ts";
import type { HubState } from "./state.ts";

export interface PartitionedActiveWorkers {
  readonly sideChats: readonly WorkerEntry[];
  readonly taskWorkers: readonly WorkerEntry[];
}

export interface MoveDraftToSideChatEligibility {
  pmBusy: boolean;
  hasDraft: boolean;
  hasProject: boolean;
  archived: boolean;
  readOnly: boolean;
  openSideChatCount: number;
}

const partitions = new WeakMap<readonly WorkerEntry[], PartitionedActiveWorkers>();
export function partitionActiveWorkers(workers: readonly WorkerEntry[]): PartitionedActiveWorkers {
  const hit = partitions.get(workers);
  if (hit) return hit;
  const sideChats: WorkerEntry[] = [];
  const taskWorkers: WorkerEntry[] = [];
  for (const worker of workers) {
    if (worker.ended) continue;
    (worker.workerKind === "side_chat" ? sideChats : taskWorkers).push(worker);
  }
  const result = { sideChats, taskWorkers };
  partitions.set(workers, result);
  return result;
}

export function openSideChatsOfPm(state: HubState, pmId: PmId): readonly WorkerEntry[] {
  return partitionActiveWorkers(workersOf(state, pmId)).sideChats;
}

export function canMoveDraftToSideChat(input: MoveDraftToSideChatEligibility): boolean {
  return input.pmBusy && input.hasDraft && input.hasProject && !input.archived && !input.readOnly && input.openSideChatCount < MAX_OPEN_SIDE_CHATS_PER_PM;
}
