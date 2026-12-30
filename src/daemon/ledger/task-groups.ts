import { assertOwnerTurn } from "./search-grant.ts";
import { graphWorkerSql, assertOpen, changeStatus, idleChanges, markLastEnd } from "./group-status.ts";
import { assertWorkCaller, loadRequest, priorReceipt } from "./work-requests.ts";
import type { AgentSessionRow } from "../../shared/domain.ts";
import type { GroupEdit, GroupReceipt, TaskGroup } from "../../shared/task-groups.ts";
import type { HubArgs, HubResult } from "../../shared/hub.ts";
import { groupEditSchema, groupStartSchema, requestId } from "../../shared/task-group-input.ts";
import { CODE_TRIGGER_PREFIX, type Db } from "../store/index.ts";
import { fail, type Pending } from "./context.ts";
import { toProject, toWorkerRecord, type ProjectDbRow } from "./rows.ts";
import { workerRow } from "./workers/ctx.ts";
import type { WorkersCtx } from "./workers/types.ts";

const events = ["INSERT", "UPDATE OF active_worker_id,worker_ids_json"] as const;
const definitions = events.map(event => {
  const name = CODE_TRIGGER_PREFIX + "graph_evidence_" + (event === "INSERT" ? "insert" : "update");
  const sql = `CREATE TRIGGER ${name} AFTER ${event} ON task_graph_steps BEGIN
        INSERT OR IGNORE INTO graph_worker_evidence(worker_id)
        SELECT id FROM workers WHERE id=NEW.active_worker_id OR id IN
          (SELECT value FROM json_each(CASE WHEN json_valid(NEW.worker_ids_json) THEN NEW.worker_ids_json ELSE '[]' END));
      END`;
  return { name, sql };
});

// A graph can age out while its Workers still exist.
export function installGraphEvidence(db: Db) {
  for (const { name, sql } of definitions) db.exec(`DROP TRIGGER IF EXISTS ${name};\n      ${sql};`);
}

export function emptyGraphEvidence(db: Db, stepId: number, source: string) {
  const definition = definitions.find(d => d.name === source);
  return !!definition && !!db.get(
    `SELECT 1 FROM task_graph_steps WHERE id=? AND active_worker_id IS NULL AND worker_ids_json='[]'
       AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=? AND sql=?)`, stepId, source, definition.sql);
}

export function requireGroup(db: Db, pmId: number, id: number, withStatus = false) {
  const row = db.get<TaskGroup>(`SELECT id,name${withStatus ? ",status" : ""} FROM task_groups JOIN task_group_status USING(id) WHERE pm_id=? AND id=?`, pmId, id);
  if (!row) throw fail("not_found", `当前项目没有任务组 G${id}`);
  return row;
}

export function currentGroup(db: Db, workerId: number): TaskGroup | undefined {
  return db.get<TaskGroup>(`SELECT g.id,g.name FROM task_group_events e JOIN task_groups g ON g.id=e.group_id
    JOIN workers w ON w.id=e.worker_id AND w.pm_id=g.pm_id WHERE e.worker_id=? AND e.kind='joined' AND e.left_id IS NULL`, workerId);
}

export function groupRevision(db: Db): number {
  return db.get<{ r: number }>("SELECT coalesce(max(id),0) r FROM task_group_events")!.r;
}

function isGroupStart(a: HubArgs<"worker.start">) {
  return a.newGroup !== undefined || a.groupId !== undefined || a.include !== undefined;
}

export function needsStartReceipt(a: HubArgs<"worker.start">) {
  return isGroupStart(a) || a.requestId !== undefined || a.search === true || a.slot !== undefined;
}

interface ChangePlan {
  group: TaskGroup;
  project: ProjectDbRow;
  changed: number[];
  request?: ReturnType<typeof loadRequest>;
  from?: number;
}

function requireProject(w: Pick<WorkersCtx, "persona" | "projects">, pmId: number) {
  w.persona.assertPmNotArchived(pmId);
  const project = w.projects.activeProjectOf(pmId);
  if (!project) throw fail("not_found", "当前项目不存在");
  return project;
}

function targetGroup(db: Db, pmId: number, args: GroupEdit) {
  if (args.groupId !== undefined) return requireGroup(db, pmId, args.groupId);
  const id = db.run("INSERT INTO task_groups(pm_id,name) VALUES(?,?)", pmId, args.newGroup!).lastInsertRowid;
  return { id, name: args.newGroup! };
}

function join(db: Db, group: TaskGroup, workerId: number, at: number, from?: number) {
  if (db.get("SELECT 1 FROM workers WHERE id=? AND status='open'", workerId)) {
    assertOpen(db, group.id);
    db.run("UPDATE task_group_status SET reminder_worker_id=NULL WHERE id=?", group.id);
  }
  db.run(`INSERT INTO task_group_events(group_id,kind,at,worker_id,other_group_id,name,legacy_label,message_id)
    VALUES(?,'joined',?,?,?,?,(SELECT worker_group FROM worker_group_labels WHERE worker_id=?),
     (SELECT id FROM messages WHERE worker_id=? AND kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report' ORDER BY id DESC LIMIT 1))`,
    group.id, at, workerId, from ?? null, group.name, workerId, workerId);
  db.run("DELETE FROM worker_group_labels WHERE worker_id=?", workerId);
}

