import { normalizeWorkerTitle, type ProjectId, type SessionId, type WorkerRecord } from "../../../shared/domain.ts";
import {
  ROLE_BARE_DISPATCH_REMIND_THRESHOLD,
  ROLE_BARE_DISPATCH_REMIND_WINDOW_DAYS,
  ROLE_BARE_DISPATCH_REMIND_WINDOW_MS,
  ROLE_DISPATCH_REMINDER_SESSIONS_MAX,
  WORKER_ROLES_MAX_PER_PROJECT,
} from "../../../shared/limits.ts";
import { localDayFromMs } from "../../../shared/memory.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { AgentVendor } from "../../../shared/vendors.ts";
import type { ResolvedWorkerRole } from "../../../shared/worker-roles.ts";
import { checkReadonlyWorkerSandbox } from "../../driver/kernel-readonly.ts";
import { WORKER_NEEDS_OS_SANDBOX_MESSAGE } from "../../driver/write-scope.ts";
import { fail } from "../context.ts";
import type { Pending } from "../context.ts";
import { toWorkerRecord } from "../rows.ts";
import type { TaskGraphWorkersBridge } from "../task-graphs.ts";
import {
  assertAgentVendor,
  checkTargetVendorAutoDispatchable,
  checkTargetVendorUsable,
  resolveWorkerModelEffort,
  insertWorkerRowsIn,
  insertWorkerSessionIn,
  kickOffWorkerIn,
  probeWorkspaceForStep,
} from "./create.ts";
import { assertWorktreeFree } from "./lifecycle.ts";
import { graphSlot } from "./resources.ts";
import { requireSandboxRequest } from "./sandbox.ts";
import { newReviewJson, validMaxTimeMs, validTask } from "./text.ts";
import type { WorkersCtx } from "./types.ts";

export type DispatchStepInput = Parameters<TaskGraphWorkersBridge["dispatchStepWorkerIn"]>[1];

