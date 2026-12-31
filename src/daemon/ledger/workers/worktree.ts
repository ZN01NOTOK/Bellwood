import { activeStop } from "../manual-stop.ts";
import { ordinaryWorker } from "../worker-coverage.ts";
import { lastGroupEndIn } from "../task-groups.ts";
import type { AnyActionRow, ReviewVerifyParams } from "../../../shared/actions.ts";
import type { MessageId, SessionId, WorkerId } from "../../../shared/domain.ts";
import type { SetupOutcome, WorkspaceCheckoutNote, WorktreeSyncTask, WorktreeTask } from "../../../shared/ledger.ts";
import { DEFAULT_WORKER_MAX_TIME_MS, GIT_REASON_MAX_CHARS } from "../../../shared/limits.ts";
import type { ReviewCheckout } from "../../../shared/review.ts";
import { commitReviewIn, reviewRequestOf } from "./review-start.ts";
import { independentVerifyTask, settleReviewIn } from "./review-results.ts";
import { parseReviewTarget, reviewTakeoverWorkspaceNote, reviewVerifyErrorProblem, reviewWorkspaceLines, type ReviewSnapshot, type ReviewTarget, type ReviewVerifyResult } from "../../../shared/review.ts";
import { independentReviewBrief, setupNote, workspaceCheckoutNote, workspaceSyncFailedNote } from "../../prompt.ts";
import type { Pending } from "../context.ts";
import { recordWorkerEnded } from "../completed-work.ts";
import { pushWorkerEndedIn } from "./lifecycle.ts";
import { toMessage } from "../rows.ts";
import type { MessageDbRow, WorkerDbRow } from "../rows.ts";
import { idle } from "../sessions.ts";
import { refreshHandoffBranch } from "../task-graph-handoff.ts";
import { getAgentSession } from "../../store/index.ts";
import { mainFolderOf, projectRow, workerRow, workerSession } from "./ctx.ts";
import { settleOrphanedSteeredPmTurnIn } from "./driver-events.ts";
import { enqueueFirstTurn, insertLine, stopQueued } from "./lines.ts";
import { insertReport, insertTurnFailed } from "./reports.ts";
import { cancelQueuedWorkerPmNoticesIn } from "./stale-notices.ts";
import { notStarted, taskDedupeKey, toReportMessage } from "./text.ts";
import { clearMaxTime, startMaxTime, turnTimeoutOf } from "./timers.ts";
import type { ReportMessageRow, WorkersCtx } from "./types.ts";
import { advanceQueueIn } from "./queue.ts";
import { QUEUE_WAITING_SQL, queueWaiting } from "./queue-state.ts";

function requireWorkerProjectId(worker: WorkerDbRow): number {
  if (worker.project_id === null) throw new Error(`worktree worker #${worker.id} is missing project_id`);
  return worker.project_id;
}

function refreshPendingReviewBranch(w: WorkersCtx, workerId: WorkerId, path: string, previous: string, branch: string): void {
  w.write((p) => {
    w.db.run(
      "UPDATE workers SET review_json = json_set(review_json, '$.branch', ?), updated_at = ? WHERE id = ?",
      branch, w.now(), workerId,
    );
    const task = w.db.get<MessageDbRow>(
      "SELECT * FROM messages WHERE dedupe_key = ? AND status = 'queued'",
      taskDedupeKey(workerId),
    );
    if (task === undefined) return;
    const workspace = task.text
      .replace(reviewWorkspaceLines(path, previous).join("\n"), () => reviewWorkspaceLines(path, branch).join("\n"))
      .replace(reviewTakeoverWorkspaceNote(path, previous), () => reviewTakeoverWorkspaceNote(path, branch));
    const text = refreshHandoffBranch(workspace, previous, branch);
    if (text === task.text) return;
    const updated = w.db.get<MessageDbRow>(
      "UPDATE messages SET text = ?, updated_at = ? WHERE id = ? RETURNING *",
      text, w.now(), task.id,
    )!;
    p.changes.push({ type: "message.updated", data: { message: toMessage(updated) } });
  });
}

