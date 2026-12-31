import { existsSync } from "node:fs";
import type { AgentSessionRow, ConversationId, PmId } from "../../../shared/domain.ts";
import type { CapabilityKey, WorkerCapabilities } from "../../../shared/pm-capabilities.ts";
import type { HubCallContext, WorkspaceProbe as ProbeResult } from "../../../shared/ledger.ts";
import { workerWorktreePath } from "../../../shared/paths.ts";
import { UserBlockedError, userBlockerKindOf } from "../../../shared/user-blockers.ts";
import { AGENT_VENDORS, WILDCARD_QUOTA_BUCKET, checkEffort, checkModel, checkModelEffort, isAgentVendor, modelEffortsOf, normalizeEffortInput, splitModelEffort, vendorLabel, type AgentVendor } from "../../../shared/vendors.ts";
import type { BucketQuotaObservation } from "../../quota/observed-quota.ts";
import { workerBranchName } from "../../../shared/worker.ts";
import type { ResolvedWorkerRole } from "../../../shared/worker-roles.ts";
import { writeWorkerCapabilities } from "../capability-rows.ts";
import { fail } from "../context.ts";
import type { Pending } from "../context.ts";
import { toConversation } from "../rows.ts";
import type { ConversationDbRow, ProjectDbRow, WorkerDbRow } from "../rows.ts";
import { hasGitCommitSync } from "../task-graph-handoff.ts";
import { workerRow } from "./ctx.ts";
import { enqueueFirstTurn, insertLine, insertPmMessage } from "./lines.ts";
import { holdWorkerForSandboxIn } from "./sandbox.ts";
import { enqueueWorkspacePrepIn } from "./worktree.ts";
import { gitFailed, taskDedupeKey } from "./text.ts";
import { startMaxTime } from "./timers.ts";
import { currentGroup } from "../task-groups.ts";
import { workerTriggerIn } from "./trigger-events.ts";
import type { WorkersCtx } from "./types.ts";

export type WorkspaceProbe = Omit<Extract<ProbeResult, { kind: "ok" }>, "kind">;

export type InheritedWorkspace = { branch: string; worktreePath: string; baseCommit: string };

export const reusableWorktree = (worker: WorkerDbRow, projectId: number): boolean =>
  worker.workspace === "worktree" &&
  worker.project_id === projectId &&
  worker.base_commit !== null &&
  worker.worktree_path !== null &&
  worker.worktree_path !== "" &&
  worker.branch !== null &&
  existsSync(worker.worktree_path);

export function probeWorkspaceForStep(
  w: WorkersCtx,
  projectId: number,
  mainFolder: string,
  context: HubCallContext | undefined,
  allowSyncFallback: boolean,
): WorkspaceProbe {
  if (context?.workspace !== undefined) {
    if (context.workspace.kind === "failed") throw gitFailed(context.workspace.error);
    return context.workspace;
  }
  if (!allowSyncFallback) {
    throw new Error("worker.start without noWorktree needs context.workspace (probe the main folder first)");
  }
  const hadWorktree =
    w.db.get("SELECT 1 AS x FROM workers WHERE project_id = ? AND workspace = 'worktree' AND base_commit IS NOT NULL LIMIT 1", projectId) !==
    undefined;
  return {
    isRepoWithCommit: hadWorktree || hasGitCommitSync(mainFolder),
    hasUncommittedChanges: false,
  };
}

export function checkTargetVendorUsable(w: WorkersCtx, vendor: AgentVendor): void {
  const kind = userBlockerKindOf(w.ctx.vendorAvailability(vendor));
  if (kind !== null) throw new UserBlockedError({ kind, vendor, device: w.ctx.deviceName() });
}

function formatAutoDispatchQuotaBlock(
  w: WorkersCtx,
  vendor: AgentVendor,
  model: string | null,
  quota: BucketQuotaObservation,
): string {
  const scopeParts: string[] = [vendorLabel(vendor)];
  if (model !== null && model.trim() !== "") scopeParts.push(`模型 ${model.trim()}`);
  if (quota.bucket !== WILDCARD_QUOTA_BUCKET) scopeParts.push(`分桶 ${quota.bucket}`);
  const targetDesc = `${vendor}（${scopeParts.join("，")}）`;
  const statusDesc =
    quota.kind === "auth_failed"
      ? `当前鉴权失败${quota.reason ? `：${quota.reason}` : ""}（暂避至 ${new Date(quota.expiresAt).toISOString()}）`
      : quota.resetsAt !== null
        ? `当前限额已用完（预计恢复时间：${new Date(quota.resetsAt * 1000).toISOString()}）`
        : `当前限额已用完（暂避至 ${new Date(quota.expiresAt).toISOString()}）`;
  const healthyVendors = AGENT_VENDORS.filter((v) => {
    if (v === vendor) return false;
    const h = w.ctx.vendorModelHealth(v, null);
    return h.healthy && h.availability === "available";
  });
  const healthyDesc =
    healthyVendors.length > 0
      ? `当前健康可用厂商：${healthyVendors.map((v) => `${v}（${vendorLabel(v)}）`).join("、")}`
      : "当前暂无其他已确认可用的健康厂商";
  return `目标厂商 ${targetDesc}${statusDesc}；${healthyDesc}`;
}

