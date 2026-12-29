import { STOPPED_NOTICE, systemMessageDedupeKey, type AgentSessionRow, type ConversationId, type MessageId, type SessionId, type SystemMessageMeta } from "../../shared/domain.ts";
import { HUB_HELP_ONLY_COMMANDS, type HubResult } from "../../shared/hub.ts";
import { promotePendingSessionSends } from "../actions/index.ts";
import type { Db } from "../store/index.ts";
import { fail, type LedgerContext, type Pending } from "./context.ts";
import { PM_PRIORITY } from "./pm-delivery-class.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";

// A range over the unique dedupe key finds the few stop records without reading the conversation.
const stopsOf = (conversation: string) => `FROM messages stop
  WHERE stop.dedupe_key > 'system:'||${conversation}||':stopped:' AND stop.dedupe_key < 'system:'||${conversation}||':stopped;'`;

/** 1 while the latest stop by hand of this conversation has not been resumed. A turn's stop source cannot tell: steering records 'user' too. */
export const STOPPED_SQL = (conversation: string) =>
  `coalesce((SELECT stop.meta->>'$.resumedBy' IS NULL ${stopsOf(conversation)} ORDER BY stop.id DESC LIMIT 1), 0)`;

export interface ManualStop {
  id: MessageId;
  resumedBy: MessageId | null;
  receipt: string | null;
}

export const latestStop = (db: Db, conversationId: ConversationId) =>
  db.get<ManualStop>(`SELECT stop.id, stop.meta->>'$.resumedBy' resumedBy, stop.meta->>'$.receipt' receipt ${stopsOf("CAST(?1 AS INTEGER)")} ORDER BY stop.id DESC LIMIT 1`, conversationId);

/** The number that resumes this conversation, or null while it is not stopped by hand. */
export function activeStop(db: Db, conversationId: ConversationId): MessageId | null {
  const stop = latestStop(db, conversationId);
  return stop && stop.resumedBy === null ? stop.id : null;
}

/** `running` tells a new stop from another press of the same one. */
export function recordStopIn({ db, now }: Pick<LedgerContext, "db" | "now">, p: Pending, session: AgentSessionRow & { conversationId: ConversationId }, running: boolean): void {
  const { conversationId, workerId } = session;
  const owned = session.role === "pm" ||
    (workerId !== null && db.get("SELECT 1 FROM workers WHERE id=? AND kind='task' AND status='open'", workerId));
  if (!owned || (!running && activeStop(db, conversationId) !== null)) return;
  const seq = db.get<{ n: number }>(`SELECT count(*)+1 n ${stopsOf("CAST(?1 AS INTEGER)")}`, conversationId)!.n;
  const meta: SystemMessageMeta = { event: "stopped", seq, ...(workerId === null ? {} : { workerId }) };
  const t = now();
  const row = db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
     VALUES (?, 'system', 'text', ?, ?, ?, ?, ?) RETURNING *`,
    conversationId, STOPPED_NOTICE, JSON.stringify(meta), systemMessageDedupeKey(conversationId, meta), t, t,
  )!;
  p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
}

/** Lets what waited go out in its own order. The caller has checked that `stop` is the latest one and still active. */
export function resumeStopIn({ db, now }: Pick<LedgerContext, "db" | "now">, p: Pending, session: SessionId, stop: MessageId, resumedBy: MessageId, receipt?: string): void {
  db.run("UPDATE messages SET meta=json_set(meta,'$.resumedBy',CAST(? AS INTEGER)), updated_at=? WHERE id=?", resumedBy, now(), stop);
  if (receipt !== undefined) db.run("UPDATE messages SET meta=json_set(meta,'$.receipt',?) WHERE id=?", receipt, stop);
  // Listed as enqueued so the commit wakes the queue instead of leaving them to its next poll.
  p.actions.push(...promotePendingSessionSends(db, session, now()));
}

// Only the user's own words reach a stopped PM or Worker; everything else keeps its place in the queue.
const WAITS_SQL = `CASE s.role WHEN 'pm' THEN (${PM_PRIORITY})>0 ELSE m.sender!='user' END`;

export function waitsForResume(db: Db, sessionId: SessionId, messageId: MessageId): boolean {
  return db.get(
    `SELECT 1 FROM messages m JOIN agent_sessions s ON s.id=m.session_id WHERE m.id=? AND s.id=?
      AND ${WAITS_SQL} AND ${STOPPED_SQL("m.conversation_id")}`,
    messageId, sessionId,
  ) !== undefined;
}

export function heldNotices(db: Db, conversationId: ConversationId): number {
  return db.get<{ n: number }>(
    `SELECT count(*) n FROM agent_sessions s JOIN messages m ON m.session_id=s.id WHERE m.status='queued' AND ${WAITS_SQL}
      AND s.id=(SELECT id FROM agent_sessions WHERE conversation_id=? ORDER BY generation DESC LIMIT 1)`, conversationId,
  )!.n;
}

export const pmStoppedLine = (stop: MessageId) =>
  `你被用户停下了（停止编号 ${stop}），后台通知先留着。${HUB_HELP_ONLY_COMMANDS.resume} ${stop}。`;

export const workerStoppedConflict = (stop: MessageId) =>
  `用户停了它（停止编号 ${stop}）。用户明确说继续后，加 --resume ${stop} 再发。`;

export const noSuchStop = (given: MessageId) => `没有能用停止编号 ${given} 恢复的停止。`;

export function resumePmIn(ctx: Pick<LedgerContext, "db" | "now">, p: Pending, caller: AgentSessionRow, stopId: MessageId): HubResult<"resume"> {
  const conversationId = caller.conversationId!;
  const stop = latestStop(ctx.db, conversationId);
  if (stop?.id !== stopId) {
    throw fail("conflict", stop?.resumedBy === null ? `停止编号 ${stopId} 已经过期。${pmStoppedLine(stop.id)}` : noSuchStop(stopId));
  }
  if (stop.resumedBy !== null) return { text: stop.receipt ?? "已恢复。", data: { stopId } };
  const held = heldNotices(ctx.db, conversationId);
  const text = held ? `已恢复，放出 ${held} 条留着的通知，跟下一批送到。` : "已恢复，没有留着的通知。";
  const input = ctx.db.get<{ id: number }>(
    "SELECT max(i.message_id) id FROM turn_inputs i JOIN turns t ON t.id=i.turn_id WHERE t.session_id=? AND t.status='running'", caller.id);
  resumeStopIn(ctx, p, caller.id, stopId, input?.id ?? stopId, text);
  return { text, data: { stopId } };
}
