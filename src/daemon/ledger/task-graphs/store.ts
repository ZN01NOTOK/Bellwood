import { pendingSandboxCardsForSteps, writeStepNoOuterSandbox } from "../sandbox-approvals.ts";
import { askOf, type AskMeta, type MessageId, type PmId, type ProjectId, type TaskEdge, type TaskGraph, type TaskGraphId, type TaskGraphStatus, type TaskNode, type TaskNodeKey } from "../../../shared/domain.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { parseWorkerCapabilitiesJson, type WorkerCapabilities } from "../../../shared/pm-capabilities.ts";
import type { UserBlocker } from "../../../shared/user-blockers.ts";
import type { Db } from "../../store/index.ts";
import { writeWorkerCapabilities } from "../capability-rows.ts";
import { fail, type Pending } from "../context.ts";
import type { MessageDbRow } from "../rows.ts";
import { parseJsonOr, toTaskNode } from "./rows.ts";
import { graphTriggersOf } from "../trigger-store.ts";
import { slotViewsOf, writeStepSlot } from "./slots.ts";
import type { NewStep } from "./spec.ts";
import type { GraphMaps, TaskEdgeDbRow, TaskGraphCtx, TaskGraphDbRow, TaskNodeDbRow } from "./types.ts";

const SELECT_STEP_WITH_ROLE =
  "SELECT s.*, sr.role AS role FROM task_graph_steps s LEFT JOIN task_graph_step_roles sr ON sr.step_id = s.id";

export function writeStepRole(db: Db, stepId: number, role: string | null): void {
  if (role === null) db.run("DELETE FROM task_graph_step_roles WHERE step_id = ?", stepId);
  else db.run("INSERT INTO task_graph_step_roles (step_id, role) VALUES (?, ?) ON CONFLICT(step_id) DO UPDATE SET role = excluded.role", stepId, role);
}

export const getGraphRow = (db: Db, id: TaskGraphId): TaskGraphDbRow | undefined =>
  db.get<TaskGraphDbRow>("SELECT * FROM task_graphs WHERE id = ?", id);

export const getStepRow = (db: Db, graphId: TaskGraphId, nodeKey: TaskNodeKey): TaskNodeDbRow | undefined =>
  db.get<TaskNodeDbRow>(`${SELECT_STEP_WITH_ROLE} WHERE s.graph_id = ? AND s.node_key = ?`, graphId, nodeKey);

export function requireStepRow(db: Db, graphId: TaskGraphId, nodeKey: TaskNodeKey): TaskNodeDbRow {
  const node = getStepRow(db, graphId, nodeKey);
  if (node === undefined) throw fail("not_found", `任务图 #${graphId} 中没有节点「${nodeKey}」`);
  return node;
}

export const stepOfActiveWorker = (db: Db, workerId: number): TaskNodeDbRow | undefined =>
  db.get<TaskNodeDbRow>(`${SELECT_STEP_WITH_ROLE} WHERE s.active_worker_id = ?`, workerId);

export const listStepRows = (db: Db, graphId: TaskGraphId): TaskNodeDbRow[] =>
  db.all<TaskNodeDbRow>(`${SELECT_STEP_WITH_ROLE} WHERE s.graph_id = ? ORDER BY s.sort_order ASC, s.id ASC`, graphId);

export function pendingAsk(ask: AskMeta | null): boolean {
  return ask?.gateRef !== undefined && ask.answered !== true && ask.closed !== true;
}

export function stepAskOf(g: TaskGraphCtx, node: TaskNodeDbRow): AskMeta | null {
  const message = node.gate_ask_message_id === null ? null : g.messages.getMessage(node.gate_ask_message_id);
  return message === null ? null : askOf(message);
}

export function pendingStepAskOf(g: TaskGraphCtx, node: TaskNodeDbRow): AskMeta | null {
  const ask = stepAskOf(g, node);
  return pendingAsk(ask) ? ask : null;
}

export function hasPendingStepAsk(g: TaskGraphCtx, node: TaskNodeDbRow): boolean {
  return pendingStepAskOf(g, node) !== null;
}