export function getWorktreeTask(w: WorkersCtx, workerId: WorkerId): WorktreeTask | null {
  const worker = workerRow(w, workerId);
  if (worker === null || worker.workspace !== "worktree" || w.sandboxApprovals.isPendingForWorker(workerId) || queueWaiting(w.db, workerId)) return null;
  const review = parseReviewTarget(worker.review_json);
  if (review?.independent) {
    if (worker.base_commit && worker.status !== "ended") return null;
    const session = workerSession(w, worker);
    return {
      workerId, sessionId: session.id, repo: mainFolderOf(w, requireWorkerProjectId(worker)),
      worktreePath: worker.worktree_path!, status: worker.status as WorktreeTask["status"], setupCommand: null,
      checkout: { kind: "review", branch: review.branch, independent: { ...reviewRequestOf(w, workerId), generation: session.generation } },
    };
  }
  const plan = worker.status !== "ended" && (review === null || review.snapshot === null)
    ? w.options.taskGraphs?.workerGraphWorkspacePlan(workerId)
    : undefined;
  const worktreePath = worker.worktree_path!;
  const expected = plan === undefined ? null : (w.options.taskGraphs?.workerGraphUpstreamCommit(workerId) ?? null);
  const expectedField = expected === null ? {} : { expected };
  let reviewBranch = review?.branch;
  if (review?.snapshot === null && plan?.kind === "review" && review.branch !== plan.branch) {
    refreshPendingReviewBranch(w, workerId, worktreePath, review.branch, plan.branch);
    reviewBranch = plan.branch;
  }
  const projectId = requireWorkerProjectId(worker);
  const checkout: WorktreeTask["checkout"] =
    reviewBranch !== undefined
      ? { kind: "review", branch: reviewBranch, ...expectedField }
      : worker.branch === null
        ? {
            kind: "detached",
            ...(plan?.kind === "fork"
              ? { base: plan.baseBranch, ...expectedField }
              : plan?.kind === "inherit"
                ? { base: plan.branch, ...expectedField }
                : {}),
          }
        : { kind: "branch", branch: worker.branch, ...(plan?.kind === "fork" ? { base: plan.baseBranch, ...expectedField } : {}) };
  return {
    workerId,
    sessionId: workerSession(w, workerId).id,
    repo: mainFolderOf(w, projectId),
    worktreePath,
    checkout,
    status: worker.status as WorktreeTask["status"],
    setupCommand: projectRow(w, projectId).setup_command,
  };
}

function appendTaskNoteIn(w: WorkersCtx, p: Pending, workerId: WorkerId, note: string): void {
  const task = w.db.get<MessageDbRow>("SELECT * FROM messages WHERE dedupe_key = ? AND status = 'queued'", taskDedupeKey(workerId));
  if (task === undefined || task.text.includes(note)) return;
  const row = w.db.get<MessageDbRow>("UPDATE messages SET text = ?, updated_at = ? WHERE id = ? RETURNING *", `${task.text}\n\n${note}`, w.now(), task.id)!;
  p.changes.push({ type: "message.updated", data: { message: toMessage(row) } });
}

export const noteWorkspaceCheckout = (w: WorkersCtx, workerId: WorkerId, note: WorkspaceCheckoutNote): void =>
  w.write((p) => {
    const worker = workerRow(w, workerId);
    const text = workspaceCheckoutNote(note);
    if (worker === null || worker.status === "ended" || worker.base_commit !== null || text === null) return;
    appendTaskNoteIn(w, p, workerId, text);
  });

/** The fork point of the worktree this Worker took over from an earlier Worker, or null when the worktree is its own. */
function inheritedBaseCommit(w: WorkersCtx, worker: WorkerDbRow): string | null {
  if (worker.workspace !== "worktree" || !worker.worktree_path) return null;
  return w.db.get<{ base_commit: string }>(
    "SELECT base_commit FROM workers WHERE worktree_path = ? AND id < ? AND base_commit IS NOT NULL ORDER BY id DESC LIMIT 1",
    worker.worktree_path,
    worker.id,
  )?.base_commit ?? null;
}

/** The one step every worktree Worker passes before its first turn: create a fresh worktree, or sync an inherited one. */
export function enqueueWorkspacePrepIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow): void {
  if (inheritedBaseCommit(w, worker) !== null) {
    w.enqueue(p, { type: "worktree.sync", params: { workerId: worker.id } });
    return;
  }
  w.enqueue(p, { type: "worktree.create", params: { workerId: worker.id, executionId: w.ctx.workerExit?.gate.briefId(worker.id) } });
  w.projects.syncSessionFolders(projectRow(w, requireWorkerProjectId(worker)));
}

