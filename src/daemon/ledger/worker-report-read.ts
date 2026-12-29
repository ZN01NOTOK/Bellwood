import { workerResultAnchor } from "../../shared/worker-result-key.ts";
import { sentFilesOf } from "../../shared/sent-files.ts";
import type { Db } from "../store/index.ts";
import type { WorkerMessageMeta } from "../../shared/domain.ts";
import { reportContent, unwrapWorkerReportText } from "../../shared/worker.ts";
import { parseMessageMeta, type WorkerDbRow } from "./rows.ts";

export const reportRows = "kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report'";

export function readReport(worker: Pick<WorkerDbRow, "id" | "title">, text: string, meta: WorkerMessageMeta, isOrdinary: boolean) {
  const ordinary = !meta.reviewFact && isOrdinary;
  const natural = ordinary && meta.status === "unformatted";
  const body = natural ? reportContent(worker, text) : unwrapWorkerReportText(worker, text);
  return { ordinary, natural, body };
}

export const reportOwner = `m.sender='system' AND m.conversation_id=w.pm_conversation_id
  AND ((m.session_id IS NULL AND m.status IS NULL) OR EXISTS (SELECT 1 FROM agent_sessions s
    WHERE s.id=m.session_id AND s.pm_id=w.pm_id AND s.role='pm' AND s.conversation_id=m.conversation_id))`;

export function reportFiles(db: Db, receipt: { id: number; dedupe_key: string }, meta: WorkerMessageMeta, natural: boolean) {
  if (natural && (meta.resultTurn !== undefined || "files" in meta)) {
    return { id: receipt.id, files: sentFilesOf({ meta }) };
  }
  if (!meta.sourceMessageId || meta.sourceMessageId >= receipt.id) return;
  const input = workerResultAnchor(meta.workerId, "report", receipt.dedupe_key, meta);
  const source = db.get<{ id: number; meta: string | null }>(
    `SELECT m.id,m.meta FROM messages m JOIN turns t ON t.reply_message_id=m.id AND t.session_id=m.session_id
     WHERE m.id=? AND m.worker_id=? AND m.conversation_id=? AND m.sender='agent' AND m.kind='text'
       AND t.conversation_id=m.conversation_id AND t.outcome='ok'
       AND (t.id=? OR (? IS NULL AND (m.id=? OR t.id=(
         SELECT max(i.turn_id) FROM turn_inputs i JOIN turns r ON r.id=i.turn_id
         WHERE i.message_id=? AND i.taken_at IS NOT NULL AND r.outcome='ok' AND r.reply_message_id<?))))`,
    meta.sourceMessageId, meta.workerId, meta.workerConversationId, meta.resultTurn ?? null, meta.resultTurn ?? null, input, input, receipt.id);
  if (source) return { id: source.id, files: sentFilesOf({ meta: parseMessageMeta("text", source.meta) }) };
}
