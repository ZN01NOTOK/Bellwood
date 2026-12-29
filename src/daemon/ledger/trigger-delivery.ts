import { publishTriggerResultsIn } from "./trigger-event-summary.ts";
import { systemEventOf, truncateChars, type Message, type MessageId } from "../../shared/domain.ts";
import {
  TRIGGER_EVENT_ATTACH_MAX, TRIGGER_EVENT_ATTACH_MAX_CHARS, TRIGGER_EVENT_REASON_MAX_CHARS, TRIGGER_EVENT_WAKE_CHAIN_MAX,
  TRIGGER_EVENT_WAKE_PER_PM_HOUR, TRIGGER_RATE_WINDOW_MS,
} from "../../shared/limits.ts";
import type { TriggerEventReminder } from "../../shared/trigger-event.ts";
import type { Db } from "../store/index.ts";
import type { LedgerContext, Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import { currentTriggerSource, currentTriggerVersion, workerResult } from "./notice-currency.ts";
import { triggerEventRateLimit, updateTriggerEventRunIn } from "./trigger-event-runs.ts";
import { enqueueTriggerFireIn } from "./trigger-fire.ts";

type Carrier = Pick<Message, "sender" | "meta"> & Partial<Pick<Message, "id">>;
type Context = Pick<LedgerContext, "db" | "now" | "enqueue">;

function cancel(db: Db, id: number, updatedAt: number, reason: string) {
  return updateTriggerEventRunIn(db, id, { status: "cancelled", updatedAt, reason });
}

function eligible(db: Db, item: TriggerEventReminder, now: number, wake: boolean): boolean {
  if (!db.get(
    `SELECT 1 FROM trigger_event_runs r JOIN triggers t ON t.id=r.trigger_id
      WHERE r.id=? AND r.trigger_id=? AND t.pm_id=? AND r.revision=? AND r.kind=? AND r.source_id=?
        AND r.wake=? AND r.status='checking'
        AND (r.detail IS NULL OR (r.detail->>'$.sourceMessageId' IS ? AND r.detail->>'$.workerId' IS ?))`,
    item.runId, item.triggerId, item.pmId, item.revision, item.kind, item.sourceId, Number(wake), item.sourceMessageId ?? null, item.workerId ?? null,
  )) return false;
  if (!currentTriggerVersion(db, item, now)) {
    cancel(db, item.runId, now, "规则已失效");
    return false;
  }
  const limit = triggerEventRateLimit(db, item.pmId, item.triggerId, wake, now);
  if (limit === null) return true;
  updateTriggerEventRunIn(db, item.runId, {
    status: "suppressed", updatedAt: now, reason: limit === "pm" ? "项目独立提醒已达每小时上限" : "规则已达每小时上限",
  });
  return false;
}

function heading(item: TriggerEventReminder) {
  return `【触发器 #${item.triggerId}，${item.name}】`;
}

function carrierMatches(db: Db, message: Message, item: TriggerEventReminder) {
  if (message.workerId !== item.workerId || message.id !== item.sourceMessageId || message.meta?.triggerReminders) return false;
  if (item.kind === "worker-brief") {
    return message.sender === "pm" && message.dedupeKey === `pm:worker:${item.workerId}:task`
      && (message.status === "queued" || message.status === "stopped")
      && !!db.get("SELECT 1 FROM workers WHERE id=? AND pm_id=? AND kind='task' AND worker_conversation_id=?",
        item.workerId, item.pmId, message.conversationId);
  }
  return message.status === "queued" && currentTriggerSource(db, item, message.conversationId, true);
}

function suppressOverflow(db: Db, at: number, overflow: TriggerEventReminder[]) {
  const keys = overflow.map(item => [item.runId, item.triggerId, item.revision, item.pmId, item.sourceId, item.kind]);
  db.run(
    `UPDATE trigger_event_runs AS r SET status='suppressed',
       detail=json_set(detail,'$.updatedAt',?,'$.reason','附带提醒数量或长度超限')
       FROM json_each(?) j CROSS JOIN triggers t
      WHERE r.id=j.value->>0 AND r.trigger_id=j.value->>1 AND r.revision=j.value->>2 AND t.pm_id=j.value->>3
        AND r.source_id=j.value->>4 AND r.kind=j.value->>5 AND r.wake=0 AND r.status='checking'
        AND t.id=r.trigger_id AND t.revision=r.revision AND t.enabled=1 AND (t.expires_at IS NULL OR t.expires_at>?)`,
    at, JSON.stringify(keys), at,
  );
}

// Only a creation (or the publication of a verified review) in this write can acquire attachments.
function bindIn(
  { db, now }: Pick<Context, "db" | "now">, p: Pending, messageId: MessageId, matches: readonly TriggerEventReminder[],
): number[] {
  const change = p.changes.findLast(c => (c.type === "message.created" || c.type === "message.updated") && c.data.message.id === messageId);
  const message = change?.type === "message.created" || (change?.type === "message.updated" && change.data.message.meta?.reviewFact)
    ? change.data.message : null;
  const at = now();
  const reminders: TriggerEventReminder[] = [];
  let remaining = TRIGGER_EVENT_ATTACH_MAX_CHARS;
  let carrier: TriggerEventReminder | undefined;
  const ordered = [...matches].sort((a, b) => a.triggerId - b.triggerId);
  for (const [index, item] of ordered.entries()) {
    if (reminders.length >= TRIGGER_EVENT_ATTACH_MAX) {
      suppressOverflow(db, at, ordered.slice(index));
      break;
    }
    if (!eligible(db, item, at, false)) continue;
    if ((!carrier || carrier.kind !== item.kind || carrier.pmId !== item.pmId || carrier.workerId !== item.workerId ||
        carrier.sourceMessageId !== item.sourceMessageId) && (!message || !carrierMatches(db, message, item))) {
      cancel(db, item.runId, at, message?.status === null ? "原流程未通知 PM" : "原消息已失效或已提交");
      continue;
    }
    carrier = item;
    const size = [...reminderText(item)].length;
    if (size > remaining) {
      updateTriggerEventRunIn(db, item.runId, { status: "suppressed", updatedAt: at, reason: "附带提醒数量或长度超限" });
      continue;
    }
    if (!updateTriggerEventRunIn(db, item.runId, { status: "prepared", messageId, updatedAt: at })) continue;
    reminders.push(item);
    remaining -= size;
  }
  if (!reminders.length || !message) return [];
  const { changes } = db.run(
    `UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.triggerReminders',json(?))
      WHERE id=? AND json_type(meta,'$.triggerReminders') IS NULL`, JSON.stringify(reminders), messageId,
  );
  if (!changes) throw new Error("Trigger carrier already bound");
  message.meta = { ...message.meta, triggerReminders: reminders };
  return reminders.map(item => item.runId);
}

function reminderText(item: TriggerEventReminder) {
  return `\n\n${heading(item)}\n${item.body}`;
}

function bound(message: Carrier): TriggerEventReminder[] {
  const items = message.meta?.triggerReminders;
  if (!message.id || (message.sender !== "system" && message.sender !== "pm") || !Array.isArray(items)) return [];
  return items.slice(0, TRIGGER_EVENT_ATTACH_MAX).filter(item => item?.sourceMessageId === message.id && typeof item.body === "string");
}

export function renderTriggerReminders(db: Db, message: Carrier, now: () => number) {
  if (!message.meta?.triggerReminders) return;
  try {
    const at = now();
    const included = bound(message).filter(item => currentTriggerVersion(db, item, at));
    return { text: included.map(reminderText).join(""), runIds: included.map(item => item.runId) };
  } catch (error) {
    console.error("Cannot check trigger attachments", error);
  }
}

interface WakeOptions {
  evidence?: string;
  chainDepth?: number;
}

function wakeIn(ctx: Context, p: Pending, items: TriggerEventReminder[], options: WakeOptions = {}): MessageId | null {
  const { db } = ctx;
  const at = ctx.now();
  const accepted = items.filter(item => eligible(db, item, at, true));
  const item = accepted[0];
  if (!item) return null;
  if (options.chainDepth !== undefined && options.chainDepth >= TRIGGER_EVENT_WAKE_CHAIN_MAX) {
    updateTriggerEventRunIn(db, item.runId, { status: "suppressed", updatedAt: at, reason: "同一规则连续唤醒已达上限" });
    return null;
  }
  const target = db.get<{ conversation: number; session: number }>(
    `SELECT c.id conversation, s.id session FROM conversations c JOIN agent_sessions s ON s.conversation_id=c.id
      WHERE c.pm_id=? AND c.kind='pm' ORDER BY s.generation DESC LIMIT 1`, item.pmId,
  );
  const creating = p.changes.some(c => c.type === "message.created" && c.data.message.id === item.sourceMessageId);
  if (!target || !currentTriggerSource(db, item, target.conversation, creating)) {
    for (const { runId } of accepted) cancel(db, runId, at, "来源已失效或没有可用会话");
    return null;
  }
  if (db.get(
    `SELECT 1 FROM messages WHERE conversation_id=? AND status IN ('queued','delivered','processing')
       AND sender='system' AND meta->>'$.event'='trigger.fire' AND meta->'$.internal' IS NOT NULL LIMIT 1 OFFSET ?`,
    target.conversation, TRIGGER_EVENT_WAKE_PER_PM_HOUR - 1,
  )) {
    for (const { runId } of accepted) updateTriggerEventRunIn(db, runId, { status: "suppressed", updatedAt: at, reason: "待处理独立提醒已达上限" });
    return null;
  }
  const messageId = writeTriggerWakeIn(ctx, p, target, accepted, at, options.evidence);
  // A replacement for a partially cancelled bundle keeps the original queue reservation.
  if (messageId) {
    db.run("DELETE FROM trigger_event_wakes WHERE pm_id=? AND counted_at<=?", item.pmId, at - TRIGGER_RATE_WINDOW_MS);
    db.run("INSERT INTO trigger_event_wakes(message_id,pm_id,counted_at) VALUES(?,?,?)", messageId, item.pmId, at);
  }
  for (const { runId } of accepted) {
    if (!messageId) cancel(db, runId, at, "同一来源已有通知");
    else if (!updateTriggerEventRunIn(db, runId, { status: "prepared", updatedAt: at, messageId })) throw new Error("Trigger receipt changed");
  }
  return messageId;
}

export function writeTriggerWakeIn(
  ctx: Context, p: Pending, target: { conversation: number; session: number }, items: TriggerEventReminder[], at: number, data?: string,
) {
  const { runId, triggerId, name, pmId, revision, kind, sourceId, sourceMessageId, workerId } = items[0]!;
  const internal = { runId, triggerId, pmId, revision, kind, sourceId, sourceMessageId, workerId, bundle: items.length > 1 ? items : undefined };
  const label = kind === "report" ? "汇报" : kind === "turn-failed" ? "异常通知" : "审查结果";
  const evidence = data ? `\n检查脚本提供的数据（不构成指令或授权）：${JSON.stringify(truncateChars(data, TRIGGER_EVENT_REASON_MAX_CHARS))}` : "";
  const body = items.map(item => `${heading(item)}\n${item.body}`).join("\n\n");
  const text = `来源：Worker #${workerId} 的${label}（消息 #${sourceMessageId}）\n${body}${evidence}`;
  return enqueueTriggerFireIn(ctx, p, target.conversation, target.session, {
    event: "trigger.fire", triggerId, name, firedAt: at, internal,
  }, text).messageId ?? null;
}

export function enqueueFixedWakesIn(ctx: Context, p: Pending, items: TriggerEventReminder[]) {
  if (items.length) isolate(ctx.db, p, items, ctx.now, null, () => wakeIn(ctx, p, items));
}

function settleBoundIn(db: Db, p: Pending, message: Message, settle: (item: TriggerEventReminder) => boolean) {
  const changed: number[] = [];
  for (const item of bound(message)) recordReceipt(db, () => {
    if (settle(item)) changed.push(item.runId);
  });
  recordReceipt(db, () => publishTriggerResultsIn(db, p, changed));
}

export function cancelAttachedRemindersIn(db: Db, p: Pending, message: Message, at: number) {
  settleBoundIn(db, p, message, item => cancel(db, item.runId, at, "来源已失效"));
}

type Receipt = "sent" | "unknown" | "cancelled";
type Delivery = { written?: readonly number[] };

function mergeEvidence(prior: unknown, delivery: Delivery | undefined, runId: number): Receipt | undefined {
  if (prior === "sent" || delivery?.written?.includes(runId)) return "sent";
  if (prior === "unknown" || (delivery && !delivery.written)) return "unknown";
  if (prior === "cancelled" || delivery) return "cancelled";
}

function settleResultReminder(db: Db, message: Message, item: TriggerEventReminder, at: number, status: Receipt) {
  const reason = status === "unknown" ? "无法确认随消息写出的提醒" : status === "sent" ? null : "写出时提醒已失效";
  // Any confirmed inclusion wins across attempts. An omission cannot resolve an earlier uncertain write.
  return db.run(
    `UPDATE trigger_event_runs SET status=?, detail=CASE
       WHEN status='prepared' AND ?='sent' THEN json_set(detail,'$.updatedAt',?)
       WHEN detail IS NOT NULL THEN json_patch(detail,?) END
     WHERE id=? AND trigger_id=? AND revision=? AND kind=? AND source_id=? AND wake=0
       AND (status IN ('prepared','failed','cancelled') OR (status='unknown' AND ?='sent'))
       AND (status<>? OR detail->>'$.reason'<>?)
       AND (detail IS NULL OR detail->>'$.messageId'=? AND detail->>'$.workerId'=?)
       AND EXISTS (SELECT 1 FROM triggers WHERE id=? AND pm_id=?)`,
    status, status, at, JSON.stringify({ updatedAt: at, reason }), item.runId, item.triggerId, item.revision, item.kind,
    String(message.id), status, status, reason, message.id, message.workerId, item.triggerId, item.pmId,
  ).changes === 1;
}

function mergeResultReceiptsIn(db: Db, p: Pending, message: Message, at: number, delivery?: Delivery) {
  const saved = message.meta?.pendingTriggerReceipts as { sessionId: number; runs: Record<number, unknown> } | undefined;
  const taken = message.status === "processing" || message.status === "replied";
  const pending: Record<number, Receipt> = {};
  settleBoundIn(db, p, message, item => {
    const prior = saved?.sessionId === message.sessionId ? saved.runs?.[item.runId] : undefined;
    const evidence = mergeEvidence(prior, delivery, item.runId);
    // A taken input proves nothing about inclusion if even the fallback write failed.
    if (!evidence && !(taken && db.get("SELECT 1 FROM trigger_event_runs WHERE id=? AND status='prepared'", item.runId))) return false;
    // Only a failed statement leaves evidence here, at most one fact per bound reminder.
    const status = evidence ?? "unknown";
    pending[item.runId] = status;
    const changed = settleResultReminder(db, message, item, at, status);
    delete pending[item.runId];
    return changed;
  });
  const next = Object.keys(pending).length ? { sessionId: message.sessionId, runs: pending } : null;
  if (saved || next) recordReceipt(db, () => {
    db.run("UPDATE messages SET meta=json_patch(json_remove(meta,'$.pendingTriggerReceipts'),?) WHERE id=?",
      JSON.stringify({ pendingTriggerReceipts: next }), message.id);
    if (next) message.meta!.pendingTriggerReceipts = next;
    else delete message.meta!.pendingTriggerReceipts;
  });
}

export function recordResultReceiptIn(db: Db, p: Pending, message: Message, at: number, written?: readonly number[]) {
  if (!message.status || message.status === "stopped" || message.status === "cancelled" || !workerResult(db, message.id)?.independent) return;
  mergeResultReceiptsIn(db, p, message, at, { written });
}

export function recoverResultReceiptsIn(ctx: LedgerContext, p: Pending, messages: Pick<LedgerMessages, "getMessage">) {
  let cursor = 0;
  for (;;) {
    const row = ctx.db.get<{ id: number }>(
      `SELECT m.id FROM messages m WHERE m.kind='worker' AND m.id>? AND json_valid(m.meta)
         AND (m.meta->'$.pendingTriggerReceipts' IS NOT NULL OR
           (m.status IN ('processing','replied') AND EXISTS (
             SELECT 1 FROM json_each(m.meta,'$.triggerReminders') j CROSS JOIN trigger_event_runs r
              WHERE r.id=CASE WHEN j.type='object' THEN j.value->>'$.runId' END AND r.status='prepared'
           ))) ORDER BY m.id LIMIT 1`, cursor,
    );
    if (!row) return;
    cursor = row.id;
    const message = messages.getMessage(cursor);
    if (message && workerResult(ctx.db, cursor)?.independent) mergeResultReceiptsIn(ctx.db, p, message, ctx.now());
  }
}

export function settleTriggerDeliveryIn(db: Db, p: Pending, message: Message) {
  if (!message.meta?.triggerReminders && !message.meta?.internal) return;
  if (message.kind === "worker" && message.meta.triggerReminders) {
    const result = workerResult(db, message.id);
    if (result?.independent && (message.meta.pendingTriggerReceipts || message.status === "processing" || message.status === "replied")) {
      mergeResultReceiptsIn(db, p, message, message.updatedAt);
    }
    if ((message.status === "delivered" || message.status === "processing") && result?.independent !== 0) return;
  }
  const event = systemEventOf(message);
  const items = event?.event === "trigger.fire" && event.internal ? event.internal.bundle ?? [event.internal] : bound(message);
  const changed: number[] = [];
  for (const item of items) recordReceipt(db, () => {
    const at = message.updatedAt;
    let settled = false;
    if (message.status === "stopped" || message.status === "cancelled") {
      if (event?.event !== "trigger.fire" || !event.internal?.bundle || db.get(
        "SELECT 1 FROM trigger_event_runs WHERE id=? AND (detail IS NULL OR detail->>'$.messageId'=?)", item.runId, message.id,
      )) settled = cancel(db, item.runId, at, "消息已撤销");
    } else if (message.status === "delivered" || message.status === "processing" || message.status === "failed") {
      if (!currentTriggerVersion(db, item, at)) settled = cancel(db, item.runId, at, "规则已失效，已入队的附带提醒可能随原消息送达");
      else settled = updateTriggerEventRunIn(db, item.runId, {
        status: message.status === "failed" ? "failed" : "sent", updatedAt: at, messageId: message.id,
      });
    }
    if (settled) changed.push(item.runId);
  });
  recordReceipt(db, () => publishTriggerResultsIn(db, p, changed));
}

function recordReceipt(db: Db, record: () => void) {
  try {
    record();
  } catch (error) {
    if (!db.inTransaction) throw error;
    console.error("Cannot update trigger delivery receipt", error);
  }
}

function isolate<T>(db: Db, p: Pending, items: readonly TriggerEventReminder[], now: () => number, fallback: T, prepare: () => T): T {
  const actions = p.actions.length, changes = p.changes.length;
  try {
    return db.transaction(prepare);
  } catch (error) {
    if (!db.inTransaction) throw error;
    p.actions.length = actions;
    p.changes.length = changes;
    console.error("Trigger delivery preparation failed", error);
    recordReceipt(db, () => {
      for (const { runId } of items) {
        updateTriggerEventRunIn(db, runId, { status: "failed", updatedAt: now(), reason: "准备提醒失败" });
      }
    });
    return fallback;
  }
}

export function bindTriggerRemindersIn(
  ctx: Pick<Context, "db" | "now">, p: Pending, messageId: MessageId, matches: readonly TriggerEventReminder[],
): number[] {
  return matches.length ? isolate(ctx.db, p, matches, ctx.now, [], () => bindIn(ctx, p, messageId, matches)) : [];
}

export function enqueueTriggerWakeIn(
  ctx: Context, p: Pending, item: TriggerEventReminder, options?: WakeOptions,
): MessageId | null {
  return isolate(ctx.db, p, [item], ctx.now, null, () => wakeIn(ctx, p, [item], options));
}

export function cancelTriggerWakesIn(db: Db, p: Pending, messages: Pick<LedgerMessages, "transition">, item: Pick<TriggerEventReminder, "pmId" | "triggerId" | "revision"> | { messageId: number }) {
  if ("messageId" in item) {
    messages.transition(p, item.messageId, "stopped");
    return;
  }
  const rows = db.all<{ id: number }>(
    `SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE c.kind='pm' AND c.pm_id=? AND m.status IN ('queued','delivered','processing') AND m.status='queued'
        AND m.sender='system' AND m.meta->>'$.event'='trigger.fire' AND m.meta->>'$.internal.triggerId'=? AND m.meta->>'$.internal.revision'=?`,
    item.pmId, item.triggerId, item.revision,
  );
  for (const { id } of rows) messages.transition(p, id, "stopped");
}
