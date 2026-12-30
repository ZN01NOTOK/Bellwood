import { releaseUnreadAskHintsIn } from "./ask-reminder.ts";
import { linkedUpdate } from "./search-proof.ts";
import { consumeGroupReminder } from "./group-status.ts";
import { recordResultReceiptIn, settleTriggerDeliveryIn } from "./trigger-delivery.ts";
import { resumesAfterShutdown } from "./workers/kind.ts";
import { toolCategory } from "../../shared/step-labels.ts";
import { normalizeAgentText } from "../../shared/agent-text.ts";
import { isAgentVendor } from "../../shared/vendors.ts";
import { APP_APPROVAL_SETTLED_LABELS } from "../../shared/app-approval.ts";
import { isVisibleSystemInput } from "../../shared/taken-input.ts";
import { enqueueSystemWakeupIn, type SystemWakeupInput } from "./system-wakeups.ts";
import { wakeForReplacedReviewIn } from "./review-currency.ts";
import { createLedgerChecklist, type ChecklistTurns } from "./checklist.ts";
import { CHECKLIST_REMINDER_SQL } from "./checklist-reminders.ts";
import type { TurnEndedEvent } from "./turn-completions.ts";
import type { SettledTurn } from "./turns.ts";
import { randomUUID } from "node:crypto";
import type { AnyActionRow } from "../../shared/actions.ts";
import type { MessagesPage } from "../../shared/api.ts";
import type { UserMessageMeta } from "../../shared/attachments.ts";
import { mergeDeliverables, type Deliverable, type HubFileArg } from "../../shared/deliverables.ts";
import { agentMessageDedupeKey, canTransitionMessage, formatSteerInterruptedNotice, isChecklistReminder, normalizeHealthVendor, systemMessageDedupeKey, userMessageDedupeKey } from "../../shared/domain.ts";
import type { AgentRole, AgentSessionRow, AskMeta, BlockerRef, ConversationId, GateRef, Message, MessageId, MessageStatus, SessionId, SystemMessageMeta } from "../../shared/domain.ts";
import type { BackgroundChangedEvent, DriverEvent, SessionExitedEvent } from "../../shared/driver.ts";
import { ConversationNotFoundError } from "../../shared/ledger.ts";
import type { ComposerTarget, PostUserMessageInput, PostUserMessageResult, StopId } from "../../shared/ledger.ts";
import { shouldApplyLiveDelivery, shouldApplyLiveToolStart } from "./stop-settlement.ts";
import { DELIVERABLES_PER_CARD_MAX, MESSAGE_PAGE_SIZE, REWIND_SCAN_LIMIT } from "../../shared/limits.ts";
import { findRewindableMessage } from "../../shared/rewind.ts";
import type { AgentTextMeta, SentFile } from "../../shared/sent-files.ts";
import { deliverablesOfFileArgs } from "../deliverables.ts";
import { fail } from "./context.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { WEB_MESSAGE_COLUMNS, toMessage } from "./rows.ts";
import type { MessageDbRow } from "./rows.ts";
import { backgroundWaiting, clearStreaming, idle, toolRunning, toolStarted, working } from "./sessions.ts";
import { activeStop, recordStopIn } from "./manual-stop.ts";
import { isPathInsideOrEqual } from "../platform/index.ts";
import { getAgentSession, getSessionVendor, type Db } from "../store/index.ts";
import type { LedgerSessions, LiveSession } from "./sessions.ts";
import { replyIdOf, type TurnReplyView } from "../../shared/turn-reply.ts";
import type { StopSource } from "../../shared/turn.ts";
import { displayInput, stepOfTool, summarizeToolCall } from "./tool-summary.ts";

type DecisionEvidence = { at: number; ref: string } | { at: number; by: "pm" | "user" | "unknown"; after: MessageId };
export type AskSettlement = { by: "answer"; chosenOption?: string; note?: string; decision?: DecisionEvidence } | { by: "close" };

const ACTIVE_MESSAGE_STATUSES = "('delivered', 'processing')";
const WORKER_PICK_ONLY_PM_MESSAGE = "指定 Worker 用的厂商、模型只能用在项目经理的对话里";

export const CONTEXT_COMPACTED_TEXT = "已压缩上下文";

export function exitFailureReason(event: SessionExitedEvent): string {
  if (event.signal !== null) return `${event.reason}: signal ${event.signal}`;
  if (event.exitCode !== null) return `${event.reason}: exit code ${event.exitCode}`;
  return event.reason;
}

export type LedgerMessages = ReturnType<typeof createLedgerMessages>;

function unsettledIds(ids: MessageId[], exited: SettledTurn | null) {
  if (!exited) return ids;
  const settled = new Set(exited.inputs.map(input => input.messageId));
  return ids.filter(id => !settled.has(id));
}

function clearBackgroundTasks(live: LiveSession): void {
  live.book = undefined;
  live.backgroundTasks = undefined;
  live.backgroundTaskList = undefined;
}

