import { workerProgress } from "../worker-progress.ts";
import { currentGroup } from "../task-groups.ts";
import type { AgentSessionRow, WorkerId, WorkerRecord } from "../../../shared/domain.ts";
import type { HubArgs, HubResult, WorkerHubStatus, WorkerQueryResult } from "../../../shared/hub.ts";
import { ordinaryWorker } from "../worker-coverage.ts";
import type { LaunchContext } from "../../../shared/ledger.ts";
import { WORKER_LIST_RECENT_ENDED } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { isAgentVendor, vendorLabel } from "../../../shared/vendors.ts";
import { checkWorkerRoleName, normalizeWorkerRoleName } from "../../../shared/worker-role-name.ts";
import { readWorkerCapabilities } from "../capability-rows.ts";
import { fail } from "../context.ts";
import { activeStop } from "../manual-stop.ts";
import { formatWorkerState, latestTurnsBySession } from "../worker-state.ts";
import { toWorkerRecord } from "../rows.ts";
import type { WorkerDbRow } from "../rows.ts";
import { agentSettingOf } from "../worker-view.ts";
import { isWorktreeCleaned } from "./cleanup.ts";
import { reviewStart, reviewWorkspaceFor } from "./review-start.ts";
import { parseReviewTarget } from "../../../shared/review.ts";
import { mainFolderOf, projectRow, SELECT_WORKER_WITH_ROLE, workerRow, workerSession } from "./ctx.ts";
import { describeWorkspace, notStarted, worktreeLabel } from "./text.ts";
import type { PmCaller, WorkersCtx } from "./types.ts";
import { queueStatesOf, queueWaitingLabel } from "./queue-state.ts";

