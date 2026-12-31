import { loadRequest } from "../work-requests.ts";
import { followResults } from "../pm-results.ts";
import { groupReminder } from "../group-status.ts";
import { tryAutomatic } from "./manual-resume.ts";
import { workerMessageDedupeKey, type AgentSessionRow, type ConversationId, type MessageId, type PmId, type WorkerId } from "../../../shared/domain.ts";
import type { HubArgs, HubResult } from "../../../shared/hub.ts";
import { DEFAULT_WORKER_MAX_TIME_MS, WORKTREE_RETENTION_DAYS } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { formatDurationShort } from "../../../shared/schedule.ts";
import { userBlockerResumeText, type UserBlocker } from "../../../shared/user-blockers.ts";
import { composerBaseOf } from "../../vendors/index.ts";
import { fail } from "../context.ts";
import type { Pending } from "../context.ts";
import { activeStop, latestStop, noSuchStop, resumeStopIn, workerStoppedConflict } from "../manual-stop.ts";
import { enqueueSystemWakeupIn } from "../system-wakeups.ts";
import { lastGroupEndIn } from "../task-groups.ts";
import { recordWorkerEnded } from "../completed-work.ts";
import { endStateOf } from "../worker-result.ts";
import { toWorkerRecord } from "../rows.ts";
import type { WorkerDbRow } from "../rows.ts";
import { idle } from "../sessions.ts";
import type { TaskGraphWorkersBridge } from "../task-graphs.ts";
import { clearEndedSessionIn } from "./driver-events.ts";
import { isSideChatWorkerRow } from "./kind.ts";
import { ownWorker, workerRow, workerSession } from "./ctx.ts";
import { directChatSummary } from "./direct-chat.ts";
import { insertLine, insertPmMessage, isWorkerInFlight, stopQueued } from "./lines.ts";
import { cancelQueuedWorkerPmNoticesIn, type CancelWorkerPmNoticesOptions } from "./stale-notices.ts";
import { notStarted, notStartedConflict, routerSendDedupeKey, sendDedupeKey, taskDedupeKey, validMaxTimeMs, validTask, worktreeLabel } from "./text.ts";
import { clearMaxTime, startMaxTime } from "./timers.ts";
import { advanceQueueIn, type QueueHandoff } from "./queue.ts";
import { queueWaiting, queueWaitingConflict } from "./queue-state.ts";
import type { PmCaller, WorkersCtx } from "./types.ts";

export type EndedWorker = { groupNote: string; ended: WorkerDbRow; interrupted: boolean; nodeNote: string | null; queueNext: QueueHandoff | null };

/** Call it once the line of the end is written, which the result is read from. */
export function pushWorkerEndedIn(w: WorkersCtx, p: Pending, worker: Pick<WorkerDbRow, "id" | "worker_conversation_id" | "pm_id">, endedAt: number): void {
  p.changes.push({
    type: "worker.ended",
    data: { conversationId: worker.worker_conversation_id, workerId: worker.id, pmId: worker.pm_id, endedAt, endState: endStateOf(w.db, worker.id) },
  });
}

