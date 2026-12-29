import { constants as C } from "node:sqlite";
import { canTransitionMessage, systemMessageDedupeKey, type MessageStatus, type SystemMessageMeta } from "../../shared/domain.ts";
import { HUB_SEARCH_WRITE_ROWS } from "../../shared/limits.ts";
import type { Db, Execution } from "../store/db.ts";
import type { Access, Compiler } from "../store/statement-access.ts";

const worker = `JOIN conversations p ON p.id=w.pm_conversation_id AND p.kind='pm' AND p.pm_id=w.pm_id
  JOIN conversations d ON d.id=w.worker_conversation_id AND d.kind='worker' AND d.pm_id=w.pm_id`;
const graph = `JOIN conversations c ON c.id=g.conversation_id AND c.kind='pm' AND c.pm_id=g.pm_id
  JOIN projects p ON p.id=g.project_id AND p.pm_id=g.pm_id`;

const lookup = new Map([
  ["task_graphs", `SELECT c.id owner FROM task_graphs g ${graph} WHERE g.rowid=?`],
  ["task_graph_steps", `SELECT c.id owner,s.gate_ask_message_id gate FROM task_graph_steps s
    JOIN task_graphs g ON g.id=s.graph_id ${graph}
    LEFT JOIN messages m ON m.id=s.gate_ask_message_id LEFT JOIN agent_sessions a ON a.id=m.session_id
    WHERE s.rowid=? AND (s.gate_ask_message_id IS NULL OR
      (a.conversation_id=c.id AND a.pm_id=c.pm_id AND a.role='pm' AND m.worker_id IS NULL
       AND m.conversation_id=c.id AND m.kind='text' AND m.sender='agent' AND json_valid(m.meta)
       AND json_type(m.meta,'$.needsUser')='true'
       AND json_type(m.meta,'$.gateRef.graphId')='integer' AND m.meta->>'$.gateRef.graphId'=g.id
       AND json_type(m.meta,'$.gateRef.nodeKey')='text' AND m.meta->>'$.gateRef.nodeKey'=s.node_key))`],
  ["messages", `SELECT m.sender,m.kind,m.worker_id,m.session_id,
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

type Owner = { owner: number; gate?: number | null; kind?: string; sender?: string; worker_id?: number | null };
export type Located = Owner & { id: number; insert: boolean; table: string };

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

export function locate(db: Db, compiler: Compiler, event: Execution, access: Access, changes: number, prior?: Prior) {
  const direct = access.writes.filter(w => w.via === null);
  const first = direct[0];
  if (!first || changes < 1 || changes > HUB_SEARCH_WRITE_ROWS || event.sql.toUpperCase().includes("REPLACE")) return;
  const { table, op } = first;
  const sql = lookup.get(table);
  if (!sql || direct.some(w => w.table !== table || w.op !== op)) return;
  const insert = op === C.SQLITE_INSERT;
  const gate = table === "task_graph_steps" && direct.some(w => w.column === "gate_ask_message_id");
  if ((table === "task_graphs" || table === "task_graph_steps") && changes !== 1) return;
  if (!insert) {
    const identity = compiler.compile(sql).reads;
    if (op !== C.SQLITE_UPDATE || direct.some(w => w.column === "*" ||
        (identity.has(table + "." + w.column) && !(gate && w.column === "gate_ask_message_id")))) return;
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
    if (gate && (prior?.table !== table || prior.id !== id || prior.owner !== row.owner)) return;
    if (!insert && !gate && row.gate === null) return;
    result.push({ ...row, id, insert, table });
  }
  return result;
}

type Reminder = { status: MessageStatus; identity: string };
export type Prior = { id: number; table: "messages"; reminder: Reminder } | { id: number; table: "task_graph_steps"; owner: number };

function reminder(db: Db, id: number): Reminder | undefined {
  const row = db.get<{
    owner: number; session: number; meta: string; name: string; once: number; key: string; status: MessageStatus;
  }>(`SELECT c.id owner,s.id session,m.meta,t.name,t.once,m.dedupe_key key,m.status
      FROM messages m JOIN agent_sessions s ON s.id=m.session_id AND s.conversation_id=m.conversation_id
      JOIN conversations c ON c.id=m.conversation_id AND c.kind='pm' AND c.pm_id=s.pm_id
      JOIN triggers t ON t.id=m.meta->>'$.triggerId' AND t.pm_id=c.pm_id
      WHERE m.id=? AND s.role='pm' AND m.sender='system' AND m.kind='text' AND m.worker_id IS NULL
        AND m.status IN ('queued','delivered','processing','replied') AND json_valid(m.meta)`, id);
  if (!row) return;
  const meta = JSON.parse(row.meta) as SystemMessageMeta & { deliveryConfirmed?: boolean; replyId?: number };
  if (meta?.event !== "trigger.fire" || !Number.isSafeInteger(meta.triggerId) || meta.triggerId <= 0 ||
      !Number.isSafeInteger(meta.firedAt) || meta.name !== row.name || !meta.name || meta.internal !== undefined ||
      (row.once ? meta.once !== true : meta.once !== undefined) || (meta.catchUp !== undefined && typeof meta.catchUp !== "boolean") ||
      meta.deliveryConfirmed !== (row.status === "queued" ? undefined : true) ||
      !Object.keys(meta).every(k => ["event", "name", "triggerId", "firedAt", "catchUp", "once", "deliveryConfirmed", "replyId"].includes(k)) ||
      row.key !== systemMessageDedupeKey(row.owner, meta)) return;
  if (meta.replyId !== undefined && (row.status !== "replied" || !Number.isSafeInteger(meta.replyId) || meta.replyId <= id ||
    !db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND session_id=? AND sender='agent' AND kind='text'",
      meta.replyId, row.owner, row.session))) return;
  return { status: row.status, identity: JSON.stringify([row.owner, row.session, row.key, meta.name, meta.once, meta.catchUp]) };
}

export function priorRow(db: Db, table: Prior["table"], id: number): Prior | undefined {
  if (table === "messages") {
    const before = reminder(db, id);
    return before && { id, table, reminder: before };
  }
  const step = db.get<Owner>(lookup.get(table)!, id);
  return step && { id, table, owner: step.owner };
}

export function messageFloor(db: Db, row: Located, access: Access, prior?: Prior) {
  // A tool timestamp can still anchor a historical answer with no notification.
  if (row.kind === "tool" && !row.insert && !access.writes.some(w => w.column === "created_at")) return Infinity;
  if (row.sender !== "system" || row.kind !== "text") return row.id;
  return ordinaryReminder(db, row, access, prior) ? row.id : -Infinity;
}

function ordinaryReminder(db: Db, row: Located, access: Access, prior?: Prior) {
  if (row.worker_id !== null) return false;
  if (row.insert) return reminder(db, row.id)?.status === "queued";
  if (prior?.table !== "messages" || prior.id !== row.id ||
      access.writes.some(w => !w.via && !["status", "failure_reason", "updated_at", "meta"].includes(w.column))) return false;
  const current = reminder(db, row.id);
  return !!current && prior.reminder.identity === current.identity && canTransitionMessage(prior.reminder.status, current.status);
}
