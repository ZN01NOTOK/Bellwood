import { branchEvidence } from "./branch-result.ts";
import type { AgentSessionRow, MessageId, SessionId, WorkerLineStatus } from "../../../shared/domain.ts";
import type { TurnId } from "../../../shared/turn.ts";
import { MAX_NODE_ARTIFACT_COMMIT_CHARS } from "../../../shared/limits.ts";
import { deliveryFiles, expectsPlainText, hasPendingQuestion, missingBody, quietDirect, quietReply } from "./natural-return.ts";
import { assignmentForDelivery, ordinaryWorker } from "../worker-coverage.ts";
import { activeStop } from "../manual-stop.ts";
import { currentGroup } from "../task-groups.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { parseReviewTarget, reviewReportProblem, type ReviewVerifyResult } from "../../../shared/review.ts";
import { userBlockerKindOfFailure } from "../../../shared/user-blockers.ts";
import { isAgentVendor } from "../../../shared/vendors.ts";
import { firstLineSummary, parseWorkerReport } from "../../../shared/worker.ts";
import { extractReportPrUrl } from "../../../shared/markdown.ts";
import type { Pending } from "../context.ts";
import { getAgentSession } from "../../store/index.ts";
import { idle } from "../sessions.ts";
import type { BackgroundWaitRecord, WaitRelease } from "../turn-background-waits.ts";
import type { WorkerDbRow } from "../rows.ts";
import { userBlockedPmNote } from "../user-blockers.ts";
import { workerRow, workerSession } from "./ctx.ts";
import { endWorkerIn } from "./lifecycle.ts";
import { insertLine } from "./lines.ts";
import { insertReviewReportIn } from "./review-results.ts";
import { NO_REPLY_TEXT, backgroundKilledNote, interruptReason, toReportMessage } from "./text.ts";
import { clearMaxTimeIn } from "./timers.ts";
import type { WorkerTriggerInput } from "./trigger-events.ts";
import type { ReportMessage, ReportMessageRow, WorkersCtx } from "./types.ts";

export function insertTurnFailed(
  w: WorkersCtx,
  p: Pending,
  worker: WorkerDbRow,
  turnMessageId: MessageId | null,
  messageIds: MessageId[],
  reason: string,
  options: { detail?: string; turnId?: TurnId | null; heldReply?: ReportMessage | null; partial?: ReportMessage | null; stoppedByUser?: boolean } = {},
): void {
  const { detail, turnId = null, heldReply = null, stoppedByUser = false } = options;
  const stop = stoppedByUser ? activeStop(w.db, worker.worker_conversation_id) : null;
  const failureBody = detail ?? (
    stop !== null
      ? `用户亲手停了这一轮，停止编号 ${stop}。先告诉用户它停了、现在是什么状态。用户明确说继续后，用 ${HUB_COMMAND} worker send ${worker.id} --resume ${stop} --stdin；不要了用 ${HUB_COMMAND} worker end ${worker.id}。`
      : stoppedByUser
      ? `用户亲手停了这一轮，它现在是停着的。用户没有明确说继续之前，不要用 ${HUB_COMMAND} worker send 叫醒它；先告诉用户它停了、现在是什么状态，由用户决定继续还是 ${HUB_COMMAND} worker end。`
      : `这一轮没做完：${reason}。要它接着做用 ${HUB_COMMAND} worker send ${worker.id} --stdin，不要了用 ${HUB_COMMAND} worker end ${worker.id}。`);
  const partial = options.partial ? `\n\n【系统】出错前的正文：\n\n${options.partial.text}` : "";
  const heldNote = partial + (heldReply === null || heldReply.text.trim() === "" ? ""
    : `\n\n【系统】它上一轮的回复当时因为后台命令还在跑被扣着，没交给你，原样附在下面：\n\n${heldReply.text}`);
  const detailBody = failureBody + heldNote;
  const vendor = workerSession(w, worker).vendor;
  const plain = expectsPlainText(w.db, worker);
  const line = {
    ...(ordinaryWorker(w.db, worker.id) && { files: [...deliveryFiles(options.partial, plain), ...deliveryFiles(heldReply, plain)] }),
    ...(options.partial && { reportMeta: { sourceMessageId: options.partial.id } }),
    event: "turn_failed" as const, status: null, summary: reason, turnMessageId, turnId,
    trigger: stoppedByUser ? undefined : { kind: "turn-failed" as const },
    ...(isAgentVendor(vendor) ? { vendor } : {}),
  };
  const blockedKind = stoppedByUser || !isAgentVendor(vendor) ? null : userBlockerKindOfFailure(reason, vendor);
  const { taskGraphs, userBlockers } = w.options;
  if (blockedKind !== null && userBlockers !== undefined && isAgentVendor(vendor)) {
    const blocker = userBlockers.raiseIn(p, blockedKind, vendor, worker.pm_conversation_id);
    userBlockers.attachWorkerIn(blocker.id, worker.id, messageIds);
    const graphNote = taskGraphs?.onWorkerUserBlockedIn(p, worker.id, blocker) ?? null;
    insertLine(w, p, worker, {
      ...line,
      deliver: (graphNote ?? `Worker #${worker.id} 起不来：${userBlockedPmNote(blocker)}。`) + heldNote,
    });
    return;
  }
  const graphDeliver =
    taskGraphs?.onWorkerFailedIn(p, worker.id, {
      clearActiveWorker: false,
      reasonLabel: stoppedByUser ? "用户亲手停了它" : `这一轮没做完（${reason}）`,
      detailBody,
      stoppedByUser,
    }) ?? null;
  insertLine(w, p, worker, { ...line, deliver: graphDeliver ?? detailBody });
}

