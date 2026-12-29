import type { WorkerMessageMeta } from "../../../shared/domain.ts";
import { workerReportSource } from "../../../shared/worker-result-key.ts";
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
  const assignment = effectiveAssignment(db, worker, "current");
  if (!assignment) return false;
  const row = db.get<{ dedupe_key: string; meta: string }>(`SELECT dedupe_key,meta FROM messages WHERE worker_id=? AND conversation_id=? AND kind='worker' AND sender='system'
    AND meta->>'$.event'='report' AND (meta->>'$.status'<>'unformatted' OR length(meta->>'$.summary')>0) AND (meta->>'$.answeredPmInput'=? OR
      (json_type(meta,'$.answeredPmInput') IS NULL AND meta->>'$.turnMessageId'=?)) ORDER BY id DESC LIMIT 1`,
  worker.id, worker.pm_conversation_id, assignment, assignment);
  return !row || !workerReportSource({
    worker_id: worker.id, worker_conversation_id: worker.worker_conversation_id, ordinary: 1, dedupe_key: row.dedupe_key,
  }, JSON.parse(row.meta) as WorkerMessageMeta);
}

export function quietDirect(db: Db, worker: WorkerDbRow, reply: ReportMessage | null, held = false) {
  if (!expectsPlainText(db, worker) && shouldDeliverDirectChatReport(reply?.text ?? "")) return false;
  if (!ordinaryWorker(db, worker.id)) return true;
  return !deliveryFiles(reply).length && (held || !pmWaiting(db, worker));
}

export function deliveryFiles(reply?: ReportMessage | null) {
  if (!reply) return [];
  const files = sentFilesOf(reply);
  if (!files.length) return [];
  return deliverablesFromText(reply.text, files, reply.id, DELIVERABLES_PER_STEP_MAX).map(item => files[item.origin!.index]!);
}

export function quietReply(db: Db, reply: ReportMessage | null) {
  if (reply) db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.quiet',json('true')) WHERE id=?", reply.id);
}

export function missingBody(db: Db, worker: WorkerDbRow, turnId?: number) {
  if (!turnId || !ordinaryWorker(db, worker.id)) return;
  const facts = db.get<{ edited: number; last: string | null }>(`SELECT EXISTS(
    SELECT 1 FROM messages m WHERE m.session_id=t.session_id AND m.id BETWEEN t.first_output_id AND t.last_output_id
    AND m.sender='agent' AND m.kind='tool' AND m.meta->>'$.toolCategory'='edit') edited,
    (SELECT meta->>'$.toolCategory' FROM messages WHERE id=t.last_output_id AND session_id=t.session_id) last
    FROM turns t WHERE id=?`, turnId);
  const change = db.get<{ commit: number; pr: string | null }>(`SELECT meta->>'$.branchResult.commit' AS "commit",
    meta->>'$.branchResult.pr' pr FROM messages WHERE dedupe_key=? AND meta->>'$.branchResult.turn'=?`, `pm:worker:${worker.id}:task`, turnId);
  const evidence = [facts?.edited && "有文件写入记录", change?.commit && "有新提交", change?.pr && `新建了 PR ${change.pr}`].filter(Boolean);
  if (evidence.length) {
    const text = `没有留下说明。这一轮${evidence.join("，")}，没有交出附件。`;
    return { text, summary: text, pr: change?.pr };
  }
  const steps: Record<string, string> = { read: "读取", search: "搜索", command: "运行命令", web: "查询网页", other: "调用工具" };
  return { text: `异常：没有文字回复或可确认的结果。最后一步：${steps[facts?.last ?? ""] ?? "没有工具记录"}。`, summary: "" };
}
