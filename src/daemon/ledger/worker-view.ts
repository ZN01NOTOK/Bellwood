import { observedReportPr } from "./worker-result.ts";
import { workerReportSource } from "../../shared/worker-result-key.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { deliverablesFromText } from "../deliverables.ts";
import { sentFilesOf } from "../../shared/sent-files.ts";
import { extractReportPrUrl } from "../../shared/markdown.ts";
import { workerProgress } from "./worker-progress.ts";
import { currentGroup } from "./task-groups.ts";
import { queueEntryOf, queueStateOf, queueStateText, queueWaitingLabel } from "./workers/queue-state.ts";
import type { AgentSessionRow, ConversationId, SessionId, WorkerMessageMeta } from "../../shared/domain.ts";
import { formatCount } from "../../shared/count-format.ts";
import type { HubArgs, HubResult, WorkerPrProbeResult, WorkerQueryResult } from "../../shared/hub.ts";
import type { HubCallContext } from "../../shared/ledger.ts";
import { DELIVERABLES_PER_STEP_MAX, WORKER_LOG_DEFAULT_STEPS, WORKER_RETENTION_DAYS, WORKER_RETENTION_MAX_ENDED, WORKER_STALL_HINT_MS } from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { parseReviewTarget, reviewFactText } from "../../shared/review.ts";
import { reviewEvidence } from "./workers/review-results.ts";
import { reviewStart } from "./workers/review-start.ts";
import { parseWorkerReport, reportContent, unwrapWorkerReportText } from "../../shared/worker.ts";
import { formatDurationShort } from "../../shared/schedule.ts";
import { formatDuration } from "../../shared/step-labels.ts";
import { agentEffortOf, effortLabel, vendorLabel } from "../../shared/vendors.ts";
import type { AgentVendor } from "../../shared/vendors.ts";
import { assertHubLimitAmount, fail } from "./context.ts";
import type { LedgerContext } from "./context.ts";
import type { WorkerDbRow } from "./rows.ts";
import { parseMessageMeta, toWorkerRecord } from "./rows.ts";
import { sandboxApprovalPending } from "./sandbox-approvals.ts";
import { formatBackgroundTasksSummary, formatWorkerState } from "./worker-state.ts";
import { workerStatsLines } from "./worker-stats.ts";
import type { LiveSession } from "./sessions.ts";
import type { LedgerSteps } from "./steps.ts";
import type { LedgerTurns, TurnRecord } from "./turns.ts";
import type { LedgerTurnTools, TurnToolRecord } from "./turn-tools.ts";
import { clipText, createWorkerActivity, formatClock, formatLogSteps, outcomeText } from "./worker-activity.ts";

const NO_DATA = "—";

const pad = (n: number) => String(n).padStart(2, "0");
export function agentSettingOf(
  ctx: Pick<LedgerContext, "modelShortLabel"> & Partial<Pick<LedgerContext, "modelCatalog">>,
  session: Pick<AgentSessionRow, "vendor" | "model" | "effort">,
): { model: string; effort: string } {
  const vendor = session.vendor as AgentVendor;
  const catalog = ctx.modelCatalog?.(vendor) ?? null;
  return {
    model: ctx.modelShortLabel(vendor, session.model),
    effort: effortLabel(agentEffortOf(vendor, session.model, session.effort, catalog), vendor, catalog),
  };
}

export interface WorkerViewDeps {
  ownWorker: (pmId: number, workerId: number) => WorkerDbRow;
  workerSession: (worker: number | WorkerDbRow) => AgentSessionRow;
  notStarted: (worker: WorkerDbRow) => boolean;
  liveOf: (id: SessionId) => LiveSession;
  turns: LedgerTurns;
  tools: LedgerTurnTools;
  activityOf: ReturnType<typeof createWorkerActivity>;
  turnMaxTimeOf?: (workerConversationId: ConversationId) => { maxTimeMs: number; startedAt: number } | null;
  isWorktreeCleaned?: (worker: WorkerDbRow) => boolean;
}