function pendingStepAskIds(db: Db, rows: readonly Pick<TaskNodeDbRow, "gate_ask_message_id">[]): ReadonlySet<MessageId> {
  const ids = rows.flatMap((row) => row.gate_ask_message_id === null ? [] : [row.gate_ask_message_id]);
  if (ids.length === 0) return new Set();
  const messages = db.all<Pick<MessageDbRow, "id" | "sender" | "meta">>(
    "SELECT id, sender, meta FROM messages WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids),
  );
  return new Set(messages.filter(({ sender, meta }) => sender === "agent" && pendingAsk(askOf({ sender, meta: parseJsonOr(meta, null) }))).map((m) => m.id));
}

export function pendingStepAskCounts(db: Db): ReadonlyMap<PmId, number> {
  const rows = db.all<{ pm_id: PmId; gate_ask_message_id: MessageId | null }>(
    `SELECT g.pm_id, n.gate_ask_message_id
       FROM task_graph_steps n JOIN task_graphs g ON g.id = n.graph_id
      WHERE g.status = 'active' AND (
        n.gate_ask_message_id IS NOT NULL OR (n.status = 'waiting' AND n.waiting_for = 'user'
          AND NOT EXISTS (SELECT 1 FROM user_blocker_steps s WHERE s.step_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.step_id = n.id AND a.status = 'pending'))
      )`,
  );
  const ids = pendingStepAskIds(db, rows);
  const counts = new Map<PmId, number>();
  for (const { pm_id, gate_ask_message_id } of rows) {
    if (gate_ask_message_id === null || ids.has(gate_ask_message_id)) counts.set(pm_id, (counts.get(pm_id) ?? 0) + 1);
  }
  return counts;
}

export const mainFolderOf = (db: Db, projectId: ProjectId): string | null =>
  db.get<{ path: string }>(
    "SELECT path FROM project_folders WHERE project_id = ? AND is_main = 1 AND removed_at IS NULL",
    projectId,
  )?.path ?? null;

export const activeGraphRowsOfPm = (db: Db, pmId: PmId): TaskGraphDbRow[] =>
  db.all<TaskGraphDbRow>("SELECT * FROM task_graphs WHERE pm_id = ? AND status = 'active' ORDER BY id DESC", pmId);

export const isUserBlocked = (db: Db, stepId: number): boolean =>
  db.get("SELECT 1 AS x FROM user_blocker_steps WHERE step_id = ?", stepId) !== undefined;

export const blockersOf = (g: TaskGraphCtx, rows: readonly TaskNodeDbRow[]): ReadonlyMap<number, UserBlocker> =>
  g.options.userBlockers?.ofSteps(rows.map((r) => r.id)) ?? new Map();

export function isGraphAllSettled(db: Db, graphId: TaskGraphId): boolean {
  const rows = db.all<{ status: string }>("SELECT status FROM task_graph_steps WHERE graph_id = ?", graphId);
  return rows.length > 0 && rows.every((n) => n.status === "done");
}

export function stepPosition(db: Db, graphId: TaskGraphId, nodeKey: TaskNodeKey): { index: number; total: number } {
  const keys = db.all<{ node_key: string }>(
    "SELECT node_key FROM task_graph_steps WHERE graph_id = ? ORDER BY sort_order ASC, id ASC",
    graphId,
  );
  return { index: keys.findIndex((n) => n.node_key === nodeKey) + 1 || 1, total: keys.length };
}

export const lastReportText = (db: Db, conversationId: number, workerId: number): string | undefined =>
  db.get<{ text: string }>(
    `SELECT text FROM messages
       WHERE conversation_id = ? AND kind = 'worker' AND worker_id = ?
         AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') = 'report' ELSE 0 END
       ORDER BY id DESC LIMIT 1`,
    conversationId,
    workerId,
  )?.text;

function stepStatesSince(db: Db, rows: readonly TaskNodeDbRow[]): ReadonlyMap<number, number> {
  if (rows.length === 0) return new Map();
  const states = db.all<{ step_id: number; state_since: number }>(
    "SELECT step_id, state_since FROM task_graph_step_states WHERE step_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(rows.map((r) => r.id)),
  );
  return new Map(states.map((s) => [s.step_id, s.state_since]));
}

