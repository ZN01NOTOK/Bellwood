import { LIVE_MEMBER } from "./group-status.ts";
import { z } from "zod";
import { MAX_WORKER_TITLE_CHARS, TASK_GROUP_CURSOR_MAX, TASK_GROUP_PAGE_BYTES, TASK_GROUP_PAGE_SIZE } from "../../shared/limits.ts";
import type { GroupCandidate, WorkerFailure, WorkPage, WorkQuery } from "../../shared/task-groups.ts";
import type { Db, SqlValue } from "../store/db.ts";
import { FEED_CTE, feedItems, type FeedRow } from "./completed-work.ts";
import { fail } from "./context.ts";
import { history, member, pagination, reference, REPORT, reportColumns, reports, type ReportRow } from "./task-group-pages.ts";
import { currentGroup, graphWorkerSql, groupRevision, requireGroup } from "./task-groups.ts";
import type { WorkersCtx } from "./workers/types.ts";

const id = z.number().int().positive().safe();
const schema = z.object({
  window: z.enum(["idle", "completed", "recent", "workers", "groups", "members", "activity", "reports"]),
  groupId: id.optional(), workerId: id.optional(), section: z.enum(["active", "history"]).optional(),
  search: z.string().trim().min(1).max(MAX_WORKER_TITLE_CHARS * 2).optional(),
  limit: id.max(TASK_GROUP_PAGE_SIZE).optional(), cursor: z.string().max(TASK_GROUP_CURSOR_MAX).min(1).optional(),
  around: z.string().regex(/^(?:(?:worker|graph|group|event|report):[1-9]\d{0,15})(?:,(?:worker|graph|group|event|report):[1-9]\d{0,15}){0,2}$/).optional(),
}).strict().refine(q =>
  (!!q.groupId === ["members", "activity", "reports"].includes(q.window)) &&
  (!!q.workerId === (q.window === "reports")) && (!!q.section === (q.window === "members")) &&
  (!!q.search === (q.window === "workers" || q.window === "groups")) && !(q.cursor && q.around));

type Query = z.infer<typeof schema>;

