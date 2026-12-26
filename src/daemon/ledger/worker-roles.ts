import { pauseRoleTriggersIn } from "./trigger-event-rules.ts";
import {
  utf8Bytes,
  type AgentSessionRow,
  type PmId,
  type ProjectId,
  type WorkerLineStatus,
  type WorkerStatus,
} from "../../shared/domain.ts";
import type { LedgerActor } from "../../shared/ledger.ts";
import {
  ROLE_RECENT_WORKERS,
  WORKER_ROLES_MAX_PER_PROJECT,
  WORKER_ROLE_CHANGES_LIMIT,
} from "../../shared/limits.ts";
import {
  localDayFromMs,
  memoryOwnerKey,
  type MemoryOwner,
  type MemoryTreeItem,
  type WorkerRoleId,
} from "../../shared/memory.ts";
import {
  agentMemoryWriteVerdict,
  auditMemory,
  formatMemoryWriteRejection,
} from "../../shared/memory-audit.ts";
import {
  checkWorkerRoleName,
  checkWorkerRoleSummary,
  normalizeWorkerRoleName,
  normalizeWorkerRoleSummary,
} from "../../shared/worker-role-name.ts";
import type {
  RemoveWorkerRoleResult,
  ResolvedWorkerRole,
  RoleCatalogLine,
  SessionWorkerRole,
  SetWorkerRoleInput,
  SetWorkerRoleResult,
  UpdateWorkerRoleInput,
  WorkerRoleBareBaseline,
  WorkerRoleChange,
  WorkerRoleDetail,
  WorkerRoleRecentWorker,
  WorkerRoleView,
} from "../../shared/worker-roles.ts";
import { pmSharedPathsForProject } from "../memory/shared-audit.ts";
import type { MemoryStore, ReconcileMemoryIndexResult } from "../memory/store.ts";
import { getAgentSession, type Db } from "../store/index.ts";
import { assertHubLimit, fail, type LedgerContext, type Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import {
  toWorkerRoleChange,
  type ProjectDbRow,
  type WorkerRoleChangeDbRow,
  type WorkerRoleDbRow,
} from "./rows.ts";
import { buildProjectScorecardContext, type ProjectScorecardContext } from "./worker-role-scorecard.ts";

export type RoleEditor = { actor: "user" } | { actor: "pm"; session: AgentSessionRow } | { actor: "file" };

export interface WorkerRolesHooks {
  onMemoryChanged?: (owner: MemoryOwner) => void;
  listEnvKeys?: (owner: MemoryOwner) => readonly string[];
}

export type LedgerWorkerRoles = ReturnType<typeof createLedgerWorkerRoles>;

interface RolesEnv {
  ctx: LedgerContext;
  messages: LedgerMessages;
  persona: LedgerPersona;
  memoryStore: MemoryStore;
  hooks: WorkerRolesHooks;
}

const roleOwner = (roleId: WorkerRoleId): MemoryOwner => ({ kind: "role", roleId });

function safeRoleTree(store: MemoryStore, roleId: WorkerRoleId): MemoryTreeItem[] | null {
  try {
    return store.tree(roleOwner(roleId));
  } catch {
    return null;
  }
}

function recentWorkersOf(db: Db, roleId: WorkerRoleId, limit: number): WorkerRoleRecentWorker[] {
  const rows = db.all<{
    id: number;
    worker_conversation_id: number;
    title: string;
    status: string;
    role_revision: number | null;
    created_at: number;
    updated_at: number;
    report_status: string | null;
  }>(
    `SELECT w.id, w.worker_conversation_id, w.title, w.status, wra.role_revision, w.created_at, w.updated_at,
            (SELECT m.meta ->> '$.status'
               FROM messages m
              WHERE m.worker_id = w.id
                AND m.kind = 'worker'
                AND json_valid(m.meta)
                AND m.meta ->> '$.event' = 'report'
              ORDER BY m.id DESC LIMIT 1) AS report_status
       FROM worker_role_assignments wra
       JOIN workers w ON w.id = wra.worker_id
      WHERE wra.role_id = ?
      ORDER BY w.id DESC
      LIMIT ?`,
    roleId,
    limit,
  );
  return rows.map((r) => ({
    workerId: r.id,
    conversationId: r.worker_conversation_id,
    title: r.title,
    status: r.status as WorkerStatus,
    reportStatus: (r.report_status ?? null) as WorkerLineStatus | null,
    roleRevision: r.role_revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function missingRoleError(db: Db, projectId: ProjectId, name: string): Error {
  const active = db
    .all<{ name: string }>(
      "SELECT name FROM worker_roles WHERE project_id = ? AND archived_at IS NULL ORDER BY id ASC",
      projectId,
    )
    .map((r) => r.name);
  const suffix = active.length > 0 ? `当前可用角色：${active.join("、")}` : "当前还没有配置任何角色。";
  return fail("not_found", `项目里没有活跃角色“${name}”。${suffix}`);
}

function requireValidRoleName(raw: string): string {
  const err = checkWorkerRoleName(raw);
  if (err !== null) throw fail("invalid", err);
  return normalizeWorkerRoleName(raw);
}

function requireValidRoleSummary(raw: string): string {
  const err = checkWorkerRoleSummary(raw);
  if (err !== null) throw fail("invalid", err);
  return normalizeWorkerRoleSummary(raw);
}

function validRoleMemoryText(text: string): string {
  if (typeof text !== "string") throw fail("invalid", "记忆必须是文字");
  assertHubLimit("memory.text", text);
  return text;
}

function parseReason(raw: string | null | undefined, required: boolean): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "") {
    if (required) throw fail("invalid", "请用 --reason 说明这次改动的原因");
    return null;
  }
  assertHubLimit("memory.reason", trimmed);
  return trimmed;
}

function formatRoleNotice(
  actor: RoleEditor["actor"],
  pmName: string,
  action: "created" | "updated" | "archived" | "restored",
  roleName: string,
  reason: string | null,
): string {
  const reasonNote = reason === null ? "" : `。理由：${reason}`;
  if (actor === "file") return `发现角色“${roleName}”的记忆文件被手改过，已按文件更新`;
  const who = actor === "pm" ? pmName : "你";
  switch (action) {
    case "created":
      return `${who}新建了角色“${roleName}”${reasonNote}`;
    case "updated":
      return `${who}改了角色“${roleName}”${reasonNote}`;
    case "archived":
      return `${who}归档了角色“${roleName}”${reasonNote}`;
    case "restored":
      return `${who}恢复了角色“${roleName}”${reasonNote}`;
  }
}

function requireActiveProject(db: Db, projectId: ProjectId): ProjectDbRow {
  const row = db.get<ProjectDbRow>("SELECT * FROM projects WHERE id = ? AND status = 'active'", projectId);
  if (row === undefined) throw fail("not_found", `没有编号 ${projectId} 的项目`);
  return row;
}

function resolveRoleEditor(db: Db, actor: LedgerActor, project: ProjectDbRow): RoleEditor {
  if (actor.kind === "user") return { actor: "user" };
  const session = getAgentSession(db, actor.sessionId);
  if (session === null || session.role !== "pm" || session.pmId === null) {
    throw fail("forbidden", "只有项目经理可以修改项目角色");
  }
  if (session.pmId !== project.pm_id) throw fail("forbidden", "这个角色属于别的项目，管不着");
  return { actor: "pm", session };
}

function roleRowById(db: Db, roleId: WorkerRoleId): WorkerRoleDbRow | null {
  return db.get<WorkerRoleDbRow>("SELECT * FROM worker_roles WHERE id = ?", roleId) ?? null;
}

function activeRoleByName(db: Db, projectId: ProjectId, name: string): WorkerRoleDbRow | null {
  return (
    db.get<WorkerRoleDbRow>(
      "SELECT * FROM worker_roles WHERE project_id = ? AND name = ? AND archived_at IS NULL",
      projectId,
      normalizeWorkerRoleName(name),
    ) ?? null
  );
}

function assertActiveRoleQuota(db: Db, projectId: ProjectId): void {
  const activeCount =
    db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM worker_roles WHERE project_id = ? AND archived_at IS NULL",
      projectId,
    )?.count ?? 0;
  if (activeCount >= WORKER_ROLES_MAX_PER_PROJECT) {
    throw fail("conflict", `每个项目最多 ${WORKER_ROLES_MAX_PER_PROJECT} 个活跃角色，请先归档不用的角色`);
  }
}

function buildRoleView(
  env: RolesEnv,
  row: WorkerRoleDbRow,
  today: ReturnType<typeof localDayFromMs>,
  sharedFiles: readonly string[] | null,
  scorecards: ProjectScorecardContext,
): WorkerRoleView {
  const tree = safeRoleTree(env.memoryStore, row.id);
  const { findings } = auditMemory({ owner: "role", resident: row.memory, tree, today, sharedFiles });
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    summary: row.summary,
    revision: row.revision,
    memoryBytes: utf8Bytes(row.memory),
    fileCount: tree === null ? null : tree.filter((item) => !item.isDir).length,
    findingCount: findings.length,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    recentWorkers: recentWorkersOf(env.ctx.db, row.id, ROLE_RECENT_WORKERS),
    scorecard: scorecards.scorecardFor(row.id, row.revision),
  };
}

function buildRoleDetail(env: RolesEnv, row: WorkerRoleDbRow): WorkerRoleDetail {
  const nowMs = env.ctx.now();
  const today = localDayFromMs(nowMs);
  const sharedFiles = pmSharedPathsForProject(env.ctx.db, env.memoryStore, row.project_id);
  const scorecards = buildProjectScorecardContext(env.ctx.db, row.project_id, nowMs);
  const tree = safeRoleTree(env.memoryStore, row.id);
  const { findings } = auditMemory({ owner: "role", resident: row.memory, tree, today, sharedFiles });
  const changes = env.ctx.db
    .all<WorkerRoleChangeDbRow>(
      "SELECT * FROM worker_role_changes WHERE role_id = ? ORDER BY id DESC LIMIT ?",
      row.id,
      WORKER_ROLE_CHANGES_LIMIT,
    )
    .map(toWorkerRoleChange);
  const envKeys = env.hooks.listEnvKeys?.(roleOwner(row.id)) ?? [];
  return {
    ...buildRoleView(env, row, today, sharedFiles, scorecards),
    memory: row.memory,
    findings,
    files: tree ?? [],
    changes,
    envKeys,
    bareBaseline: scorecards.bareBaseline(),
  };
}

function recordDiskEditIn(env: RolesEnv, p: Pending, row: WorkerRoleDbRow, diskText: string): void {
  const { db, now } = env.ctx;
  const project = db.get<ProjectDbRow>("SELECT * FROM projects WHERE id = ? AND status = 'active'", row.project_id);
  if (project === undefined) return;
  const t = now();
  const nextRevision = row.revision + 1;
  db.run("UPDATE worker_roles SET memory = ?, revision = ?, updated_at = ? WHERE id = ?", diskText, nextRevision, t, row.id);
  const change = db.get<WorkerRoleChangeDbRow>(
    `INSERT INTO worker_role_changes (
       role_id, revision, actor, session_id, text_before, text_after, summary_before, summary_after, reason, created_at
     ) VALUES (?, ?, 'file', NULL, ?, ?, ?, ?, NULL, ?) RETURNING *`,
    row.id,
    nextRevision,
    row.memory,
    diskText,
    row.summary,
    row.summary,
    t,
  )!;
  const pm = env.persona.pmRow(project.pm_id);
  env.messages.insertSystemMessage(
    p,
    project.conversation_id,
    { event: "worker_role.changed", projectId: project.id, roleId: row.id, changeId: change.id, action: "updated" },
    formatRoleNotice("file", pm?.name ?? "项目经理", "updated", row.name, null),
  );
  p.after.push(() => env.hooks.onMemoryChanged?.(roleOwner(row.id)));
}

function reconcileRoleMemory(env: RolesEnv, roleId: WorkerRoleId, activePending?: Pending): ReconcileMemoryIndexResult | null {
  const { db, now, write } = env.ctx;
  const row = roleRowById(db, roleId);
  if (row === null) return null;
  const project = db.get<ProjectDbRow>("SELECT * FROM projects WHERE id = ?", row.project_id);
  const readOnly =
    row.archived_at !== null || project === undefined || project.status !== "active" || env.persona.isPmArchived(project.pm_id);
  return env.memoryStore.reconcileIndex(roleOwner(roleId), {
    dbText: row.memory,
    fallbackHash: null,
    readOnly,
    nowMs: now(),
    onDiskEdit: (diskText) => {
      if (activePending !== undefined) {
        recordDiskEditIn(env, activePending, row, diskText);
        return "staged";
      }
      if (!db.inTransaction) {
        write((txPending) => {
          const fresh = roleRowById(db, roleId);
          if (fresh !== null && fresh.archived_at === null && fresh.memory !== diskText) {
            recordDiskEditIn(env, txPending, fresh, diskText);
          }
        });
        return "committed";
      }
      return false;
    },
  });
}

function insertRoleChangeIn(
  db: Db,
  params: {
    roleId: WorkerRoleId;
    revision: number;
    editor: RoleEditor;
    textBefore: string;
    textAfter: string;
    summaryBefore: string;
    summaryAfter: string;
    reason: string | null;
    createdAt: number;
  },
): WorkerRoleChange {
  return toWorkerRoleChange(
    db.get<WorkerRoleChangeDbRow>(
      `INSERT INTO worker_role_changes (
         role_id, revision, actor, session_id, text_before, text_after, summary_before, summary_after, reason, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      params.roleId,
      params.revision,
      params.editor.actor,
      params.editor.actor === "pm" ? params.editor.session.id : null,
      params.textBefore,
      params.textAfter,
      params.summaryBefore,
      params.summaryAfter,
      params.reason,
      params.createdAt,
    )!,
  );
}

function setWorkerRoleCoreIn(
  env: RolesEnv,
  p: Pending,
  actor: LedgerActor,
  projectId: ProjectId,
  rawName: string,
  input: SetWorkerRoleInput,
): { roleId: WorkerRoleId; change: WorkerRoleChange | null; created: boolean } {
  const { db, now } = env.ctx;
  const project = requireActiveProject(db, projectId);
  env.persona.assertPmNotArchived(project.pm_id);
  const editor = resolveRoleEditor(db, actor, project);
  const name = requireValidRoleName(rawName);
  const text = validRoleMemoryText(input.text);
  const reason = parseReason(input.reason, editor.actor === "pm");
  const existing = activeRoleByName(db, projectId, name);
  const pm = env.persona.requirePm(project.pm_id);
  const t = now();
  if (existing === null) {
    assertActiveRoleQuota(db, projectId);
    if (input.summary === undefined) throw fail("invalid", "新建角色需要提供 --summary 简介");
    const summary = requireValidRoleSummary(input.summary);
    if (editor.actor === "pm") {
      const verdict = agentMemoryWriteVerdict("", text, localDayFromMs(t));
      if (!verdict.ok) throw fail("invalid", formatMemoryWriteRejection(verdict.findings, "zh"));
    }
    const row = db.get<WorkerRoleDbRow>(
      `INSERT INTO worker_roles (project_id, name, summary, memory, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, NULL, ?, ?) RETURNING *`,
      projectId,
      name,
      summary,
      text,
      t,
      t,
    )!;
    const change = insertRoleChangeIn(db, {
      roleId: row.id,
      revision: 1,
      editor,
      textBefore: "",
      textAfter: text,
      summaryBefore: "",
      summaryAfter: summary,
      reason,
      createdAt: t,
    });
    env.messages.insertSystemMessage(
      p,
      project.conversation_id,
      { event: "worker_role.changed", projectId, roleId: row.id, changeId: change.id, action: "created" },
      formatRoleNotice(editor.actor, pm.name, "created", name, reason),
    );
    p.after.push(() => {
      env.memoryStore.writeIndex(roleOwner(row.id), text);
      env.hooks.onMemoryChanged?.(roleOwner(row.id));
    });
    return { roleId: row.id, change, created: true };
  }

  if (existing !== null && input.createOnly) {
    throw fail("conflict", `项目里已经有同名角色“${existing.name}”`);
  }

  const nextSummary = input.summary === undefined ? existing.summary : requireValidRoleSummary(input.summary);
  if (editor.actor === "pm") {
    const verdict = agentMemoryWriteVerdict(existing.memory, text, localDayFromMs(t));
    if (!verdict.ok) throw fail("invalid", formatMemoryWriteRejection(verdict.findings, "zh"));
  }
  if (existing.memory === text && existing.summary === nextSummary) {
    return { roleId: existing.id, change: null, created: false };
  }
  const nextRevision = existing.revision + 1;
  db.run("UPDATE worker_roles SET summary = ?, memory = ?, revision = ?, updated_at = ? WHERE id = ?", nextSummary, text, nextRevision, t, existing.id);
  const change = insertRoleChangeIn(db, {
    roleId: existing.id,
    revision: nextRevision,
    editor,
    textBefore: existing.memory,
    textAfter: text,
    summaryBefore: existing.summary,
    summaryAfter: nextSummary,
    reason,
    createdAt: t,
  });
  env.messages.insertSystemMessage(
    p,
    project.conversation_id,
    { event: "worker_role.changed", projectId, roleId: existing.id, changeId: change.id, action: "updated" },
    formatRoleNotice(editor.actor, pm.name, "updated", existing.name, reason),
  );
  p.after.push(() => {
    env.memoryStore.writeIndex(roleOwner(existing.id), text);
    env.hooks.onMemoryChanged?.(roleOwner(existing.id));
  });
  return { roleId: existing.id, change, created: false };
}

function setWorkerRoleIn(
  env: RolesEnv,
  p: Pending,
  actor: LedgerActor,
  projectId: ProjectId,
  rawName: string,
  input: SetWorkerRoleInput,
): SetWorkerRoleResult {
  const { db } = env.ctx;
  const project = requireActiveProject(db, projectId);
  env.persona.assertPmNotArchived(project.pm_id);
  resolveRoleEditor(db, actor, project);
  const name = requireValidRoleName(rawName);
  const preExisting = activeRoleByName(db, projectId, name);
  if (preExisting !== null) reconcileRoleMemory(env, preExisting.id, p);
  const outcome = setWorkerRoleCoreIn(env, p, actor, projectId, name, input);
  return { role: buildRoleDetail(env, roleRowById(db, outcome.roleId)!), change: outcome.change, created: outcome.created };
}

function setWorkerRole(
  env: RolesEnv,
  actor: LedgerActor,
  projectId: ProjectId,
  rawName: string,
  input: SetWorkerRoleInput,
): SetWorkerRoleResult {
  const { db, write } = env.ctx;
  const project = requireActiveProject(db, projectId);
  env.persona.assertPmNotArchived(project.pm_id);
  resolveRoleEditor(db, actor, project);
  const name = requireValidRoleName(rawName);
  const preExisting = activeRoleByName(db, projectId, name);
  if (preExisting !== null) reconcileRoleMemory(env, preExisting.id);
  const outcome = write((p) => setWorkerRoleCoreIn(env, p, actor, projectId, name, input));
  return { role: buildRoleDetail(env, roleRowById(db, outcome.roleId)!), change: outcome.change, created: outcome.created };
}

function updateWorkerRoleById(
  env: RolesEnv,
  actor: LedgerActor,
  projectId: ProjectId,
  roleId: WorkerRoleId,
  input: UpdateWorkerRoleInput,
): SetWorkerRoleResult {
  const { db, now, write } = env.ctx;
  const project = requireActiveProject(db, projectId);
  env.persona.assertPmNotArchived(project.pm_id);
  const editor = resolveRoleEditor(db, actor, project);
  const pre = roleRowById(db, roleId);
  if (pre === null || pre.project_id !== projectId) throw fail("not_found", `项目里没有编号 ${roleId} 的角色`);
  if (pre.archived_at !== null) throw fail("conflict", "这个角色已归档，请先恢复");
  reconcileRoleMemory(env, roleId);

  const outcome = write((p) => {
    const existing = roleRowById(db, roleId);
    if (existing === null || existing.project_id !== projectId) throw fail("not_found", `项目里没有编号 ${roleId} 的角色`);
    if (existing.archived_at !== null) throw fail("conflict", "这个角色已归档，请先恢复");
    const nextName = input.name === undefined ? existing.name : requireValidRoleName(input.name);
    const nextSummary = input.summary === undefined ? existing.summary : requireValidRoleSummary(input.summary);
    const nextText = input.text === undefined ? existing.memory : validRoleMemoryText(input.text);
    const reason = parseReason(input.reason, editor.actor === "pm");
    const t = now();
    if (nextName !== existing.name) {
      const dup = activeRoleByName(db, projectId, nextName);
      if (dup !== null && dup.id !== existing.id) throw fail("conflict", `项目里已经有同名角色“${nextName}”`);
    }
    if (editor.actor === "pm" && input.text !== undefined) {
      const verdict = agentMemoryWriteVerdict(existing.memory, nextText, localDayFromMs(t));
      if (!verdict.ok) throw fail("invalid", formatMemoryWriteRejection(verdict.findings, "zh"));
    }
    if (nextName === existing.name && nextSummary === existing.summary && nextText === existing.memory) {
      return { change: null as WorkerRoleChange | null };
    }
    const nextRevision = existing.revision + 1;
    db.run(
      "UPDATE worker_roles SET name = ?, summary = ?, memory = ?, revision = ?, updated_at = ? WHERE id = ?",
      nextName,
      nextSummary,
      nextText,
      nextRevision,
      t,
      existing.id,
    );
    const change = insertRoleChangeIn(db, {
      roleId: existing.id,
      revision: nextRevision,
      editor,
      textBefore: existing.memory,
      textAfter: nextText,
      summaryBefore: existing.summary,
      summaryAfter: nextSummary,
      reason,
      createdAt: t,
    });
    const pm = env.persona.requirePm(project.pm_id);
    env.messages.insertSystemMessage(
      p,
      project.conversation_id,
      { event: "worker_role.changed", projectId, roleId: existing.id, changeId: change.id, action: "updated" },
      formatRoleNotice(editor.actor, pm.name, "updated", nextName, reason),
    );
    p.after.push(() => {
      env.memoryStore.writeIndex(roleOwner(existing.id), nextText);
      env.hooks.onMemoryChanged?.(roleOwner(existing.id));
    });
    return { change };
  });

  return { role: buildRoleDetail(env, roleRowById(db, roleId)!), change: outcome.change, created: false };
}

function archiveRoleRowIn(
  env: RolesEnv,
  p: Pending,
  project: ProjectDbRow,
  editor: RoleEditor,
  row: WorkerRoleDbRow,
  reason: string | null,
): RemoveWorkerRoleResult {
  if (row.archived_at !== null) return { roleId: row.id, name: row.name, alreadyArchived: true };
  const t = env.ctx.now();
  env.ctx.db.run("UPDATE worker_roles SET archived_at = ?, updated_at = ? WHERE id = ?", t, t, row.id);
  pauseRoleTriggersIn(env.ctx.db, p, project.pm_id, row.id, t);
  env.ctx.db.run("DELETE FROM memory_audit_state WHERE owner_key = ?", memoryOwnerKey(roleOwner(row.id)));
  const pm = env.persona.requirePm(project.pm_id);
  env.messages.insertSystemMessage(
    p,
    project.conversation_id,
    { event: "worker_role.changed", projectId: project.id, roleId: row.id, changeId: t, action: "archived" },
    formatRoleNotice(editor.actor, pm.name, "archived", row.name, reason),
  );
  p.after.push(() => {
    env.hooks.onMemoryChanged?.(roleOwner(row.id));
  });
  return { roleId: row.id, name: row.name, alreadyArchived: false };
}

function restoreWorkerRole(
  env: RolesEnv,
  actor: LedgerActor,
  projectId: ProjectId,
  roleId: WorkerRoleId,
  rawReason?: string | null,
): WorkerRoleDetail {
  const { db, now, write } = env.ctx;
  const project = requireActiveProject(db, projectId);
  env.persona.assertPmNotArchived(project.pm_id);
  const editor = resolveRoleEditor(db, actor, project);
  const reason = parseReason(rawReason, false);
  write((p) => {
    const existing = roleRowById(db, roleId);
    if (existing === null || existing.project_id !== projectId) throw fail("not_found", `项目里没有编号 ${roleId} 的角色`);
    if (existing.archived_at === null) return;
    assertActiveRoleQuota(db, projectId);
    if (activeRoleByName(db, projectId, existing.name) !== null) {
      throw fail("conflict", `项目里已经有同名活跃角色“${existing.name}”，请先归档或改名后再恢复`);
    }
    const t = now();
    db.run("UPDATE worker_roles SET archived_at = NULL, updated_at = ? WHERE id = ?", t, existing.id);
    const pm = env.persona.requirePm(project.pm_id);
    env.messages.insertSystemMessage(
      p,
      project.conversation_id,
      { event: "worker_role.changed", projectId, roleId: existing.id, changeId: t, action: "restored" },
      formatRoleNotice(editor.actor, pm.name, "restored", existing.name, reason),
    );
    p.after.push(() => {
      env.memoryStore.writeIndex(roleOwner(existing.id), existing.memory);
      env.hooks.onMemoryChanged?.(roleOwner(existing.id));
    });
  });
  return buildRoleDetail(env, roleRowById(db, roleId)!);
}

export function createLedgerWorkerRoles(
  ctx: LedgerContext,
  messages: LedgerMessages,
  persona: LedgerPersona,
  memoryStore: MemoryStore,
  hooks: WorkerRolesHooks = {},
) {
  const env: RolesEnv = { ctx, messages, persona, memoryStore, hooks };
  const { db, now, write } = ctx;

  const listWithBaseline = (
    projectId: ProjectId,
    options?: { includeArchived?: boolean },
  ): { roles: WorkerRoleView[]; bareBaseline: WorkerRoleBareBaseline } => {
    requireActiveProject(db, projectId);
    const nowMs = now();
    const today = localDayFromMs(nowMs);
    const sharedFiles = pmSharedPathsForProject(db, memoryStore, projectId);
    const scorecards = buildProjectScorecardContext(db, projectId, nowMs);
    const sql = options?.includeArchived
      ? "SELECT * FROM worker_roles WHERE project_id = ? ORDER BY archived_at IS NOT NULL, id ASC"
      : "SELECT * FROM worker_roles WHERE project_id = ? AND archived_at IS NULL ORDER BY id ASC";
    const roles = db.all<WorkerRoleDbRow>(sql, projectId).map((row) => buildRoleView(env, row, today, sharedFiles, scorecards));
    return { roles, bareBaseline: scorecards.bareBaseline() };
  };

  const list = (projectId: ProjectId, options?: { includeArchived?: boolean }): WorkerRoleView[] =>
    listWithBaseline(projectId, options).roles;

  const bareBaseline = (projectId: ProjectId): WorkerRoleBareBaseline => {
    requireActiveProject(db, projectId);
    return buildProjectScorecardContext(db, projectId, now()).bareBaseline();
  };

  const show = (projectId: ProjectId, rawName: string, activePending?: Pending): WorkerRoleDetail => {
    requireActiveProject(db, projectId);
    const name = normalizeWorkerRoleName(rawName);
    const existing = activeRoleByName(db, projectId, name);
    if (existing === null) throw missingRoleError(db, projectId, name);
    reconcileRoleMemory(env, existing.id, activePending);
    const fresh = roleRowById(db, existing.id);
    if (fresh === null || fresh.archived_at !== null) throw missingRoleError(db, projectId, name);
    return buildRoleDetail(env, fresh);
  };

  const showById = (projectId: ProjectId, roleId: WorkerRoleId): WorkerRoleDetail => {
    requireActiveProject(db, projectId);
    const existing = roleRowById(db, roleId);
    if (existing === null || existing.project_id !== projectId) throw fail("not_found", `项目里没有编号 ${roleId} 的角色`);
    reconcileRoleMemory(env, existing.id);
    return buildRoleDetail(env, roleRowById(db, roleId)!);
  };

  const removeIn = (p: Pending, actor: LedgerActor, projectId: ProjectId, rawName: string, rawReason?: string | null): RemoveWorkerRoleResult => {
    const project = requireActiveProject(db, projectId);
    persona.assertPmNotArchived(project.pm_id);
    const editor = resolveRoleEditor(db, actor, project);
    const name = requireValidRoleName(rawName);
    const reason = parseReason(rawReason, editor.actor === "pm");
    const existing = activeRoleByName(db, projectId, name);
    if (existing === null) throw missingRoleError(db, projectId, name);
    return archiveRoleRowIn(env, p, project, editor, existing, reason);
  };

  const remove = (actor: LedgerActor, projectId: ProjectId, rawName: string, rawReason?: string | null): RemoveWorkerRoleResult =>
    write((p) => removeIn(p, actor, projectId, rawName, rawReason));

  const archiveById = (actor: LedgerActor, projectId: ProjectId, roleId: WorkerRoleId, rawReason?: string | null): RemoveWorkerRoleResult => {
    const project = requireActiveProject(db, projectId);
    persona.assertPmNotArchived(project.pm_id);
    const editor = resolveRoleEditor(db, actor, project);
    const reason = parseReason(rawReason, editor.actor === "pm");
    return write((p) => {
      const existing = roleRowById(db, roleId);
      if (existing === null || existing.project_id !== projectId) throw fail("not_found", `项目里没有编号 ${roleId} 的角色`);
      return archiveRoleRowIn(env, p, project, editor, existing, reason);
    });
  };

  const resolveForDispatch = (projectId: ProjectId, rawName: string): ResolvedWorkerRole => {
    requireActiveProject(db, projectId);
    const name = normalizeWorkerRoleName(rawName);
    const row = activeRoleByName(db, projectId, name);
    if (row === null) throw missingRoleError(db, projectId, name);
    return { roleId: row.id, name: row.name, revision: row.revision };
  };

  const resolveForSession = (roleId: WorkerRoleId, roleRevision: number): SessionWorkerRole | null => {
    const row = roleRowById(db, roleId);
    if (row === null) return null;
    const pinned = db.get<{ text_after: string }>(
      "SELECT text_after FROM worker_role_changes WHERE role_id = ? AND revision = ? ORDER BY id DESC LIMIT 1",
      roleId,
      roleRevision,
    );
    return { roleId: row.id, name: row.name, revision: roleRevision, resident: pinned !== undefined ? pinned.text_after : row.memory };
  };

  const catalogForProject = (projectId: ProjectId): RoleCatalogLine[] =>
    db
      .all<{ name: string; summary: string }>(
        "SELECT name, summary FROM worker_roles WHERE project_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT ?",
        projectId,
        WORKER_ROLES_MAX_PER_PROJECT,
      )
      .map((r) => ({ name: r.name, summary: r.summary }));

  const activeRoleIdsForPm = (pmId: PmId): WorkerRoleId[] =>
    db
      .all<{ id: number }>(
        `SELECT r.id FROM worker_roles r JOIN projects p ON p.id = r.project_id
          WHERE p.pm_id = ? AND p.status = 'active' AND r.archived_at IS NULL ORDER BY r.id ASC LIMIT ?`,
        pmId,
        WORKER_ROLES_MAX_PER_PROJECT,
      )
      .map((r) => r.id);

  const assertRoleMemoryAccess = (roleId: WorkerRoleId, mode: "read" | "write"): void => {
    const row = roleRowById(db, roleId);
    if (row === null) throw fail("not_found", `没有编号 ${roleId} 的角色`);
    const project = db.get<ProjectDbRow>("SELECT * FROM projects WHERE id = ? AND status = 'active'", row.project_id);
    if (project === undefined) throw fail("not_found", "角色所属项目不存在或已删除");
    if (mode === "write") {
      persona.assertPmNotArchived(project.pm_id);
      if (row.archived_at !== null) throw fail("conflict", "这个角色已归档，请先恢复");
    }
  };

  const setIn = (p: Pending, actor: LedgerActor, projectId: ProjectId, name: string, input: SetWorkerRoleInput) =>
    setWorkerRoleIn(env, p, actor, projectId, name, input);
  const set = (actor: LedgerActor, projectId: ProjectId, name: string, input: SetWorkerRoleInput) =>
    setWorkerRole(env, actor, projectId, name, input);
  const updateById = (actor: LedgerActor, projectId: ProjectId, roleId: WorkerRoleId, input: UpdateWorkerRoleInput) =>
    updateWorkerRoleById(env, actor, projectId, roleId, input);
  const restore = (actor: LedgerActor, projectId: ProjectId, roleId: WorkerRoleId, reason?: string | null) =>
    restoreWorkerRole(env, actor, projectId, roleId, reason);
  const reconcileRoleMemoryIndex = (roleId: WorkerRoleId, activePending?: Pending) =>
    reconcileRoleMemory(env, roleId, activePending);

  return {
    list,
    listWithBaseline,
    bareBaseline,
    show,
    showById,
    setIn,
    set,
    updateById,
    removeIn,
    remove,
    archiveById,
    restore,
    resolveForDispatch,
    resolveForSession,
    catalogForProject,
    activeRoleIdsForPm,
    reconcileRoleMemoryIndex,
    assertRoleMemoryAccess,
    api: {
      listWorkerRoles: list,
      listWorkerRolesWithBaseline: listWithBaseline,
      getWorkerRoleBareBaseline: bareBaseline,
      getWorkerRole: show,
      getWorkerRoleById: showById,
      setWorkerRole: set,
      updateWorkerRoleById: updateById,
      removeWorkerRole: remove,
      archiveWorkerRoleById: archiveById,
      restoreWorkerRole: restore,
      resolveWorkerRoleForDispatch: resolveForDispatch,
      resolveWorkerRoleForSession: resolveForSession,
      roleCatalogForProject: catalogForProject,
      activeRoleIdsForPm,
    },
  };
}
