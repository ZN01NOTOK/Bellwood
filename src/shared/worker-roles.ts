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
  plain?: import("./worker.ts").PlainReport;
  reportStatus: WorkerLineStatus | null;
  roleRevision: number | null;
  createdAt: number;
  updatedAt: number;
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
}

export interface WorkerRoleDetail extends WorkerRoleView {
  memory: string;
  findings: readonly MemoryFinding[];
  files: readonly MemoryTreeItem[];
  changes: readonly WorkerRoleChange[];
  envKeys: readonly string[];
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