export function endWorkerIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, opts: { actor?: "pm" | "user"; notifyGraph?: boolean; sandboxRejection?: string } & CancelWorkerPmNoticesOptions = {}): EndedWorker {
  const session = workerSession(w, worker);
  const interrupted = !notStarted(worker) && w.messages.stopIn(p, { ...session, conversationId: worker.worker_conversation_id }, "session_ended");
  clearEndedSessionIn(w, p, session);
  const t = w.now();
  w.db.get("UPDATE workers SET status = 'ended', updated_at = ? WHERE id = ? RETURNING id", t, worker.id);
  recordWorkerEnded(w.db, { id: worker.id, pmId: worker.pm_id }, t);
  w.sandboxApprovals.revokeForWorkerIn(p, worker.id);
  w.appApprovals.store.revokeForWorkerIn(p, worker.id);
  const ended = workerRow(w, worker.id)!;
  w.enqueue(p, { type: "session.end", params: { sessionId: session.id, generation: session.generation } });
  stopQueued(w, p, ended);
  cancelQueuedWorkerPmNoticesIn(w, p, ended, opts);
  const lastInGroup = lastGroupEndIn(w, p, worker.id, worker.pm_id);
  const groupNote = lastInGroup && opts.actor === "pm" ? groupReminder(lastInGroup) : "";
  insertLine(w, p, ended, { event: "ended", status: null, summary: null, turnMessageId: null,
    quiet: opts.actor === "user" && !lastInGroup,
    wakePm: (lastInGroup !== null && opts.actor !== "pm") || opts.sandboxRejection !== undefined,
    deliver: opts.sandboxRejection ?? null,
    endPurpose: opts.sandboxRejection !== undefined ? "sandbox_rejected" : lastInGroup ? "empty_group" : undefined,
  });
  pushWorkerEndedIn(w, p, worker, t);
  const nodeNote = opts.notifyGraph === false ? null : (w.options.taskGraphs?.onWorkerEndedIn(p, ended.id) ?? null);
  return { ended, interrupted, nodeNote, groupNote, queueNext: advanceQueueIn(w, p, ended) };
}

export function assertWorktreeFree(w: WorkersCtx, worktreePath: string): void {
  const holder = w.db.get<{ id: number }>("SELECT id FROM workers WHERE worktree_path = ? AND status = 'open' ORDER BY id LIMIT 1", worktreePath);
  if (holder === undefined) return;
  throw fail(
    "conflict",
    `工作目录 ${worktreePath} 正被 Worker #${holder.id} 占用，不能再派一个 Worker 进去。等它做完后重派这一步，或先用 ${HUB_COMMAND} worker end ${holder.id} 收工它`,
  );
}

export function stopWorkersIn(w: WorkersCtx, p: Pending, workerIds: readonly WorkerId[]): WorkerId[] {
  const stopped: WorkerId[] = [];
  for (const wid of workerIds) {
    const worker = workerRow(w, wid);
    if (worker === null || worker.status === "ended") continue;
    endWorkerIn(w, p, worker, { notifyGraph: false });
    stopped.push(wid);
  }
  return stopped;
}

export type DeliverInput = Parameters<TaskGraphWorkersBridge["deliverToWorkerIn"]>[1];

export function deliverToWorkerIn(w: WorkersCtx, p: Pending, input: DeliverInput): MessageId | null {
  const existing = w.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key = ?", input.dedupeKey);
  if (existing !== undefined) return existing.id;
  const worker = workerRow(w, input.workerId);
  if (worker === null || worker.status === "ended" || w.sandboxApprovals.isPendingForWorker(input.workerId) || queueWaiting(w.db, worker.id)) return null;
  const session = workerSession(w, worker);
  const executionId = w.ctx.workerExit?.admit(p, session.id);
  const message = insertPmMessage(w, p, worker, session, input.text, input.dedupeKey, executionId);
  if (!notStarted(worker)) {
    w.enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: message.id, source: "user", executionId } });
    startMaxTime(w, worker, input.maxTimeMs ?? DEFAULT_WORKER_MAX_TIME_MS, executionId ? p : undefined);
  }
  notifyHeldIn(w, p, worker, message.id);
  return message.id;
}

/** A decision for a stopped Worker waits for the resume, and only the PM can send that. */
function notifyHeldIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, messageId: MessageId): void {
  const stop = activeStop(w.db, worker.worker_conversation_id);
  const session = stop === null ? null : w.sessions.currentSession(worker.pm_conversation_id);
  if (stop === null || session === null) return;
  enqueueSystemWakeupIn(w.ctx, p, session, {
    conversationId: worker.pm_conversation_id, source: "worker_queue", ref: `held:${messageId}`,
    text: `【Worker #${worker.id}（${worker.title}）有一条消息没送出】${workerStoppedConflict(stop)}它会先收到留着的，再收到你的话。`,
  });
}

