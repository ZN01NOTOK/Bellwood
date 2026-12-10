import { isJellyColorId, isPmFruit } from "../../shared/slimes.ts";
import { normalizeHealthVendor } from "../../shared/domain.ts";
import { isAgentVendor, type AgentVendor } from "../../shared/vendors.ts";
import type {
  Conversation,
  ConversationKind,
  HealthEntry,
  HealthModule,
  Message,
  MessageKind,
  MessageSender,
  MessageStatus,
  PersonaActor,
  PersonaChange,
  Pm,
  PmFallbackChoice,
  Project,
  ProjectFolder,
  ProjectStatus,
  WorkerKind,
  WorkerRecord,
  WorkerStatus,
  WorkerWorkspace,
} from "../../shared/domain.ts";
import { parseReviewTarget } from "../../shared/review.ts";
import type { ScheduleKind, ScheduleRecord, ScheduleStatus } from "../../shared/schedule.ts";
import type { WorkerRoleActor, WorkerRoleChange } from "../../shared/worker-roles.ts";

export const PM_SELECT =
  "SELECT p.*, a.archived_at, l.fruit AS look_fruit, l.color AS look_color, pin.pinned_at, CASE WHEN fb.pm_id IS NULL THEN 'default' WHEN fb.vendor IS NULL THEN 'off' ELSE fb.vendor END AS fallback_vendor FROM pms p LEFT JOIN pm_archives a ON a.pm_id = p.id LEFT JOIN pm_looks l ON l.pm_id = p.id LEFT JOIN pm_pins pin ON pin.pm_id = p.id LEFT JOIN pm_fallbacks fb ON fb.pm_id = p.id";

export interface PmDbRow {
  id: number;
  name: string;
  default_model: string | null;
  persona_file: string | null;
  vendor: string;
  effort: string | null;
  persona: string | null;
  persona_file_hash: string | null;
  created_at: number;
  archived_at?: number | null;
  look_fruit?: string | null;
  look_color?: string | null;
  pinned_at?: number | null;
  fallback_vendor?: string | null;
}

export interface ProjectDbRow {
  id: number;
  name: string;
  description: string | null;
  status: string;
  pm_id: number;
  conversation_id: number;
  setup_command: string | null;
  created_at: number;
  updated_at: number;
}

export interface ProjectFolderDbRow {
  id: number;
  project_id: number;
  path: string;
  is_main: number;
  added_at: number;
  removed_at: number | null;
}

export interface PersonaChangeDbRow {
  id: number;
  pm_id: number;
  actor: string;
  session_id: number | null;
  text_before: string;
  text_after: string;
  vendor_before: string;
  vendor_after: string;
  model_before: string | null;
  model_after: string | null;
  effort_before: string | null;
  effort_after: string | null;
  reason: string | null;
  revert_of: number | null;
  created_at: number;
}

export interface ConversationDbRow {
  id: number;
  kind: string;
  pm_id: number | null;
  project_id: number | null;
  title: string;
  created_at: number;
  purged_at?: number | null;
}

