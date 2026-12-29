import { constants as C } from "node:sqlite";
import { systemMessageDedupeKey, type SystemMessageMeta } from "../../shared/domain.ts";
import { HUB_SEARCH_WRITE_ROWS } from "../../shared/limits.ts";
import type { Db, Execution } from "../store/db.ts";
import type { Access, Compiler } from "../store/statement-access.ts";

const worker = `JOIN conversations p ON p.id=w.pm_conversation_id AND p.kind='pm' AND p.pm_id=w.pm_id
  JOIN conversations d ON d.id=w.worker_conversation_id AND d.kind='worker' AND d.pm_id=w.pm_id`;

const lookup = new Map([
  ["messages", `SELECT m.sender,m.kind,m.worker_id,m.session_id,m.dedupe_key,
    coalesce((SELECT c.id FROM conversations c WHERE c.id=m.conversation_id AND c.kind='pm'
      AND (m.worker_id IS NULL OR EXISTS(SELECT 1 FROM workers w ${worker} WHERE w.id=m.worker_id AND p.id=c.id))),
      (SELECT p.id FROM workers w ${worker} WHERE d.id=m.conversation_id AND (m.worker_id IS NULL OR m.worker_id=w.id))) owner
    FROM messages m WHERE m.rowid=?`],
  ["workers", `SELECT p.id owner,w.kind FROM workers w ${worker} WHERE w.rowid=?`],
  ["conversations", "SELECT id owner,pm_id FROM conversations WHERE rowid=? AND kind='worker'"],
  ["agent_sessions", `SELECT p.id owner FROM agent_sessions s JOIN workers w ON w.id=s.worker_id ${worker}
    WHERE s.rowid=? AND s.role='worker' AND s.conversation_id=d.id AND (s.pm_id IS NULL OR s.pm_id=p.pm_id)`],
  ["router_items", `SELECT c.id owner FROM router_items r JOIN messages m ON m.id=r.ask_message_id
    JOIN conversations c ON c.id=m.conversation_id AND c.id=r.conversation_id AND c.kind='pm' AND c.pm_id=r.pm_id WHERE r.rowid=?`],
  ["task_group_requests", `SELECT c.id owner FROM task_group_requests q JOIN conversations c ON c.kind='pm' AND c.pm_id=q.pm_id
    LEFT JOIN workers w ON w.id=q.worker_id LEFT JOIN task_groups g ON g.id=q.group_id
    WHERE q.rowid=? AND (q.worker_id IS NULL OR (w.pm_id=q.pm_id AND w.pm_conversation_id=c.id))
      AND (q.group_id IS NULL OR g.pm_id=q.pm_id)`],
]);

type Owner = { owner: number; kind?: string; sender?: string; worker_id?: number | null; dedupe_key?: string };
export type Located = Owner & { id: number; insert: boolean };

function returnedKeys(event: Execution, table: string, access: Access, compiler: Compiler): number[] | undefined {
  // A scalar subquery can report the same origin column while returning a different row.
  if (access.subquery || !compiler.integerIds.has(table)) return;
  const { columns } = access;
  if (new Set(columns.map(c => c.name)).size !== columns.length) return;
  const key = columns.find(c => c.database === "main" && c.table === table && c.column === "id");
  if (!key) return;
  const rows = event.method === "get" ? [event.result] : event.result;
  if (!Array.isArray(rows) || rows.length > HUB_SEARCH_WRITE_ROWS) return;
  return rows.map(row => row?.[key.name]);
}

export function locate(db: Db, compiler: Compiler, event: Execution, access: Access, changes: number) {
  const direct = access.writes.filter(w => !w.indirect);
  const first = direct[0];
  if (!first || changes < 1 || changes > HUB_SEARCH_WRITE_ROWS || event.sql.toUpperCase().includes("REPLACE")) return;
  const { table, op } = first;
  const sql = lookup.get(table);
  if (!sql || direct.some(w => w.table !== table || w.op !== op)) return;
  const insert = op === C.SQLITE_INSERT;
  if (!insert) {
    const identity = compiler.compile(sql).reads;
    if (op !== C.SQLITE_UPDATE || direct.some(w => w.column === "*" || identity.has(table + "." + w.column))) return;
  }
  const ids = event.method === "run"
    ? insert && changes === 1 ? [(event.result as { lastInsertRowid: number }).lastInsertRowid] : undefined
    : returnedKeys(event, table, access, compiler);
  if (ids?.length !== changes || new Set(ids).size !== changes) return;
  const result: Located[] = [];
  for (const id of ids) {
    if (!Number.isSafeInteger(id)) return;
    const rows = db.all<Owner>(sql, id);
    const row = rows[0];
    if (rows.length !== 1 || !row || !Number.isSafeInteger(row.owner)) return;
    result.push({ ...row, id, insert });
  }
  return result;
}

export function outside(db: Db, row: Located, ceiling: number, column: string) {
  // A tool timestamp can still anchor a historical answer with no notification.
  if (row.id <= ceiling) return row.kind === "tool" && !row.insert && column !== "created_at";
  if (row.sender !== "system" || row.kind !== "text") return true;
  if (!row.insert || row.worker_id !== null) return false;
  const source = db.get<{ meta: string; name: string; once: number }>(
    `SELECT m.meta,t.name,t.once FROM messages m JOIN agent_sessions s ON s.id=m.session_id AND s.conversation_id=m.conversation_id
       JOIN conversations c ON c.id=m.conversation_id AND c.kind='pm' AND c.pm_id=s.pm_id
       JOIN triggers t ON t.id=m.meta->>'$.triggerId' AND t.pm_id=c.pm_id
     WHERE m.id=? AND c.id=? AND s.role='pm' AND m.status='queued' AND json_valid(m.meta)`, row.id, row.owner);
  if (!source?.meta) return false;
  const meta = JSON.parse(source.meta) as SystemMessageMeta;
  return meta?.event === "trigger.fire" && Number.isSafeInteger(meta.triggerId) && meta.triggerId > 0
    && Number.isSafeInteger(meta.firedAt) && meta.name === source.name && !!meta.name && meta.internal === undefined
    && (source.once ? meta.once === true : meta.once === undefined) && (meta.catchUp === undefined || typeof meta.catchUp === "boolean")
    && Object.keys(meta).every(k => ["event", "name", "triggerId", "firedAt", "catchUp", "once"].includes(k))
    && row.dedupe_key === systemMessageDedupeKey(row.owner, meta);
}