function reportText(db: LedgerContext["db"], worker: WorkerDbRow, n: number | "latest", pr: WorkerPrProbeResult | undefined) {
  if (n !== "latest" && (!Number.isSafeInteger(n) || n < 1)) throw fail("invalid", "--report 的 N 要写正整数（第几轮汇报，和 search 里的“汇报 #N”一致）");
  const where = "FROM messages WHERE worker_id=? AND conversation_id=? AND sender='system' AND kind='worker' AND json_valid(meta) AND meta->>'$.event'='report'";
  const row = db.get<{ id: number; text: string; meta: string; dedupe_key: string }>(
    `SELECT id,text,meta,dedupe_key ${where} ORDER BY id ${n === "latest" ? "DESC" : "ASC"} LIMIT 1 OFFSET ?`, worker.id, worker.pm_conversation_id, n === "latest" ? 0 : n - 1);
  if (!row) {
    const count = db.get<{ n: number }>(`SELECT count(*) n ${where}`, worker.id, worker.pm_conversation_id)!.n;
    if (!count) throw fail("invalid", `Worker #${worker.id}“${worker.title}”还没有汇报过`);
    throw fail("invalid", `Worker #${worker.id}“${worker.title}”只汇报过 ${count} 次，没有第 ${n} 轮`);
  }
  const meta = JSON.parse(row.meta) as WorkerMessageMeta;
  const ordinary = !meta.reviewFact && !!db.get(`SELECT 1 FROM workers w WHERE w.id=? AND ${ordinaryWorkerSql}`, worker.id);
  const natural = ordinary && meta.status === "unformatted";
  const body = natural ? reportContent(worker, row.text) : unwrapWorkerReportText(worker, row.text);
  const text = meta.directChatSummary == null ? body : `${meta.directChatSummary}\n\n${body}`;
  if (!ordinary) return { id: row.id, text };
  const source = meta.sourceMessageId && db.get<{ id: number; meta: string | null }>(
    "SELECT id,meta FROM messages WHERE id=? AND conversation_id=? AND sender='agent' AND kind='text'",
    meta.sourceMessageId, worker.worker_conversation_id);
  const parsed = natural ? null : parseWorkerReport(body);
  const report = parsed?.kind === "ok" ? parsed.report : null;
  const links = natural ? body : report?.files ?? "";
  const files = source ? sentFilesOf({ meta: parseMessageMeta("text", source.meta) }) : [];
  const deliverables = source && files.length ? deliverablesFromText(links, files, source.id, DELIVERABLES_PER_STEP_MAX) : [];
  const recorded = typeof meta.prUrl === "string" ? meta.prUrl : report?.pr;
  const observed = natural && workerReportSource({
    worker_id: worker.id, worker_conversation_id: worker.worker_conversation_id, ordinary: 1, dedupe_key: row.dedupe_key,
  }, meta) ? observedReportPr(meta) : null;
  const prUrl = pr && "url" in pr ? pr.url : natural ? observed : extractReportPrUrl(recorded);
  return { id: row.id, text, evidence: { ...(deliverables.length ? { deliverables } : {}), ...(prUrl ? { prUrl } : {}) } };
}

