import { forgetSearch, workerSearchGrant } from "../search-cursor.ts";
import { continueBranchResult } from "./branch-result.ts";
import { missingBody, quietDirect, quietReply } from "./natural-return.ts";
import { markMaintenance, ordinaryWorker } from "../worker-coverage.ts";
import { isSideChatWorkerRow } from "./kind.ts";
import type { AgentSessionRow, ConversationId, MessageId, SessionId, WorkerId } from "../../../shared/domain.ts";
import type { DriverEvent } from "../../../shared/driver.ts";
import type { StopSource } from "../../../shared/turn.ts";
import { CHECKLIST_REMINDER_SQL } from "../checklist-reminders.ts";
import type { Pending } from "../context.ts";
import { exitFailureReason } from "../messages.ts";
import type { BackgroundAtReply, WaitRelease } from "../turn-background-waits.ts";
import type { SettledTurn } from "../turns.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { TurnCompletionFacts, TurnEndedEvent } from "../turn-completions.ts";
import { workerRow } from "./ctx.ts";
import { isDirectChat } from "./direct-chat.ts";
import { isWorkerInFlight } from "./lines.ts";
import {
  insertReport,
  insertTurnFailed,
  lastAgentMessageId,
  lastAgentTextMessage,
  maxMessageId,
  onlyManualCompact,
  reportMessageOf,
} from "./reports.ts";
import { backgroundKilledNote, notStarted, TURN_STOPPED, turnOutcome, type TurnOutcome } from "./text.ts";
import { clearMaxTime, clearMaxTimeIn, ensureTurnMaxTime } from "./timers.ts";
import type { WorkersCtx } from "./types.ts";

function clearMaxTimeIfIdle(w: WorkersCtx, workerId: WorkerId): void {
  const worker = workerRow(w, workerId);
  if (worker !== null && !notStarted(worker) && !isWorkerInFlight(w, worker)) clearMaxTime(w, worker.worker_conversation_id);
}

function markTurnStart(w: WorkersCtx, session: AgentSessionRow, workerId: WorkerId, directChat: boolean): void {
  w.turnStarts.set(session.id, maxMessageId(w));
  if (!directChat) ensureTurnMaxTime(w, workerId);
}

// Carry PM reporting obligation across cancel-and-continue when a direct chat steers a PM turn.
function markSupersededPmTurnIn(w: WorkersCtx, conversationId: number, messageIds: readonly number[]): void {
  if (messageIds.length === 0) return;
  const afterId = maxMessageId(w);
  for (const id of messageIds) {
    w.db.run(
      `UPDATE messages
       SET meta = json_set(COALESCE(meta, '{}'), '$.supersededBySteer', json('true'), '$.supersededAfterId', CAST(? AS INTEGER))
       WHERE id = ? AND conversation_id = ? AND sender = 'pm'`,
      afterId,
      id,
      conversationId,
    );
  }
}

function unreportedSteeredPmTurnId(
  w: WorkersCtx,
  worker: { id: WorkerId; worker_conversation_id: number; pm_conversation_id: number },
): MessageId | null {
  const latest = w.db.get<{ id: MessageId; after_id: number }>(
    `SELECT id, COALESCE(CAST(json_extract(meta, '$.supersededAfterId') AS INTEGER), id) AS after_id
     FROM messages
     WHERE conversation_id = ? AND sender = 'pm' AND status = 'stopped'
       AND json_extract(meta, '$.supersededBySteer') = 1
     ORDER BY id DESC LIMIT 1`,
    worker.worker_conversation_id,
  );
  if (latest === undefined) return null;
  const reported = w.db.get(
    `SELECT 1 AS x FROM messages
     WHERE conversation_id = ? AND worker_id = ? AND kind = 'worker' AND id > ?
       AND json_extract(meta, '$.event') IN ('report', 'turn_failed', 'ended')
     LIMIT 1`,
    worker.pm_conversation_id,
    worker.id,
    latest.after_id,
  );
  return reported === undefined ? latest.id : null;
}