export function checkTargetVendorAutoDispatchable(w: WorkersCtx, vendor: AgentVendor, model: string | null): void {
  const quota = w.ctx.vendorQuotaBlock(vendor, model);
  if (quota !== null) throw fail("conflict", formatAutoDispatchQuotaBlock(w, vendor, model, quota));
}

export const assertAgentVendor = (vendor: string): void => {
  if (!isAgentVendor(vendor)) throw fail("invalid", `厂商只能是 ${AGENT_VENDORS.join("、")}`);
};

type ModelEffort = { model: string | null; effort: string | null };
export function resolveWorkerModelEffort(w: WorkersCtx, input: {
  vendor: AgentVendor;
  model: string | null;
  effort: string | null | undefined;
  defaults: ModelEffort | null;
}) {
  const { vendor, model, effort, defaults } = input;
  const catalog = w.ctx.modelCatalog(vendor);
  const normalizedEffort = normalizeEffortInput(vendor, effort ?? null, catalog);
  const badSetting = checkModel(vendor, model) ?? checkEffort(vendor, normalizedEffort, catalog) ?? checkModelEffort(vendor, model, normalizedEffort, catalog);
  if (badSetting !== null) throw fail("invalid", badSetting);
  const overrides = splitModelEffort(vendor, model, normalizedEffort, catalog);
  const inherited = splitModelEffort(vendor, defaults?.model ?? null, defaults?.effort ?? null, catalog);
  const effectiveModel = overrides.model ?? inherited.model;
  const canInheritEffort = effort === undefined && modelEffortsOf(vendor, effectiveModel, catalog)?.length !== 0;
  const effective = { model: effectiveModel, effort: overrides.effort ?? (canInheritEffort ? inherited.effort : null) };
  const problem = checkModelEffort(vendor, effective.model, effective.effort, catalog);
  if (problem !== null) throw fail("invalid", problem);
  return { overrides, effective };
}

export type NewWorkerRows =
  | {
      kind: "task";
      group?: string | undefined;
      taskGroup?: import("../../../shared/task-groups.ts").TaskGroup;
      pmId: PmId;
      project: ProjectDbRow;
      title: string;
      task: string;
      model: string | null;
      effort: string | null;
      readonly: boolean;
      capabilities: WorkerCapabilities;
      design?: boolean;
      workspace: "worktree" | "main";
      inherit: InheritedWorkspace | null;
      review: boolean;
      detachedReadonly?: boolean;
      reviewJson: string | null;
      role?: ResolvedWorkerRole | null;
    }
  | {
      kind: "side_chat";
      pmId: PmId;
      pmConversationId: ConversationId;
      project: ProjectDbRow | null;
      title: string;
      model: string | null;
      effort: string | null;
    };

