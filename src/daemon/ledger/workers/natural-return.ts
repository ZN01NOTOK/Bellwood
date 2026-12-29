import { parseWorkerReport, type ParsedWorkerReport } from "../../../shared/worker.ts";
import { currentWorkerResult } from "../worker-result.ts";
import { DELIVERABLES_PER_STEP_MAX } from "../../../shared/limits.ts";
import { sentFilesOf } from "../../../shared/sent-files.ts";
import { deliverablesFromText } from "../../deliverables.ts";
import type { Db } from "../../store/index.ts";
import type { WorkerDbRow } from "../rows.ts";
import { effectiveAssignment, ordinaryWorker } from "../worker-coverage.ts";
import { shouldDeliverDirectChatReport } from "./direct-chat.ts";
import type { ReportMessage } from "./types.ts";

export function expectsPlainText(db: Db, worker: WorkerDbRow) {
  return !!db.get("SELECT 1 FROM messages WHERE dedupe_key=? AND meta->>'$.naturalReport'=1", `pm:worker:${worker.id}:task`);
}

export function hasPendingQuestion(db: Db, worker: WorkerDbRow) {
  return !!db.get(`SELECT 1 FROM messages WHERE conversation_id=? AND sender='system' AND worker_id=?
    AND meta->>'$.event'='question' AND meta->>'$.workerId'=? AND meta->>'$.closed' IS NULL LIMIT 1`,
  worker.pm_conversation_id, worker.id, worker.id);
}

function pmWaiting(db: Db, worker: WorkerDbRow) {
  const result = currentWorkerResult(db, worker.id);
  return (!result.report || result.plain === "empty") && effectiveAssignment(db, worker, "current") !== undefined;
}

export function quietDirect(db: Db, worker: WorkerDbRow, reply: ReportMessage | null, held = false) {
  const plain = expectsPlainText(db, worker);
  if (!plain && shouldDeliverDirectChatReport(reply?.text ?? "")) return false;
  if (!ordinaryWorker(db, worker.id)) return true;
  return !deliveryFiles(reply, plain).length && (held || !pmWaiting(db, worker));
}

export function deliveryFiles(reply: ReportMessage | null | undefined, plain: boolean, parsed?: ParsedWorkerReport) {
  if (!reply) return [];
  const files = sentFilesOf(reply);
  if (!files.length) return [];
  if (!plain) parsed ??= parseWorkerReport(reply.text);
  const links = parsed?.kind === "ok" ? parsed.report.files : reply.text;
  return deliverablesFromText(links, files, reply.id, DELIVERABLES_PER_STEP_MAX).map(item => files[item.origin!.index]!);
}

export function quietReply(db: Db, reply: ReportMessage | null) {
  if (reply) db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.quiet',json('true')) WHERE id=?", reply.id);
}

export function missingBody(db: Db, worker: WorkerDbRow, turnId?: number, releaseWait = false) {
  if (!turnId || !ordinaryWorker(db, worker.id)) return;
  const facts = db.get<{ edited: number; last: string | null; committed: number; pr: string | null }>(
    `WITH work AS (
       SELECT t.id,t.session_id,t.first_output_id,t.last_output_id FROM turns base JOIN turns t ON t.session_id=base.session_id AND t.conversation_id=base.conversation_id
       WHERE base.id=? AND base.conversation_id=? AND t.id>=base.id
         AND (t.id=base.id OR (? AND t.cause='self' AND t.outcome='ok' AND NOT EXISTS(SELECT 1 FROM turn_inputs i WHERE i.turn_id=t.id)))
     )
     SELECT EXISTS(SELECT 1 FROM work t JOIN messages m ON m.session_id=t.session_id
       AND m.id BETWEEN t.first_output_id AND t.last_output_id
       WHERE m.sender='agent' AND m.kind='tool' AND m.meta->>'$.toolCategory'='edit') edited,
       (SELECT m.meta->>'$.toolCategory' FROM work t JOIN messages m ON m.id=t.last_output_id AND m.session_id=t.session_id
        ORDER BY t.id DESC LIMIT 1) last,
       b.meta->>'$.branchResult.commit' committed, b.meta->>'$.branchResult.pr' pr
     FROM (SELECT 1) LEFT JOIN messages b ON b.dedupe_key=? AND b.meta->>'$.branchResult.turn' IN (SELECT id FROM work)`,
    turnId, worker.worker_conversation_id, Number(releaseWait), `pm:worker:${worker.id}:task`)!;
  const evidence = [facts.edited && "有文件写入记录", facts.committed && "有新提交", facts.pr && `新建了 PR ${facts.pr}`].filter(Boolean);
  if (evidence.length) {
    const text = `没有留下说明。这一轮${evidence.join("，")}，没有交出附件。`;
    return { text, summary: text, pr: facts.pr };
  }
  const steps: Record<string, string> = { read: "读取", search: "搜索", command: "运行命令", web: "查询网页", other: "调用工具" };
  return { text: `异常：没有文字回复或可确认的结果。最后一步：${steps[facts.last ?? ""] ?? "没有工具记录"}。`, summary: "" };
}