function hasUnreportedSteeredPmTurn(
  w: WorkersCtx,
  worker: { id: WorkerId; worker_conversation_id: number; pm_conversation_id: number },
): boolean {
  return unreportedSteeredPmTurnId(w, worker) !== null;
}

function hasExecutableWorkerMessage(w: WorkersCtx, conversationId: ConversationId): boolean {
  return (
    w.db.get(
      `SELECT 1 AS x FROM messages
       WHERE conversation_id = ? AND sender IN ('user', 'pm')
         AND status IN ('queued', 'delivered', 'processing')
       LIMIT 1`,
      conversationId,
    ) !== undefined
  );
}

export function settleOrphanedSteeredPmTurnIn(
  w: WorkersCtx,
  p: Pending,
  session: AgentSessionRow,
  opts: { reason: string; stoppedByUser?: boolean; turnMessageId?: MessageId | null; messageIds?: MessageId[] },
): boolean {
  if (session.role !== "worker" || session.workerId === null || session.conversationId === null || isSideChatWorkerRow(w.db, session.workerId)) {
    return false;
  }
  const worker = workerRow(w, session.workerId);
  if (worker === null || worker.status !== "open" || notStarted(worker)) return false;
  const steeredPmId = unreportedSteeredPmTurnId(w, worker);
  if (steeredPmId === null) return false;
  const activity = w.sessions.liveOf(session.id).activity;
  if (activity === "working" || activity === "background" || activity === "preparing") return false;
  if (w.options.turns.runningTurnOf(session.id) !== null || w.backgroundWaits.waitOf(session.id) !== null) return false;
  if (hasExecutableWorkerMessage(w, worker.worker_conversation_id)) return false;
  p.after.push(() => { w.turnStarts.delete(session.id); });
  clearMaxTimeIn(w, p, worker.worker_conversation_id);
  insertTurnFailed(w, p, worker, opts.turnMessageId ?? steeredPmId, opts.messageIds ?? [], opts.reason, { stoppedByUser: opts.stoppedByUser });
  return true;
}

export function settleStoppedSteeredPmTurnIn(w: WorkersCtx, p: Pending, session: AgentSessionRow): boolean {
  return settleOrphanedSteeredPmTurnIn(w, p, session, { reason: TURN_STOPPED, stoppedByUser: true });
}

function isDirectChatTurn(
  w: WorkersCtx,
  worker: { id: WorkerId; worker_conversation_id: number; pm_conversation_id: number },
  ids: readonly number[],
): boolean {
  return isDirectChat(w, worker.worker_conversation_id, ids) && !hasUnreportedSteeredPmTurn(w, worker);
}

function withoutChecklistInputs<E extends DriverEvent>(w: WorkersCtx, event: E): E {
  if (!("messageIds" in event) || !event.messageIds?.length) return event;
  const messageIds = event.messageIds.filter((id) => !w.db.get(
    `SELECT 1 FROM messages WHERE id = ? AND ${CHECKLIST_REMINDER_SQL}`, id,
  ));
  return messageIds.length === event.messageIds.length ? event : { ...event, messageIds };
}

export function turnFactsOf(w: WorkersCtx, session: AgentSessionRow, input: TurnEndedEvent): TurnCompletionFacts["worker"] {
  if (session.role !== "worker" || (session.workerId !== null && isSideChatWorkerRow(w.db, session.workerId))) return null;
  const event = withoutChecklistInputs(w, input);
  const turnStart = w.turnStarts.get(session.id);
  if (turnStart === undefined && event.messageIds.length === 0) return null;
  const live = w.sessions.liveOf(session.id);
  const activeCount = live.backgroundTasks ?? 0;
  return {
    turnStart: turnStart ?? Math.max(...event.messageIds),
    waitingForBackground: activeCount > 0,
    background: { activeCount, tasks: live.backgroundTaskList ?? [] },
  };
}

function markBackground(w: WorkersCtx, p: Pending, sessionId: SessionId): void {
  w.sessions.updateLive(p, sessionId, (l) => {
    l.activity = "background";
  });
}