function requireMember(db: Db, project: ProjectDbRow, id: number, endedOnly: boolean) {
  const worker = db.get<{ kind: string; status: string; graph: number }>(
    `SELECT kind,status,${graphWorkerSql("w")} graph
     FROM workers w WHERE id=? AND pm_id=? AND project_id=?`, id, project.pm_id, project.id);
  if (!worker) throw fail("not_found", `当前项目找不到 Worker #${id}`);
  if (worker.kind !== "task" || worker.graph) throw fail("conflict", `#${id} 是侧聊或有任务图记录，不能归组`);
  if (endedOnly && worker.status !== "ended") throw fail("conflict", `--include 只能纳入已收工者，#${id} 还没收工`);
}

function organize(w: WorkersCtx, plan: ChangePlan, ids: number[], remove: boolean, endedOnly: boolean) {
  const { db } = w;
  const { group, from, project } = plan;
  if (from) requireGroup(db, project.pm_id, from);
  const at = w.now();
  for (const id of ids) {
    requireMember(db, project, id, endedOnly);
    const current = currentGroup(db, id)?.id;
    if (remove ? !current : current === group.id) continue;
    if (current !== (remove ? group.id : from)) {
      throw fail("conflict", `#${id} 当前${current ? "在 G" + current : "未分组"}，请核对原组后再操作（移组用 --from）`);
    }
    if (current) {
      const left = db.run("INSERT INTO task_group_events(group_id,kind,at,worker_id,other_group_id) VALUES(?,'left',?,?,?)",
        current, at, id, remove ? null : group.id).lastInsertRowid;
      if (db.run("UPDATE task_group_events SET left_id=? WHERE group_id=? AND worker_id=? AND kind='joined' AND left_id IS NULL",
        left, current, id).changes !== 1) throw fail("conflict", "原归属已变，请刷新");
    }
    if (!remove) join(db, group, id, at, from);
    plan.changed.push(id);
  }
}

function publish(w: WorkersCtx, p: Pending, plan: ChangePlan, workerId?: number) {
  const { request, group, project, from, changed } = plan;
  request?.commit(group.id, workerId ?? null);
  const current = changed.length ? currentGroup(w.db, changed[0]!) ?? null : group;
  const hasOpen = !!w.db.get("SELECT 1 FROM task_groups JOIN task_group_status USING(id) WHERE pm_id=? AND status='open'", project.pm_id);
  const groupIds = from ? [from, group.id] : [group.id];
  const taskGroupsChanged = { current, hasOpen, revision: groupRevision(w.db), groupIds, workerIds: changed,
    idleChanges: idleChanges(w.db, project.pm_id, groupIds) };
  p.changes.push({ type: "project.updated", data: { project: toProject(project), taskGroupsChanged } });
}

export function setGroupIn(w: WorkersCtx, p: Pending, pmId: number, raw: GroupEdit): HubResult<"group.set"> {
  const parsed = groupEditSchema.safeParse(raw);
  if (!parsed.success) throw fail("invalid", parsed.error.issues[0]!.message);
  const args = parsed.data;
  const project = requireProject(w, pmId);
  const request = args.requestId ? loadRequest(w.db, pmId, "group.set", { ...args, requestId: args.requestId }) : undefined;
  const priorId = request?.prior?.group_id;
  if (priorId === null) throw fail("conflict", "请核对 --request-id");
  const group = priorId === undefined ? targetGroup(w.db, pmId, args) : requireGroup(w.db, pmId, priorId);
  const plan: ChangePlan = { group, project, changed: [], from: args.fromGroupId, request };
  if (args.status) {
    const changed = !request?.prior && changeStatus(w.db, group, args.status);
    if (changed) publish(w, p, plan);
    else if (!request?.prior) request?.commit(group.id, null);
    const row = w.db.get<{ status: "open" | "closed" }>("SELECT status FROM task_group_status WHERE id=?", group.id)!;
    const data = { group: { ...group, status: row.status }, changed, workerIds: [], replayed: !!request?.prior, requestId: args.requestId };
    return { data, text: `G${group.id} ${group.name}：当前${row.status === "closed" ? "已收工" : "未收工"}，请求号 ${args.requestId}` };
  }
  const renamed = args.name !== undefined && args.name !== group.name;
  if (renamed) {
    w.db.run("INSERT INTO task_group_events(group_id,kind,at,previous_name,name) VALUES(?,'renamed',?,?,?)", group.id, w.now(), group.name, args.name!);
    group.name = args.name!;
    w.db.run("UPDATE task_groups SET name=? WHERE id=? AND pm_id=?", group.name, group.id, pmId);
  } else if (!request?.prior) organize(w, plan, args.add ?? args.remove ?? [], !!args.remove, false);
  const changed = renamed || plan.changed.length > 0;
  if (changed) publish(w, p, plan);
  const data: GroupReceipt = { group, changed, workerIds: plan.changed, replayed: !!request?.prior, requestId: args.requestId };
  const note = changed ? renamed ? "已改名" : `${args.remove ? "已移出" : "已纳入"} #${plan.changed.join("、#")}` : "未重复变更";
  return { data, text: `G${group.id} ${group.name}：${note}` };
}