function insertSystemMessageIn(
  { db, now }: Pick<LedgerContext, "db" | "now">,
  p: Pending,
  conversationId: ConversationId,
  meta: SystemMessageMeta,
  text: string,
): Message {
  const t = now();
  const row = db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
     VALUES (?, 'system', 'text', ?, ?, ?, ?, ?) RETURNING *`,
    conversationId,
    text,
    JSON.stringify(meta),
    systemMessageDedupeKey(conversationId, meta),
    t,
    t,
  )!;
  const message = toMessage(row);
  p.changes.push({ type: "message.created", data: { message } });
  return message;
}

function recordSteerInterruptedIn(
  ctx: Pick<LedgerContext, "db" | "now">,
  p: Pending,
  session: AgentSessionRow,
  event: { supersededBySteer?: true; interruptedTools?: readonly string[]; messageIds: readonly MessageId[] },
): void {
  if (event.supersededBySteer !== true || session.conversationId === null || !event.interruptedTools?.length) return;
  const triggerMessageId = event.messageIds[0];
  if (triggerMessageId === undefined) return;
  const meta: SystemMessageMeta = {
    event: "turn.steer_interrupted",
    sessionId: session.id,
    triggerMessageId,
    tools: event.interruptedTools,
  };
  if (ctx.db.get("SELECT 1 AS x FROM messages WHERE dedupe_key = ?", systemMessageDedupeKey(session.conversationId, meta)) === undefined) {
    insertSystemMessageIn(ctx, p, session.conversationId, meta, formatSteerInterruptedNotice(event.interruptedTools));
  }
}

function applyAgentTextLive(l: LiveSession, at: number, isMain: boolean): void {
  if (isMain) {
    clearStreaming(l);
    l.thinkingActive = false;
    if ((l.backgroundTasks ?? 0) > 0 && (l.openTools?.length ?? 0) === 0 && (l.activity === "working" || l.activity === "background")) {
      backgroundWaiting(at)(l);
      return;
    }
  }
  working(at, null, isMain ? { type: "text" } : undefined)(l);
}

function applyThinkingDoneLive(l: LiveSession, at: number): void {
  l.thinkingActive = false;
  if ((l.backgroundTasks ?? 0) > 0 && (l.openTools?.length ?? 0) === 0 && !l.streaming) {
    backgroundWaiting(at)(l);
  }
}

function applyBackgroundChangedLive(l: LiveSession, event: BackgroundChangedEvent): void {
  l.backgroundTasks = event.count;
  l.backgroundTaskList = event.tasks;
  if (event.count > 0 && l.activity === "working" && (l.openTools?.length ?? 0) === 0 && !l.streaming && !l.thinkingActive) {
    backgroundWaiting(event.at)(l);
  } else if (event.count === 0 && l.activity === "background" && l.inTurnBackground) {
    working(event.at, null, { type: "thinking" })(l);
  }
}

/** Step slots read the stored count, so it changes in the same write as the live one. */
function storeBackgroundTasks(db: Db, sessionId: SessionId, count: number): void {
  if (count > 0) {
    db.run("INSERT INTO session_background_tasks (session_id, count) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET count = excluded.count", sessionId, count);
  } else {
    db.run("DELETE FROM session_background_tasks WHERE session_id = ?", sessionId);
  }
}

export interface LedgerMessagesOptions {
  assertUserCanPost?: (conversationId: ConversationId) => void;
  afterUserPost?: (p: Pending, conversationId: ConversationId, text: string) => void;
  abortHandoverOnStop?: (p: Pending, conversationId: ConversationId) => boolean;
  onIndependentAskCreated?: (p: Pending, session: AgentSessionRow, message: Message, options?: string[]) => void;
  stopTakenInput?: (p: Pending, id: MessageId, source: StopSource | null) => boolean;
  ownsInput?: (id: MessageId) => boolean;
  requestTurnStop?: (p: Pending, id: SessionId, source: StopSource) => void;
  afterUserStop?: (p: Pending, session: AgentSessionRow) => void;
  nextStopId?: () => StopId;
  turns: () => ChecklistTurns;
}

function insertAgentMessage(
  { db, now }: Pick<LedgerContext, "db" | "now">,
  p: Pending,
  session: AgentSessionRow,
  fields: { kind: "text" | "tool" | "checklist"; text: string; meta: Record<string, unknown> | null; dedupeKey: string },
): MessageId | null {
  if (session.conversationId === null) return null;
  const t = now();
  const handoverTurn =
    session.role === "pm" &&
    db.get(
      `SELECT 1 AS x FROM messages WHERE session_id = ? AND sender = 'system' AND kind = 'text'
         AND json_extract(meta, '$.event') = 'handover.requested' AND json_extract(meta, '$.writing') = 1 LIMIT 1`,
      session.id,
    ) !== undefined;
  const meta = handoverTurn ? { ...fields.meta, handover: true } : fields.meta;
  const row = db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, meta, collapsed, dedupe_key, status, created_at, updated_at)
     VALUES (?, ?, ?, 'agent', ?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    session.conversationId,
    session.id,
    session.workerId,
    fields.kind,
    fields.text,
    meta === null ? null : JSON.stringify(meta),
    fields.kind === "text" ? 0 : 1,
    fields.dedupeKey,
    t,
    t,
  );
  if (row === undefined) return null;
  p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
  return row.id;
}

function setInputStatus(
  { db, now }: LedgerContext, p: Pending, id: MessageId, status: MessageStatus, reason: string | null,
  replyId?: MessageId,
) {
  if (status === "queued" || status === "cancelled" || status === "failed" || status === "stopped") releaseUnreadAskHintsIn(db, id);
  const row = linkedUpdate<MessageDbRow>(db, "messages", id,
    `UPDATE messages SET status = ?, failure_reason = ?, updated_at = ?,
       meta = CASE WHEN ? IS NOT NULL AND (meta IS NULL OR json_valid(meta)) THEN
                   CASE WHEN json_type(meta, '$.replyId') IN ('integer', 'real')
                             AND json_extract(meta, '$.replyId') > 0
                             AND CAST(json_extract(meta, '$.replyId') AS INTEGER) = json_extract(meta, '$.replyId') THEN meta
                        ELSE json_set(COALESCE(meta, '{}'), '$.replyId', CAST(? AS INTEGER)) END
                   WHEN ? IN ('delivered', 'processing') AND (meta IS NULL OR json_valid(meta)) THEN json_set(COALESCE(meta, '{}'), '$.deliveryConfirmed', json('true'))
                   WHEN ? = 'queued' AND json_valid(meta) THEN json_remove(meta, '$.deliveryConfirmed') ELSE meta END
     WHERE id = ? AND (status IS NOT ? OR ? IS NOT NULL) RETURNING *`,
    status, status === "failed" ? reason : null, now(), replyId ?? null, replyId ?? null, status, status, id, status, replyId ?? null,
  );
  if (row === undefined) return;
  const updated = toMessage(row);
  if (status === "processing") consumeGroupReminder(db, updated);
  settleTriggerDeliveryIn(db, p, updated);
  if (!isChecklistReminder(updated)) p.changes.push({ type: "message.updated", data: { message: updated } });
  return updated;
}

function findTurnReply(
  db: Db, id: MessageId, getMessage: (id: MessageId) => Message | null, isPmConversation: (id: ConversationId) => boolean,
): TurnReplyView | null {
  const request = getMessage(id);
  if (request?.sender !== "user" || !isPmConversation(request.conversationId)) return null;
  const replyId = replyIdOf(request);
  const reply = replyId === null ? null : getMessage(replyId);
  const vendor = request.status === "failed" ? getSessionVendor(db, request.sessionId) : undefined;
  return { request, ...(vendor ? { vendor } : {}), reply: reply?.conversationId === request.conversationId && reply.sender === "agent" && reply.kind === "text" ? reply : null };
}

function userMessageMetaOf(input: PostUserMessageInput): UserMessageMeta | null {
  const meta: UserMessageMeta = {
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(input.workerPick !== undefined ? { workerPick: input.workerPick } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  };
  return Object.keys(meta).length === 0 ? null : meta;
}

function stopSessionIn(
  deps: {
    db: Db;
    now: () => number;
    sessions: Pick<LedgerSessions, "liveOf" | "updateLive" | "clearStream">;
    transition: (p: Pending, id: MessageId, to: MessageStatus) => unknown;
    options: Pick<LedgerMessagesOptions, "nextStopId" | "requestTurnStop" | "afterUserStop" | "abortHandoverOnStop">;
  },
  p: Pending,
  session: AgentSessionRow & { conversationId: ConversationId },
  source: StopSource = "user",
  manual = false,
): { stopped: boolean; stopId: StopId | null } {
  const { db, sessions, transition, options } = deps;
  const { activity, stopSource } = sessions.liveOf(session.id);
  const working = activity !== "idle";
  const leftover =
    !working &&
    db.get(
      `SELECT 1 AS x FROM messages WHERE session_id = ? AND status IN ${ACTIVE_MESSAGE_STATUSES} LIMIT 1`,
      session.id,
    ) !== undefined;
  // Preserve the initial PM task brief while a worktree or sandbox approval is still pending.
  const workerPreStart =
    session.workerId !== null &&
    db.get(
      `SELECT 1 AS x FROM workers w WHERE w.id = ?
       AND ((w.workspace = 'worktree' AND w.base_commit IS NULL)
         OR EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.worker_id = w.id AND a.status = 'pending'))`,
      session.workerId,
    ) !== undefined;
  // What a stopped Worker already holds waits for the resume, so another stop must not drop it.
  const cancelPmQueued = source === "user" && activity !== "preparing" && !workerPreStart && activeStop(db, session.conversationId) === null;
  if (manual) recordStopIn(deps, p, session, working && !(activity === "stopping" && stopSource === "user"));
  const queued = db.all<{ id: number }>(
    cancelPmQueued
      ? `SELECT id FROM messages WHERE session_id = ? AND sender IN ('user', 'pm') AND status = 'queued'`
      : `SELECT id FROM messages WHERE session_id = ? AND sender = 'user' AND status = 'queued'`,
    session.id,
  );
  const handoverAborted = source === "user" && options.abortHandoverOnStop?.(p, session.conversationId) === true;
  if (!working && !leftover && queued.length === 0) return { stopped: handoverAborted, stopId: null };
  for (const { id } of queued) transition(p, id, "cancelled");
  const stopId = options.nextStopId?.();
  if (working) {
    sessions.updateLive(p, session.id, (l) => {
      if (l.activity !== "stopping" || l.stopSource == null) l.stopSource = source;
      l.activity = "stopping";
      if (stopId !== undefined) l.stopId = stopId;
      clearStreaming(l);
    });
  } else {
    p.after.push(() => sessions.clearStream(session.id));
  }
  options.requestTurnStop?.(p, session.id, source);
  if (source === "user") options.afterUserStop?.(p, session);
  p.stops.push({ conversationId: session.conversationId, sessionId: session.id, ...(stopId !== undefined ? { stopId } : {}), ...(manual ? { manual } : {}) });
  return { stopped: true, stopId: working ? (stopId ?? null) : null };
}

export function createLedgerMessages(
  ctx: LedgerContext,
  sessions: LedgerSessions,
  options: LedgerMessagesOptions,
) {
  const assertUserCanPost = options.assertUserCanPost ?? (() => {});
  const afterUserPost = options.afterUserPost ?? (() => {});
  const onIndependentAskCreated = options.onIndependentAskCreated ?? (() => {});
  const { db, now, write, enqueue, reportHealthIn } = ctx;
  const { currentSession, dropRateLimitRejection, liveOf, updateLive, workingSessionIds } = sessions;

  const conversationExists = (id: ConversationId) =>
    db.get("SELECT 1 AS x FROM conversations WHERE id = ? AND kind != 'project_group'", id) !== undefined;
  const isPmConversation = (id: ConversationId) => db.get("SELECT 1 AS x FROM conversations WHERE id = ? AND kind = 'pm'", id) !== undefined;

  const getMessage = (id: MessageId): Message | null => {
    const row = db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ?", id);
    return row === undefined ? null : toMessage(row);
  };

  const page = (rows: MessageDbRow[]): MessagesPage => {
    const hasMore = rows.length > MESSAGE_PAGE_SIZE;
    return { messages: rows.slice(0, MESSAGE_PAGE_SIZE).reverse().map(toMessage), hasMore };
  };

  const projectInputStatus = (p: Pending, id: MessageId, status: MessageStatus, reason: string | null, replyId?: MessageId) =>
    setInputStatus(ctx, p, id, status, reason, replyId);

  const transition = (p: Pending, id: MessageId, to: MessageStatus, reason: string | null = null, ownerSessionId?: SessionId) => {
    const message = getMessage(id);
    if (message?.status == null || !canTransitionMessage(message.status, to) || options.ownsInput?.(id)) return;
    if (ownerSessionId !== undefined && message.sessionId !== ownerSessionId) return;
    return setInputStatus(ctx, p, id, to, reason);
  };

  const insertAskMessage = (
    p: Pending,
    session: AgentSessionRow,
    text: string,
    askOptions?: string[],
    extra?: {
      gateRef?: GateRef;
      blockerRef?: BlockerRef;
      appApprovalRef?: AskMeta["appApprovalRef"];
      sandboxApprovalRef?: AskMeta["sandboxApprovalRef"];
      recommended?: string;
      skipRouterBridge?: boolean;
      fileArgs?: { args: readonly HubFileArg[]; files: readonly SentFile[] };
      deliverables?: readonly Deliverable[];
    },
  ): Message => {
    const t = now();
    const meta: AskMeta & { files?: SentFile[] } = {
      needsUser: true,
      ...(askOptions && askOptions.length > 0 ? { options: askOptions } : {}),
      ...(extra?.recommended !== undefined ? { recommended: extra.recommended } : {}),
      ...(extra?.gateRef !== undefined ? { gateRef: extra.gateRef } : {}),
      ...(extra?.blockerRef !== undefined ? { blockerRef: extra.blockerRef } : {}),
      ...(extra?.appApprovalRef !== undefined ? { appApprovalRef: extra.appApprovalRef } : {}),
      ...(extra?.sandboxApprovalRef !== undefined ? { sandboxApprovalRef: extra.sandboxApprovalRef } : {}),
      ...(extra?.fileArgs !== undefined && extra.fileArgs.files.length > 0 ? { files: [...extra.fileArgs.files] } : {}),
    };
    let row = db.get<MessageDbRow>(
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'agent', 'text', ?, ?, ?, ?, ?) RETURNING *`,
      session.conversationId,
      session.id,
      text,
      JSON.stringify(meta),
      `ask:${session.id}:${randomUUID()}`,
      t,
      t,
    )!;
    // The --file copies hang off this message id, so insert first and attach deliverables after.
    const fileDeliverables = extra?.fileArgs !== undefined ? deliverablesOfFileArgs(extra.fileArgs.args, extra.fileArgs.files, row.id) : [];
    const deliverables = mergeDeliverables([fileDeliverables, extra?.deliverables ?? []], DELIVERABLES_PER_CARD_MAX);
    if (deliverables.length > 0) {
      meta.deliverables = deliverables;
      row = db.get<MessageDbRow>("UPDATE messages SET meta = ? WHERE id = ? RETURNING *", JSON.stringify(meta), row.id)!;
    }
    const message = toMessage(row);
    p.changes.push({ type: "message.created", data: { message } });
    if (!extra?.skipRouterBridge && extra?.gateRef === undefined && extra?.blockerRef === undefined && extra?.sandboxApprovalRef === undefined && extra?.appApprovalRef === undefined) {
      onIndependentAskCreated(p, session, message, askOptions);
    }
    return message;
  };

  const settleAskIn = (p: Pending, messageId: MessageId, settlement: AskSettlement): void => {
    const message = getMessage(messageId);
    if (message === null || message.meta === null || typeof message.meta !== "object") return;
    const current = message.meta as unknown as Record<string, unknown>;
    if (current.needsUser !== true) return;
    const revokeApp = current.answered === true && current.appApprovalRef !== undefined && settlement.by === "close";
    if (!revokeApp && (current.answered === true || current.closed === true || current.dismissed === true)) return;
    const nextMeta =
      settlement.by === "close"
        ? { ...current, answered: true, closed: true, ...(revokeApp ? { chosenOption: APP_APPROVAL_SETTLED_LABELS.revoked } : {}) }
        : {
            ...current,
            answered: true,
            ...(settlement.decision && { decision: settlement.decision }),
            ...(settlement.chosenOption !== undefined ? { chosenOption: settlement.chosenOption } : {}),
            ...(settlement.note !== undefined && settlement.note !== "" ? { answerNote: settlement.note } : {}),
          };
    if (JSON.stringify(nextMeta) === JSON.stringify(current)) return;
    db.get("UPDATE messages SET meta = ?, updated_at = ? WHERE id = ? RETURNING id", JSON.stringify(nextMeta), now(), messageId);
    p.changes.push({ type: "message.updated", data: { message: getMessage(messageId)! } });
  };

  const enqueueWakeupIn = (p: Pending, input: SystemWakeupInput): Message => {
    const { conversationId } = input;
    if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
    assertUserCanPost(conversationId);
    const session = currentSession(conversationId);
    if (session === null) throw new Error(`conversation ${conversationId} has no agent session`);
    return enqueueSystemWakeupIn(ctx, p, session, input);
  };

  const insertSystemMessage = (p: Pending, conversationId: ConversationId, meta: SystemMessageMeta, text: string): Message =>
    insertSystemMessageIn(ctx, p, conversationId, meta, text);

  const checklist = createLedgerChecklist(ctx, (p, session, fields) => insertAgentMessage(ctx, p, session, fields) !== null, options.turns);
  const keptAfterShutdown = (session: AgentSessionRow, id: MessageId) => {
    const row = db.get<Pick<MessageDbRow, "sender">>("SELECT sender FROM messages WHERE id = ?", id);
    return row !== undefined && resumesAfterShutdown(db, session, row.sender);
  };

  const dropCarriedRateLimit = (p: Pending, sessionId: SessionId) => {
    if (liveOf(sessionId).rateLimitReported !== true) sessions.dropRateLimitRejection(p, sessionId);
  };

  /** Attachment copies were made before the transaction opened, because the transaction cannot await I/O. */
  const applyEvent = (p: Pending, session: AgentSessionRow, event: Exclude<DriverEvent, TurnEndedEvent>, textMeta: AgentTextMeta | null, exited: SettledTurn | null) => {
    const sessionId = session.id;
    switch (event.type) {
      case "session.started":
        if (isAgentVendor(session.vendor)) reportHealthIn(p, "driver", null, session.vendor);
        storeBackgroundTasks(db, sessionId, 0);
        updateLive(p, sessionId, (l) => {
          if (l.activity === "stopping") idle(l);
          clearBackgroundTasks(l);
          clearStreaming(l);
        });
        return;
      case "message.cancelled":
        // Written but never taken by the agent before the stop, so it is not resent.
        for (const id of event.messageIds) transition(p, id, "cancelled", null, sessionId);
        return;
      case "message.requeued":
        // Written but reclaimed before the agent read it, so it goes back to the queue unless the session already ended.
        for (const id of event.messageIds) {
          const message = getMessage(id);
          if (message?.status !== "delivered" || message.sessionId !== sessionId) continue;
          if (session.status === "ended" || (ctx.workerExit?.gate.declared(sessionId) && (!ctx.workerExit.allowed(sessionId, undefined, event.executionId) || ctx.workerExit.gate.inputId(sessionId, id) !== event.executionId))) {
            transition(p, id, "stopped", null, sessionId);
            continue;
          }
          transition(p, id, "queued", null, sessionId);
          enqueue(p, {
            type: "session.send",
            params: { sessionId, messageId: id, executionId: event.executionId, source: message.sender === "system" ? "system" : "user" },
          });
        }
        return;
      case "message.delivered":
      case "message.processing": {
        if (session.status === "ended") return;
        let onlyWaitingInputs = event.type === "message.delivered" && event.messageIds.length > 0;
        let transitioned = 0;
        if (event.type === "message.delivered") {
          for (const id of event.messageIds) {
            const updated = transition(p, id, "delivered", null, sessionId);
            // Recovery can write again without advancing the original input.
            const message = updated ?? getMessage(id);
            if (message?.sessionId === sessionId && message.meta?.triggerReminders) {
              recordResultReceiptIn(db, p, message, now(), event.triggerReminders?.messageId === id ? event.triggerReminders.runIds : event.triggerReminders?.earlier?.[id]);
            }
            if (updated !== undefined) transitioned++;
            onlyWaitingInputs &&= updated !== undefined && isVisibleSystemInput(updated);
          }
          const hasActive = transitioned > 0 || db.get(`SELECT 1 AS x FROM messages WHERE session_id = ? AND status IN ${ACTIVE_MESSAGE_STATUSES} LIMIT 1`, sessionId) !== undefined;
          if (!shouldApplyLiveDelivery(event.messageIds.length, transitioned, hasActive)) return;
        }
        dropCarriedRateLimit(p, sessionId);
        if (!onlyWaitingInputs) updateLive(p, sessionId, working(event.at, liveOf(sessionId).currentTool));
        return;
      }
      case "turn.started":
        if (session.status === "ended") return;
        dropCarriedRateLimit(p, sessionId);
        updateLive(p, sessionId, (l) => {
          clearStreaming(l);
          l.thinkingActive = false;
          working(event.at, null, { type: "thinking" })(l);
        });
        return;
      case "agent.thinking":
        // Subtask events do not change the main agent state; fast tools stay hidden below MIN_TOOL_STEP_VISIBLE_MS to avoid flicker.
        if (session.status !== "ended" && event.parentToolUseId === undefined) {
          if (sessions.hasToolHold(sessionId)) {
            updateLive(p, sessionId, (l) => {
              clearStreaming(l);
              l.thinkingActive = true;
            });
          } else {
            updateLive(p, sessionId, (l) => {
              clearStreaming(l);
              l.thinkingActive = true;
              working(event.at, liveOf(sessionId).currentTool, { type: "thinking" })(l);
            });
          }
        }
        return;
      case "agent.thinking_done":
        if (session.status !== "ended" && event.parentToolUseId === undefined) {
          updateLive(p, sessionId, (l) => applyThinkingDoneLive(l, event.at));
        }
        return;
      case "agent.text_delta":
      case "agent.tool_preview":
        return;
      case "agent.checklist":
        checklist.apply(p, session, event);
        return;
      case "agent.tool_running":
        if (session.status !== "ended" && event.parentToolUseId === undefined) {
          updateLive(p, sessionId, toolRunning(event.toolUseId, event.startedAt ?? event.at));
        }
        return;
      case "agent.tool_result":
        if (event.parentToolUseId === undefined) checklist.settle(p, session, event);
        if (session.status !== "ended") sessions.finishTools(p, session, event);
        return;
      case "agent.text": {
        const text = normalizeAgentText(event.text);
        if (text === null) {
          if (event.parentToolUseId === undefined) {
            if (liveOf(sessionId).streaming) updateLive(p, sessionId, clearStreaming);
            else p.after.push(() => sessions.clearStream(sessionId));
          }
          return "blank_text";
        }
        const dedupeKey = agentMessageDedupeKey(sessionId, event.uuid);
        const replayed = db.get("SELECT 1 AS x FROM messages WHERE dedupe_key = ?", dedupeKey) !== undefined;
        const meta = replayed || session.conversationId === null ? null : textMeta;
        const inserted = insertAgentMessage(ctx, p, session, { kind: "text", text, meta, dedupeKey }) !== null;
        if (session.status !== "ended" && shouldApplyLiveToolStart(inserted, liveOf(sessionId).activity)) {
          updateLive(p, sessionId, (l) => applyAgentTextLive(l, event.at, event.parentToolUseId === undefined));
        }
        return;
      }
      case "agent.tool": {
        const description = sessions.activities.describe(session, event);
        const id = insertAgentMessage(ctx, p, session, {
          kind: "tool",
          text: summarizeToolCall(event.name, displayInput(session.vendor, event.input)),
          meta: { toolUseId: event.toolUseId, name: event.name, ...(session.role === "worker" && { toolCategory: toolCategory(event.name) ?? "other" }), ...(description && { activity: { fact: description.fact } }) },
          dedupeKey: agentMessageDedupeKey(sessionId, event.uuid, event.toolUseId),
        });
        const inserted = id !== null;
        if (inserted && event.parentToolUseId === undefined) checklist.noteTool(p, session, event.toolUseId);
        if (session.status !== "ended" && shouldApplyLiveToolStart(inserted, liveOf(sessionId).activity)) {
          updateLive(p, sessionId, (l) => {
            if (inserted && description) sessions.activities.start(p, l, session, event, id, description);
            if (event.parentToolUseId === undefined) {
              clearStreaming(l);
              l.thinkingActive = false;
              toolStarted(event.toolUseId, stepOfTool(event.name, event.input), event.pending ? null : event.startedAt ?? event.at)(l);
            } else {
              working(event.at, event.name)(l);
            }
          });
        }
        return inserted ? undefined : "duplicate_tool";
      }
      case "background.changed":
        if (session.status === "ended") return;
        storeBackgroundTasks(db, sessionId, event.count);
        updateLive(p, sessionId, (l) => applyBackgroundChangedLive(l, event));
        return;
      case "rate_limit":
        updateLive(p, sessionId, (l) => {
          l.rateLimit = event.info;
          l.rateLimitReported = true;
        });
        return;
      case "api_retry":
        updateLive(p, sessionId, (l) => {
          l.apiRetry = event.info;
        });
        return;
      case "session.exited": {
        for (const id of unsettledIds(event.messageIds, exited)) {
          if (event.reason === "shutdown" && keptAfterShutdown(session, id)) continue;
          if (event.reason === "interrupt" || event.reason === "shutdown") transition(p, id, "stopped", null, sessionId);
          else if (event.reason === "crash" || event.reason === "startup_failed") transition(p, id, "failed", exitFailureReason(event), sessionId);
        }
        recordSteerInterruptedIn(ctx, p, session, event);
        storeBackgroundTasks(db, sessionId, 0);
        updateLive(p, sessionId, (l) => {
          idle(l);
          clearBackgroundTasks(l);
          l.rateLimitReported = false;
        });
        return;
      }
      case "driver.error":
        for (const id of unsettledIds(event.messageIds ?? [], exited)) transition(p, id, "failed", event.message, sessionId);
        reportHealthIn(p, "driver", event.message, normalizeHealthVendor("driver", session.vendor));
        return;
      case "driver.warning":
        if (session.conversationId !== null) {
          const meta: SystemMessageMeta = { event: "driver.warning", sessionId, uuid: event.uuid };
          if (db.get("SELECT 1 FROM messages WHERE dedupe_key = ?", systemMessageDedupeKey(session.conversationId, meta)) === undefined) insertSystemMessage(p, session.conversationId, meta, event.message);
        }
        return;
      case "context.compacted":
        if (session.conversationId !== null) {
          const meta: SystemMessageMeta = { event: "context.compacted", sessionId, uuid: event.uuid, trigger: event.trigger };
          if (db.get("SELECT 1 AS x FROM messages WHERE dedupe_key = ?", systemMessageDedupeKey(session.conversationId, meta)) === undefined) {
            insertSystemMessage(p, session.conversationId, meta, CONTEXT_COMPACTED_TEXT);
          }
        }
        if (liveOf(sessionId).streaming) {
          updateLive(p, sessionId, clearStreaming);
        } else {
          sessions.clearStream(sessionId);
        }
        return;
      case "commands.changed":
        return;
    }
  };

  const settleTurn = (p: Pending, session: AgentSessionRow, eligible?: boolean) => {
    checklist.endTurn(session.id);
    updateLive(p, session.id, (l) => {
      idle(l);
      if (eligible !== undefined) l.handoverEligible = eligible;
      l.rateLimitReported = false;
    });
  };

  const postedUserMessageId = (conversationId: ConversationId, clientId: string): MessageId | undefined =>
    db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key = ?", userMessageDedupeKey(conversationId, clientId))?.id;

  const postUserMessageIn = (p: Pending, input: PostUserMessageInput): PostUserMessageResult => {
    if (!conversationExists(input.conversationId)) throw new ConversationNotFoundError(input.conversationId);
    const dedupeKey = userMessageDedupeKey(input.conversationId, input.clientId);
    const existing = postedUserMessageId(input.conversationId, input.clientId);
    if (existing !== undefined) return { messageId: existing };
    if (input.workerPick !== undefined && !isPmConversation(input.conversationId)) throw fail("invalid", WORKER_PICK_ONLY_PM_MESSAGE);
    assertUserCanPost(input.conversationId);
    const session = currentSession(input.conversationId);
    if (session === null) throw new Error(`conversation ${input.conversationId} has no agent session`);
    // Hidden vendor commands such as /clear and /model are not sent to the agent.
    const blocked = ctx.commandBlockReason(session, input.text);
    if (blocked !== null) throw fail("invalid", blocked);
    const executionId = ctx.workerExit?.admit(p, session.id);
    const t = now();
    const meta = userMessageMetaOf(input);
    const row = db.get<MessageDbRow>(
      `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 'text', ?, ?, ?, 'queued', ?, ?) RETURNING *`,
      input.conversationId,
      session.id,
      session.workerId,
      input.text,
      meta === null ? null : JSON.stringify(meta),
      dedupeKey,
      t,
      t,
    )!;
    ctx.workerExit?.gate.tagInput(session.id, row.id, executionId);
    dropRateLimitRejection(p, session.id);
    enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: row.id, source: "user", executionId } });
    p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
    afterUserPost(p, input.conversationId, input.text);
    return { messageId: row.id };
  };

  const composerTarget = (
    conversationId: ConversationId,
    worktreesDir: string,
    extraWorktreeRoots?: readonly string[],
  ): ComposerTarget => {
    if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
    const session = currentSession(conversationId);
    if (session === null) throw new Error(`conversation ${conversationId} has no agent session`);
    const wtRoots = [worktreesDir, ...(extraWorktreeRoots ?? [])];
    const underWorktrees = (dir: string) => wtRoots.some((root) => isPathInsideOrEqual(root, dir));
    return {
      sessionId: session.id,
      vendor: session.vendor,
      cwd: session.cwd,
      addDirs: session.addDirs,
      fileRoots: [session.cwd, ...session.addDirs.filter((d) => !underWorktrees(d))],
    };
  };

  /** Turns that will not be replayed after a restart (PM or router answering the user); self-reload waits for these. */
  const turnsLostOnShutdown = (): Array<{ sessionId: SessionId; role: AgentRole }> =>
    workingSessionIds().flatMap((sessionId) => {
      const session = getAgentSession(db, sessionId);
      if (session === null) return [];
      const inFlight = db.all<Pick<MessageDbRow, "sender">>(
        `SELECT sender FROM messages WHERE session_id = ? AND status IN ${ACTIVE_MESSAGE_STATUSES}`,
        sessionId,
      );
      return inFlight.some((message) => !resumesAfterShutdown(db, session, message.sender)) ? [{ sessionId, role: session.role }] : [];
    });

  const stopDeps = { db, now, sessions, transition, options };
  const stopIn = (p: Pending, session: AgentSessionRow & { conversationId: ConversationId }, source: StopSource = "user"): boolean =>
    stopSessionIn(stopDeps, p, session, source).stopped;

  const requestStop = (conversationId: ConversationId): StopId | null => {
    if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
    const session = currentSession(conversationId);
    if (session === null) return null;
    return write((p) => stopSessionIn(stopDeps, p, { ...session, conversationId }, "user", true).stopId);
  };

  const rewindLastUserMessage = (conversationId: ConversationId): Message | null => {
    return write((p) => {
      if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
      assertUserCanPost(conversationId);
      const session = currentSession(conversationId);
      const stopping = session !== null && liveOf(session.id).activity === "stopping";
      const rows = db.all<MessageDbRow>(
        `SELECT * FROM messages WHERE conversation_id = ? AND sender != 'agent' AND NOT ${CHECKLIST_REMINDER_SQL} ORDER BY id DESC LIMIT ?`,
        conversationId,
        REWIND_SCAN_LIMIT,
      );
      const target = findRewindableMessage([...rows].reverse().map(toMessage), { stopping });
      if (target === null) return null;
      if (session !== null && (target.status === "queued" || target.status === "delivered" || target.status === "processing")) {
        stopIn(p, { ...session, conversationId });
      }
      db.run("UPDATE messages SET meta = json_set(COALESCE(meta, '{}'), '$.rewound', json('true')), updated_at = ? WHERE id = ?", now(), target.id);
      const updated = getMessage(target.id)!;
      p.changes.push({ type: "message.updated", data: { message: updated } });
      return updated;
    });
  };

  const messagesAfter = (conversationId: ConversationId, after: MessageId, limit: number): Message[] => {
    if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
    return db
      .all<MessageDbRow>(
        `SELECT ${WEB_MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? AND id > ? AND NOT ${CHECKLIST_REMINDER_SQL} ORDER BY id LIMIT ?`,
        conversationId, after, Math.max(0, limit),
      )
      .map(toMessage);
  };

  const messagesBefore = (conversationId: ConversationId, before: MessageId): MessagesPage => {
    if (!conversationExists(conversationId)) throw new ConversationNotFoundError(conversationId);
    return page(
      db.all<MessageDbRow>(
        `SELECT ${WEB_MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? AND id < ? AND NOT ${CHECKLIST_REMINDER_SQL} ORDER BY id DESC LIMIT ?`,
        conversationId,
        before,
        MESSAGE_PAGE_SIZE + 1,
      ),
    );
  };

  const actionFailedIn = (p: Pending, action: AnyActionRow, error: string) => {
    if (action.type !== "session.send") return null;
    const { messageId, sessionId } = action.params;
    const failed = transition(p, messageId, "failed", error, sessionId);
    return failed?.sender === "pm" ? getAgentSession(db, sessionId) : null;
  };

  const stopMessage = (messageId: MessageId, sessionId?: SessionId) => {
    write((p) => {
      const message = getMessage(messageId);
      if (message?.sessionId == null || (sessionId !== undefined && message.sessionId !== sessionId)) return;
      if (message.status === "delivered" || message.status === "processing") {
        if (options.stopTakenInput?.(p, messageId, "session_ended")) return;
        transition(p, messageId, "stopped", null, sessionId);
      }
    });
  };

  const retireStaleSystemMessage = (id: MessageId): void => {
    const message = getMessage(id);
    if (message?.sender === "system") write((p) => {
      wakeForReplacedReviewIn(ctx, p, currentSession, message);
      if (message.status !== "processing" || !options.stopTakenInput?.(p, id, null)) transition(p, id, "stopped");
    });
  };

  return {
    getMessage,
    page,
    projectInputStatus,
    requestTurnStop: options.requestTurnStop,
    turnReplyOf: (id: MessageId) => findTurnReply(db, id, getMessage, isPmConversation),
    transition,
    applyEvent, checklist,
    settleTurn,
    recordSteerInterrupted: recordSteerInterruptedIn.bind(null, ctx),
    insertSystemMessage,
    insertAskMessage,
    settleAskIn,
    enqueueWakeupIn,
    postUserMessageIn, postUserMessage: (input: PostUserMessageInput) => write(p => postUserMessageIn(p, input)),
    postedUserMessageId,
    composerTarget,
    requestStop,
    rewindLastUserMessage,
    stopIn,
    turnsLostOnShutdown,
    messagesBefore,
    messagesAfter,
    actionFailedIn,
    stopMessage,
    retireStaleSystemMessage,
  };
}
