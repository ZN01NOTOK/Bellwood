import { resultAtClose } from "../worker-result.ts";
import { assignmentForDelivery, ordinaryWorker } from "../worker-coverage.ts";
import { isSideChatWorkerRow } from "./kind.ts";
import { workerMessageDedupeKey } from "../../../shared/domain.ts";
import type { AgentSessionRow, MessageId, WorkerEvent, WorkerLineStatus, WorkerMessageMeta } from "../../../shared/domain.ts";
import type { TurnId } from "../../../shared/turn.ts";
import { workerLineText, workerReportHeader } from "../../../shared/worker.ts";
import { CHECKLIST_REMINDER_SQL } from "../checklist-reminders.ts";
import type { Pending } from "../context.ts";
import { toMessage } from "../rows.ts";
import { currentGroup } from "../task-groups.ts";
import type { MessageDbRow, WorkerDbRow } from "../rows.ts";
import { workerSession } from "./ctx.ts";
import { directChatSummary } from "./direct-chat.ts";
import { workerTriggerIn, type WorkerTriggerInput } from "./trigger-events.ts";
import type { WorkersCtx } from "./types.ts";

export type WorkerLine = {
  pending?: boolean;
  files?: import("../../../shared/sent-files.ts").SentFile[];
  trigger?: WorkerTriggerInput;
  reportMeta?: import("../../../shared/task-groups.ts").GroupReportMeta;
  event: Exclude<WorkerEvent, "user_message">;
  status: WorkerLineStatus | null;
  summary: string | null;
  turnMessageId: MessageId | null;
  turnId?: TurnId | null;
  vendor?: WorkerMessageMeta["vendor"];
  deliver: string | null;
  wakePm?: boolean;
  quiet?: boolean;
  endPurpose?: WorkerMessageMeta["endPurpose"];
  endAfterSend?: boolean;
  completedStep?: true;
  prUrl?: string | null;
};

function resultEvidence(w: WorkersCtx, worker: WorkerDbRow, line: WorkerLine) {
  if (line.event === "worktree_failed") return { endState: "failed" as const };
  if (line.event === "ended") return resultAtClose(w.db, worker.id);
  if (line.event !== "report" && line.event !== "turn_failed" || !ordinaryWorker(w.db, worker.id)) return;
  if (line.pending || (line.event === "report" && !line.summary && line.status === "unformatted")) return { answeredPmInput: null };
  const source = line.reportMeta?.sourceMessageId ?? null;
  return { answeredPmInput: assignmentForDelivery(w.db, worker, line.turnId, line.turnMessageId, source, line.event === "turn_failed") };
}