function source(db: Db, pm: number, q: Query): [string, string, SqlValue[]] {
  const term = q.search?.toLowerCase();
  switch (q.window) {
    case "idle":
      return [`SELECT id,name,'group:'||id anchor FROM task_groups g JOIN task_group_status USING(id) WHERE pm_id=? AND status='open'
        AND NOT EXISTS(${LIVE_MEMBER})`, "id DESC", [pm]];
    case "completed": case "recent": {
      const project = db.get<{ id: number }>("SELECT id FROM projects WHERE pm_id=?", pm)?.id ?? -1;
      return [`${FEED_CTE} SELECT *,kind||':'||id anchor FROM feed WHERE
        (kind='graph' OR NOT EXISTS(SELECT 1 FROM workers WHERE id=feed.id AND ${graphWorkerSql("workers")}))
        ${q.window === "recent" ? "AND raw_status!='side_chat'" : ""}`,
        "finished_at DESC,kind DESC,id DESC", [project, project, project, pm]];
    }
    case "groups": {
      const exact = /^g\d+$/.test(term!) ? Number(term!.slice(1)) : 0;
      return [`SELECT g.id,g.name,'group:'||g.id anchor,
        CASE WHEN g.id=? THEN 1 ELSE 0 END priority,
        (SELECT max(id) FROM task_group_events WHERE group_id=g.id) lastEvent,
        CASE WHEN NOT instr(casefold(g.name),?) THEN (SELECT previous_name FROM task_group_events
          WHERE group_id=g.id AND kind='renamed' AND instr(casefold(previous_name),?) ORDER BY id DESC LIMIT 1) END matchedName
        FROM task_groups g WHERE pm_id=? AND (priority OR instr(casefold(g.name),?) OR matchedName IS NOT NULL)`,
        "priority DESC,lastEvent DESC,id DESC", [exact, term!, term!, pm, term!]];
    }
    case "workers": {
      const exact = /^#\d+$/.test(term!);
      return [`SELECT w.id workerId,'worker:'||w.id anchor,we.ended_at endedAt,l.worker_group workerGroup,
        coalesce(e.id,0) joinedEventId,e.message_id prior
        FROM workers w LEFT JOIN worker_endings we ON we.worker_id=w.id
        LEFT JOIN worker_group_labels l ON l.worker_id=w.id
        LEFT JOIN task_group_events e ON e.worker_id=w.id AND e.kind='joined' AND e.left_id IS NULL
        WHERE w.pm_id=? AND w.kind='task' AND NOT ${graphWorkerSql("w")}
          AND ${exact ? "w.id=?" : "(instr(casefold(w.title),?) OR instr(casefold(coalesce(l.worker_group,'')),?))"}`,
        "workerId DESC", [pm, ...exact ? [Number(term!.slice(1))] : [term!, term!]]];
    }
    case "members":
      return [`SELECT e.worker_id workerId,'worker:'||e.worker_id anchor,e.id joinedEventId,e.message_id prior,we.ended_at endedAt
        FROM task_group_events e JOIN workers w ON w.id=e.worker_id LEFT JOIN worker_endings we ON we.worker_id=w.id
        WHERE w.pm_id=? AND e.group_id=? AND e.kind='joined' AND e.left_id IS NULL AND w.status=?`,
        "endedAt DESC,workerId DESC", [pm, q.groupId!, q.section === "active" ? "open" : "ended"]];
    case "activity":
      return ["SELECT id,'event:'||id anchor FROM task_group_events WHERE group_id=?", "id DESC", [q.groupId!]];
    case "reports":
      if (!db.get("SELECT 1 FROM task_group_events WHERE group_id=? AND worker_id=? AND kind='joined' AND left_id IS NULL", q.groupId!, q.workerId!)) {
        throw fail("not_found", "成员已离组");
      }
      return [`SELECT id,'report:'||id anchor FROM messages WHERE worker_id=? AND ${REPORT}
        AND conversation_id=(SELECT pm_conversation_id FROM workers WHERE id=? AND pm_id=?)`, "id DESC", [q.workerId!, q.workerId!, pm]];
  }
}

function failure(db: Db, pm: number, worker: number) {
  const row = db.get<{ event: WorkerFailure | "report" }>(
    `SELECT json_extract(meta,'$.event') event FROM messages WHERE worker_id=? AND kind='worker' AND json_valid(meta)
       AND json_extract(meta,'$.event') IN ('turn_failed','worktree_failed','report')
       AND conversation_id=(SELECT pm_conversation_id FROM workers WHERE id=? AND pm_id=?) ORDER BY id DESC LIMIT 1`,
    worker, worker, pm);
  return row?.event === "report" ? undefined : row?.event;
}

function latest(db: Db, pm: number, worker: number) {
  const row = db.get<ReportRow>(`SELECT ${reportColumns} FROM messages WHERE worker_id=? AND ${REPORT}
    AND conversation_id=(SELECT pm_conversation_id FROM workers WHERE id=? AND pm_id=?) ORDER BY id DESC LIMIT 1`, worker, worker, pm);
  return row ? reference(db, row) : null;
}

type Row = FeedRow & Parameters<typeof member>[1] & { name: string; matchedName: string | null; workerGroup: string | null };