/** Ended Workers are capped at WORKER_LIST_RECENT_ENDED so hundreds of entries do not flood the PM context; recency uses updated_at, not id. */
export function list(w: WorkersCtx, caller: PmCaller, args?: HubArgs<"worker.list">, showGroups = false): HubResult<"worker.list"> {
  const vendor = args?.vendor;
  if (vendor !== undefined && !isAgentVendor(vendor)) throw fail("invalid", "厂商名称无效");
  let roleFilter: string | undefined;
  if (args?.role !== undefined) {
    const roleErr = checkWorkerRoleName(args.role);
    if (roleErr !== null) throw fail("invalid", roleErr);
    roleFilter = normalizeWorkerRoleName(args.role);
  }
  const clauses: string[] = [];
  const params: Array<number | string> = [caller.pmId];
  if (vendor !== undefined) {
    clauses.push(`AND ? = (
      SELECT vendor FROM agent_sessions WHERE conversation_id = w.worker_conversation_id ORDER BY generation DESC LIMIT 1
    )`);
    params.push(vendor);
  }
  if (roleFilter !== undefined) {
    clauses.push("AND wra.role_id IN (SELECT id FROM worker_roles WHERE project_id = w.project_id AND name = ?)");
    params.push(roleFilter);
  }
  const filter = clauses.join(" ");
  const all = w.db.all<WorkerDbRow>(
    `${SELECT_WORKER_WITH_ROLE} WHERE w.pm_id = ? AND w.status <> 'ended' ${filter} ORDER BY w.id`,
    ...params,
  );
  const ended = w.db.all<WorkerDbRow>(
    `${SELECT_WORKER_WITH_ROLE} WHERE w.pm_id = ? AND w.status = 'ended' ${filter} ORDER BY w.updated_at DESC, w.id DESC LIMIT ?`,
    ...params,
    WORKER_LIST_RECENT_ENDED,
  );
  const hidden =
    (w.db.get<{ count: number }>(
      `SELECT count(*) AS count FROM workers w LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id WHERE w.pm_id = ? AND w.status = 'ended' ${filter}`,
      ...params,
    )?.count ?? 0) - ended.length;
  const rows = [...all, ...ended].sort((a, b) => a.id - b.id);
  if (rows.length === 0) {
    const empty =
      roleFilter !== undefined && vendor !== undefined
        ? `没有 ${vendorLabel(vendor)} 且角色“${roleFilter}”的 Worker。`
        : roleFilter !== undefined
          ? `没有角色“${roleFilter}”的 Worker。`
          : vendor !== undefined
            ? `没有 ${vendorLabel(vendor)} 的 Worker。`
            : "你还没有派过 Worker。";
    return { text: empty, data: { workers: [] } };
  }
  const roleIds = [...new Set(rows.flatMap((row) => (row.role_id === null ? [] : [row.role_id])))];
  const roleNames = new Map<number, string>(
    roleIds.length === 0
      ? []
      : w.db
          .all<{ id: number; name: string }>(
            "SELECT id, name FROM worker_roles WHERE id IN (SELECT value FROM json_each(?))",
            JSON.stringify(roleIds),
          )
          .map((row) => [row.id, row.name]),
  );
  const sessions = rows.map((worker) => workerSession(w, worker));
  const progress = workerProgress(w.db, rows.map(row => row.worker_conversation_id));
  const turns = latestTurnsBySession(w.db, sessions.flatMap((session, i) => rows[i]?.status === "ended" ? [] : [session.id]));
  const now = w.now();
  const groups = rows.map(row => showGroups ? currentGroup(w.db, row.id) : undefined);
  const queues = queueStatesOf(w.db, rows.filter(row => row.status !== "ended").map(row => row.id));
  const lines = rows.map((x, index) => {
    const session = sessions[index]!;
    const where = x.workspace === "worktree" ? worktreeLabel(x) : x.project_id === null ? "未绑定项目（只读侧聊）" : "主文件夹";
    const queue = queues.get(x.id);
    const state = queue?.waiting ? queueWaitingLabel(queue, x.id, showGroups) : formatWorkerState({
      status: x.status, notStarted: notStarted(x), live: w.sessions.liveOf(session.id),
      sandboxApprovalPending: x.status !== "ended" && w.sandboxApprovals.isPendingForWorker(x.id),
      lastTurnOutcome: turns.get(session.id)?.outcome ?? null, runningTurn: turns.get(session.id)?.status === "running", lastEventAt: session.lastEventAt, now, stop: activeStop(w.db, x.worker_conversation_id),
    }, { includeIdleDuration: true });
    const shown = agentSettingOf(w.ctx, session);
    const setting = `厂商 ${vendorLabel(session.vendor)}，模型 ${shown.model}，思考程度 ${shown.effort}`;
    const roleName = x.role_id === null ? undefined : roleNames.get(x.role_id);
    const roleTag = roleName === undefined ? "" : `，角色：${roleName} r${x.role_revision ?? 0}`;
    const group = groups[index];
    const groupTag = group ? `，任务组 G${group.id} ${group.name}` : x.worker_group ? `，事项：${x.worker_group}` : "";
    const queueTag = showGroups && queue && !queue.waiting ? `，队列 ${queue.name}` : "";
    const view = progress.get(x.worker_conversation_id);
    return `#${x.id} ${x.title}${roleTag}${groupTag}${queueTag}，${state}${view?.progress.fromTurn === "current" ? `，${view.ratio}` : ""}，${where}，${setting}${x.readonly === 1 ? "，只读" : ""}`;
  });
  if (hidden > 0) {
    lines.push(`（另有 ${hidden} 个更早收工的 Worker 没列出：用 \`${HUB_COMMAND} search <关键词> --scope workers\` 搜，或 \`${HUB_COMMAND} worker show <编号>\` 看）`);
  }
  const records = rows.map((row, index) => {
    const rec: WorkerQueryResult = toWorkerRecord(row);
    const view = progress.get(row.worker_conversation_id);
    if (view) rec.progress = view.progress;
    if (groups[index]) rec.taskGroup = groups[index];
    const name = row.role_id === null ? undefined : roleNames.get(row.role_id);
    return name === undefined ? rec : { ...rec, roleName: name };
  });
  return { text: `你派出的 Worker：\n${lines.join("\n")}`, data: { workers: records } };
}

