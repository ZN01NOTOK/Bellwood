import type { TaskEdge } from "../../shared/domain.ts";
import type { HubArgs, HubResult } from "../../shared/hub.ts";
import type { HubCallContext } from "../../shared/ledger.ts";
import { workerCapabilitiesOf } from "../../shared/pm-capabilities.ts";
import { parseWorkerMaxTime } from "../../shared/schedule.ts";
import type { Db } from "../store/index.ts";
import { writeWorkerCapabilities } from "./capability-rows.ts";
import type { SqliteLedger } from "./index.ts";
import { validateDagAndOrder } from "./task-graphs/spec.ts";

/** One step as an earlier version stored it; steps listed under `steps` without `deps` follow the previous one. */
export interface SeedStep {
  key: string;
  title: string;
  brief?: string;
  role?: string;
  vendor?: string;
  model?: string;
  effort?: string;
  maxTime?: string | number;
  readonly?: boolean;
  noOuterSandbox?: boolean;
  caps?: string;
  allow?: string[];
  confirm?: boolean;
  review?: boolean;
  base?: string;
  slot?: string;
  deps?: string[];
}

export interface SeedGraph {
  title?: string;
  goal?: string;
  originMsgId?: number;
  steps?: SeedStep[];
  nodes?: SeedStep[];
  edges?: { from: string; to: string }[];
}

const STARTER = "seed-starter";

function writeStepSettings(db: Db, stepId: number, step: Omit<SeedStepEdit, "key">): void {
  if (step.maxTime !== undefined) {
    const maxTime = typeof step.maxTime === "string" ? parseWorkerMaxTime(step.maxTime) : { ok: true as const, maxTimeMs: step.maxTime };
    if (!maxTime.ok) throw new Error(maxTime.error);
    db.run("UPDATE task_graph_steps SET max_time_ms = ? WHERE id = ?", maxTime.maxTimeMs, stepId);
  }
  if (step.role) db.run("INSERT OR REPLACE INTO task_graph_step_roles (step_id, role) VALUES (?, ?)", stepId, step.role);
  if (step.slot) db.run("INSERT OR REPLACE INTO task_graph_step_slots (step_id, slot) VALUES (?, ?)", stepId, step.slot);
  if (step.noOuterSandbox) db.run("INSERT OR REPLACE INTO task_graph_step_sandbox (step_id, no_outer_sandbox) VALUES (?, 1)", stepId);
  if (step.caps === undefined && step.allow === undefined) return;
  const capabilities = workerCapabilitiesOf(step.caps ?? undefined, step.allow ?? undefined);
  if ("error" in capabilities) throw new Error(capabilities.error);
  writeWorkerCapabilities(db, { table: "task_graph_step_capabilities", stepId }, capabilities);
}

function insertSeedStep(db: Db, graphId: number, step: SeedStep, order: number, at: number): number {
  const stepId = Number(db.run(
    `INSERT INTO task_graph_steps (graph_id, node_key, title, brief, vendor, model, effort, readonly,
       confirm, review, base, status, sort_order, worker_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, '[]', ?, ?)`,
    graphId, step.key, step.title, step.brief?.trim() || null, step.vendor ?? null, step.model ?? null, step.effort ?? null,
    Number(step.readonly === true), Number(step.confirm === true), Number(step.review === true), step.base ?? null, order, at, at,
  ).lastInsertRowid);
  writeStepSettings(db, stepId, step);
  return stepId;
}