function hydrate(w: WorkersCtx, q: Query, p: ReturnType<typeof pagination>, rows: Row[]): WorkPage {
  const { db } = w;
  const { pmId, revision } = p;
  const base = { pmId, revision, next: null };
  switch (q.window) {
    case "completed": case "recent":
      return { ...base, kind: "completed", items: feedItems(db, rows).map(i => i.kind === "graph" ? i :
        { ...i, failure: failure(db, pmId, i.workerId), latestReport: latest(db, pmId, i.workerId) }) };
    case "idle": return { ...base, kind: "groups", items: rows.map(({ id, name }) => ({ id, name })) };
    case "groups":
      return { ...base, kind: "groups", items: rows.map(({ id, name, matchedName }) => ({
        id, name, matchedName: matchedName ?? undefined,
        recentMember: db.get<GroupCandidate["recentMember"]>(`SELECT w.id workerId,w.title FROM task_group_events e
          JOIN workers w ON w.id=e.worker_id WHERE e.group_id=? AND e.kind='joined' AND w.pm_id=? ORDER BY e.id DESC LIMIT 1`, id, pmId),
      })) };
    case "workers":
      return { ...base, kind: "workers", items: rows.map(row => {
        const taskGroup = currentGroup(db, row.workerId);
        const m = member(w, row, taskGroup?.id ?? 0, revision);
        return { ...m, failure: failure(db, pmId, row.workerId), taskGroup, workerGroup: row.workerGroup ?? undefined, latestReport: taskGroup ? m.latestReport : latest(db, pmId, row.workerId) };
      }) };
    case "members":
      return { ...base, kind: "members", group: requireGroup(db, pmId, q.groupId!), section: q.section,
        items: rows.map(row => ({ ...member(w, row, q.groupId!, revision), failure: failure(db, pmId, row.workerId) })) };
    case "activity": case "reports": {
      const group = requireGroup(db, pmId, q.groupId!);
      const page = { ...p, before: rows.length ? rows[0]!.id + 1 : 1 };
      return q.window === "activity" ? history(db, group, page) : reports(db, group, q.workerId!, page);
    }
  }
}

export function workWindow(w: WorkersCtx, pmId: number, query: WorkQuery): WorkPage {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw fail("invalid", "工作查询参数无效");
  const { db } = w;
  const { around, ...q } = parsed.data;
  if (!db.get("SELECT 1 FROM pms WHERE id=?", pmId)) throw fail("not_found", "没有该项目经理");
  if (q.groupId) requireGroup(db, pmId, q.groupId);
  const [sql, order, args] = source(db, pmId, q);
  const [key, next, prev] = around?.split(",") ?? [];
  const { total, position } = !key ? db.get<{ total: number; position: null }>(
    `SELECT count(*) total,NULL position FROM (${sql})`, ...args)! : db.get<{ total: number; position: number | null }>(
    `SELECT count(*) total,coalesce(max(n) FILTER (WHERE anchor=?),max(n) FILTER (WHERE anchor=?),max(n) FILTER (WHERE anchor=?)) position FROM
       (SELECT anchor,row_number() OVER (ORDER BY ${order})-1 n FROM (${sql}))`, key ?? "", next ?? "", prev ?? "", ...args)!;
  const revision = groupRevision(db) + (q.window === "idle" ? db.get<{ n: number }>(
    "SELECT coalesce(sum(status_changes),0) n FROM task_groups JOIN task_group_status USING(id) WHERE pm_id=?", pmId)!.n : 0);
  const p = pagination(db, pmId, q, revision);
  if (p.revision !== revision || (q.cursor && p.secondary !== total)) throw fail("conflict", "工作列表已更新");
  // Negative offsets identify the exclusive end for backward reads, including a short first page.
  const reverse = !!q.cursor && p.before < 0;
  const end = reverse ? -p.before : total;
  let start = q.cursor ? (reverse ? Math.max(0, end - p.limit) : p.before) : Math.max(0, Math.min(total - p.limit, (position ?? 0) - Math.floor(p.limit / 2)));
  const rows = db.all<Row>(`SELECT * FROM (${sql}) ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, Math.min(end - start, p.limit), start);
  let result = hydrate(w, q, { ...p, limit: rows.length }, rows);
  while (rows.length > 1 && Buffer.byteLength(JSON.stringify(result)) > TASK_GROUP_PAGE_BYTES - TASK_GROUP_CURSOR_MAX * 2) {
    const size = Math.floor(rows.length / 2);
    if (reverse || (position != null && position >= start + size)) {
      rows.splice(0, size);
      start += size;
    } else rows.splice(size);
    result = hydrate(w, q, { ...p, limit: rows.length }, rows);
  }
  result.total = total;
  result.previous = start > 0 ? p.next(-start, total) : null;
  result.next = start + rows.length < total ? p.next(start + rows.length, total) : null;
  return result;
}
