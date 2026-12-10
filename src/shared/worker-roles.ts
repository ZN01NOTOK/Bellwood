import type { ConversationId, ProjectId, SessionId, WorkerId, WorkerLineStatus, WorkerStatus } from "./domain.ts";
import type { MemoryTreeItem, WorkerRoleId } from "./memory.ts";
import type { MemoryFinding } from "./memory-audit.ts";

export type WorkerRoleChangeId = number;

export const WORKER_ROLE_ACTORS = ["user", "pm", "file"] as const;
export type WorkerRoleActor = (typeof WORKER_ROLE_ACTORS)[number];

export interface WorkerRoleChange {
  id: WorkerRoleChangeId;
  roleId: WorkerRoleId;
  revision: number;
  actor: WorkerRoleActor;
  sessionId: SessionId | null;
  textBefore: string;
  textAfter: string;
  summaryBefore: string;
  summaryAfter: string;
  reason: string | null;
  createdAt: number;
}

export interface WorkerRoleRecentWorker {
  workerId: WorkerId;
  conversationId?: ConversationId | null;
  title: string;
  status: WorkerStatus;
  reportStatus: WorkerLineStatus | null;
  roleRevision: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoleRateMetric {
  readonly count: number;
  readonly total: number;
}

export interface RoleRevisionScore {
  readonly revision: number;
  readonly uses: number;
  readonly settled: number;
  readonly firstPass: number;
  readonly rework: number;
  readonly deliveredReviewFail: number;
  readonly deliveredReviewTotal: number;
}

export interface RoleRevisionComparison {
  readonly beforeRevisionMax: number;
  readonly currentRevision: number;
  readonly before: RoleRateMetric;
  readonly after: RoleRateMetric;
}

export interface WorkerRoleBareBaseline {
  readonly uses7d: number;
  readonly uses30d: number;
  readonly lastUsedAt: number | null;
  readonly settled30d: number;
  readonly firstPass30d: number;
  readonly deliveredReviewFail: RoleRateMetric;
  readonly asReviewerFail: RoleRateMetric;
  readonly rework: RoleRateMetric;
  readonly timeout: RoleRateMetric;
  readonly problem: RoleRateMetric;
}

export interface WorkerRoleScorecard extends WorkerRoleBareBaseline {
  readonly revisionCount: number;
  readonly byRevision: readonly RoleRevisionScore[];
  readonly revisionComparison: RoleRevisionComparison | null;
}

export function emptyWorkerRoleBareBaseline(): WorkerRoleBareBaseline {
  return {
    uses7d: 0,
    uses30d: 0,
    lastUsedAt: null,
    settled30d: 0,
    firstPass30d: 0,
    deliveredReviewFail: { count: 0, total: 0 },
    asReviewerFail: { count: 0, total: 0 },
    rework: { count: 0, total: 0 },
    timeout: { count: 0, total: 0 },
    problem: { count: 0, total: 0 },
  };
}

export function emptyWorkerRoleScorecard(revision = 1): WorkerRoleScorecard {
  return {
    ...emptyWorkerRoleBareBaseline(),
    revisionCount: Math.max(0, revision - 1),
    byRevision: [],
    revisionComparison: null,
  };
}

export interface WorkerRoleView {
  id: WorkerRoleId;
  projectId: ProjectId;
  name: string;
  summary: string;
  revision: number;
  memoryBytes: number;
  fileCount: number | null;
  findingCount: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  recentWorkers: WorkerRoleRecentWorker[];
  scorecard: WorkerRoleScorecard;
}

export interface WorkerRoleDetail extends WorkerRoleView {
  memory: string;
  findings: readonly MemoryFinding[];
  files: readonly MemoryTreeItem[];
  changes: readonly WorkerRoleChange[];
  envKeys: readonly string[];
  bareBaseline: WorkerRoleBareBaseline;
}

export interface RoleCatalogLine {
  name: string;
  summary: string;
}

export interface SetWorkerRoleInput {
  summary?: string;
  text: string;
  reason?: string | null;
  createOnly?: boolean;
}

export interface UpdateWorkerRoleInput {
  name?: string;
  summary?: string;
  text?: string;
  reason?: string | null;
}

export interface SetWorkerRoleResult {
  role: WorkerRoleDetail;
  change: WorkerRoleChange | null;
  created: boolean;
}

export interface RemoveWorkerRoleResult {
  roleId: WorkerRoleId;
  name: string;
  alreadyArchived: boolean;
}

export interface ResolvedWorkerRole {
  roleId: WorkerRoleId;
  name: string;
  revision: number;
}

export interface SessionWorkerRole extends ResolvedWorkerRole {
  resident: string;
}