export function clearEndedSessionIn(w: WorkersCtx, p: Pending, session: AgentSessionRow): void {
  p.after.push(() => {
    forgetSearch(w.ctx, session.id);
    w.turnStarts.delete(session.id);
    w.ctx.workerExit?.recheck(session.id);
  });
  w.backgroundWaits.releaseIn(p, session.id, { kind: "worker_ended" });
  if (session.conversationId !== null) clearMaxTimeIn(w, p, session.conversationId);
  w.db.run("DELETE FROM session_background_tasks WHERE session_id = ?", session.id);
}

function onTurnOutcome(
  w: WorkersCtx, p: Pending, session: AgentSessionRow, workerId: WorkerId,
  event: Extract<DriverEvent, { type: "turn.ended" | "session.exited" | "driver.error" }>, outcome: TurnOutcome, stopSource: StopSource | null,
  facts: TurnCompletionFacts["worker"], settlement?: { settled: SettledTurn; previousRun: boolean },
): void {
  const worker = workerRow(w, workerId);
  if (worker === null) return;
  if (worker.status === "ended") {
    clearEndedSessionIn(w, p, session);
    return;
  }
  const turn = settlement?.settled.turn;
  const waiting = w.backgroundWaits.waitOf(session.id);
  const ids = event.messageIds ?? [];
  const directInput = isDirectChat(w, worker.worker_conversation_id, ids);
  const directChat = isDirectChatTurn(w, worker, ids) || (ids.length === 0 && waiting?.directChat === true);
  const reply = outcome.event === "report"
    ? reportMessageOf(w, session.id, turn?.replyMessageId ?? null) ??
      (settlement?.previousRun && turn?.replyMessageId == null && facts != null ? lastAgentTextMessage(w, session.id, facts.turnStart) : null)
    : null;
  const ordinary = ordinaryWorker(w.db, workerId);
  const duringWait = ordinary && waiting !== null && directInput && directChat;
  const quiet = directChat && (outcome.event === "turn_failed" ? !ordinary || stopSource === "user"
    : quietDirect(w.db, worker, reply, duringWait));
  if (quiet && event.type === "driver.error") return;
  p.after.push(() => { w.turnStarts.delete(session.id); });

  const completedUpToId = outcome.turnMessageId;
  const hasPendingFollowup = event.type === "turn.ended" && w.db.get(
    `SELECT 1 FROM messages WHERE conversation_id = ? AND id > ? AND sender = 'pm'
      AND status IN ('queued', 'delivered', 'processing') LIMIT 1`,
    worker.worker_conversation_id, completedUpToId ?? 0,
  ) !== undefined;
  if (!hasPendingFollowup) clearMaxTimeIn(w, p, worker.worker_conversation_id);

  const turnMessageId = completedUpToId ?? reply?.id ?? turn?.lastOutputId ?? waiting?.draftMessageId ??
    (facts === null ? null : lastAgentMessageId(w, session.id, facts.turnStart));
  const resultTurn = turn?.cause === "self" && waiting && !settlement?.settled.inputs.length ? waiting.turnId : turn?.id;
  if (outcome.event === "turn_failed") {
    if (directInput && waiting !== null && event.type !== "session.exited" && (ordinary || quiet)) {
      markBackground(w, p, session.id);
      if (quiet) return;
    } else if (waiting !== null && turn !== undefined) {
      w.backgroundWaits.releaseIn(p, session.id, { kind: "continued" });
    }
    // The PM never saw a draft held across a vendor-started wake turn, so the failure carries it.
    const heldReply = waiting !== null && turn?.cause === "self" ? reportMessageOf(w, session.id, waiting.draftMessageId) : null;
    if (!quiet && turnMessageId !== null) insertTurnFailed(w, p, worker, turnMessageId, outcome.messageIds, outcome.reason, {
      stoppedByUser: stopSource === "user", heldReply, turnId: resultTurn,
      partial: ordinary ? reportMessageOf(w, session.id, turn?.replyMessageId ?? null) : null,
    });
    return;
  }

  if (turn === undefined || turn.outcome !== "ok" || settlement === undefined) return;
  if (facts !== null && onlyManualCompact(w, session, facts.turnStart)) {
    markMaintenance(w.db, worker.id, turn.id);
    return;
  }
  if (duringWait) {
    markBackground(w, p, session.id);
    if (quiet) return quietReply(w.db, reply);
    if (turnMessageId !== null) insertReport(w, p, worker, turnMessageId, reply, null, { turnId: turn.id, wait: "direct" });
    return;
  }
  const background: BackgroundAtReply = facts?.background ?? { activeCount: facts?.waitingForBackground ? 1 : 0, tasks: [] };
  const disposition = w.backgroundWaits.settleReplyIn(p, {
    turn, vendor: session.vendor, draftMessageId: reply?.id ?? null,
    directChat, ownReply: (reply?.text ?? "").trim() !== "", quiet, previousRun: settlement.previousRun, ...background,
  });
  if (disposition.kind === "held") {
    if (ordinary && waiting && reply && resultTurn === waiting.turnId) continueBranchResult(w.db, worker, waiting.turnId, turn.id);
    if (waiting && quiet && ordinary && turn.cause !== "self") quietReply(w.db, reply);
    markBackground(w, p, session.id);
  }
  if (disposition.kind !== "deliver") return;
  if (quiet && ordinary) return quietReply(w.db, reply);
  if (quiet || turnMessageId === null) return;
  if (completedUpToId === null && !reply?.text.trim() && !missingBody(w.db, worker, turn.id)?.summary) return;
  const note = settlement.previousRun && background.activeCount > 0 ? backgroundKilledNote("restart") : null;
  insertReport(w, p, worker, turnMessageId, reply, note, {
    hasPendingFollowup, turnId: resultTurn,
    ...(disposition.infoNote === undefined ? {} : { infoNote: disposition.infoNote }),
  });
}