/** Returns the earlier receipt when this resume already happened; throws unless the request names the stop that is in force. */
function admitResume(w: WorkersCtx, worker: WorkerDbRow, args: HubArgs<"worker.send">) {
  const stop = latestStop(w.db, worker.worker_conversation_id);
  if (stop?.resumedBy === null) {
    if (args.resume !== stop.id) throw fail("conflict", workerStoppedConflict(stop.id));
    return { stop: stop.id };
  }
  if (args.resume === undefined) return {};
  const sent = stop?.id === args.resume ? w.messages.getMessage(stop.resumedBy!) : null;
  if (sent?.text !== args.text) throw fail("conflict", noSuchStop(args.resume));
  return { sent };
}

/** A stop before the first turn cancels the brief, so the resume sends it again ahead of the PM's words. */
function resendUnreadBriefIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, session: AgentSessionRow, executionId?: string): void {
  const brief = w.db.get<{ text: string }>(
    `SELECT text FROM messages b WHERE dedupe_key=? AND status='cancelled'
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=b.conversation_id AND m.sender='pm' AND m.text=b.text AND m.status!='cancelled')`,
    taskDedupeKey(worker.id));
  if (!brief) return;
  const { id } = insertPmMessage(w, p, worker, session, brief.text, sendDedupeKey(worker.id), executionId);
  w.enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: id, source: "user", executionId } });
}

export function resumeUserBlockedWorkerIn(w: WorkersCtx, p: Pending, workerId: WorkerId, messageIds: readonly MessageId[], blocker: UserBlocker): void {
  const worker = workerRow(w, workerId);
  if (worker === null || worker.status === "ended") return;
  // Its step went to the PM because another step holds the slot; the PM resumes it once the slot frees.
  const guarded = w.ctx.workerExit?.gate.slotOf(workerId);
  if (!guarded && w.options.taskGraphs?.isWorkerSlotHeldElsewhere(workerId) === true) return;
  const session = workerSession(w, worker);
  if (w.ctx.workerExit && !w.ctx.workerExit.gate.declared(session.id) && !w.ctx.workerExit.allowed(session.id)) return;
  tryAutomatic(w, p, worker, `blocker:${blocker.id}`, messageIds, staged => {
    resumeMessages(w, staged, worker, messageIds, blocker);
    if (guarded) w.options.taskGraphs?.onWorkerResumedIn(staged, workerId);
  });
}

function resumeMessages(w: WorkersCtx, p: Pending, worker: WorkerDbRow, messageIds: readonly MessageId[], blocker: UserBlocker) {
  const workerId = worker.id;
  const session = workerSession(w, worker);
  const failed = messageIds.filter((id) => w.db.get<{ status: string | null }>("SELECT status FROM messages WHERE id = ? AND session_id=?", id, session.id)?.status === "failed");
  if (failed.length === 0) {
    const inFlight = w.db.get(
      "SELECT 1 AS x FROM messages WHERE conversation_id = ? AND sender IN ('pm', 'user') AND status IN ('queued', 'delivered', 'processing') LIMIT 1",
      worker.worker_conversation_id,
    );
    if (inFlight === undefined) {
      deliverToWorkerIn(w, p, { workerId, text: userBlockerResumeText(blocker), dedupeKey: `user-blocker-resumed:${blocker.id}:${workerId}` });
    }
    return;
  }
  const t = w.now();
  const executionId = w.ctx.workerExit?.admit(p, session.id);
  for (const id of failed) {
    w.db.run(
      "UPDATE messages SET status = 'queued', failure_reason = NULL, meta = json_remove(meta, '$.deliveryConfirmed'), session_id = ?, updated_at = ? WHERE id = ?",
      session.id,
      t,
      id,
    );
    w.ctx.workerExit?.gate.tagInput(session.id, id, executionId);
    w.enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: id, source: "user", executionId } });
    const message = w.messages.getMessage(id);
    if (message !== null) p.changes.push({ type: "message.updated", data: { message } });
  }
  startMaxTime(w, worker, undefined, executionId ? p : undefined);
}

