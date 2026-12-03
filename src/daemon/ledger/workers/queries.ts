import { isSideChatWorkerRow } from "./kind.ts";
import type { AgentSessionRow, WorkerId, WorkerRecord } from "../../../shared/domain.ts";
import type { HubArgs, HubResult, WorkerHubStatus } from "../../../shared/hub.ts";
import type { LaunchContext } from "../../../shared/ledger.ts";
import { WORKER_LIST_RECENT_ENDED } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { isAgentVendor, vendorLabel } from "../../../shared/vendors.ts";
import { readWorkerCapabilities } from "../capability-rows.ts";
import { fail } from "../context.ts";
import { formatWorkerState, latestTurnsBySession } from "../worker-state.ts";
import { toWorkerRecord } from "../rows.ts";
import type { WorkerDbRow } from "../rows.ts";
import { agentSettingOf } from "../worker-view.ts";
import { isWorktreeCleaned } from "./cleanup.ts";
import { mainFolderOf, projectRow, workerRow, workerSession } from "./ctx.ts";
import { describeWorkspace, notStarted, worktreeLabel } from "./text.ts";
import type { PmCaller, WorkersCtx } from "./types.ts";

/** Ended Workers are capped at WORKER_LIST_RECENT_ENDED so hundreds of entries do not flood the PM context; recency uses updated_at, not id. */
export function list(w: WorkersCtx, caller: PmCaller, args?: HubArgs<"worker.list">): HubResult<"worker.list"> {
  const vendor = args?.vendor;
  if (vendor !== undefined && !isAgentVendor(vendor)) throw fail("invalid", "厂商名称无效");
  const filter = vendor === undefined ? "" : `AND ? = (
    SELECT vendor FROM agent_sessions WHERE conversation_id = workers.worker_conversation_id ORDER BY generation DESC LIMIT 1
  )`;
  const params = vendor === undefined ? [caller.pmId] : [caller.pmId, vendor];
  const all = w.db.all<WorkerDbRow>(
    `SELECT * FROM workers WHERE pm_id = ? AND status <> 'ended' ${filter} ORDER BY id`, ...params,
  );
  const ended = w.db.all<WorkerDbRow>(
    `SELECT * FROM workers WHERE pm_id = ? AND status = 'ended' ${filter} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ...params, WORKER_LIST_RECENT_ENDED,
  );
  const hidden = (w.db.get<{ count: number }>(
    `SELECT count(*) AS count FROM workers WHERE pm_id = ? AND status = 'ended' ${filter}`, ...params,
  )?.count ?? 0) - ended.length;
  const rows = [...all, ...ended].sort((a, b) => a.id - b.id);
  if (rows.length === 0) return { text: vendor === undefined ? "你还没有派过 Worker。" : `没有 ${vendorLabel(vendor)} 的 Worker。`, data: { workers: [] } };
  const sessions = rows.map((worker) => workerSession(w, worker));
  const turns = latestTurnsBySession(w.db, sessions.flatMap((session, i) => rows[i]?.status === "ended" ? [] : [session.id]));
  const now = w.now();
  const lines = rows.map((x, index) => {
    const session = sessions[index]!;
    const where = x.workspace === "worktree" ? worktreeLabel(x) : "主文件夹";
    const state = formatWorkerState({
      status: x.status, notStarted: notStarted(x), live: w.sessions.liveOf(session.id),
      sandboxApprovalPending: x.status !== "ended" && w.sandboxApprovals.isPendingForWorker(x.id),
      lastTurnOutcome: turns.get(session.id)?.outcome ?? null, runningTurn: turns.get(session.id)?.status === "running", lastEventAt: session.lastEventAt, now,
    }, { includeIdleDuration: true });
    const shown = agentSettingOf(w.ctx, session);
    const setting = `厂商 ${vendorLabel(session.vendor)}，模型 ${shown.model}，思考程度 ${shown.effort}`;
    return `#${x.id} ${x.title}，${state}，${where}，${setting}${x.readonly === 1 ? "，只读" : ""}`;
  });
  if (hidden > 0) {
    lines.push(`（另有 ${hidden} 个更早收工的 Worker 没列出：用 \`${HUB_COMMAND} worker search <关键词>\` 搜，或 \`${HUB_COMMAND} worker show <编号>\` 看）`);
  }
  return { text: `你派出的 Worker：\n${lines.join("\n")}`, data: { workers: rows.map(toWorkerRecord) } };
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
  const card = w.projects.projectCard(projectRow(w, worker.project_id));
  const graphInfo = w.options.taskGraphs?.workerGraphStatus(worker.id, caller.id);
  const data: WorkerHubStatus = {
    role: "worker",
    pm: { id: pm.id, name: pm.name },
    sessionId: caller.id,
    conversationId: worker.worker_conversation_id,
    worker: toWorkerRecord(worker),
    project: card,
    ...(graphInfo !== undefined ? { taskGraph: graphInfo } : {}),
  };
  const readonly = worker.readonly === 1 ? "只读（只看不改），" : "";
  const head = `你是 Worker #${worker.id}“${worker.title}”，项目经理“${pm.name}”派的，${readonly}${describeWorkspace(worker, card.mainFolder)}。`;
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

export function workerPrTarget(w: WorkersCtx, session: AgentSessionRow | null, workerId: WorkerId): { cwd: string; branch: string } | null {
  const pmId = inspectionOwner(w, session);
  if (pmId === null) return null;
  const worker = workerRow(w, workerId);
  if (worker === null || worker.pm_id !== pmId || worker.workspace !== "worktree") return null;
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
  const sideChat = isSideChatWorkerRow(w.db, worker.id);
  if (sideChat) w.persona.reconcilePmMemoryIndex(worker.pm_id);
  const pm = w.persona.pmRow(worker.pm_id)!;
  const approval = w.sandboxApprovals.getByWorkerId(worker.id);
  const workerRole =
    !sideChat && worker.role_id !== null && worker.role_revision !== null
      ? (w.options.workerRoles?.resolveForSession(worker.role_id, worker.role_revision) ?? null)
      : null;
  const baseWorker = sideChat ? { ...toWorkerRecord(worker), kind: "side_chat" as const } : withTakeoverOf(w, worker);
  return {
    sessionId: session.id,
    role: "worker",
    conversationId: worker.worker_conversation_id,
    pm: { id: pm.id, name: pm.name, persona: pm.persona ?? "" },
    project: w.projects.projectCard(projectRow(w, worker.project_id)),
    worker: workerRole === null ? baseWorker : { ...baseWorker, roleName: workerRole.name },
    ...(workerRole === null ? {} : { workerRole }),
    ...(approval === null ? {} : { outerSandboxApproval: approval }),
    ...workerCapabilitiesOfRow(w, worker.id),
    ...(isAgentVendor(session.vendor) ? { vendor: session.vendor } : {}),
  };
}