function recordReminderDay(map: Map<SessionId, string>, sessionId: SessionId, dayKey: string): void {
  if (map.has(sessionId)) map.delete(sessionId);
  while (map.size >= ROLE_DISPATCH_REMINDER_SESSIONS_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(sessionId, dayKey);
}

export function forgetRoleDispatchReminder(w: WorkersCtx, sessionId: SessionId): void {
  w.roleDispatchReminders.delete(sessionId);
}

export function clearRoleDispatchReminders(w: WorkersCtx): void {
  w.roleDispatchReminders.clear();
}

/** At most one bare-dispatch reminder per PM session per local day, appended to command receipts without touching prompts. */
export function bareRoleDispatchReminderIn(
  w: WorkersCtx,
  p: Pending,
  sessionId: SessionId,
  projectId: ProjectId,
): string | null {
  const nowMs = w.now();
  const dayKey = localDayFromMs(nowMs);
  if (w.roleDispatchReminders.get(sessionId) === dayKey) return null;

  const activeRoles =
    w.options.workerRoles !== undefined
      ? w.options.workerRoles.catalogForProject(projectId).map((r) => r.name)
      : w.db
          .all<{ name: string }>(
            "SELECT name FROM worker_roles WHERE project_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT ?",
            projectId,
            WORKER_ROLES_MAX_PER_PROJECT,
          )
          .map((r) => r.name);

  if (activeRoles.length > 0) {
    p.after.push(() => recordReminderDay(w.roleDispatchReminders, sessionId, dayKey));
    return `本次未挂角色；可用：${activeRoles.join("、")}`;
  }

  const cutoff = nowMs - ROLE_BARE_DISPATCH_REMIND_WINDOW_MS;
  const bareCount =
    w.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM workers w
        WHERE w.project_id = ?
          AND w.kind = 'task'
          AND w.created_at >= ?
          AND NOT EXISTS (SELECT 1 FROM worker_role_assignments wra WHERE wra.worker_id = w.id)`,
      projectId,
      cutoff,
    )?.count ?? 0;

  if (bareCount < ROLE_BARE_DISPATCH_REMIND_THRESHOLD) return null;
  p.after.push(() => recordReminderDay(w.roleDispatchReminders, sessionId, dayKey));
  return `近 ${ROLE_BARE_DISPATCH_REMIND_WINDOW_DAYS} 天裸派 ${bareCount} 个 Worker；反复出现的同类活可用 \`${HUB_COMMAND} role set\` 沉淀规矩`;
}

export function dispatchStepWorkerIn(w: WorkersCtx, p: Pending, input: DispatchStepInput): WorkerRecord {
  w.persona.assertPmNotArchived(input.pmId);
  const project = w.projects.activeProjectOf(input.pmId);
  if (project === null) {
    throw fail("invalid", `项目经理还没有项目，无法自动开工`);
  }
  const title = normalizeWorkerTitle(input.title);
  if (title === null) throw fail("invalid", "步骤标题不能为空或含控制字符");
  const task = validTask(input.task, "步骤任务说明");
  const maxTimeMs = validMaxTimeMs(input.maxTimeMs ?? undefined);
  let resolvedRole: ResolvedWorkerRole | null = null;
  if (input.role != null && input.role.trim() !== "") {
    if (w.options.workerRoles === undefined) throw fail("invalid", "角色功能未启用");
    resolvedRole = w.options.workerRoles.resolveForDispatch(project.id, input.role);
  }

  const vendor: AgentVendor = input.vendor ?? input.pmVendor;
  assertAgentVendor(vendor);
  checkTargetVendorUsable(w, vendor);
  const { overrides, effective } = resolveWorkerModelEffort(w, {
    vendor,
    model: input.model,
    effort: input.effort ?? undefined,
    defaults: vendor === input.pmVendor ? { model: input.pmModel, effort: input.pmEffort } : null,
  });
  checkTargetVendorAutoDispatchable(w, vendor, effective.model);

  let useDetachedReadonly = false;
  if (input.sandboxStepId === undefined) {
    if (input.readonly) {
      const check = checkReadonlyWorkerSandbox({
        vendor,
        platform: w.options.platform,
        osSandboxed: w.ctx.osSandboxed(),
        readonlyKernelSandboxed: w.ctx.readonlyKernelSandboxed(),
      });
      if (!check.ok) throw fail("invalid", check.message);
      useDetachedReadonly = check.enforcement === "win32_fusa_fallback";
    } else if (!w.ctx.osSandboxed()) {
      throw fail("invalid", WORKER_NEEDS_OS_SANDBOX_MESSAGE);
    }
  }
  const capabilities = input.sandboxStepId === undefined ? null : requireSandboxRequest(w, input.pmId, {
    vendor, readonly: input.readonly, review: input.workspacePlan.kind === "review", capabilities: input.capabilities, inventory: input.context?.capabilityInventory,
  });

  const card = w.projects.projectCard(project);
  const plan = input.workspacePlan;
  const forceDetached = plan.kind !== "review" && useDetachedReadonly;
  const inheritedPlan = !forceDetached && plan.kind === "inherit" ? plan : null;
  if (inheritedPlan !== null) assertWorktreeFree(w, inheritedPlan.worktreePath);
  const probe =
    plan.kind === "inherit" || plan.kind === "review"
      ? { isRepoWithCommit: true, hasUncommittedChanges: false }
      : probeWorkspaceForStep(w, project.id, card.mainFolder, input.context, true);
  const workspace = probe.isRepoWithCommit ? "worktree" : "main";

  const enroll = w.ctx.workerExit?.enroll;
  const slot = graphSlot(w.db, input.stepId, !!enroll && workspace === "worktree" && plan.kind === "fresh" &&
    !input.readonly && input.sandboxStepId === undefined);
  const create = () => {
    const worker = insertWorkerRowsIn(w, p, {
      kind: "task",
      pmId: input.pmId,
      project,
      title,
      task,
      ...overrides,
      readonly: input.readonly,
      capabilities: input.capabilities,
      workspace,
      inherit: inheritedPlan,
      review: plan.kind === "review",
      detachedReadonly: forceDetached && workspace === "worktree",
      reviewJson: newReviewJson(plan),
      role: resolvedRole,
    });
    const session = insertWorkerSessionIn(
      w,
      p,
      worker,
      { cwd: worker.worktree_path ?? card.mainFolder, addDirs: worker.workspace === "worktree" ? [] : card.otherFolders },
      { vendor, ...effective },
    );

    return { worker, session };
  };
  const { worker, session } = slot ? enroll!(create, slot, false, input.stepId) : create();
  const baseRecord = toWorkerRecord(worker);
  const workerRecord = resolvedRole === null ? baseRecord : { ...baseRecord, roleName: resolvedRole.name };
  const firstMessageText = input.buildFirstMessage(session.id, inheritedPlan?.fromWorkerId ?? null, workerRecord, card);
  kickOffWorkerIn(w, p, { worker, session, firstMessageText, maxTimeMs, deferTimer: true,
    sandbox: capabilities === null ? undefined : { capabilities, stepId: input.sandboxStepId ?? null },
  });
  return workerRecord;
}