export const onlyManualCompact = (w: WorkersCtx, session: AgentSessionRow, turnStart: number): boolean =>
  session.conversationId !== null &&
  w.db.get(
    `SELECT 1 AS x FROM messages WHERE conversation_id = ? AND sender = 'system' AND id > ?
     AND json_extract(meta, '$.event') = 'context.compacted' AND json_extract(meta, '$.sessionId') = ?
     AND json_extract(meta, '$.trigger') = 'manual' LIMIT 1`,
    session.conversationId,
    turnStart,
    session.id,
  ) !== undefined &&
  w.db.get(`SELECT 1 AS x FROM messages WHERE session_id = ? AND sender = 'agent' AND id > ? LIMIT 1`, session.id, turnStart) === undefined;

export const maxMessageId = (w: WorkersCtx) => w.db.get<{ id: number | null }>("SELECT max(id) AS id FROM messages")!.id ?? 0;

export const lastAgentMessageId = (w: WorkersCtx, sessionId: SessionId, turnStart: number): MessageId | null =>
  w.db.get<{ id: number | null }>(
    `SELECT max(id) AS id FROM messages WHERE session_id = ? AND sender = 'agent' AND id > ?`,
    sessionId, turnStart,
  )!.id;

export const lastAgentTextMessage = (w: WorkersCtx, sessionId: SessionId, turnStart: number): ReportMessage | null =>
  reportMessageOf(w, sessionId, w.db.get<{ id: number | null }>(
    "SELECT max(id) id FROM messages WHERE session_id=? AND sender='agent' AND kind='text' AND id>?", sessionId, turnStart,
  )!.id);