/** base_commit stays null until the sync finished, so an already-started Worker gets null and nothing runs twice. */
export function getWorktreeSyncTask(w: WorkersCtx, workerId: WorkerId): WorktreeSyncTask | null {
  const worker = workerRow(w, workerId);
  if (worker === null || worker.status === "ended" || worker.workspace !== "worktree" || worker.base_commit !== null || queueWaiting(w.db, workerId)) return null;
  if (worktreeBusyByOthers(w, worker)) return { kind: "wait" };
  if (!worker.branch || !worker.worktree_path) return null;
  return {
    kind: "sync",
    repo: mainFolderOf(w, requireWorkerProjectId(worker)),
    worktreePath: worker.worktree_path,
    branch: worker.branch,
    expected: w.options.taskGraphs?.workerGraphUpstreamCommit(workerId) ?? null,
  };
}

type SyncNote = WorkspaceCheckoutNote | { branch: string; error: string } | null;

function worktreeSyncedIn(w: WorkersCtx, p: Pending, workerId: WorkerId, note: SyncNote): void {
  if (w.ctx.workerExit?.gate.slotOf(workerId)) return;
  const worker = workerRow(w, workerId);
  if (worker === null || worker.status === "ended" || worker.base_commit !== null) return;
  const baseCommit = inheritedBaseCommit(w, worker) ?? (note !== null && "commit" in note ? note.commit : null);
  if (baseCommit === null) {
    worktreeCreateFailedIn(w, p, workerId, `找不到工作目录 ${worker.worktree_path} 原来的起点提交`);
    return;
  }
  w.db.run("UPDATE workers SET base_commit = ?, updated_at = ? WHERE id = ?", baseCommit, w.now(), workerId);
  const text = note === null ? null : "error" in note ? workspaceSyncFailedNote(note.branch, note.error) : workspaceCheckoutNote(note);
  if (text !== null) appendTaskNoteIn(w, p, workerId, text);
  enqueueFirstTurn(w, p, worker);
}

/** Inherited worktrees start their first turn only after the branch was checked against its remote and the previous Worker exited. */
export const onWorktreeSynced = (w: WorkersCtx, workerId: WorkerId, note: SyncNote): void =>
  w.write((p) => worktreeSyncedIn(w, p, workerId, note));

export const onSetupStarted = (w: WorkersCtx, workerId: WorkerId, executionId?: string): boolean =>
  w.write((p) => {
    const worker = workerRow(w, workerId);
    if (worker === null || worker.workspace !== "worktree" || worker.status === "ended" || worker.base_commit !== null || queueWaiting(w.db, workerId)) return false;
    if (w.ctx.workerExit?.allowed(workerSession(w, workerId).id, undefined, executionId) === false) return false;
    w.sessions.updateLive(p, workerSession(w, workerId).id, (l) => {
      l.activity = "preparing";
      l.currentTool = null;
      l.step = null;
    });
    return true;
  });

/** Wait until every other Worker and session on this worktree has fully exited so two Workers never write the same directory. */
const worktreeBusyByOthers = (w: WorkersCtx, worker: WorkerDbRow): boolean =>
  worker.workspace === "worktree" &&
  worker.worktree_path !== null &&
  worker.worktree_path !== "" &&
  w.db.get(
    `SELECT 1 AS x FROM workers o JOIN agent_sessions s ON s.worker_id = o.id
      WHERE o.worktree_path = ? AND o.id != ?
        AND (o.status != 'ended' OR s.status != 'ended' OR s.pid IS NOT NULL)
      LIMIT 1`,
    worker.worktree_path,
    worker.id,
  ) !== undefined;

/** Hold messages so a Worker session never starts with anything other than its task brief. */
export function waitsForFirstTurn(w: WorkersCtx, sessionId: SessionId, messageId: MessageId): boolean {
  const workerId = w.db.get<{ worker_id: number | null }>("SELECT worker_id FROM agent_sessions WHERE id = ?", sessionId)?.worker_id ?? null;
  const worker = workerId === null ? null : workerRow(w, workerId);
  if (worker === null || worker.status === "ended") return false;
  if (notStarted(worker) || w.sandboxApprovals.isPendingForWorker(worker.id) || queueWaiting(w.db, worker.id)) return true;
  if (worktreeBusyByOthers(w, worker)) return true;
  const task = w.db.get<{ id: number; status: string }>("SELECT id, status FROM messages WHERE dedupe_key = ?", taskDedupeKey(worker.id));
  // A stopped Worker keeps its brief for the resume. Only the user gets past waitsForResume then, and must not wait behind it.
  return task !== undefined && task.status === "queued" && task.id !== messageId && activeStop(w.db, worker.worker_conversation_id) === null;
}