function readySinceOf(rows: readonly TaskNodeDbRow[], statesSince: ReadonlyMap<number, number>): number | null {
  if (rows.length === 0 || rows.some((r) => r.status !== "done")) return null;
  return Math.max(...rows.map((r) => statesSince.get(r.id) ?? r.updated_at));
}

const graphOfRow = (
  row: TaskGraphDbRow,
  nodes: TaskNode[],
  edges: TaskEdge[],
  readySince: number | null,
  goal?: { goal: string | null },
): TaskGraph => ({
  id: row.id,
  projectId: row.project_id,
  pmId: row.pm_id,
  conversationId: row.conversation_id,
  title: row.title,
  ...(goal ?? {}),
  status: row.status as TaskGraphStatus,
  originMsgId: row.origin_msg_id,
  nodes,
  edges,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
  readySince,
});

function stepDetailsFor(db: Db, stepIds: readonly number[]): {
  capabilities: ReadonlyMap<number, WorkerCapabilities>;
  noOuterSandbox: ReadonlySet<number>;
} {
  if (stepIds.length === 0) return { capabilities: new Map(), noOuterSandbox: new Set() };
  const idsJson = JSON.stringify(stepIds);
  const capRows = db.all<{ step_id: number; capabilities_json: string }>(
    "SELECT step_id, capabilities_json FROM task_graph_step_capabilities WHERE step_id IN (SELECT value FROM json_each(?))",
    idsJson,
  );
  const capabilities = new Map<number, WorkerCapabilities>();
  for (const row of capRows) capabilities.set(row.step_id, parseWorkerCapabilitiesJson(row.capabilities_json));
  const sandboxRows = db.all<{ step_id: number }>(
    "SELECT step_id FROM task_graph_step_sandbox WHERE no_outer_sandbox = 1 AND step_id IN (SELECT value FROM json_each(?))",
    idsJson,
  );
  return { capabilities, noOuterSandbox: new Set(sandboxRows.map((row) => row.step_id)) };
}

export function hydrateNodes(g: TaskGraphCtx, rows: readonly TaskNodeDbRow[], includeDetails: boolean): TaskNode[] {
  const blockers = blockersOf(g, rows);
  const waitingIds = rows.filter((n) => n.status === "waiting" && n.waiting_for === "user" && n.active_worker_id !== null).map((n) => n.id);
  const approvals = pendingSandboxCardsForSteps(g.db, waitingIds);
  const pendingAsks = pendingStepAskIds(g.db, rows);
  const stepIds = rows.map((n) => n.id);
  const slots = slotViewsOf(g.db, stepIds);
  const details = includeDetails ? stepDetailsFor(g.db, stepIds) : null;
  return rows.map((n) => toTaskNode(n, includeDetails, {
    userBlocker: blockers.get(n.id),
    sandboxApproval: approvals.get(n.id),
    ...(n.gate_ask_message_id !== null ? { gateAskPending: pendingAsks.has(n.gate_ask_message_id) } : {}),
    slot: slots.get(n.id),
    ...(details !== null ? { capabilities: details.capabilities.get(n.id), noOuterSandbox: details.noOuterSandbox.has(n.id) } : {}),
  }));
}

export function loadGraph(g: TaskGraphCtx, id: TaskGraphId, includeDetails = true): TaskGraph | null {
  const row = getGraphRow(g.db, id);
  if (row === undefined) return null;
  const nodeRows = listStepRows(g.db, id);
  const edgeRows = g.db.all<TaskEdgeDbRow>(
    "SELECT * FROM task_graph_edges WHERE graph_id = ? ORDER BY from_key ASC, to_key ASC",
    id,
  );
  const graph = graphOfRow(
    row,
    hydrateNodes(g, nodeRows, includeDetails),
    edgeRows.map((e) => ({ fromKey: e.from_key, toKey: e.to_key })),
    readySinceOf(nodeRows, stepStatesSince(g.db, nodeRows)),
    includeDetails ? { goal: row.goal } : undefined,
  );
  const trigger = graphTriggersOf(g.db, [id]).get(id);
  return trigger === undefined ? graph : { ...graph, deliveryTrigger: trigger };
}

