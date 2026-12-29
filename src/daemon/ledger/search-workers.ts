import { workerMessageDedupeKey, type Message, type WorkerMessageMeta } from "../../shared/domain.ts";
import { HUB_SEARCH_MAX_LIMIT, HUB_SEARCH_SCAN_MAX_MESSAGES, HUB_SEARCH_SCAN_MAX_WORKERS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { parseMessageMeta, type MessageDbRow, type WorkerDbRow } from "./rows.ts";
import { delivered, searchableAttachmentText } from "./search-chat.ts";
import { readReport, reportRows } from "./worker-report-read.ts";

const tasks = `FROM workers
  WHERE pm_id=? AND kind='task' AND EXISTS (SELECT 1 FROM conversations c
    WHERE c.id=workers.pm_conversation_id AND c.kind='pm' AND c.pm_id=workers.pm_id)
  ORDER BY id DESC LIMIT ?`;

type Task = Pick<WorkerDbRow, "id" | "title" | "task" | "status" | "created_at">;
type Entry = Pick<MessageDbRow, "id" | "kind" | "text" | "meta" | "dedupe_key" | "created_at"> & Pick<WorkerDbRow, "title" | "worker_conversation_id"> & {
  worker_id: number;
  worker_status: WorkerDbRow["status"];
  status: Message["status"];
  ordinary: number;
  report: number | null;
};

function like(column: string, count: number) {
  return Array.from({ length: count }, () => `${column} LIKE ? ESCAPE '\\'`).join(" AND ");
}

export function* matchingTasks(db: Db, pmId: number, patterns: readonly string[]) {
  const candidates = db.all<{ id: number }>(`SELECT id FROM (SELECT id, title, task, created_at ${tasks}) WHERE
    (${like("title", patterns.length)}) OR (${like("task", patterns.length)})
    ORDER BY created_at DESC, id DESC`,
    pmId, HUB_SEARCH_SCAN_MAX_WORKERS, ...patterns, ...patterns);
  for (const { id } of candidates) {
    const worker = db.get<Task>("SELECT id,title,task,status,created_at FROM workers WHERE id=?", id)!;
    yield { ...worker, task: searchableAttachmentText(worker.task) };
  }
}

function reportSource(row: Entry, meta: WorkerMessageMeta) {
  const turn = Number(row.dedupe_key.split(":").at(-1));
  return meta.workerId === row.worker_id && meta.workerConversationId === row.worker_conversation_id &&
    meta.workerKind !== "side_chat" && Number.isSafeInteger(turn) && turn > 0 &&
    (meta.turnMessageId == null || meta.turnMessageId === turn) &&
    row.dedupe_key === workerMessageDedupeKey(row.worker_id, "report", turn);
}

function excerpt(value: unknown) {
  if (typeof value !== "string") return;
  const [heading, ...lines] = value.split("\n");
  if (heading !== "【用户近期直接发给此 Worker 的消息摘要（按发送顺序，最后一条最新）】" ||
      !lines.every((line, i) => line.startsWith("> ") || (i === 0 && line === "…（更早的消息省略）"))) return;
  return searchableAttachmentText(lines.join("\n"));
}

function project(row: Entry) {
  const meta = parseMessageMeta(row.kind, row.meta);
  if (!meta || row.status === "cancelled" || meta.rewound === true) return;
  if (row.report === null) {
    const receipt = meta.receipt;
    if (typeof receipt !== "string" || !receipt.startsWith(`已发给 Worker #${row.worker_id}“${row.title}”`)) return;
    const parts = receipt.split("\n\n");
    if (parts.length === 2) return { direct: excerpt(parts[1]) };
    return;
  }
  const report = meta as WorkerMessageMeta;
  if (!reportSource(row, report)) return;
  const { body } = readReport({ id: row.worker_id, title: row.title }, row.text, report, row.ordinary === 1);
  return { body: searchableAttachmentText(body), direct: delivered({ status: row.status, meta }) ? excerpt(meta.directChatSummary) : undefined };
}

export function* matchingWorkerMessages(db: Db, pmId: number, patterns: readonly string[], pm: boolean) {
  // Number all rounds before filtering, exactly as worker show --report does.
  // Start from task and report ids so unrelated PM messages never drive either join.
  const receipts = pm ? `UNION ALL
    SELECT m.id, NULL, w.id, m.created_at FROM tasks w
    CROSS JOIN task_group_requests q INDEXED BY task_group_requests_worker ON q.worker_id=w.id AND q.pm_id=w.pm_id AND q.group_id IS NULL
    CROSS JOIN messages m ON m.dedupe_key='pm:'||q.pm_id||':send:'||q.request_id
    WHERE m.worker_id=w.id AND m.conversation_id=w.worker_conversation_id AND m.sender='pm' AND m.kind='text'
      AND EXISTS (SELECT 1 FROM agent_sessions s WHERE s.id=m.session_id AND s.role='worker'
        AND s.worker_id=w.id AND s.conversation_id=m.conversation_id)
      AND json_valid(m.meta) AND (${like("json_extract(m.meta,'$.receipt')", patterns.length)})` : "";
  const ids = db.all<{ id: number; report: number | null }>(
    `WITH tasks AS (SELECT id, pm_id, pm_conversation_id, worker_conversation_id ${tasks}), rounds AS (
       SELECT id,worker_id,row_number() OVER(PARTITION BY worker_id ORDER BY id) report
       FROM messages WHERE ${reportRows} AND worker_id IN (SELECT id FROM tasks)
     )
     SELECT m.id AS id,r.report,w.id worker_id,m.created_at AS created_at FROM rounds r
     CROSS JOIN messages m ON m.id=r.id CROSS JOIN tasks w ON w.id=r.worker_id
     WHERE m.sender='system' AND m.conversation_id=w.pm_conversation_id
       AND ((m.session_id IS NULL AND m.status IS NULL) OR EXISTS (SELECT 1 FROM agent_sessions s
         WHERE s.id=m.session_id AND s.pm_id=w.pm_id AND s.role='pm' AND s.conversation_id=m.conversation_id))
       AND ((${like("m.text", patterns.length)}) OR (${like("json_extract(m.meta,'$.directChatSummary')", patterns.length)}))
     ${receipts}
     ORDER BY created_at DESC, worker_id DESC, 1 DESC LIMIT ?`,
    pmId, HUB_SEARCH_SCAN_MAX_WORKERS, ...patterns, ...patterns, ...(pm ? patterns : []), HUB_SEARCH_SCAN_MAX_MESSAGES);
  for (let i = 0; i < ids.length; i += HUB_SEARCH_MAX_LIMIT) {
    const rows = db.all<Entry>(
      `SELECT m.id, m.worker_id, m.created_at, m.kind, m.status, m.meta, m.dedupe_key,
              CASE WHEN m.kind='worker' THEN m.text ELSE '' END text, w.title, w.status worker_status, w.worker_conversation_id,
              ${ordinaryWorkerSql} ordinary, j.value->>'report' report
       FROM json_each(?) j JOIN messages m ON m.id=j.value->>'id'
       JOIN workers w ON w.id=m.worker_id ORDER BY j.key`,
      JSON.stringify(ids.slice(i, i + HUB_SEARCH_MAX_LIMIT)));
    for (const row of rows) {
      const source = project(row);
      if (source) yield { row, report: row.report, ...source };
    }
  }
}