/** Writes the rows an earlier version left for one graph. Nothing starts: every step is pending. */
export function insertSeedGraph(db: Db, sessionId: number, spec: SeedGraph, at = Date.now()): number {
  const pm = db.get<{ pmId: number; projectId: number; conversationId: number }>(
    `SELECT s.pm_id AS pmId, p.id AS projectId, s.conversation_id AS conversationId
       FROM agent_sessions s JOIN projects p ON p.pm_id = s.pm_id AND p.status = 'active' WHERE s.id = ?`, sessionId);
  if (pm === undefined) throw new Error(`Session ${sessionId} has no active project`);
  const steps = spec.steps ?? spec.nodes ?? [];
  const edges: TaskEdge[] = [
    ...steps.flatMap((step, i) => (step.deps ?? (spec.steps !== undefined && i > 0 ? [steps[i - 1]!.key] : [])).map((fromKey) => ({ fromKey, toKey: step.key }))),
    ...(spec.edges ?? []).map(({ from, to }) => ({ fromKey: from, toKey: to })),
  ];
  const order = validateDagAndOrder(steps.map((step) => step.key), edges);
  const graphId = Number(db.run(
    `INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, goal, status, origin_msg_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    pm.projectId, pm.pmId, pm.conversationId, spec.title ?? "Graph", spec.goal ?? null, spec.originMsgId ?? null, at, at,
  ).lastInsertRowid);
  for (const step of steps) insertSeedStep(db, graphId, step, order.indexOf(step.key), at);
  for (const { fromKey, toKey } of edges) {
    db.run("INSERT OR IGNORE INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, ?, ?)", graphId, fromKey, toKey);
  }
  return graphId;
}

/**
 * Production code can no longer write a graph, so an extra pending step is skipped through the ordinary command to run the
 * scheduler, and temporary triggers drop that step before the scheduler reads the graph.
 */
function advance(db: Db, ledger: SqliteLedger, sessionId: number, graphId: number, context?: HubCallContext): HubResult<"graph.skip"> {
  const starter = insertSeedStep(db, graphId, { key: STARTER, title: STARTER }, -1, 0);
  db.exec(`CREATE TEMP TRIGGER seed_starter_state BEFORE INSERT ON task_graph_step_states WHEN NEW.step_id = ${starter}
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE TEMP TRIGGER seed_starter_done AFTER UPDATE OF status ON task_graph_steps WHEN NEW.id = ${starter}
      BEGIN DELETE FROM task_graph_steps WHERE id = ${starter}; END;`);
  try {
    return ledger.hubCall(sessionId, "graph.skip", { graphId, nodeKey: STARTER }, context);
  } finally {
    db.exec("DROP TRIGGER seed_starter_state; DROP TRIGGER seed_starter_done;");
    db.run("DELETE FROM task_graph_steps WHERE id = ?", starter);
    db.run("UPDATE sqlite_sequence SET seq = seq - 1 WHERE name = 'task_graph_steps' AND seq = ?", starter);
  }
}

type SeedStepEdit = { key: string } & { [K in keyof Omit<SeedStep, "key" | "deps">]?: SeedStep[K] | null };

export interface SeedGraphEdit {
  title?: string;
  goal?: string;
  updateSteps?: SeedStepEdit[];
  addSteps?: SeedStep[];
  addEdges?: { from: string; to: string }[];
  removeSteps?: string[];
}

const STEP_COLUMNS = { title: "title", brief: "brief", vendor: "vendor", model: "model", effort: "effort", readonly: "readonly", confirm: "confirm", review: "review", base: "base" } as const;

/** Leaves the ledger as if an earlier version had just edited this graph. */
export function editSeedGraph(
  db: Db, ledger: SqliteLedger, sessionId: number, { graphId, specJson }: { graphId: number; specJson: string }, context?: HubCallContext,
): HubResult<"graph.skip"> {
  const { title, goal, updateSteps = [], addSteps = [], addEdges = [], removeSteps = [] } = JSON.parse(specJson) as SeedGraphEdit;
  if (title !== undefined) db.run("UPDATE task_graphs SET title = ? WHERE id = ?", title, graphId);
  if (goal !== undefined) db.run("UPDATE task_graphs SET goal = ? WHERE id = ?", goal, graphId);
  for (const { key, ...edit } of updateSteps) {
    const { id } = db.get<{ id: number }>("SELECT id FROM task_graph_steps WHERE graph_id = ? AND node_key = ?", graphId, key)!;
    for (const [field, column] of Object.entries(STEP_COLUMNS)) {
      const value = edit[field as keyof typeof STEP_COLUMNS];
      if (value !== undefined) db.run(`UPDATE task_graph_steps SET ${column} = ? WHERE id = ?`, typeof value === "boolean" ? Number(value) : value, id);
    }
    writeStepSettings(db, id, edit);
  }
  let order = db.get<{ last: number }>("SELECT MAX(sort_order) AS last FROM task_graph_steps WHERE graph_id = ?", graphId)!.last;
  for (const step of addSteps) insertSeedStep(db, graphId, step, ++order, Date.now());
  for (const { from, to } of [...addEdges, ...addSteps.flatMap(({ key, deps = [] }) => deps.map((from) => ({ from, to: key })))]) {
    db.run("INSERT INTO task_graph_edges (graph_id, from_key, to_key) VALUES (?, ?, ?)", graphId, from, to);
  }
  for (const key of removeSteps) {
    db.run("DELETE FROM task_graph_edges WHERE graph_id = ? AND ? IN (from_key, to_key)", graphId, key);
    db.run("DELETE FROM task_graph_steps WHERE graph_id = ? AND node_key = ?", graphId, key);
  }
  db.run(
    `UPDATE task_graph_steps SET status = 'pending', waiting_for = NULL
      WHERE graph_id = ? AND status = 'waiting' AND worker_ids_json = '[]' AND decision_json IS NULL
        AND EXISTS (SELECT 1 FROM task_graph_edges e JOIN task_graph_steps up ON up.graph_id = e.graph_id AND up.node_key = e.from_key
          WHERE e.graph_id = task_graph_steps.graph_id AND e.to_key = task_graph_steps.node_key AND up.status <> 'done')`,
    graphId,
  );
  return advance(db, ledger, sessionId, graphId, context);
}

/** Leaves the ledger as if an earlier version had just created this graph: ready steps are dispatched, queued or waiting. */
export function seedGraph(
  db: Db, ledger: SqliteLedger, sessionId: number, args: HubArgs<"graph.create">, context?: HubCallContext,
): HubResult<"graph.skip"> {
  const spec = { ...JSON.parse(args.specJson) as SeedGraph, ...(args.title === undefined ? {} : { title: args.title }) };
  const graphId = insertSeedGraph(db, sessionId, spec);
  try {
    return advance(db, ledger, sessionId, graphId, context);
  } catch (error) {
    db.run("DELETE FROM task_graphs WHERE id = ?", graphId);
    throw error;
  }
}
