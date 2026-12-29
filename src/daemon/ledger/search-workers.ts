import { workerMessageDedupeKey, type Message, type WorkerMessageMeta } from "../../shared/domain.ts";
import { HUB_SEARCH_READ_BATCH } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { parseMessageMeta, type MessageDbRow, type WorkerDbRow } from "./rows.ts";
import { delivered, searchableAttachmentText } from "./search-chat.ts";
import { readReport, reportRows } from "./worker-report-read.ts";

type Task = Pick<WorkerDbRow, "id" | "title" | "task" | "status" | "created_at">;
type Entry = Pick<MessageDbRow, "id" | "kind" | "text" | "meta" | "dedupe_key" | "created_at"> & Pick<WorkerDbRow, "title" | "worker_conversation_id"> & {
  worker_id: number;
  status: Message["status"];
  ordinary: number;
  report: number | null;
};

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
  return lines.join("\n");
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

export function* tasks(db: Db, conversation: number, ceiling: number, only?: number) {
  let previous = (only ?? 1) - 1;
  while (previous < ceiling) {
    const rows = db.all<{ id: number }>(
      `SELECT id FROM workers WHERE kind='task' AND pm_conversation_id=?
        AND pm_id=(SELECT pm_id FROM conversations WHERE id=? AND kind='pm')
        AND id>? AND id<=? ORDER BY id LIMIT ?`, conversation, conversation, previous, only ?? ceiling, HUB_SEARCH_READ_BATCH);
    if (!rows.length) break;
    for (const { id } of rows) {
      const worker = db.get<Task>("SELECT id,title,task,status,created_at FROM workers WHERE id=?", id)!;
      yield { ...worker, task: searchableAttachmentText(worker.task) };
      previous = id;
    }
    if (only) break;
  }
}

function workerMessage(db: Db, worker: number, id: number, report: number | null) {
  const origin = report === null
    ? `m.conversation_id=w.worker_conversation_id AND m.sender='pm' AND m.kind='text'
       AND EXISTS (SELECT 1 FROM agent_sessions s WHERE s.id=m.session_id AND s.role='worker'
         AND s.worker_id=w.id AND s.conversation_id=m.conversation_id)
       AND EXISTS (SELECT 1 FROM task_group_requests q WHERE q.worker_id=w.id AND q.pm_id=w.pm_id AND q.group_id IS NULL
         AND m.dedupe_key='pm:'||q.pm_id||':send:'||q.request_id)`
    : `m.sender='system' AND m.conversation_id=w.pm_conversation_id
       AND ((m.session_id IS NULL AND m.status IS NULL) OR EXISTS (SELECT 1 FROM agent_sessions s
         WHERE s.id=m.session_id AND s.pm_id=w.pm_id AND s.role='pm' AND s.conversation_id=m.conversation_id))`;
  const row = db.get<Entry>(
    `SELECT m.id, m.worker_id, m.created_at, m.kind, m.status, m.meta, m.dedupe_key,
            CASE WHEN m.kind='worker' THEN m.text ELSE '' END text, w.title, w.worker_conversation_id,
            ${ordinaryWorkerSql} ordinary, ? report
     FROM messages m JOIN workers w ON w.id=m.worker_id WHERE m.id=? AND w.id=? AND ${origin}`, report, id, worker);
  const source = row && project(row);
  if (row && source) return { id, at: row.created_at, report, ...source };
}

export function* workerMessages(db: Db, worker: number, pm: boolean, ceiling: number, only?: number) {
  let previous = (only ?? 1) - 1;
  // Count hidden reports too, so round numbers agree with worker show.
  let round = only ? db.get<{ n: number }>(
    `SELECT count(*) n FROM messages WHERE worker_id=? AND id<? AND ${reportRows}`, worker, only)!.n : 0;
  while (previous < ceiling) {
    const reports = db.all<{ id: number }>(
      `SELECT id FROM messages WHERE worker_id=? AND id>? AND id<=? AND ${reportRows} ORDER BY id LIMIT ?`,
      worker, previous, only ?? ceiling, HUB_SEARCH_READ_BATCH);
    if (!reports.length) break;
    for (const { id } of reports) {
      yield workerMessage(db, worker, id, ++round);
      previous = id;
    }
    if (only) return;
  }
  if (!pm) return;
  if (only) {
    yield workerMessage(db, worker, only, null);
    return;
  }
  let key = "";
  for (;;) {
    const receipts = db.all<{ request_id: string; id: number | null }>(
      `SELECT q.request_id, m.id FROM task_group_requests q
       LEFT JOIN messages m ON m.dedupe_key='pm:'||q.pm_id||':send:'||q.request_id
       WHERE q.worker_id=? AND q.group_id IS NULL AND q.request_id>? ORDER BY q.request_id LIMIT ?`,
      worker, key, HUB_SEARCH_READ_BATCH);
    if (!receipts.length) return;
    for (const { request_id, id } of receipts) {
      key = request_id;
      yield id && id <= ceiling ? workerMessage(db, worker, id, null) : undefined;
    }
  }
}
