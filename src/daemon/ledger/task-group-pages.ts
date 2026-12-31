import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { TASK_GROUP_PAGE_BYTES, TASK_GROUP_PAGE_SIZE, TASK_GROUP_REPORT_CHARS, TASK_GROUP_SCAN_ROWS, WORKER_LINE_SUMMARY_CHARS } from "../../shared/limits.ts";
import type { GroupCandidate, GroupEvent, GroupMember, GroupPage, GroupQuery, GroupReport, TaskGroup } from "../../shared/task-groups.ts";
import type { WorkerMessageMeta } from "../../shared/domain.ts";
import { groupQuerySchema } from "../../shared/task-group-input.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import { currentWorkerResult, endStateOf } from "./worker-result.ts";
import { currentReviewFact } from "./review-currency.ts";
import { groupRevision, requireGroup } from "./task-groups.ts";
import { workerRow } from "./workers/ctx.ts";
import { queueWaiting } from "./workers/queue-state.ts";
import { notStarted } from "./workers/text.ts";
import type { WorkersCtx } from "./workers/types.ts";

const secret = randomBytes(32);
const MAX = Number.MAX_SAFE_INTEGER;
export const REPORT = "kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report'";

export function pagination(db: Db, pmId: number, q: GroupQuery, current = groupRevision(db)) {
  const { cursor, limit = TASK_GROUP_PAGE_SIZE, ...scope } = q;
  const sign = (body: string) => createHmac("sha256", secret).update(JSON.stringify([pmId, scope, body])).digest("base64url");
  let revision = current;
  let before = MAX;
  let secondary = MAX;
  if (cursor) {
    const [r, b, s, mac, ...extra] = cursor.split(".");
    const expected = Buffer.from(sign(`${r}.${b}.${s}`));
    const actual = Buffer.from(mac ?? "");
    if (extra.length || actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw fail("invalid", "任务组游标无效，请从第一页重新查询");
    revision = Number(r);
    before = Number(b);
    secondary = Number(s);
  }
  function next(id: number, key = MAX) {
    const body = `${revision}.${id}.${key}`;
    return body + "." + sign(body);
  }
  return { pmId, revision, before, secondary, limit, next };
}

type Window = ReturnType<typeof pagination>;

function search(db: Db, page: Window, name?: string): GroupPage {
  const { pmId, revision, limit, next } = page;
  const items: GroupCandidate[] = [];
  function add(id: number, title: string, status: TaskGroup["status"], matchedName?: string) {
    const recentMember = db.get<{ workerId: number; title: string }>(
      `SELECT w.id workerId,w.title FROM task_group_events e JOIN workers w ON w.id=e.worker_id
       WHERE e.group_id=? AND e.kind='joined' AND e.id<=? AND w.pm_id=? ORDER BY e.id DESC LIMIT 1`, id, revision, pmId);
    items.push({ id, name: title, status, matchedName, recentMember });
  }
  const term = name?.toLowerCase();
  let budget = TASK_GROUP_SCAN_ROWS;
  let bound = page.before;
  let alias = page.secondary;
  while (budget > 0) {
    const candidate = db.get<TaskGroup & { created: number }>(
      `SELECT g.id,status, coalesce((SELECT previous_name FROM task_group_events WHERE group_id=g.id AND kind='renamed' AND id>? ORDER BY id LIMIT 1),g.name) name,
         (SELECT min(id) FROM task_group_events WHERE group_id=g.id) created
       FROM task_groups g JOIN task_group_status USING(id) WHERE pm_id=? AND id<=? ORDER BY id DESC LIMIT 1`, revision, pmId, bound);
    if (!candidate) break;
    const { id, name: atStart, created } = candidate;
    budget--;
    bound = id - 1;
    if (created > revision) continue;
    if (!term || atStart.toLowerCase().includes(term)) add(id, atStart, candidate.status);
    else {
      const aliases = db.all<{ id: number; previous_name: string }>(
        "SELECT id,previous_name FROM task_group_events WHERE group_id=? AND kind='renamed' AND id<=? ORDER BY id DESC LIMIT ?",
        id, Math.min(alias, revision), budget + 1);
      const match = aliases.find(a => a.previous_name.toLowerCase().includes(term));
      if (match) add(id, atStart, candidate.status, match.previous_name);
      else if (aliases.length > budget) return { kind: "groups", pmId, revision, items, next: next(id, aliases[budget]!.id) };
      budget -= aliases.length;
    }
    alias = MAX;
    if (items.length === limit) break;
  }
  const more = db.get("SELECT 1 FROM task_groups WHERE pm_id=? AND id<=? LIMIT 1", pmId, bound);
  return { kind: "groups", pmId, revision, items, next: more ? next(bound) : null };
}

export interface ReportRow { id: number; worker_id: number; conversation_id: number; created_at: number; meta: string }
export const reportColumns = "id,worker_id,conversation_id,created_at,meta";

export function reference(db: Db, row: ReportRow, prior?: number | null): GroupReport {
  const m = JSON.parse(row.meta) as WorkerMessageMeta;
  const group = m.taskGroupAtReport;
  return {
    workerId: row.worker_id, pmConversationId: row.conversation_id, messageId: row.id, createdAt: row.created_at,
    source: group ? { kind: "group", group } : { kind: group === null ? "ungrouped" : "unknown" },
    status: m.status ?? null, summary: m.summary?.slice(0, WORKER_LINE_SUMMARY_CHARS) ?? null,
    reportedCommit: m.reportedCommit ?? null, reportedVerdict: m.reportedVerdict ?? null,
    ...(m.reviewFact ? { reviewFact: currentReviewFact(db, m.reviewFact, row.id) } : {}),
    sourceMessageId: m.sourceMessageId, turnMessageId: m.turnMessageId,
    ...(prior !== undefined ? { beforeJoin: row.id <= (prior ?? 0) } : {}),
  };
}

function original(db: Db, group: TaskGroup, messageId: number, page: Window): GroupPage {
  const { pmId, revision, before } = page;
  const start = before === MAX ? 1 : before;
  const row = db.get<ReportRow & { body: string }>(
    `SELECT ${reportColumns},substr(text,?,?) body FROM messages m WHERE id=? AND ${REPORT}
       AND EXISTS(SELECT 1 FROM workers w WHERE w.id=m.worker_id AND w.pm_id=? AND w.pm_conversation_id=m.conversation_id)
       AND (EXISTS(SELECT 1 FROM task_group_events e WHERE e.group_id=? AND e.kind='report' AND e.message_id=m.id AND e.worker_id=m.worker_id)
         OR EXISTS(SELECT 1 FROM task_group_events e WHERE e.group_id=? AND e.kind='joined' AND e.worker_id=m.worker_id AND e.left_id IS NULL))`,
    start, TASK_GROUP_REPORT_CHARS + 1, messageId, pmId, group.id, group.id);
  if (!row) throw fail("not_found", "未找到本组可见的原汇报，可能已清理");
  const origin = db.get<{ conversationId: number; prior: number | null; joined: number | null }>(
    `SELECT w.worker_conversation_id conversationId,e.message_id prior,e.id joined FROM workers w LEFT JOIN task_group_events e
       ON e.worker_id=w.id AND e.group_id=? AND e.kind='joined' AND e.left_id IS NULL WHERE w.id=? AND w.pm_id=?`, group.id, row.worker_id, pmId)!;
  const chars = [...row.body];
  return { kind: "original", group, pmId, revision,
    ...(start > 1 ? { previous: page.next(Math.max(1, start - TASK_GROUP_REPORT_CHARS)) } : {}),
    items: [{ ...reference(db, row, origin.joined ? origin.prior : undefined),
      workerConversationId: origin.conversationId, text: chars.slice(0, TASK_GROUP_REPORT_CHARS).join("") }],
    next: chars.length > TASK_GROUP_REPORT_CHARS ? page.next(start + TASK_GROUP_REPORT_CHARS) : null };
}

export function reports(db: Db, group: TaskGroup, workerId: number, page: Window): GroupPage {
  const { pmId, revision, before, limit } = page;
  const joined = db.get<{ prior: number | null; conv: number; id: number }>(
    `SELECT e.id,e.message_id prior,w.pm_conversation_id conv FROM task_group_events e JOIN workers w ON w.id=e.worker_id
     WHERE e.group_id=? AND e.worker_id=? AND w.pm_id=? AND e.kind='joined' AND e.left_id IS NULL`, group.id, workerId, pmId);
  if (!joined || joined.id > revision) throw fail("conflict", "该成员归属已变，请刷新任务组");
  const rows = db.all<ReportRow>(`SELECT ${reportColumns} FROM messages WHERE worker_id=? AND conversation_id=? AND ${REPORT}
    AND id<? ORDER BY id DESC LIMIT ?`, workerId, joined.conv, before, limit + 1);
  return { kind: "reports", group, workerId, pmId, revision, items: rows.slice(0, limit).map(r => reference(db, r, joined.prior)),
    next: rows.length > limit ? page.next(rows[limit - 1]!.id) : null };
}

export function history(db: Db, group: TaskGroup, page: Window): GroupPage {
  const { pmId, revision, before, limit } = page;
  const rows = db.all<GroupEvent>(`SELECT id eventId,group_id groupId,kind,at,worker_id workerId,other_group_id otherGroupId,
    previous_name previousName,name,legacy_label legacyLabel,CASE WHEN kind='report' THEN message_id END messageId FROM task_group_events
    WHERE group_id=? AND id<=? ORDER BY id DESC LIMIT ?`, group.id, Math.min(revision, before - 1), limit + 1);
  const items = rows.slice(0, limit);
  for (const event of items) {
    if (event.kind !== "report") continue;
    const row = db.get<ReportRow>(`SELECT ${reportColumns} FROM messages WHERE id=? AND worker_id=? AND ${REPORT}
      AND conversation_id=(SELECT pm_conversation_id FROM workers WHERE id=? AND pm_id=?)`, event.messageId, event.workerId, event.workerId, pmId);
    event.report = row ? reference(db, row) : null;
  }
  return { kind: "history", group, pmId, revision, items, next: rows.length > limit ? page.next(items.at(-1)!.eventId) : null };
}

interface MemberKey { workerId: number; joinedEventId: number; prior: number | null; endedAt: number | null }

export function member(w: WorkersCtx, row: MemberKey, groupId: number, revision: number): GroupMember {
  const { workerId, joinedEventId, endedAt, prior } = row;
  const worker = workerRow(w, workerId)!;
  const result = currentWorkerResult(w.db, workerId);
  const session = worker.status === "ended" ? null : w.sessions.currentSession(worker.worker_conversation_id);
  const queued = worker.status === "open" && queueWaiting(w.db, workerId);
  // A later page can still contain a member who has since reported in another group.
  const latest = w.db.get<ReportRow>(`SELECT ${reportColumns} FROM messages
    WHERE id=coalesce((SELECT message_id FROM task_group_events WHERE group_id=? AND worker_id=? AND kind='report'
      AND id>? AND id<=? ORDER BY id DESC LIMIT 1),?) AND worker_id=? AND conversation_id=? AND ${REPORT}`,
    groupId, workerId, joinedEventId, revision, prior, workerId, worker.pm_conversation_id);
  return {
    ...(worker.status === "ended" ? { outcome: result.outcome, endState: endStateOf(w.db, workerId, result) } : {}),
    ...(result.failure ? { failure: result.failure } : {}),
    workerId, joinedEventId, endedAt, conversationId: worker.worker_conversation_id, title: worker.title,
    status: worker.status === "ended" ? "ended" : "open",
    roleId: worker.role_id, roleRevision: worker.role_revision,
    roleName: worker.role_id ? w.db.get<{ name: string }>("SELECT name FROM worker_roles WHERE id=?", worker.role_id)?.name ?? null : null,
    activity: session ? w.sessions.liveOf(session.id).activity : null,
    preparing: worker.status === "open" && notStarted(worker) && !queued,
    ...(queued ? { queued: true as const } : {}),
    sandboxApprovalPending: worker.status === "open" && w.sandboxApprovals.isPendingForWorker(workerId),
    purgedAt: w.db.get<{ purged_at: number }>("SELECT purged_at FROM conversation_purges WHERE conversation_id=?", worker.worker_conversation_id)?.purged_at ?? null,
    latestReport: latest ? reference(w.db, latest, prior) : null,
  };
}

function memberKeys(db: Db, groupId: number, section: GroupQuery["section"], page: Window) {
  const { pmId, revision, before, secondary } = page;
  const budget = TASK_GROUP_SCAN_ROWS + 1;
  if (!section) {
    return db.all<MemberKey & { position: number; matches: number }>(
      `SELECT e.worker_id workerId,e.id joinedEventId,e.message_id prior,we.ended_at endedAt,e.id position,
        (e.id<=? AND (e.left_id IS NULL OR e.left_id>?)) matches
       FROM task_group_events e JOIN workers w ON w.id=e.worker_id AND w.pm_id=? LEFT JOIN worker_endings we ON we.worker_id=e.worker_id
       WHERE e.group_id=? AND e.kind='joined' AND (e.worker_id,e.id)<(?,?)
       ORDER BY e.worker_id DESC,e.id DESC LIMIT ?`, revision, revision, pmId, groupId, before, secondary, budget);
  }
  // Bound work even for a sparse section, using the existing PM open and ending indexes.
  const candidates = section === "history"
    ? "SELECT worker_id,ended_at FROM worker_endings WHERE pm_id=? AND (ended_at,worker_id)<(?,?) ORDER BY ended_at DESC,worker_id DESC LIMIT ?"
    : "SELECT id worker_id,NULL ended_at FROM workers WHERE pm_id=? AND status='open' AND id<? ORDER BY id DESC LIMIT ?";
  return db.all<MemberKey & { position: number; matches: number }>(
    `WITH candidates AS MATERIALIZED (${candidates})
     SELECT c.worker_id workerId,c.ended_at endedAt,coalesce(c.ended_at,0) position,e.id joinedEventId,e.message_id prior,
       (e.id IS NOT NULL) matches
     FROM candidates c LEFT JOIN task_group_events e
       ON e.group_id=? AND e.worker_id=c.worker_id AND e.kind='joined' AND e.left_id IS NULL
     ORDER BY c.ended_at DESC,c.worker_id DESC`, pmId, ...(section === "history" ? [secondary] : []), before, budget, groupId);
}

function members(w: WorkersCtx, group: TaskGroup, section: GroupQuery["section"], page: Window): GroupPage {
  const { pmId, revision, limit } = page;
  const db = w.db;
  if (section && db.get("SELECT 1 FROM task_group_events WHERE group_id=? AND kind IN ('joined','left','ended') AND id>? LIMIT 1", group.id, revision)) {
    throw fail("conflict", "任务组成员分区已过期，请从第一页重新查询");
  }
  const rows = memberKeys(db, group.id, section, page);
  const items: GroupMember[] = [];
  let i = 0;
  while (i < Math.min(rows.length, TASK_GROUP_SCAN_ROWS)) {
    const row = rows[i]!;
    if (row.matches && items.length === limit) break;
    if (row.matches) items.push(member(w, row, group.id, revision));
    i++;
  }
  const last = rows[i - 1];
  return { kind: "members", group, pmId, revision, section, items,
    next: last && i < rows.length ? page.next(last.workerId, last.position) : null };
}

export function taskGroupPage(w: WorkersCtx, pmId: number, query: GroupQuery): GroupPage {
  const parsed = groupQuerySchema.safeParse(query);
  if (!parsed.success) throw fail("invalid", "任务组查询参数或游标无效");
  const q = parsed.data;
  const db = w.db;
  if (!db.get("SELECT 1 FROM pms WHERE id=?", pmId)) throw fail("not_found", "没有该项目经理");
  const page = pagination(db, pmId, q);
  const group = q.groupId === undefined ? null : requireGroup(db, pmId, q.groupId, true);
  const result = !group ? search(db, page, q.name)
    : q.messageId ? original(db, group, q.messageId, page)
    : q.workerId ? reports(db, group, q.workerId, page)
    : q.history ? history(db, group, page)
    : members(w, group, q.section, page);
  if (Buffer.byteLength(JSON.stringify(result)) > TASK_GROUP_PAGE_BYTES && page.limit > 1) {
    return taskGroupPage(w, pmId, { ...query, limit: Math.floor(page.limit / 2) });
  }
  return result;
}