/** Commit the checkout and settle its queued brief in one transaction. */
export function onWorktreeCreated(w: WorkersCtx, workerId: WorkerId, baseCommit: string, setup?: SetupOutcome, executionId?: string, review?: ReviewCheckout): void {
  w.write((p) => {
    const worker = workerRow(w, workerId);
    if (worker === null || worker.workspace !== "worktree" || worker.base_commit !== null) return;
    const { id: sessionId, generation } = workerSession(w, worker);
    if (review && (review.sessionId !== sessionId || review.generation !== generation)) throw new Error("审查会话已更换，请重新核对检出");
    const activity = w.sessions.liveOf(sessionId).activity;
    const launch = w.ctx.workerExit?.bind(sessionId, "checkout", executionId);
    if (launch && !launch.matches()) return;
    if (activity === "preparing" || activity === "stopping") w.sessions.updateLive(p, sessionId, idle);
    if (worker.status === "ended") return;
    if (parseReviewTarget(worker.review_json)?.independent) {
      const snapshot = commitReviewIn(w, worker, baseCommit, review?.snapshot);
      appendTaskNoteIn(w, p, workerId, independentReviewBrief(snapshot));
    }
    w.db.run("UPDATE workers SET base_commit = ?, updated_at = ? WHERE id = ?", baseCommit, w.now(), workerId);
    if (setup !== undefined) {
      appendTaskNoteIn(w, p, workerId, setupNote(setup));
    }
    if (launch && (activity === "stopping" || setup?.kind === "stopped")) {
      p.after.push(() => w.ctx.workerExit?.recheck(sessionId));
      return stopQueued(w, p, worker);
    }
    enqueueFirstTurn(w, p, worker);
    const maxTimeMs = turnTimeoutOf(w, worker.id)?.max_time_ms ?? DEFAULT_WORKER_MAX_TIME_MS;
    startMaxTime(w, worker, maxTimeMs, executionId ? p : undefined);
  });
}

export const recoverWorktrees = (w: WorkersCtx): WorkerId[] =>
  w.write((p) => {
    const ids = w.db
      .all<{ id: number }>(`SELECT w.id FROM workers w WHERE w.status = 'open' AND w.workspace = 'worktree' AND w.base_commit IS NULL
        AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.worker_id = w.id AND a.status = 'pending')
        AND NOT ${QUEUE_WAITING_SQL("w.id")} ORDER BY w.id`)
      .filter((r) => !w.ctx.workerExit?.protectedWorker(r.id))
      .map((r) => r.id);
    for (const id of ids) enqueueWorkspacePrepIn(w, p, workerRow(w, id)!);
    return ids;
  });

export const recordReviewSnapshot = (w: WorkersCtx, workerId: WorkerId, snapshot: ReviewSnapshot): void =>
  w.write(() => {
    const worker = workerRow(w, workerId);
    const review = worker === null ? null : parseReviewTarget(worker.review_json);
    if (review === null || review.independent) return;
    w.db.run(
      "UPDATE workers SET review_json = ?, updated_at = ? WHERE id = ?",
      JSON.stringify({ branch: review.branch, snapshot } satisfies ReviewTarget),
      w.now(),
      workerId,
    );
  });

export function getReviewVerifyTask(w: WorkersCtx, workerId: WorkerId, params?: ReviewVerifyParams) {
  const worker = workerRow(w, workerId);
  if (!worker) return null;
  const review = parseReviewTarget(worker.review_json);
  if (review?.independent) return independentVerifyTask(w, worker, params);
  if (worker.status === "ended" || !review?.snapshot) return null;
  return { repo: mainFolderOf(w, requireWorkerProjectId(worker)), branch: review.branch, snapshot: review.snapshot };
}

function reviewVerifiedIn(w: WorkersCtx, p: Pending, params: ReviewVerifyParams, result: ReviewVerifyResult): void {
  const worker = workerRow(w, params.workerId);
  if (worker && parseReviewTarget(worker.review_json)?.independent) return settleReviewIn(w, p, worker, params, result.check);
  if (worker === null || worker.status === "ended") return;
  const supersedingReportOrInput = w.db.get(
    `SELECT 1 FROM messages WHERE worker_id = ? AND id > ?
      AND (sender = 'pm' OR (kind = 'worker' AND json_extract(meta, '$.event') = 'report'))
     UNION ALL
     SELECT 1 FROM actions WHERE type = 'review.verify' AND json_extract(params, '$.workerId') = ?
      AND json_extract(params, '$.reportMessageId') > ?
     LIMIT 1`,
    worker.id,
    params.reportMessageId,
    worker.id,
    params.reportMessageId,
  );
  if (supersedingReportOrInput !== undefined) return;
  const reportMessage = toReportMessage(w.db.get<ReportMessageRow>("SELECT id, text, meta FROM messages WHERE id = ?", params.reportMessageId));
  insertReport(w, p, worker, params.turnMessageId, reportMessage, null, { reviewVerified: result });
}