function reportEmptyRecovery(w: WorkersCtx, p: Pending, session: AgentSessionRow, workerId: WorkerId, settled: SettledTurn) {
  const worker = workerRow(w, workerId);
  if (worker === null || worker.status !== "open") return;
  const lastInputId = settled.inputs.at(-1)?.messageId ?? 0;
  p.after.push(() => { w.turnStarts.delete(session.id); });
  if (w.db.get(
    `SELECT 1 FROM messages WHERE conversation_id = ? AND id > ? AND sender = 'pm'
       AND status IN ('queued', 'delivered', 'processing') LIMIT 1`, worker.worker_conversation_id, lastInputId,
  )) return;
  clearMaxTimeIn(w, p, worker.worker_conversation_id);
  insertTurnFailed(w, p, worker, lastInputId || null, [], "重启后重发的这一轮没有产出", {
    detail: `守护进程重启后重发了上一轮的任务，但这一轮没有调用工具也没有文字产出（不是汇报格式错误）。请用 ${HUB_COMMAND} worker show ${workerId} 看现场，再用 ${HUB_COMMAND} worker send ${workerId} 说明下一步。`,
    turnId: settled.turn.id,
  });
}

export function settleTurn(
  w: WorkersCtx, p: Pending, session: AgentSessionRow, input: TurnEndedEvent, facts: TurnCompletionFacts["worker"], previousRun: boolean, settled: SettledTurn,
): void {
  if (session.role !== "worker" || session.workerId === null || session.conversationId === null || isSideChatWorkerRow(w.db, session.workerId)) return;
  const worker = workerRow(w, session.workerId);
  if (worker === null || worker.status === "ended") {
    clearEndedSessionIn(w, p, session);
    return;
  }
  if (settled.turn.outcome === "empty_recovery") return reportEmptyRecovery(w, p, session, session.workerId, settled);
  const event = withoutChecklistInputs(w, input);
  if (event.supersededBySteer === true) {
    markSupersededPmTurnIn(w, worker.worker_conversation_id, event.messageIds);
    w.backgroundWaits.releaseIn(p, session.id, { kind: "continued" });
    p.after.push(() => { w.turnStarts.delete(session.id); });
    return;
  }
  const outcome = turnOutcome(event, settled.turn.stopSource);
  if (outcome === null) return;
  onTurnOutcome(w, p, session, session.workerId, event, outcome, settled.turn.stopSource, facts, { settled, previousRun });
}

