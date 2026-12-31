import type { SessionActivity, WorkerLineStatus, WorkerStatus } from "./domain.ts";
import type { ReviewVerdict } from "./review.ts";

export interface WorkCapabilities {
  version: 1;
  groups: boolean;
  taskGraphs: "full";
  review?: boolean;
  triggerEvents?: boolean;
  triggerDelivery?: boolean;
  manualResume?: boolean;
  takeover?: boolean;
  resourceClaims?: boolean;
  workerQueue?: boolean;
  workerSearch?: boolean;
}
export const WORK_CAPABILITIES = {
  version: 1, groups: true, taskGraphs: "full", review: true, takeover: false, resourceClaims: false, workerQueue: true, workerSearch: true,
} as const satisfies WorkCapabilities;
export interface TaskGroup { id: number; name: string; status?: "open" | "closed" }
export interface IdleGroupChange extends TaskGroup { revision: number; status: "open" | "closed" }
export interface GroupCandidate extends TaskGroup {
  matchedName?: string;
  recentMember?: { workerId: number; title: string };
}
export interface GroupStart {
  newGroup?: string;
  groupId?: number;
  include?: number[];
  requestId?: string;
}
export interface GroupEdit {
  status?: "open" | "closed";
  groupId?: number;
  fromGroupId?: number;
  newGroup?: string;
  name?: string;
  add?: number[];
  remove?: number[];
  requestId?: string;
}
export interface GroupQuery {
  groupId?: number;
  name?: string;
  section?: "active" | "history";
  history?: boolean;
  workerId?: number;
  messageId?: number;
  limit?: number;
  cursor?: string;
}
export interface GroupReceipt {
  group: TaskGroup;
  workerIds: number[];
  changed: boolean;
  replayed: boolean;
  requestId?: string;
}
export type GroupReportMeta = {
  reviewFact?: import("./review.ts").ReviewFact;
  taskGroupAtReport?: TaskGroup | null;
  turnMessageId?: number | null;
  sourceMessageId?: number | null;
  reportedVerdict?: ReviewVerdict | null;
  reportedCommit?: string | null;
}
export interface GroupReport extends Omit<GroupReportMeta, "taskGroupAtReport"> {
  source: { kind: "unknown" | "ungrouped" } | { kind: "group"; group: TaskGroup };
  workerId: number;
  pmConversationId: number;
  workerConversationId?: number;
  messageId: number;
  createdAt: number;
  summary: string | null;
  status: WorkerLineStatus | null;
  beforeJoin?: boolean;
}
export type WorkerFailure = "worktree_failed" | "turn_failed";
export type WorkerEndOutcome = "done" | "cancelled" | "ended" | "failed";
/** How a Worker ended, decided once by the ledger. Absent from a daemon that does not decide it, and then not known. */
export type WorkerEndState = "done" | "failed" | "cancelled";
export interface GroupMember {
  outcome?: WorkerEndOutcome;
  endState?: WorkerEndState;
  failure?: WorkerFailure;
  workerId: number;
  conversationId: number;
  title: string;
  roleId: number | null;
  roleRevision: number | null;
  roleName: string | null;
  status: WorkerStatus;
  endedAt: number | null;
  purgedAt: number | null;
  activity: SessionActivity | null;
  preparing: boolean;
  /** Waiting in a worker queue: nothing has been created or run for it yet. */
  queued?: true;
  sandboxApprovalPending: boolean;
  joinedEventId: number;
  latestReport: GroupReport | null;
}
export interface GroupEvent {
  eventId: number;
  groupId: number;
  kind: "joined" | "left" | "renamed" | "report" | "ended";
  at: number;
  workerId: number | null;
  otherGroupId: number | null;
  previousName: string | null;
  name: string | null;
  legacyLabel: string | null;
  messageId: number | null;
  report?: GroupReport | null;
}
interface Page<T> { pmId: number; revision: number; items: T[]; next: string | null }
export type GroupPage =
  | (Page<GroupCandidate> & { kind: "groups" })
  | (Page<GroupMember> & { kind: "members"; group: TaskGroup; section?: GroupQuery["section"] })
  | (Page<GroupEvent> & { kind: "history"; group: TaskGroup })
  | (Page<GroupReport> & { kind: "reports"; group: TaskGroup; workerId: number })
  | (Page<GroupReport & { text: string }> & { kind: "original"; group: TaskGroup });

export interface WorkQuery extends GroupQuery {
  window?: "idle" | "completed" | "recent" | "workers" | "groups" | "members" | "activity" | "reports";
  search?: string;
  around?: string;
}

export type HistoryItem = import("./api.ts").CompletedWorkItem & { latestReport?: GroupReport | null; failure?: WorkerFailure };
export type WorkerMatch = GroupMember & { taskGroup?: TaskGroup; workerGroup?: string };
export type WorkPage = (
  | GroupPage
  | (Page<HistoryItem> & { kind: "completed" })
  | (Page<WorkerMatch> & { kind: "workers" })
) & { previous?: string | null; total?: number };