function upstreamLines(upstream: NonNullable<WorkerHubStatus["taskGraph"]>["upstream"]): string {
  return upstream
    .map((u) => {
      if (u.skipped) return `- ${u.key}（${u.title}）：${u.summary ?? "已跳过"}`;
      const parts = [`- ${u.key}（${u.title}）`];
      if (u.summary) parts.push(`摘要：${u.summary}`);
      if (u.branch) parts.push(`分支：${u.branch}`);
      if (u.prUrl) parts.push(`PR：${u.prUrl}`);
      if (u.reportFile) parts.push(`完整汇报：${u.reportFile}`);
      return parts.join("，");
    })
    .join("\n");
}

export function status(w: WorkersCtx, caller: AgentSessionRow): HubResult<"status"> {
  const worker = workerRow(w, caller.workerId!)!;
  const pm = w.persona.pmRow(worker.pm_id)!;
  const card = worker.project_id === null ? null : w.projects.projectCard(projectRow(w, worker.project_id));
  const graphInfo = w.options.taskGraphs?.workerGraphStatus(worker.id, caller.id);
  const roleName =
    worker.role_id === null
      ? undefined
      : w.db.get<{ name: string }>("SELECT name FROM worker_roles WHERE id = ?", worker.role_id)?.name;
  const baseWorker = toWorkerRecord(worker);
  const data: WorkerHubStatus = {
    role: "worker",
    pm: { id: pm.id, name: pm.name },
    sessionId: caller.id,
    conversationId: worker.worker_conversation_id,
    worker: roleName === undefined ? baseWorker : { ...baseWorker, roleName },
    project: card,
    ...(graphInfo !== undefined ? { taskGraph: graphInfo } : {}),
  };
  const readonly = worker.readonly === 1 ? "只读（只看不改），" : "";
  const roleTag = roleName === undefined ? "" : `角色：${roleName} r${worker.role_revision ?? 0}，`;
  const workspaceDesc = card === null ? "在未绑定项目的只读侧聊隔离目录里" : describeWorkspace(worker, card.mainFolder);
  const head = `你是 Worker #${worker.id}“${worker.title}”，项目经理“${pm.name}”派的，${roleTag}${readonly}${workspaceDesc}。`;
  if (graphInfo === undefined) {
    return { text: `${head}\n\n任务说明：\n${worker.task}`, data };
  }
  const sections = [
    head,
    `所属任务图：#${graphInfo.id}「${graphInfo.title}」，第 ${graphInfo.stepIndex}/${graphInfo.totalSteps} 步「${graphInfo.stepTitle}」（${graphInfo.stepKey}）`,
  ];
  if (graphInfo.goal) sections.push(`图目标：\n${graphInfo.goal}`);
  sections.push(`本步职责：\n${graphInfo.brief ?? worker.task}`);
  if (graphInfo.upstream.length > 0) sections.push(`上游交棒：\n${upstreamLines(graphInfo.upstream)}`);
  return { text: sections.join("\n\n"), data };
}

function inspectionOwner(w: WorkersCtx, session: AgentSessionRow | null): number | null {
  if (session?.role === "pm") return session.pmId;
  if (session?.role !== "worker" || session.workerId === null) return null;
  return w.db.get<{ pm_id: number }>("SELECT pm_id FROM worker_side_chats WHERE worker_id = ?", session.workerId)?.pm_id ?? null;
}

export function reviewForShow(w: WorkersCtx, session: AgentSessionRow | null, workerId: WorkerId) {
  const worker = workerRow(w, workerId);
  if (!worker?.project_id || session?.role !== "pm" || worker.pm_id !== session.pmId || !parseReviewTarget(worker.review_json)?.independent) return null;
  const { snapshot } = reviewStart(w.db, workerId);
  return snapshot ? { repo: mainFolderOf(w, worker.project_id), snapshot } : null;
}