/** The id is needed to derive branch and directory, so insert a placeholder that satisfies the CHECK and update it right away. */
export function insertWorkerRowsIn(w: WorkersCtx, p: Pending, n: NewWorkerRows): WorkerDbRow {
  const t = w.now();
  const projectId = n.project?.id ?? null;
  const pmConversationId = n.kind === "side_chat" ? n.pmConversationId : n.project.conversation_id;
  const workspace = n.kind === "side_chat" ? "main" : n.workspace;
  const readonly = n.kind === "side_chat" ? 1 : (n.readonly ? 1 : 0);
  const task = n.kind === "side_chat" ? "" : n.task;
  const group = n.kind === "task" ? n.group : undefined;
  const inherit = n.kind === "side_chat" ? null : n.inherit;
  const reviewJson = n.kind === "side_chat" ? null : n.reviewJson;
  const capabilities: WorkerCapabilities = n.kind === "side_chat" ? { mode: "inherit" } : n.capabilities;
  const conversation = toConversation(
    w.db.get<ConversationDbRow>(
      "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, ?, ?) RETURNING *",
      n.pmId,
      projectId,
      n.title,
      t,
    )!,
  );
  const id = w.db.run(
    `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, model, effort, readonly, workspace,
                          branch, worktree_path, base_commit, review_json, created_at, updated_at, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    projectId,
    n.pmId,
    pmConversationId,
    conversation.id,
    n.title,
    task,
    n.model,
    n.effort,
    readonly,
    workspace,
    inherit !== null ? inherit.branch : workspace === "worktree" ? "" : null,
    inherit !== null ? inherit.worktreePath : workspace === "worktree" ? "" : null,
    null,
    reviewJson,
    t,
    t,
    n.kind,
  ).lastInsertRowid;
  if (group !== undefined) w.db.run("INSERT INTO worker_group_labels (worker_id, worker_group) VALUES (?, ?)", id, group);
  p.changes.push({
    type: "conversation.created",
    data: {
      conversation,
      workerId: id,
      workerWorkspace: workspace,
      ...(group !== undefined ? { workerGroup: group } : {}),
      ...(n.kind === "task" && n.taskGroup ? { taskGroup: n.taskGroup } : {}),
      ...(n.kind === "side_chat" ? { workerKind: "side_chat" as const } : {}),
    },
  });
  if (n.kind === "task" && n.role !== null && n.role !== undefined) {
    w.db.run(
      "INSERT INTO worker_role_assignments (worker_id, role_id, role_revision) VALUES (?, ?, ?)",
      id,
      n.role.roleId,
      n.role.revision,
    );
  }
  writeWorkerCapabilities(w.db, { table: "worker_capabilities", workerId: id }, capabilities);
  if (n.kind === "task" && n.design) w.db.run("INSERT INTO worker_design_grants (worker_id) VALUES (?)", id);
  if (n.kind === "task" && n.workspace === "worktree" && n.inherit === null) {
    w.db.run(
      "UPDATE workers SET branch = ?, worktree_path = ? WHERE id = ?",
      n.review || n.detachedReadonly ? null : workerBranchName(id, n.title),
      workerWorktreePath(w.options.worktreesDir, n.project.id, id),
      id,
    );
  }
  return workerRow(w, id)!;
}

export function insertWorkerSessionIn(
  w: WorkersCtx,
  p: Pending,
  worker: WorkerDbRow,
  workspace: { cwd: string; addDirs: readonly string[] },
  agent: ModelEffort & { vendor: AgentVendor },
): AgentSessionRow {
  return w.sessions.insertSession(p, {
    role: "worker",
    conversationId: worker.worker_conversation_id,
    pmId: null,
    workerId: worker.id,
    cwd: workspace.cwd,
    addDirs: [...workspace.addDirs],
    generation: 1,
    vendor: agent.vendor,
    model: agent.model,
    effort: agent.effort,
  });
}

export function kickOffWorkerIn(
  w: WorkersCtx,
  p: Pending,
  launch: {
    worker: WorkerDbRow;
    session: AgentSessionRow;
    firstMessageText: string;
    explicitGroupStart?: boolean;
    maxTimeMs: number;
    sandbox?: { capabilities: readonly CapabilityKey[]; stepId: number | null };
    deferTimer?: boolean;
    afterStartedLine?: () => void;
  },
): void {
  const { worker, session } = launch;
  const guarded = w.ctx.workerExit?.gate.slotOf(worker.id);
  const executionId = guarded && !launch.sandbox ? w.ctx.workerExit?.admit(p, session.id) : undefined;
  const brief = insertPmMessage(w, p, worker, session, launch.firstMessageText, taskDedupeKey(worker.id), executionId, !!guarded && !!launch.sandbox,
    { triggerGroupId: currentGroup(w.db, worker.id)?.id ?? null, explicitGroupStart: launch.explicitGroupStart });
  workerTriggerIn(w, p, worker, brief, { kind: "worker-brief" });
  if (launch.sandbox !== undefined) {
    holdWorkerForSandboxIn(w, p, { worker, session, ...launch.sandbox, maxTimeMs: launch.maxTimeMs });
    launch.afterStartedLine?.();
    return;
  }
  insertLine(w, p, worker, { event: "started", status: null, summary: null, turnMessageId: null, deliver: null });
  launch.afterStartedLine?.();
  if (worker.workspace === "worktree") {
    enqueueWorkspacePrepIn(w, p, worker);
  } else {
    enqueueFirstTurn(w, p, worker);
  }
  startMaxTime(w, worker, launch.maxTimeMs, launch.deferTimer ? p : undefined);
}