function scheduleHeadReconcile(w: WorkersCtx, p: Pending, worker: WorkerDbRow): void {
  if (worker.workspace !== "worktree" || worker.review_json !== null || worker.base_commit === null) return;
  const reconcile = w.options.reconcileWorkerGraph;
  if (reconcile === undefined) return;
  p.after.push(() => {
    const pending = reconcile(worker.id);
    if (pending !== null) {
      void pending.catch((error) => {
        w.options.log?.(`worktree head reconcile failed for worker #${worker.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });
}

export function insertReport(
  w: WorkersCtx,
  p: Pending,
  worker: WorkerDbRow,
  turnMessageId: MessageId,
  reportMessage: ReportMessage | null,
  note: string | null = null,
  opts?: { turnId?: TurnId; wait?: "direct" | "release"; hasPendingFollowup?: boolean; reviewVerified?: ReviewVerifyResult; infoNote?: string },
): void {
  const text = reportMessage?.text ?? "";
  const review = parseReviewTarget(worker.review_json);
  const ordinary = !review && ordinaryWorker(w.db, worker.id);
  const branch = ordinary && opts?.wait !== "direct" ? branchEvidence(w.db, worker, opts?.turnId) : undefined;
  const empty = ordinary && text.trim() === "" ? missingBody(w.db, worker, opts?.turnId, opts?.wait === "release", branch) : undefined;
  const pending = ordinary && hasPendingQuestion(w.db, worker);
  if (pending && opts?.turnId && empty?.summary === "" && !note && !opts.infoNote) {
    const input = assignmentForDelivery(w.db, worker, opts.turnId, turnMessageId, null, false);
    if (typeof input === "number") w.db.run(
      "UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.pendingTurn',?) WHERE id=?", opts.turnId, input);
    return;
  }
  const plain = ordinary && expectsPlainText(w.db, worker);
  const parsed = plain
    ? { kind: "unformatted" as const, summary: firstLineSummary(text) } : parseWorkerReport(text, review?.independent);
  const reply = text.trim() === "" ? empty?.text ?? NO_REPLY_TEXT : text;
  const body = opts?.infoNote === undefined ? reply : `${opts.infoNote}\n\n${reply}`;
  const status: WorkerLineStatus = parsed.kind === "ok" ? parsed.report.status : "unformatted";
  const summary = parsed.kind === "ok" ? parsed.report.summary : empty?.summary ?? parsed.summary;
  const prUrl = branch?.pr ?? (parsed.kind === "ok" ? extractReportPrUrl(parsed.report.pr) : null);
  const line = { event: "report" as const, status, summary, turnMessageId, ...(prUrl !== null ? { prUrl } : {}) };
  if (review?.independent) {
    return insertReviewReportIn(w, p, worker, {
      ...line, prUrl, source: reportMessage?.id ?? null, parsed, body: note ? `${note}\n\n${body}` : body,
      incomplete: !!note,
    });
  }
  const graphHandling = w.options.taskGraphs?.onWorkerTurnReportIn(
    p,
    { id: worker.id, branch: worker.branch, review },
    parsed,
    body,
    note,
    { ...opts, reportMessage },
  );
  const evidence = parsed.kind === "ok" ? parsed.report : null;
  const commit = evidence?.verifiedCommit;
  const reportedCommit = commit && commit.length <= MAX_NODE_ARTIFACT_COMMIT_CHARS ? commit : null;
  const reportMeta = graphHandling?.handled || graphHandling?.graphStep ? { taskGroupAtReport: null } : {
    ...(branch?.pr && reportMessage ? { observedPrSourceId: reportMessage.id } : {}),
    taskGroupAtReport: currentGroup(w.db, worker.id) ?? null, turnMessageId, sourceMessageId: reportMessage?.id ?? null,
    reportedVerdict: evidence?.verdict ?? null, reportedCommit,
  };
  const trigger = (): WorkerTriggerInput | undefined => {
    if (note !== null) return;
    if (!evidence) {
      if (summary && ordinary) return { kind: "report", status, prUrl, groupId: reportMeta.taskGroupAtReport?.id };
      return;
    }
    const details = { status: evidence.status, prUrl, reportedCommit };
    if (!review) return { kind: "report", ...details, groupId: reportMeta.taskGroupAtReport?.id };
    if (!graphHandling?.handled || opts?.hasPendingFollowup || evidence.status !== "done" || evidence.deviation) return;
    // FAIL brakes the graph even when the report cannot be tied to the reviewed commit.
    if (reviewReportProblem(evidence, review) !== null) return;
    if (evidence.verdict === "FAIL" || (evidence.verdict === "PASS" && opts?.reviewVerified?.problems.length === 0)) {
      return { kind: "review-result", ...details, reportedVerdict: evidence.verdict };
    }
  };
  const report = { ...line, reportMeta, trigger: trigger() };
  if (graphHandling?.handled !== true) {
    const deliver = note === null ? body : `${note}\n\n${body}`;
    const files = ordinary ? deliveryFiles(reportMessage, plain, parsed) : undefined;
    insertLine(w, p, worker, { ...report, turnId: opts?.turnId, deliver, pending: pending || opts?.wait === "direct", files });
    return;
  }
  if (graphHandling.outcome === "verify") {
    w.enqueue(p, { type: "review.verify", params: { workerId: worker.id, turnMessageId, reportMessageId: reportMessage!.id } });
    return;
  }
  if (graphHandling.outcome === "completed") {
    const id = insertLine(w, p, worker, { ...report, deliver: body, wakePm: graphHandling.wakePmWithReport, completedStep: true });
    endWorkerIn(w, p, worker, { notifyGraph: false, ...(id === undefined ? {} : { excludeMessageIds: new Set([id]) }) });
    graphHandling.completeStep();
    scheduleHeadReconcile(w, p, worker);
    return;
  }
  if (graphHandling.outcome === "waiting_user") {
    insertLine(w, p, worker, { ...report, deliver: body, wakePm: false });
    scheduleHeadReconcile(w, p, worker);
    return;
  }
  insertLine(w, p, worker, { ...report, deliver: graphHandling.pmDeliverBody, wakePm: true });
  scheduleHeadReconcile(w, p, worker);
}

export const reportMessageOf = (w: WorkersCtx, sessionId: SessionId, id: MessageId | null): ReportMessage | null =>
  id === null ? null : toReportMessage(w.db.get<ReportMessageRow>(
    `SELECT m.id,m.text,m.meta FROM messages m JOIN agent_sessions s ON s.id=m.session_id
     WHERE m.id=? AND s.id=? AND m.worker_id=s.worker_id AND m.conversation_id=s.conversation_id AND m.sender='agent' AND m.kind='text'`, id, sessionId));

export function deliverHeldReportIn(w: WorkersCtx, p: Pending, wait: BackgroundWaitRecord, release: WaitRelease): void {
  const session = getAgentSession(w.db, wait.sessionId);
  if (session?.workerId == null) return;
  const worker = workerRow(w, session.workerId);
  if (worker === null || worker.status === "ended") return;
  w.sessions.updateLive(p, wait.sessionId, (live) => {
    if (live.activity === "background") idle(live);
  });
  const turn = w.options.turns.turnOf(wait.turnId);
  const turnMessageId = wait.draftMessageId ?? turn?.lastOutputId ??
    w.db.get<{ id: MessageId }>("SELECT message_id AS id FROM turn_inputs WHERE turn_id = ? ORDER BY message_id DESC LIMIT 1", wait.turnId)?.id;
  if (turnMessageId === undefined) return;
  const pendingFollowup = w.db.get(
    `SELECT 1 FROM messages WHERE conversation_id = ? AND sender = 'pm'
      AND status IN ('queued', 'delivered', 'processing') LIMIT 1`, worker.worker_conversation_id,
  ) !== undefined;
  if (release.kind !== "drained" && !pendingFollowup) clearMaxTimeIn(w, p, worker.worker_conversation_id);
  if (release.kind === "process_exited" && release.reason !== "idle") {
    const reason = release.reason === "interrupt" ? interruptReason(release.stopSource) : release.failureReason;
    if (!wait.directChat || ordinaryWorker(w.db, worker.id)) insertTurnFailed(w, p, worker, turnMessageId, [], reason, {
      stoppedByUser: release.stopSource === "user", turnId: wait.turnId, heldReply: reportMessageOf(w, session.id, wait.draftMessageId),
    });
    return;
  }
  const reply = reportMessageOf(w, session.id, wait.draftMessageId);
  if (wait.directChat && quietDirect(w.db, worker, reply)) {
    if (ordinaryWorker(w.db, worker.id)) quietReply(w.db, reply);
    return;
  }
  const note = release.kind === "restart" && wait.activeCount > 0 ? backgroundKilledNote("restart")
    : release.kind === "process_exited" && wait.activeCount > 0 ? backgroundKilledNote("idle") : null;
  const infoNote = release.kind === "restart" && wait.activeCount === 0
    ? "【系统】后台命令已结束，守护进程在模型继续前重启了；下面是模型重启前的回复。" : undefined;
  insertReport(w, p, worker, turnMessageId, reply, note, {
    turnId: wait.turnId, wait: "release", hasPendingFollowup: pendingFollowup, ...(infoNote === undefined ? {} : { infoNote }),
  });
}