export function workerPrTarget(w: WorkersCtx, session: AgentSessionRow | null, workerId: WorkerId): { cwd: string; branch: string } | null {
  const pmId = inspectionOwner(w, session);
  if (pmId === null) return null;
  const worker = workerRow(w, workerId);
  if (worker === null || worker.pm_id !== pmId || worker.workspace !== "worktree" || worker.project_id === null) return null;
  if (worker.worktree_path === null || worker.branch === null || worker.base_commit === null) return null;
  const cwd = isWorktreeCleaned(w, worker) ? mainFolderOf(w, worker.project_id) : worker.worktree_path;
  return cwd === "" ? null : { cwd, branch: worker.branch };
}

export function workerTranscriptTarget(
  w: WorkersCtx,
  session: AgentSessionRow | null,
  workerId: WorkerId,
): { vendor: string; vendorSessionId: string; cwd: string } | null {
  const pmId = inspectionOwner(w, session);
  if (pmId === null) return null;
  const worker = workerRow(w, workerId);
  if (worker === null || worker.pm_id !== pmId) return null;
  const target = workerSession(w, workerId);
  return { vendor: target.vendor, vendorSessionId: target.vendorSessionId, cwd: target.cwd };
}

export function workerStartFolder(w: WorkersCtx, session: AgentSessionRow | null): string | null {
  const pmId = inspectionOwner(w, session);
  if (pmId === null) return null;
  const project = w.projects.activeProjectOf(pmId);
  return project === null ? null : w.projects.projectCard(project).mainFolder;
}

function withTakeoverOf(w: WorkersCtx, worker: WorkerDbRow): WorkerRecord {
  const record = toWorkerRecord(worker);
  if (worker.workspace !== "worktree" || worker.worktree_path === null || worker.worktree_path === "") return record;
  const owner = w.db.get<{ id: number }>("SELECT min(id) AS id FROM workers WHERE worktree_path = ?", worker.worktree_path)?.id ?? worker.id;
  return owner === worker.id ? record : { ...record, takeoverOf: owner };
}

function workerCapabilitiesOfRow(w: WorkersCtx, workerId: WorkerId): Pick<LaunchContext, "workerCapabilities"> {
  const caps = readWorkerCapabilities(w.db, { table: "worker_capabilities", workerId });
  return caps.mode === "inherit" ? {} : { workerCapabilities: caps };
}

export function launchContextFor(w: WorkersCtx, session: AgentSessionRow): LaunchContext | null {
  if (session.role !== "worker" || session.workerId === null) return null;
  const worker = workerRow(w, session.workerId);
  if (worker === null) return null;
  const sideChat = worker.kind === "side_chat";
  if (sideChat) w.persona.reconcilePmMemoryIndex(worker.pm_id);
  const pm = w.persona.pmRow(worker.pm_id)!;
  const approval = w.sandboxApprovals.getByWorkerId(worker.id);
  const workerRole =
    !sideChat && worker.role_id !== null && worker.role_revision !== null
      ? (w.options.workerRoles?.resolveForSession(worker.role_id, worker.role_revision) ?? null)
      : null;
  const baseWorker = sideChat ? toWorkerRecord(worker) : withTakeoverOf(w, worker);
  return {
    sessionId: session.id,
    role: "worker",
    naturalReport: ordinaryWorker(w.db, worker.id),
    conversationId: worker.worker_conversation_id,
    pm: { id: pm.id, name: pm.name, persona: pm.persona ?? "" },
    project: worker.project_id === null ? null : w.projects.projectCard(projectRow(w, worker.project_id)),
    worker: workerRole === null ? baseWorker : { ...baseWorker, roleName: workerRole.name },
    ...(baseWorker.review?.independent ? { reviewWorkspace: reviewWorkspaceFor(w, session.id)! } : {}),
    ...(workerRole === null ? {} : { workerRole }),
    ...(approval === null ? {} : { outerSandboxApproval: approval }),
    ...workerCapabilitiesOfRow(w, worker.id),
    ...(w.db.get("SELECT 1 FROM worker_design_grants WHERE worker_id = ?", worker.id) ? { design: true } : {}),
    ...(isAgentVendor(session.vendor) ? { vendor: session.vendor } : {}),
  };
}