export function createLedgerWorkerView(ctx: LedgerContext, steps: LedgerSteps, deps: WorkerViewDeps) {
  const { db, now } = ctx;
  const { ownWorker, workerSession, notStarted, liveOf, turns, tools, activityOf, turnMaxTimeOf, isWorktreeCleaned } = deps;

  const doingOf = ({ worker, live, current, lastEnded, open }: {
    worker: WorkerDbRow;
    live: LiveSession;
    current: TurnRecord | null;
    lastEnded: TurnRecord | null;
    open: readonly TurnToolRecord[];
  }): string | null => {
    if (worker.status === "ended") return null;
    if (live.activity === "preparing") return "在跑项目的准备命令，跑完才开工";
    if (notStarted(worker)) return "worktree 还没建好或还在同步，没开工";
    if (live.activity === "stopping") return "正在停下来";
    if (live.activity === "background") {
      const count = live.backgroundTasks ?? 0;
      return count === 0 ? "后台命令已结束，正在等模型继续" : `模型已回复，正在等 ${count} 个后台命令跑完再汇报`;
    }
    if (current === null && live.activity === "idle") {
      if (lastEnded === null) return "没在干活，等项目经理（或用户）发话";
      if (lastEnded.outcome === "ok") return "没在干活，等项目经理验收或发下一条";
      if (lastEnded.outcome === "interrupted") return "没在干活：上一轮被打断了，等项目经理（或用户）发话";
      if (lastEnded.outcome === "empty_recovery") return "没在干活：重启后重发的这一轮没有产出";
      return "没在干活：上一轮出错了，等项目经理处理";
    }
    if (live.apiRetry) return `在等接口重试（第 ${live.apiRetry.attempt}/${live.apiRetry.maxRetries} 次）`;
    if (current === null) return "刚开始这一轮";
    const t = now();
    const running = open.filter((tool) => tool.status === "running");
    const active = running.at(-1);
    if (active !== undefined) {
      const more = running.length > 1 ? `，同时有 ${running.length} 个工具在跑` : "";
      return `${clipText(active.summary ?? active.name)}，已跑 ${formatDuration(t - (active.startedAt ?? active.recordedAt))}${more}`;
    }
    const pending = open.at(-1);
    if (pending !== undefined) return `${clipText(pending.summary ?? pending.name)}，等待开始`;

    const cutoff = tools.lastActivityAt(current.id) ?? current.startedAt;
    const recent = steps.rows(current.sessionId, cutoff);
    const last = recent.at(-1);
    if (last?.kind === "thinking") {
      let since = last.at;
      for (let i = recent.length - 2; i >= 0; i--) {
        const row = recent[i];
        if (row?.kind !== "thinking") break;
        since = row.at;
      }
      return `在思考，已 ${formatDuration(t - since)}`;
    }
    return last?.kind === "text" ? "在写回复" : "在想下一步";
  };

  const purgedNote = (worker: WorkerDbRow): string | null => {
    const purgedAt = db.get<{ purged_at: number | null }>("SELECT purged_at FROM conversation_purges WHERE conversation_id = ?", worker.worker_conversation_id)?.purged_at ?? null;
    if (purgedAt === null) return null;
    const d = new Date(purgedAt);
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return (
      `对话已按保留期清理（已收工 Worker 的对话最多留 ${WORKER_RETENTION_DAYS} 天、只留最近 ${WORKER_RETENTION_MAX_ENDED} 个，${day} 清的）：消息、步骤日志已删；` +
      `任务说明和每轮汇报还在，用 \`${HUB_COMMAND} worker show ${worker.id} --task\` / \`--report\` 看，也能 \`${HUB_COMMAND} search\` 搜到`
    );
  };

  const show = (caller: { pmId: number }, args: HubArgs<"worker.show">, context: HubCallContext, showGroups = false): HubResult<"worker.show"> => {
    const worker = ownWorker(caller.pmId, args.workerId);
    const roleName =
      worker.role_id === null
        ? undefined
        : db.get<{ name: string }>("SELECT name FROM worker_roles WHERE id = ?", worker.role_id)?.name;
    const baseRecord = toWorkerRecord(worker);
    const group = showGroups ? currentGroup(db, worker.id) : undefined;
    if (group) baseRecord.taskGroup = group;
    const workerRecord: WorkerQueryResult = roleName === undefined ? baseRecord : { ...baseRecord, roleName };
    if (args.task === true && args.report !== undefined) throw fail("invalid", "--task 和 --report 只能用一个");
    const report = args.report === undefined ? null : reportText(db, worker, args.report, context.pr);
    const result = workerRecord.review?.independent ? reviewEvidence(db, worker.id, report?.id) : undefined;
    const observed = context.currentReview;
    const review = workerRecord.review?.independent ? {
      ...reviewStart(db, worker.id), result, current: observed,
      currentVerdict: observed?.state === "matched" && result?.verification === "verified" && !result.replaced && result.sha === observed.snapshot.sha
        ? result.reportedVerdict : null,
    } : undefined;
    const data = { worker: workerRecord, ...(review ? { review } : {}) };
    if (args.task === true) return { text: worker.task, data };
    if (report) return { text: report.text, data: { ...data, ...report.evidence } };
    const view = workerProgress(db, [worker.worker_conversation_id]).get(worker.worker_conversation_id);
    if (view) workerRecord.progress = view.progress;
    const session = workerSession(worker);
    const live = liveOf(session.id);
    const purged = purgedNote(worker);
    const current = purged === null ? turns.runningTurnOf(session.id) : null;
    const lastEnded = purged === null ? turns.lastEndedTurnOf(session.id) : null;
    const open = current === null ? [] : tools.openToolsOf(current.id);
    const t = now();

    const awaitingSandbox = worker.status !== "ended" && sandboxApprovalPending(db, worker.id);
    const queue = queueStateOf(db, worker.id);
    const state = queue?.waiting ? queueWaitingLabel(queue, worker.id, showGroups) : formatWorkerState({
      status: worker.status, sandboxApprovalPending: awaitingSandbox, notStarted: notStarted(worker), live,
      lastTurnOutcome: lastEnded?.outcome ?? null, runningTurn: current !== null,
      lastEventAt: session.lastEventAt, now: t,
    });
    const setting = agentSettingOf(ctx, session);
    const lines: string[] = [];
    lines.push(`Worker #${worker.id}“${worker.title}”：${state}${worker.readonly === 1 ? "，只读" : ""}`);
    if (roleName !== undefined) lines.push(`角色：${roleName} r${worker.role_revision ?? 0}`);
    if (group) lines.push(`任务组 G${group.id} ${group.name}`);
    if (worker.worker_group) lines.push(`事项：${worker.worker_group}`);
    if (showGroups && queue) lines.push(worker.status !== "ended" ? queueStateText(queue, worker.id) : `队列 ${queue.name}${queueEntryOf(db, worker.id)?.pending_start ? "：排队期间已取消，从没开工" : ""}`);
    lines.push(`厂商 ${vendorLabel(session.vendor)}，模型 ${setting.model}，思考程度 ${setting.effort}`);

    const alive = session.pid !== null;
    const quiet = session.lastEventAt === null ? "还没有过动静" : `最后一次有动静是 ${formatDuration(t - session.lastEventAt)} 前`;
    lines.push(`进程${alive ? "在跑" : "没在跑"}，${quiet}`);
    if (view) {
      const previous = view.progress.fromTurn === "previous" ? "（上一轮留下的）" : "";
      const stopped = worker.status === "ended" || current === null;
      lines.push(`进度：${stopped ? "停在" : ""}${view.detail}${previous}`);
    }

    const doing = awaitingSandbox || queue?.waiting ? null : doingOf({ worker, live, current, lastEnded, open });
    if (doing !== null) {
      const stalled =
        live.activity === "working" &&
        open.length === 0 &&
        session.lastEventAt !== null &&
        t - session.lastEventAt > WORKER_STALL_HINT_MS;
      lines.push(`现在：${doing}${stalled ? `（超过 ${formatDuration(WORKER_STALL_HINT_MS)} 没动静，可能卡住了）` : ""}`);
    }

    const maxTime = turnMaxTimeOf?.(worker.worker_conversation_id) ?? null;
    const maxTimeSummary =
      maxTime === null
        ? ""
        : t - maxTime.startedAt < maxTime.maxTimeMs
          ? `最大时间 ${formatDurationShort(maxTime.maxTimeMs)}，剩余 ${formatDuration(maxTime.maxTimeMs - (t - maxTime.startedAt))}`
          : `最大时间 ${formatDurationShort(maxTime.maxTimeMs)}，已超时`;
    if (worker.status !== "ended" && current !== null) {
      const resumed = current.cause === "recovery" ? "（守护进程重启后重发）" : "";
      lines.push(`这一轮跑了 ${formatDuration(t - current.startedAt)}，走了 ${tools.count(current.id)} 步${resumed}`);
    }
    if (maxTimeSummary && worker.status !== "ended" && !notStarted(worker)) {
      lines.push(`时间预算：${maxTimeSummary}（从派活时起算，重启不重置）`);
    }
    if (lastEnded !== null) {
      const took = lastEnded.durationMs === null ? "" : `，用了 ${formatDuration(lastEnded.durationMs)}`;
      lines.push(`上一轮：${outcomeText(lastEnded)}${took}，走了 ${tools.count(lastEnded.id)} 步`);
    } else if (purged === null) {
      lines.push("上一轮：还没有");
    }

    const parts: string[] = [];
    if (alive && live.backgroundTasks !== undefined) parts.push(`后台任务 ${live.backgroundTasks} 个`);
    parts.push(`对话 ${session.usage.context > 0 ? `${formatCount(session.usage.context)} context` : NO_DATA}`);
    lines.push(parts.join("，"));
    if (worker.status !== "ended" && live.backgroundTaskList?.length) lines.push(...formatBackgroundTasksSummary(live.backgroundTaskList, t));

    lines.push(
      worker.workspace === "worktree"
        ? `${worker.review_json !== null
            ? `审查分支 ${parseReviewTarget(worker.review_json)!.branch}（detached）`
            : worker.branch === null
              ? "只读临时 worktree（detached，用完即毁）"
              : `分支 ${worker.branch}`}，worktree ${worker.worktree_path}${queue?.waiting ? "（开工时才建）" : isWorktreeCleaned?.(worker) ? "（已自动清理）" : ""}`
        : worker.project_id === null
          ? "未绑定项目文件夹（只读侧聊隔离目录）"
          : "在项目主文件夹里干活（没有单独的分支和 worktree）",
    );
    if (review) {
      const { preflight, snapshot, failure } = review;
      const scope = preflight.remote ? `远端 ${preflight.remote.name}` : "本地";
      lines.push(`审查目标：${scope} ${preflight.branch} ${preflight.sha}${preflight.pr ? " " + preflight.pr.url : ""}`);
      lines.push(snapshot ? `已检出：${snapshot.sha}（${new Date(snapshot.observedAt).toISOString()}）` : failure ?? "尚未确认检出");
      if (review.result) lines.push(reviewFactText(review.result, review.result.reportedVerdict));
      if (review.current?.state === "matched" && !review.result?.replaced) lines.push(`当前目标仍匹配，核对时间 ${new Date(review.current.snapshot.observedAt).toISOString()}`);
      if (review.current?.state === "invalid") lines.push(`目标已变化，旧结论不适用。当前提交：${review.current.observedSha ?? "未知"}`);
      if (review.current?.state === "unavailable") lines.push("无法核对当前目标，历史结论不能用于当前版本。");
    }
    if (context.pr !== undefined && context.pr !== null) lines.push(prLine(context.pr));
    else if (context.prError) lines.push(`PR 查不了（${context.prError}）`);
    lines.push(`原始记录：${context.transcript ?? "找不到"}`);
    if (purged !== null) lines.push(purged);

    return { text: lines.join("\n"), data: { ...data, ...(showGroups && queue ? { queue } : {}) } };
  };

  const stats = (worker: WorkerDbRow, args: HubArgs<"worker.log">): HubResult<"worker.log"> => {
    if (args.last !== undefined) throw fail("invalid", "--stats 汇总全部步骤，不能和 --last 一起用");
    const name = `Worker #${worker.id}“${worker.title}”`;
    const purged = purgedNote(worker);
    if (purged !== null) return { text: `${name}：${purged}。`, data: { worker: toWorkerRecord(worker), steps: [] } };
    const sessions = ctx.db
      .all<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation", worker.worker_conversation_id)
      .map((s) => activityOf(s.id));
    const text = sessions.every(({ events }) => events.length === 0)
      ? `${name}还没有记录到任何一步。`
      : `${name}账本里留着的全部步骤（${sessions.length} 个会话）：\n${workerStatsLines(sessions).join("\n")}`;
    return { text, data: { worker: toWorkerRecord(worker), steps: [] } };
  };

  const log = (caller: { pmId: number }, args: HubArgs<"worker.log">): HubResult<"worker.log"> => {
    const worker = ownWorker(caller.pmId, args.workerId);
    if (args.stats === true) return stats(worker, args);
    const last = args.last ?? WORKER_LOG_DEFAULT_STEPS;
    if (!Number.isSafeInteger(last) || last < 1) throw fail("invalid", "--last 要写正整数");
    assertHubLimitAmount("worker.logSteps", last);
    const purged = purgedNote(worker);
    if (purged !== null) return { text: `Worker #${worker.id}“${worker.title}”：${purged}。`, data: { worker: toWorkerRecord(worker), steps: [] } };
    const session = workerSession(worker);
    const open = turns.runningTurnOf(session.id) !== null;
    const shown = formatLogSteps(activityOf(session.id), open ? now() : null).slice(-last);
    const head = `Worker #${worker.id}“${worker.title}”最近 ${shown.length} 步（从旧到新）：`;
    const text =
      shown.length === 0
        ? `Worker #${worker.id}“${worker.title}”还没有记录到任何一步。`
        : `${head}\n${shown.map((s) => `${formatClock(s.at)} ${s.text}`).join("\n")}`;
    return { text, data: { worker: toWorkerRecord(worker), steps: shown } };
  };

  return { show, log };
}

const PR_STATE_LABELS: Readonly<Record<string, string>> = { OPEN: "开着", MERGED: "已合并", CLOSED: "已关闭" };
function prLine(pr: NonNullable<WorkerPrProbeResult>): string {
  if ("unavailable" in pr) return `PR 查不了（${pr.unavailable}）`;
  return `PR #${pr.number}（${PR_STATE_LABELS[pr.state] ?? pr.state}）${pr.url}`;
}