export function afterDriverEvent(
  w: WorkersCtx, p: Pending, session: AgentSessionRow, input: Exclude<DriverEvent, TurnEndedEvent>, stopSource: StopSource | null, exited: SettledTurn | null,
): void {
  if (session.role !== "worker" || session.workerId === null || session.conversationId === null || isSideChatWorkerRow(w.db, session.workerId)) return;
  const workerId = session.workerId;
  const conversationId = session.conversationId;
  const worker = workerRow(w, workerId);
  if (worker === null) return;
  if (worker.status === "ended") {
    clearEndedSessionIn(w, p, session);
    return;
  }
  const event = withoutChecklistInputs(w, input);
  if (event.type === "session.started" && !workerSearchGrant(w.ctx, session)) p.after.push(() => forgetSearch(w.ctx, session.id));
  if (event.type === "session.started" && !event.resumed && ordinaryWorker(w.db, workerId)) {
    w.db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.naturalReport',json('true')) WHERE dedupe_key=?", `pm:worker:${workerId}:task`);
  }
  if (event.type === "background.changed") {
    w.backgroundWaits.onBackgroundChangedIn(p, session.id, event);
    return;
  }
  if (event.type === "message.delivered") {
    // Messages delivered mid-turn do not start a new turn, because earlier text in this turn still belongs to the report.
    if (event.midTurn !== true) markTurnStart(w, session, workerId, isDirectChatTurn(w, worker, event.messageIds));
    return;
  }
  if (event.type === "message.processing") {
    if ((event === input || event.messageIds.length > 0) && !w.turnStarts.has(session.id)) {
      markTurnStart(w, session, workerId, isDirectChatTurn(w, worker, event.messageIds));
    }
    return;
  }
  if (event.type === "message.cancelled" || event.type === "message.requeued") {
    if (event.type === "message.cancelled" && !settleStoppedSteeredPmTurnIn(w, p, session)) {
      clearMaxTimeIfIdle(w, workerId);
    }
    return;
  }
  if (event.type === "turn.started") {
    markTurnStart(w, session, workerId, w.backgroundWaits.waitOf(session.id)?.directChat === true);
    return;
  }
  if (event.type !== "session.exited" && event.type !== "driver.error") return;
  if (event.type === "session.exited" && event.supersededBySteer === true) {
    markSupersededPmTurnIn(w, conversationId, event.messageIds);
    w.backgroundWaits.releaseIn(p, session.id, { kind: "continued" });
    p.after.push(() => { w.turnStarts.delete(session.id); });
    return;
  }
  const outcome = turnOutcome(event, stopSource);
  if (event.type === "session.exited" && event.reason !== "shutdown") {
    const { reason } = event;
    const followupNotifiesPm = outcome?.event === "turn_failed" && !isDirectChatTurn(w, worker, event.messageIds);
    const release: WaitRelease = followupNotifiesPm ? { kind: "continued" }
      : reason === "idle" ? { kind: "process_exited", reason }
      : reason === "interrupt" ? { kind: "process_exited", reason, stopSource }
      : { kind: "process_exited", reason, stopSource, failureReason: exitFailureReason(event) };
    const wait = w.backgroundWaits.releaseIn(p, session.id, release);
    if (wait !== null && event.messageIds.length === 0) {
      p.after.push(() => { w.turnStarts.delete(session.id); });
      return;
    }
  }
  if (outcome === null) {
    if (event.type === "session.exited" && event.reason !== "shutdown") {
      w.turnStarts.delete(session.id);
      clearMaxTimeIfIdle(w, workerId);
    }
    return;
  }
  const turnStart = w.turnStarts.get(session.id) ?? outcome.turnMessageId;
  const facts = turnStart === null ? null : { turnStart, waitingForBackground: false };
  onTurnOutcome(w, p, session, workerId, event, outcome, stopSource, facts, exited ? { settled: exited, previousRun: false } : undefined);
}