export function sendIn(w: WorkersCtx, p: Pending, caller: PmCaller, args: HubArgs<"worker.send">, routerDeliveryId?: string): HubResult<"worker.send"> {
  w.persona.assertPmNotArchived(caller.pmId);
  const maxTimeMs = validMaxTimeMs(args.maxTimeMs);
  const worker = ownWorker(w, caller.pmId, args.workerId);
  if (isSideChatWorkerRow(w.db, worker.id)) throw fail("forbidden", "这是用户的侧聊，不能使用任务 Worker 指令");
  const { stop, sent } = worker.status === "ended" ? {} : admitResume(w, worker, args);
  if (sent) return { text: String(sent.meta?.receipt ?? ""), data: { worker: toWorkerRecord(worker), messageId: sent.id } };
  const request = args.requestId && !routerDeliveryId
    ? loadRequest(w.db, caller.pmId, "worker.send", { ...args, requestId: args.requestId, turnId: undefined }) : undefined;
  const dedupeKey = routerDeliveryId !== undefined ? routerSendDedupeKey(worker.id, routerDeliveryId)
    : request ? `pm:${caller.pmId}:send:${request.id}` : sendDedupeKey(worker.id);
  if (request?.prior || routerDeliveryId !== undefined) {
    const existing = w.db.get<{ id: number; receipt: string | null }>(
      "SELECT id, meta->>'$.receipt' receipt FROM messages WHERE dedupe_key = ?", dedupeKey);
    if (existing) return { text: existing.receipt ?? "", data: { worker: toWorkerRecord(worker), messageId: existing.id } };
    if (request?.prior) throw fail("conflict", "续发已执行，回执已清理");
  }
  if (worker.status === "ended") throw fail("conflict", `Worker #${worker.id} 已经收工了，要接着做请重新派一个`);
  if (w.sandboxApprovals.isPendingForWorker(worker.id)) throw fail("conflict", "Worker 还在等用户确认沙箱，不能发消息");
  const queued = queueWaitingConflict(w.db, worker.id);
  if (queued !== null) throw fail("conflict", queued);
  // Before work starts the first turn must be the task brief; sending now would start the session early.
  if (notStarted(worker)) throw fail("conflict", notStartedConflict(worker.id));
  const text = validTask(args.text, "要发给 Worker 的话");
  const session = workerSession(w, worker);
  // Hidden commands like /clear would swap the session id and later resumes would reattach the old conversation.
  const blocked = w.ctx.commandBlockReason(session, text);
  if (blocked !== null) throw fail("invalid", blocked);
  const executionId = w.ctx.workerExit?.admit(p, session.id);
  cancelQueuedWorkerPmNoticesIn(w, p, worker);
  w.options.taskGraphs?.onWorkerResumedIn(p, worker.id);
  w.sessions.dropRateLimitRejection(p, session.id);
  if (stop !== undefined) resendUnreadBriefIn(w, p, worker, session, executionId);
  const message = insertPmMessage(w, p, worker, session, text, dedupeKey, executionId);
  w.enqueue(p, { type: "session.send", params: { sessionId: message.session_id!, messageId: message.id, source: "user", executionId } });
  if (stop !== undefined) resumeStopIn(w.ctx, p, session.id, stop, message.id);
  const compactOnly = composerBaseOf(session.vendor)?.isCompactCommand(text) === true;
  startMaxTime(w, worker, maxTimeMs, executionId ? p : undefined);
  const confirmed = compactOnly
    ? `已发给 Worker #${worker.id}“${worker.title}”：这一轮只压缩上下文，不会有汇报，压缩完它就空闲了，不用等。`
    : `已发给 Worker #${worker.id}“${worker.title}”，它会接着做，做完一轮汇报会自动发给你。`;
  const summary = directChatSummary(w, worker, { markSeen: true });
  const receipt = summary === undefined ? confirmed : `${confirmed}\n\n${summary}`;
  request?.commit(null, worker.id);
  if (request || stop !== undefined) w.db.get("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.receipt',?) WHERE id=? RETURNING id", receipt, message.id);
  if (!routerDeliveryId) followResults(w.db, caller.pmId, caller.id, worker.id, args.turnId, "send");
  return {
    text: receipt,
    data: { worker: toWorkerRecord(worker), messageId: message.id },
  };
}