export function prepareWorkStart(w: WorkersCtx, p: Pending, project: ProjectDbRow, args: HubArgs<"worker.start">) {
  const a = parseWorkStart(args);
  const request = loadRequest(w.db, project.pm_id, "worker.start", { ...args, ...a, confirmStart: undefined, turnId: undefined });
  const included = a.include ?? [];
  if (request.prior) {
    const { worker_id: workerId, group_id: groupId } = request.prior;
    if (workerId === null || (groupId !== null) !== isGroupStart(a)) throw fail("conflict", "请核对 --request-id");
    if (groupId !== null) requireGroup(w.db, project.pm_id, groupId);
    const worker = workerRow(w, workerId);
    if (worker?.kind !== "task" || worker.project_id !== project.id || worker.pm_id !== project.pm_id) throw fail("not_found", "原派工已不存在");
    const taskGroup = currentGroup(w.db, workerId);
    const record = { ...toWorkerRecord(worker), ...(taskGroup ? { taskGroup } : {}) };
    if (groupId === null) return { replay: { text: `此前已派 #${workerId}，没有重复派工`, data: { worker: record } } };
    const dispatch = { groupId, workerId, included, requestId: request.id, replayed: true };
    return { replay: { text: `此前已派 #${workerId} 到 G${groupId}，没有重复派工`, data: { worker: record, dispatch } } };
  }
  if (!isGroupStart(a)) return { attach(workerId: number) { request.commit(null, workerId); return undefined; } };
  const group = targetGroup(w.db, project.pm_id, a);
  assertOpen(w.db, group.id);
  const plan: ChangePlan = { group, project, changed: [], request };
  organize(w, plan, included, false, true);
  return {
    group, confirmation: a.groupId === undefined ? undefined : { groupId: a.groupId, requestId: request.id, digest: request.digest },
    attach(workerId: number) {
      join(w.db, group, workerId, w.now());
      plan.changed.push(workerId);
      publish(w, p, plan, workerId);
      return { groupId: group.id, workerId, included, requestId: request.id, replayed: false };
    },
  };
}

function parseWorkStart(args: HubArgs<"worker.start">) {
  const legacyLabel = args.group !== undefined && (isGroupStart(args) || (!args.search && args.queue === undefined));
  if (args.node !== undefined || args.graphId !== undefined || legacyLabel) throw fail("invalid", "任务组不能与 --group、--node 或 --graph 同用");
  if (!isGroupStart(args) && (args.search || args.slot !== undefined || args.queue !== undefined || args.review !== undefined) && requestId.safeParse(args.requestId).success) {
    return { requestId: args.requestId! };
  }
  const parsed = groupStartSchema.safeParse(args);
  if (!parsed.success) throw fail("invalid", "任务组派工参数无效，请核对 --new-group、--include、--group-id 和 --request-id");
  return parsed.data;
}

export function inspectWorkStart(
  w: Pick<WorkersCtx, "db" | "persona" | "projects">,
  guestBlock: (session: AgentSessionRow, command: "group.set", search?: boolean) => string | null,
  sessionId: number, args: HubArgs<"worker.start">,
) {
  const { db, persona, projects } = w;
  const caller = persona.pmSession(sessionId);
  if (!caller) throw fail("forbidden", "请在当前项目经理会话中操作");
  assertWorkCaller(db, caller);
  const reason = guestBlock(caller, "group.set", args.search);
  if (reason) throw fail("forbidden", reason);
  const pmId = caller.pmId;
  const project = requireProject(w, pmId);
  const { requestId, groupId, include } = parseWorkStart(args);
  const replayOnly = !!priorReceipt(db, pmId, requestId);
  if (!replayOnly) {
    if (args.search) assertOwnerTurn(db, caller, args.turnId);
    if (groupId) assertOpen(db, requireGroup(db, pmId, groupId).id);
    for (const id of include ?? []) requireMember(db, project, id, true);
  }
  return { pmId, projectId: project.id, folder: projects.projectCard(project).mainFolder, updatedAt: project.updated_at, replayOnly };
}

// Project changes reach the desktop before either end signal can remove the live Worker.
export function lastGroupEndIn(w: WorkersCtx, p: Pending, workerId: number, pmId: number) {
  if (!markLastEnd(w.db, workerId)) return null;
  const project = w.projects.activeProjectOf(pmId);
  if (!project) return null;
  const group = currentGroup(w.db, workerId)!;
  publish(w, p, { group, project, changed: [] });
  return group.id;
}