export function hydrateGraphs(g: TaskGraphCtx, rows: readonly TaskGraphDbRow[], includeAgentSettings = false): TaskGraph[] {
  if (rows.length === 0) return [];
  const byId = new Map<number, { nodes: TaskNode[]; edges: TaskEdge[]; rows: TaskNodeDbRow[] }>(rows.map((r) => [r.id, { nodes: [], edges: [], rows: [] }]));
  const idsJson = JSON.stringify(rows.map((r) => r.id));
  const nodeRows = g.db.all<TaskNodeDbRow>(
    `SELECT n.*, sr.role AS role FROM task_graph_steps n
       LEFT JOIN task_graph_step_roles sr ON sr.step_id = n.id
      WHERE n.graph_id IN (SELECT value FROM json_each(?))
      ORDER BY n.graph_id ASC, n.sort_order ASC, n.id ASC`,
    idsJson,
  );
  const nodes = hydrateNodes(g, nodeRows, false);
  for (const [i, node] of nodes.entries()) {
    const n = nodeRows[i]!;
    const children = byId.get(n.graph_id);
    children?.nodes.push(includeAgentSettings ? { ...node, role: n.role, vendor: n.vendor, model: n.model, effort: n.effort } : node);
    children?.rows.push(n);
  }
  const edgeRows = g.db.all<TaskEdgeDbRow>(
    `SELECT e.* FROM task_graph_edges e
      WHERE e.graph_id IN (SELECT value FROM json_each(?))
      ORDER BY e.graph_id ASC, e.from_key ASC, e.to_key ASC`,
    idsJson,
  );
  for (const e of edgeRows) byId.get(e.graph_id)?.edges.push({ fromKey: e.from_key, toKey: e.to_key });
  const triggers = graphTriggersOf(g.db, rows.map((row) => row.id));
  const statesSince = stepStatesSince(g.db, nodeRows);
  return rows.map((row) => {
    const children = byId.get(row.id)!;
    const graph = graphOfRow(row, children.nodes, children.edges, readySinceOf(children.rows, statesSince));
    const trigger = triggers.get(row.id);
    return trigger === undefined ? graph : { ...graph, deliveryTrigger: trigger };
  });
}

export function buildGraphMaps(db: Db, graphId: TaskGraphId): GraphMaps {
  const nodeRows = listStepRows(db, graphId);
  const edgeRows = db.all<TaskEdgeDbRow>("SELECT * FROM task_graph_edges WHERE graph_id = ?", graphId);
  const edges: TaskEdge[] = edgeRows.map((e) => ({ fromKey: e.from_key, toKey: e.to_key }));
  const byKey = new Map<TaskNodeKey, TaskNodeDbRow>(nodeRows.map((n) => [n.node_key, n]));
  const incoming = new Map<TaskNodeKey, TaskNodeKey[]>(nodeRows.map((n) => [n.node_key, []]));
  const outgoing = new Map<TaskNodeKey, TaskNodeKey[]>(nodeRows.map((n) => [n.node_key, []]));
  for (const e of edges) {
    incoming.get(e.toKey)?.push(e.fromKey);
    outgoing.get(e.fromKey)?.push(e.toKey);
  }
  return { nodeRows, edges, byKey, incoming, outgoing };
}

export const touchGraph = (db: Db, graphId: TaskGraphId, t: number): void => {
  db.run("UPDATE task_graphs SET updated_at = ? WHERE id = ?", t, graphId);
};

export function publishGraphIn(
  g: TaskGraphCtx,
  p: Pending,
  graphId: TaskGraphId,
  type: "task_graph.created" | "task_graph.updated" = "task_graph.updated",
): TaskGraph {
  const slimGraph = loadGraph(g, graphId, false)!;
  const graph = loadGraph(g, graphId)!;
  p.changes.push({ type, data: { graph: slimGraph } });
  return graph;
}

export function pushSlimGraphIn(g: TaskGraphCtx, p: Pending, graphId: TaskGraphId): void {
  const graph = loadGraph(g, graphId, false);
  if (graph !== null) p.changes.push({ type: "task_graph.updated", data: { graph } });
}