export const onReviewVerified = (w: WorkersCtx, params: ReviewVerifyParams, result: ReviewVerifyResult): void =>
  w.write((p) => reviewVerifiedIn(w, p, params, result));

function worktreeCreateFailedIn(w: WorkersCtx, p: Pending, workerId: WorkerId, error: string): void {
  const worker = workerRow(w, workerId);
  if (worker === null || worker.status === "ended") return;
  if (parseReviewTarget(worker.review_json)?.independent) {
    if (worker.base_commit !== null) return;
    w.db.run("UPDATE worker_review_requests SET failure_reason=? WHERE worker_id=?", error.slice(0, GIT_REASON_MAX_CHARS), workerId);
  }
  clearMaxTime(w, worker.worker_conversation_id);
  const t = w.now();
  w.db.run("UPDATE workers SET status = 'ended', updated_at = ? WHERE id = ?", t, worker.id);
  recordWorkerEnded(w.db, { id: worker.id, pmId: worker.pm_id }, t);
  lastGroupEndIn(w, p, worker.id, worker.pm_id);
  w.sandboxApprovals.revokeForWorkerIn(p, worker.id);
  w.appApprovals.store.revokeForWorkerIn(p, worker.id);
  const session = workerSession(w, worker.id);
  w.enqueue(p, { type: "session.end", params: { sessionId: session.id, generation: session.generation } });
  cancelQueuedWorkerPmNoticesIn(w, p, worker);
  const deliver = `建 worktree 失败，这个 Worker 没能开工，已经收工：${error}。要的话修好问题后重新派一个。`;
  const graphDeliver =
    w.options.taskGraphs?.onWorkerFailedIn(p, worker.id, {
      clearActiveWorker: true,
      reasonLabel: `建 worktree 失败（${error}）`,
      detailBody: deliver,
    }) ?? null;
  insertLine(w, p, workerRow(w, worker.id)!, {
    event: "worktree_failed",
    status: null,
    summary: error,
    turnMessageId: null,
    deliver: graphDeliver ?? deliver,
  });
  pushWorkerEndedIn(w, p, worker, t);
  const task = w.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key = ?", taskDedupeKey(worker.id));
  if (task !== undefined) w.messages.transition(p, task.id, "failed", error);
  if (w.ctx.workerExit?.gate.slotOf(workerId)) stopQueued(w, p, worker);
  advanceQueueIn(w, p, worker);
}

export function actionFailedIn(w: WorkersCtx, p: Pending, action: AnyActionRow, error: string): void {
  if (action.type === "review.verify") {
    reviewVerifiedIn(w, p, action.params, { problems: [reviewVerifyErrorProblem(error)] });
    return;
  }
  if (action.type === "worktree.create") {
    worktreeCreateFailedIn(w, p, action.params.workerId, error);
    return;
  }
  if (action.type === "worktree.sync") {
    const worker = workerRow(w, action.params.workerId);
    worktreeSyncedIn(w, p, action.params.workerId, worker?.branch ? { branch: worker.branch, error } : null);
    return;
  }
  if (action.type !== "session.send") return;
  const message = w.db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ?", action.params.messageId);
  if (message === undefined || message.session_id !== action.params.sessionId || message.worker_id === null) return;
  const worker = workerRow(w, message.worker_id);
  if (worker === null) return;
  if (message.sender === "pm" || (message.sender === "user" && ordinaryWorker(w.db, worker.id))) {
    clearMaxTime(w, worker.worker_conversation_id);
    if (worker.status === "ended") return;
    insertTurnFailed(w, p, worker, message.id, [message.id], error);
    return;
  }
  if (message.sender === "user") {
    const session = getAgentSession(w.db, action.params.sessionId);
    if (session !== null) {
      settleOrphanedSteeredPmTurnIn(w, p, session, {
        reason: error,
        turnMessageId: message.id,
        messageIds: [message.id],
      });
    }
  }
}
