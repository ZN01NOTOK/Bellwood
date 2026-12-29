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

export function reportFiles(db: Db, receiptId: number, meta: WorkerMessageMeta, body: string) {
  if ("files" in meta) return { id: receiptId, files: sentFilesOf({ meta }) };
  const id = meta.sourceMessageId;
  if (!id || !Number.isSafeInteger(id) || id >= receiptId) return;
  const source = db.get<{ text: string; meta: string | null }>(
    `SELECT text,meta FROM messages WHERE id=? AND worker_id=? AND conversation_id=? AND sender='agent' AND kind='text'`,
    id, meta.workerId, meta.workerConversationId);
  // A wake reply can outlive its turn, and the PM receipt can prepend a system note.
  if (!source || (body !== source.text && !(body.startsWith("【系统】") && body.endsWith(`\n\n${source.text}`)))) return;
  return { id, files: sentFilesOf({ meta: parseMessageMeta("text", source.meta) }) };
}