export function insertStepRow(db: Db, graphId: TaskGraphId, n: NewStep, sortOrder: number, t: number): void {
  const stepId = db.run(
    `INSERT INTO task_graph_steps (
       graph_id, node_key, title,
       brief, vendor, model, effort, readonly, max_time_ms, confirm, review, base, pm_note,
       status, waiting_for, skipped, sort_order,
       active_worker_id, worker_ids_json, artifact_json,
       gate_question, gate_options_json, gate_summary_md, gate_recommended, gate_ask_message_id, decision_json,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, 0, ?, NULL, '[]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    graphId,
    n.key,
    n.title,
    n.brief,
    n.vendor,
    n.model,
    n.effort,
    n.readonly,
    n.maxTimeMs,
    n.confirm,
    n.review,
    n.base,
    sortOrder,
    t,
    t,
  ).lastInsertRowid;
  if (n.role !== null) writeStepRole(db, Number(stepId), n.role);
  writeWorkerCapabilities(db, { table: "task_graph_step_capabilities", stepId }, n.capabilities);
  if (n.noOuterSandbox) writeStepNoOuterSandbox(db, stepId, true);
  if (n.slot !== null) writeStepSlot(db, Number(stepId), n.slot);
}

export const insertEdgeRow = (db: Db, graphId: TaskGraphId, e: TaskEdge): void => {
  db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, ?, ?)", graphId, e.fromKey, e.toKey);
};

/** `activeWorkerId: undefined` keeps the bound worker. */
export function leaveStepIn(
  db: Db,
  node: TaskNodeDbRow,
  next: { status: "running" | "waiting"; waitingFor: "pm" | null; activeWorkerId?: number | null; artifactJson?: string | null },
  t: number,
): void {
  const setWorker = next.activeWorkerId !== undefined;
  const artifactJson = next.artifactJson === undefined ? node.artifact_json : next.artifactJson;
  db.run(
    `UPDATE task_graph_steps
        SET status = ?,
            waiting_for = ?,
            ${setWorker ? "active_worker_id = ?," : ""}
            artifact_json = ?,
            updated_at = ?
      WHERE id = ?`,
    next.status,
    next.waitingFor,
    ...(setWorker ? [next.activeWorkerId ?? null] : []),
    artifactJson,
    t,
    node.id,
  );
}

export function resolveGraphForPm(
  db: Db,
  pmId: PmId,
  opts: { graphId?: TaskGraphId; nodeKey?: TaskNodeKey; requireActive: boolean },
): TaskGraphDbRow {
  if (opts.graphId !== undefined) {
    const row = getGraphRow(db, opts.graphId);
    if (row === undefined) throw fail("not_found", `没有编号 #${opts.graphId} 的任务图`);
    if (row.pm_id !== pmId) throw fail("forbidden", `任务图 #${opts.graphId} 不属于当前项目经理`);
    if (opts.requireActive && row.status !== "active") {
      throw fail("conflict", `任务图 #${opts.graphId} 已经结束（${row.status}）`);
    }
    return row;
  }
  const activeRows = activeGraphRowsOfPm(db, pmId);
  if (activeRows.length === 0) throw fail("not_found", `当前没有活跃的任务图（先用 ${HUB_COMMAND} graph create 创建）`);
  if (activeRows.length === 1) return activeRows[0]!;
  if (opts.nodeKey !== undefined) return pickGraphByNodeKey(db, activeRows, opts.nodeKey);
  throw fail(
    "conflict",
    `当前有 ${activeRows.length} 张活跃任务图（${activeRows.map((g) => `#${g.id} ${g.title}`).join("；")}），请显式指定图编号`,
  );
}

function pickGraphByNodeKey(db: Db, activeRows: readonly TaskGraphDbRow[], nodeKey: TaskNodeKey): TaskGraphDbRow {
  const matching = activeRows.filter(
    (g) => db.get("SELECT 1 AS x FROM task_graph_steps WHERE graph_id = ? AND node_key = ?", g.id, nodeKey) !== undefined,
  );
  if (matching.length === 1) return matching[0]!;
  if (matching.length > 1) {
    throw fail(
      "conflict",
      `多张活跃任务图（${matching.map((m) => `#${m.id}`).join("、")}）都包含节点「${nodeKey}」，请用 --graph <编号> 指定`,
    );
  }
  throw fail("not_found", `当前活跃的任务图中找不到节点「${nodeKey}」`);
}