export function maxTimeIn(w: WorkersCtx, _p: Pending, caller: PmCaller, args: HubArgs<"worker.max-time">): HubResult<"worker.max-time"> {
  w.persona.assertPmNotArchived(caller.pmId);
  const maxTimeMs = validMaxTimeMs(args.maxTimeMs);
  const worker = ownWorker(w, caller.pmId, args.workerId);
  if (isSideChatWorkerRow(w.db, worker.id)) throw fail("forbidden", "这是用户的侧聊，不能使用任务 Worker 指令");
  if (worker.status === "ended") throw fail("conflict", `Worker #${worker.id} 已经收工了，不能再改最大时间`);
  if (w.sandboxApprovals.isPendingForWorker(worker.id)) throw fail("conflict", "Worker 还在等用户确认沙箱，尚未开始计时");
  const queued = queueWaitingConflict(w.db, worker.id);
  if (queued !== null) throw fail("conflict", queued);
  if (!notStarted(worker) && !isWorkerInFlight(w, worker)) {
    throw fail("conflict", `Worker #${worker.id} 当前没有正在运行的一轮，发下一条时用 --max-time 指定即可`);
  }
  startMaxTime(w, worker, maxTimeMs);
  const label = formatDurationShort(maxTimeMs);
  return {
    text: `已将 Worker #${worker.id}“${worker.title}”本轮最大时间设为 ${label}（从现在重新计时）。`,
    data: { worker: toWorkerRecord(worker), maxTimeMs },
  };
}

export function endIn(w: WorkersCtx, p: Pending, caller: PmCaller, args: HubArgs<"worker.end">): HubResult<"worker.end"> {
  w.persona.assertPmNotArchived(caller.pmId);
  const worker = ownWorker(w, caller.pmId, args.workerId);
  const request = args.requestId ? loadRequest(w.db, caller.pmId, "worker.end", {
    ...args, requestId: args.requestId, turnId: undefined,
  }) : undefined;
  const key = workerMessageDedupeKey(worker.id, "ended", null);
  if (request?.prior) {
    const saved = w.db.get<{ text: string | null }>("SELECT meta->>'$.receipt' text FROM messages WHERE dedupe_key=?", key);
    if (!saved?.text) throw fail("conflict", "收工已执行，回执已清理");
    return { text: saved.text, data: { worker: toWorkerRecord(worker) } };
  }
  if (worker.status === "ended") {
    clearMaxTime(w, worker.worker_conversation_id);
    return { text: `Worker #${worker.id}“${worker.title}”已经收工了，什么也没做。`, data: { worker: toWorkerRecord(worker) } };
  }
  const neverStarted = queueWaiting(w.db, worker.id);
  const rules = w.db.all<{ name: string }>("SELECT name FROM triggers WHERE worker_id=? AND status='active' AND last_fire_at IS NULL", worker.id);
  const ruleNote = rules.length ? `未触发的关联规则已关闭：${rules.map(r => r.name).join("、")}。` : "";
  const { ended, interrupted, nodeNote, queueNext, groupNote } = endWorkerIn(w, p, worker, { notifyGraph: true, actor: "pm" });
  followResults(w.db, caller.pmId, caller.id, worker.id, args.turnId, "end");
  const cleanup =
    neverStarted
      ? " 它还在排队、从没开工：没建目录或分支，也没调用模型，已取消。"
      : ended.workspace === "worktree" && (ended.review_json !== null || ended.branch === null)
      ? ` ${worktreeLabel(ended)}会自动删掉。`
      : ended.workspace === "worktree"
        ? ` worktree ${ended.worktree_path} 和分支 ${ended.branch} 还在：Git 关联正常时，PR 合并后或收工满 ${WORKTREE_RETENTION_DAYS} 天且没有未提交改动时会自动清理 worktree，已合并的分支会在之后自动清理（还有 Worker 接着用这个目录、或它经手的任务图还没结束时不清）。如果 Git 关联已解除，只自动清理空目录。`
        : "";
  const interruptNote = interrupted ? "已打断正在跑的那一轮。" : "";
  const queueNote = queueNext === null ? "" : queueNext.error === null
    ? ` 同队的 Worker #${queueNext.workerId} 已轮到，按原流程开工。`
    : ` 同队的 Worker #${queueNext.workerId} 轮到时没能开工（${queueNext.error}），它仍在排队、没有开工，需要处理：解决后用 ${HUB_COMMAND} worker end ${queueNext.workerId} 取消，同队下一个会接着开工。`;
  const text = `Worker #${ended.id}“${ended.title}”已收工。${interruptNote}${nodeNote === null ? "" : ` ${nodeNote}`}${cleanup}${queueNote}${ruleNote}${groupNote}`;
  if (request) {
    request.commit(null, worker.id);
    w.db.get("UPDATE messages SET meta=json_set(meta,'$.receipt',?) WHERE dedupe_key=? RETURNING id", text, key);
  }
  return { text, data: { worker: toWorkerRecord(ended) } };
}