export function insertLine(w: WorkersCtx, p: Pending, worker: WorkerDbRow, line: WorkerLine): MessageId | undefined {
  if (isSideChatWorkerRow(w.db, worker.id) && line.event !== "side_chat_returned") return;
  const evidence = resultEvidence(w, worker, line);
  const resultTurn = evidence && line.turnMessageId !== null ? line.turnId ?? null : null;
  const key = workerMessageDedupeKey(worker.id, line.event, line.turnMessageId, line.turnMessageId === null ? line.turnId : resultTurn);
  if (evidence && resultTurn === null && line.turnMessageId !== null && w.db.get(
    "SELECT 1 FROM messages WHERE dedupe_key GLOB ? AND worker_id=? LIMIT 1", key + ":turn:*", worker.id,
  )) return;
  const meta: WorkerMessageMeta = {
    ...(resultTurn === null ? {} : { resultTurn, turnMessageId: line.turnMessageId }),
    ...evidence,
    ...(line.files?.length && { files: line.files }),
    ...line.reportMeta,
    ...(line.event === "report" && !line.reportMeta?.reviewFact || line.event === "turn_failed"
      ? { triggerKind: line.trigger?.kind ?? null } : {}),
    ...(line.trigger?.kind === "turn-failed" ? { triggerGroupId: currentGroup(w.db, worker.id)?.id ?? null } : {}),
    ...(line.event === "side_chat_returned" ? { workerKind: "side_chat" } : {}),
    workerId: worker.id,
    workerConversationId: worker.worker_conversation_id,
    title: worker.title,
    readonly: worker.readonly === 1,
    event: line.event,
    ...(["report", "turn_failed", "worktree_failed"].includes(line.event) ? { trackedResult: true } : {}),
    ...(line.quiet ? { quiet: true } : {}),
    ...(line.endPurpose ? { endPurpose: line.endPurpose } : {}),
    status: line.status,
    summary: line.summary,
    ...(line.vendor ? { vendor: line.vendor } : {}),
    ...(line.completedStep ? { completedStep: true } : {}),
    ...(line.prUrl ? { prUrl: line.prUrl } : {}),
    ...(worker.branch ? { branch: worker.branch } : {}),
  };
  const shouldWakePm = line.wakePm ?? (line.deliver !== null);
  const pmSession = shouldWakePm ? w.sessions.currentSession(worker.pm_conversation_id) : null;
  if (shouldWakePm && pmSession === null) throw new Error(`conversation ${worker.pm_conversation_id} has no agent session`);
  const text = line.event === "side_chat_returned" && line.deliver !== null ? line.deliver : line.deliver === null ? workerLineText(meta) : `${workerReportHeader(worker.id, worker.title)}\n\n${line.deliver}`;
  const t = w.now();
  const row = w.db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
     VALUES (?, ?, ?, 'system', 'worker', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    worker.pm_conversation_id,
    pmSession?.id ?? null,
    worker.id,
    text,
    JSON.stringify(meta),
    key,
    pmSession === null ? null : "queued",
    t,
    t,
  );
  if (row === undefined) return;
  if (meta.taskGroupAtReport) {
    w.db.run("INSERT INTO task_group_events(group_id,kind,at,worker_id,message_id) VALUES(?,'report',?,?,?)",
      meta.taskGroupAtReport.id, t, worker.id, row.id);
  }
  if (line.event === "side_chat_returned") {
    meta.returnId = row.id;
    meta.endAfterSend = line.endAfterSend;
    row.meta = JSON.stringify(meta);
    w.db.run("UPDATE messages SET meta = ? WHERE id = ?", row.meta, row.id);
  }
  if (line.event === "report") {
    const summary = directChatSummary(w, worker, { markSeen: shouldWakePm });
    if (summary !== undefined) {
      meta.directChatSummary = summary;
      row.meta = JSON.stringify(meta);
      w.db.run("UPDATE messages SET meta = ? WHERE id = ?", row.meta, row.id);
    }
  }
  p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
  if (line.trigger) workerTriggerIn(w, p, worker, row, line.trigger);
  if (pmSession !== null) w.enqueue(p, { type: "session.send", params: { sessionId: pmSession.id, messageId: row.id, source: "system" } });
  return row.id;
}

export function insertPmMessage(
  w: WorkersCtx, p: Pending, worker: WorkerDbRow, session: AgentSessionRow, text: string, dedupeKey: string,
  executionId?: string, held = false, brief?: { triggerGroupId: number | null; explicitGroupStart?: boolean },
): MessageDbRow {
  const t = w.now();
  const row = w.db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at, meta)
     VALUES (?, ?, ?, 'pm', 'text', ?, ?, ?, ?, ?, ?) RETURNING *`,
    worker.worker_conversation_id,
    session.id,
    worker.id,
    text,
    dedupeKey,
    held ? "stopped" : "queued",
    t,
    t,
    brief ? JSON.stringify(brief) : null,
  )!;
  w.ctx.workerExit?.gate.tagInput(session.id, row.id, executionId);
  p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
  return row;
}

export function stopQueued(w: WorkersCtx, p: Pending, worker: WorkerDbRow): void {
  for (const row of w.db.all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND status = 'queued'", worker.worker_conversation_id)) {
    w.messages.transition(p, row.id, "stopped");
  }
}

/** Every start path sends all PM messages held before the first turn (brief, decisions, rejections) in id order. */
export function enqueueFirstTurn(w: WorkersCtx, p: Pending, worker: WorkerDbRow): void {
  const session = workerSession(w, worker);
  const queued = w.db.all<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' AND status = 'queued' ORDER BY id ASC",
    worker.worker_conversation_id,
  );
  const executionId = w.ctx.workerExit?.gate.briefId(worker.id);
  w.enqueue(p, { type: "session.start", params: { sessionId: session.id, generation: session.generation, executionId } });
  for (const row of queued) {
    w.enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: row.id, source: "user", executionId } });
  }
}

export function isWorkerInFlight(w: WorkersCtx, worker: WorkerDbRow): boolean {
  const session = w.sessions.currentSession(worker.worker_conversation_id);
  if (session !== null) {
    const activity = w.sessions.liveOf(session.id).activity;
    if (activity === "working" || activity === "background" || activity === "preparing") return true;
    if (w.turnStarts.has(session.id) || w.backgroundWaits.waitOf(session.id) !== null) return true;
  }
  return (
    w.db.get(
      `SELECT 1 AS x FROM messages WHERE conversation_id = ? AND status IN ('queued', 'delivered', 'processing') AND NOT ${CHECKLIST_REMINDER_SQL} LIMIT 1`,
      worker.worker_conversation_id,
    ) !== undefined
  );
}