export interface MessageDbRow {
  id: number;
  conversation_id: number;
  session_id: number | null;
  worker_id: number | null;
  sender: string;
  kind: string;
  text: string;
  meta: string | null;
  collapsed: number;
  dedupe_key: string;
  status: string | null;
  failure_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkerDbRow {
  id: number;
  project_id: number | null;
  pm_id: number;
  pm_conversation_id: number;
  worker_conversation_id: number;
  kind: WorkerKind;
  title: string;
  task: string;
  model: string | null;
  effort: string | null;
  readonly: number;
  workspace: string;
  branch: string | null;
  worktree_path: string | null;
  base_commit: string | null;
  review_json: string | null;
  role_id: number | null;
  role_revision: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface WorkerRoleDbRow {
  id: number;
  project_id: number;
  name: string;
  summary: string;
  memory: string;
  revision: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface WorkerRoleChangeDbRow {
  id: number;
  role_id: number;
  revision: number;
  actor: string;
  session_id: number | null;
  text_before: string;
  text_after: string;
  summary_before: string;
  summary_after: string;
  reason: string | null;
  created_at: number;
}

export interface ScheduleDbRow {
  id: number;
  pm_id: number;
  name: string;
  kind: string;
  at_time: string | null;
  every_minutes: number | null;
  prompt: string;
  enabled: number;
  next_run_at: number;
  last_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_message_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface HealthDbRow {
  module: string;
  vendor: string;
  consecutive_failures: number;
  last_error: string | null;
  updated_at: number;
}

function toPmFallback(raw: string | null | undefined): PmFallbackChoice {
  if (raw === "off") return "off";
  if (typeof raw === "string" && isAgentVendor(raw)) return raw;
  return "default";
}

export function toPm(row: PmDbRow): Pm {
  return {
    id: row.id,
    name: row.name,
    avatarFruit: isPmFruit(row.look_fruit) ? row.look_fruit : null,
    avatarColor: isJellyColorId(row.look_color) ? row.look_color : null,
    vendor: row.vendor as AgentVendor,
    defaultModel: row.default_model,
    effort: row.effort,
    personaFile: row.persona_file,
    createdAt: row.created_at,
    archivedAt: row.archived_at ?? null,
    pinnedAt: row.pinned_at ?? null,
    fallback: toPmFallback(row.fallback_vendor),
  };
}

export function toConversation(row: ConversationDbRow): Conversation {
  return {
    id: row.id,
    kind: row.kind as ConversationKind,
    pmId: row.pm_id,
    projectId: row.project_id,
    title: row.title,
    createdAt: row.created_at,
    ...(row.purged_at != null ? { purgedAt: row.purged_at } : {}),
  };
}

/** Strip tool-call meta.input inside SQLite so large file contents are never read into JS. */
const messageColumns = (text: "text" | "''") =>
  `id, conversation_id, session_id, worker_id, sender, kind, ${text} AS text,
   CASE WHEN kind = 'tool' AND json_valid(meta) THEN json_remove(meta, '$.input') ELSE meta END AS meta,
   collapsed, dedupe_key, status, failure_reason, created_at, updated_at`;
export const WEB_MESSAGE_COLUMNS = messageColumns("text");
export const MESSAGE_SHAPE_COLUMNS = messageColumns("''");

export function parseMessageMeta(kind: string, raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (kind === "tool" && "input" in parsed) {
    const { input: _input, ...rest } = parsed;
    return rest;
  }
  return parsed;
}

export function toMessage(row: MessageDbRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sessionId: row.session_id,
    workerId: row.worker_id,
    sender: row.sender as MessageSender,
    kind: row.kind as MessageKind,
    text: row.text,
    meta: parseMessageMeta(row.kind, row.meta),
    collapsed: row.collapsed === 1,
    dedupeKey: row.dedupe_key,
    status: row.status as MessageStatus | null,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toHealth(row: HealthDbRow): HealthEntry {
  const module = row.module as HealthModule;
  const vendor = normalizeHealthVendor(module, row.vendor);
  return {
    module,
    ...(vendor === null ? {} : { vendor }),
    consecutiveFailures: row.consecutive_failures,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function toProject(row: ProjectDbRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status as ProjectStatus,
    pmId: row.pm_id,
    conversationId: row.conversation_id,
    setupCommand: row.setup_command,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toProjectFolder(row: ProjectFolderDbRow): ProjectFolder {
  return {
    id: row.id,
    projectId: row.project_id,
    path: row.path,
    isMain: row.is_main === 1,
    addedAt: row.added_at,
    removedAt: row.removed_at,
  };
}

export function toPersonaChange(row: PersonaChangeDbRow): PersonaChange {
  return {
    id: row.id,
    pmId: row.pm_id,
    actor: row.actor as PersonaActor,
    sessionId: row.session_id,
    textBefore: row.text_before,
    textAfter: row.text_after,
    vendorBefore: row.vendor_before as AgentVendor,
    vendorAfter: row.vendor_after as AgentVendor,
    modelBefore: row.model_before,
    modelAfter: row.model_after,
    effortBefore: row.effort_before,
    effortAfter: row.effort_after,
    reason: row.reason,
    revertOf: row.revert_of,
    createdAt: row.created_at,
  };
}

export function toWorkerRecord(row: WorkerDbRow): WorkerRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    pmId: row.pm_id,
    pmConversationId: row.pm_conversation_id,
    workerConversationId: row.worker_conversation_id,
    kind: row.kind,
    title: row.title,
    task: row.task,
    model: row.model,
    effort: row.effort,
    readonly: row.readonly === 1,
    workspace: row.workspace as WorkerWorkspace,
    branch: row.branch,
    worktreePath: row.worktree_path,
    baseCommit: row.base_commit,
    ...(row.review_json === null ? {} : { review: parseReviewTarget(row.review_json)! }),
    ...(row.role_id === null ? {} : { roleId: row.role_id }),
    ...(row.role_revision === null ? {} : { roleRevision: row.role_revision }),
    status: row.status as WorkerStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toWorkerRoleChange(row: WorkerRoleChangeDbRow): WorkerRoleChange {
  return {
    id: row.id,
    roleId: row.role_id,
    revision: row.revision,
    actor: row.actor as WorkerRoleActor,
    sessionId: row.session_id,
    textBefore: row.text_before,
    textAfter: row.text_after,
    summaryBefore: row.summary_before,
    summaryAfter: row.summary_after,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export function toSchedule(row: ScheduleDbRow): ScheduleRecord {
  return {
    id: row.id,
    pmId: row.pm_id,
    name: row.name,
    kind: row.kind as ScheduleKind,
    atTime: row.at_time,
    everyMinutes: row.every_minutes,
    prompt: row.prompt,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status as ScheduleStatus | null,
    lastError: row.last_error,
    lastMessageId: row.last_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
