import type { SessionActivity, WorkerLineStatus, WorkerStatus } from "./domain.ts";
import type { ReviewVerdict } from "./review.ts";

export interface WorkCapabilities {
  version: 1;
  groups: boolean;
  taskGraphs: "full";
  review?: boolean;
  triggerEvents?: boolean;
  takeover?: boolean;
  resourceClaims?: boolean;
  workerQueue?: boolean;
}
export const WORK_CAPABILITIES = {
  version: 1, groups: true, taskGraphs: "full", review: true, takeover: false, resourceClaims: false, workerQueue: true,
} as const satisfies WorkCapabilities;
export interface TaskGroup { id: number; name: string }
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
  backgroundInterrupted?: true;
  emptyWakeTurnId?: number;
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
export interface WorkerCompletion {
  workerId: number;
  pmId: number;
  conversationId: number;
  endedAt: number;
  owner: "worker" | "graph" | "side_chat";
  taskGroup: TaskGroup | null;
  outcome: "done" | "problem" | "gave_up" | "failed" | "review_failed" | "cancelled" | "interrupted" | "ended";
  turnId?: number;
  turnEndedAt?: number;
  stopSource?: import("./turn.ts").StopSource;
  failureMessageId?: number;
  failedAt?: number;
  reason?: string;
  /** The last readable report can predate the final turn. */
  sourceMessageId?: number;
  reportMessageId?: number;
  reportedAt?: number;
}
export interface GroupMember {
  completion?: WorkerCompletion;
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
  window?: "completed" | "recent" | "workers" | "groups" | "members" | "activity" | "reports";
  search?: string;
  around?: string;
}

export type HistoryItem = import("./api.ts").CompletedWorkItem & { latestReport?: GroupReport | null; failure?: WorkerFailure };
export type WorkerMatch = GroupMember & { taskGroup?: TaskGroup; workerGroup?: string };
export type WorkPage = (
  | GroupPage
  | (Page<HistoryItem> & { kind: "completed" })
  | (Page<WorkerMatch> & { kind: "workers" })
) & { previous?: string | null; total?: number } & Partial<import("./change-stream.ts").ChangeCursor>;
