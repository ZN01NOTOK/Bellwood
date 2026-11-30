// Invariant: every exported selector returns a referentially stable object or array for unchanged inputs via WeakMap caches.
import type { PmId } from "../shared/index.ts";
import type { WorkerEntry } from "./selectors.ts";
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

/**
 * Precondition: workers is a list of open standalone WorkerEntry items for one PM.
 * Postcondition: partitions side_chat entries from task Worker entries while preserving relative order and reference stability for the same array reference.
 */
export function partitionActiveWorkers(workers: readonly WorkerEntry[]): PartitionedActiveWorkers {
  void workers;
  throw new Error("Not implemented");
}

/**
 * Precondition: state is the current HubState and pmId identifies a PM.
 * Postcondition: returns the open side-chat WorkerEntry items owned by pmId, memoized by state references.
 */
export function openSideChatsOfPm(state: HubState, pmId: PmId): readonly WorkerEntry[] {
  void state;
  void pmId;
  throw new Error("Not implemented");
}

/**
 * Precondition: input reflects live main-conversation state.
 * Postcondition: returns true only when the main PM is busy, the user has unsent text or files, the PM has a project,
 * is not archived or read-only, and has fewer than MAX_OPEN_SIDE_CHATS_PER_PM open side chats.
 */
export function canMoveDraftToSideChat(input: MoveDraftToSideChatEligibility): boolean {
  void input;
  throw new Error("Not implemented");
}