export function endWorkerConversationIn(w: WorkersCtx, p: Pending, conversationId: ConversationId): void {
  const worker = w.db.get<WorkerDbRow>(
    "SELECT w.*, wra.role_id AS role_id, wra.role_revision AS role_revision FROM workers w LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id WHERE w.worker_conversation_id = ?",
    conversationId,
  );
  if (worker === undefined) throw fail("not_found", `没有编号 ${conversationId} 的 Worker 对话`);
  w.persona.assertPmNotArchived(worker.pm_id);
  if (worker.status === "ended") {
    clearMaxTime(w, conversationId);
    return;
  }
  endWorkerIn(w, p, worker, { notifyGraph: true, actor: "user" });
}

export function endOpenWorkersIn(w: WorkersCtx, p: Pending, pmId: PmId): void {
  const openWorkers = w.db.all<WorkerDbRow>(
    "SELECT w.*, wra.role_id AS role_id, wra.role_revision AS role_revision FROM workers w LEFT JOIN worker_role_assignments wra ON wra.worker_id = w.id WHERE w.pm_id = ? AND w.status = 'open' ORDER BY w.id",
    pmId,
  );
  const t = w.now();
  for (const worker of openWorkers) {
    clearMaxTime(w, worker.worker_conversation_id);
    const session = workerSession(w, worker);
    const queued = w.db.all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND status = 'queued' ORDER BY id", worker.worker_conversation_id);
    for (const { id } of queued) w.messages.transition(p, id, "stopped");
    const interrupted = !notStarted(worker) && w.messages.stopIn(p, { ...session, conversationId: worker.worker_conversation_id }, "session_ended");
    if (!interrupted && !notStarted(worker) && (queued.length > 0 || session.status === "running")) {
      p.stops.push({ conversationId: worker.worker_conversation_id, sessionId: session.id });
    }
    clearEndedSessionIn(w, p, session);
    w.db.get("UPDATE workers SET status = 'ended', updated_at = ? WHERE id = ? RETURNING id", t, worker.id);
    recordWorkerEnded(w.db, { id: worker.id, pmId: worker.pm_id }, t);
    w.db.run("UPDATE agent_sessions SET status = 'ended', updated_at = ? WHERE id = ? AND status != 'ended'", t, session.id);
    w.sandboxApprovals.revokeForWorkerIn(p, worker.id);
    w.appApprovals.store.revokeForWorkerIn(p, worker.id);
    const ended = workerRow(w, worker.id)!;
    w.enqueue(p, { type: "session.end", params: { sessionId: session.id, generation: session.generation } });
    w.sessions.updateLive(p, session.id, idle);
    cancelQueuedWorkerPmNoticesIn(w, p, ended);
    insertLine(w, p, ended, { event: "ended", status: null, summary: null, turnMessageId: null, deliver: null });
    pushWorkerEndedIn(w, p, worker, t);
    w.options.taskGraphs?.onWorkerEndedIn(p, ended.id);
  }
}
