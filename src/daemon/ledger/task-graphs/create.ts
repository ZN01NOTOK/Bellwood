import { assertStepSandboxRequest } from "./sandbox.ts";
import type { TaskEdge, TaskNodeKey } from "../../../shared/domain.ts";
import type { CreateTaskGraphNodeInput, CreateTaskGraphSpecInput, HubArgs, HubResult } from "../../../shared/hub.ts";
import type { HubCallContext } from "../../../shared/ledger.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { AgentVendor } from "../../../shared/vendors.ts";
import { assertHubLimitAmount, fail, type Pending } from "../context.ts";
import { recomputeGraphProgressIn } from "./progress.ts";
import {
  assertReviewStepsHaveTarget,
  createSpecSchema,
  edgeSig,
  normalizeNewStep,
  parseSpecJson,
  validateDagAndOrder,
  validateGraphGoal,
  validateGraphTitle,
  validateNodeKey,
  type NewStep,
} from "./spec.ts";
import { insertEdgeRow, insertStepRow, publishGraphIn } from "./store.ts";
import { formatGraphText, unlockedNoteOf } from "./text.ts";
import type { PmCaller, TaskGraphCtx, TaskGraphDbRow } from "./types.ts";

function parseCreateSpec(raw: unknown): { spec: CreateTaskGraphSpecInput; list: CreateTaskGraphNodeInput[]; sequential: boolean } {
  const spec = parseSpecJson<CreateTaskGraphSpecInput>(raw, createSpecSchema, "create", {
    empty: "任务图规格 JSON 不能为空",
    badJson: "任务图规格不是合法的 JSON",
  });
  if (spec.steps !== undefined && spec.nodes !== undefined) throw fail("invalid", "任务图规格中 steps 和 nodes 只能传其中一个");
  const list = spec.steps ?? spec.nodes;
  if (list === undefined) throw fail("invalid", "任务图规格缺少 steps");
  return { spec, list, sequential: spec.steps !== undefined };
}

function assertActiveGraphQuota(g: TaskGraphCtx, projectId: number): void {
  const activeCount = g.db.get<{ n: number }>(
    "SELECT count(*) AS n FROM task_graphs WHERE project_id = ? AND status = 'active'",
    projectId,
  )!.n;
  assertHubLimitAmount("graph.activeCount", activeCount + 1, "conflict");
}

function edgesOf(steps: readonly NewStep[], extra: CreateTaskGraphSpecInput["edges"]): TaskEdge[] {
  const edges: TaskEdge[] = [];
  for (const n of steps) for (const dep of n.deps) edges.push({ fromKey: dep, toKey: n.key });
  for (const e of extra ?? []) edges.push({ fromKey: validateNodeKey(e.from), toKey: validateNodeKey(e.to) });
  return edges;
}

function insertGraphIn(
  g: TaskGraphCtx,
  caller: PmCaller,
  input: { projectId: number; conversationId: number; title: string; goal: string | null; originMsgId: number | null },
  steps: readonly NewStep[],
  edges: readonly TaskEdge[],
  rankOf: ReadonlyMap<TaskNodeKey, number>,
): TaskGraphDbRow {
  const t = g.now();
  const graphRow = g.db.get<TaskGraphDbRow>(
    `INSERT INTO task_graphs (
       project_id, pm_id, conversation_id, title, goal, status, origin_msg_id, created_at, updated_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL) RETURNING *`,
    input.projectId,
    caller.pmId,
    input.conversationId,
    input.title,
    input.goal,
    input.originMsgId,
    t,
    t,
  )!;
  steps.forEach((n, index) => insertStepRow(g.db, graphRow.id, n, rankOf.get(n.key) ?? index, t));
  const inserted = new Set<string>();
  for (const e of edges) {
    const sig = edgeSig(e.fromKey, e.toKey);
    if (inserted.has(sig)) continue;
    inserted.add(sig);
    insertEdgeRow(g.db, graphRow.id, e);
  }
  return graphRow;
}

export function createIn(
  g: TaskGraphCtx,
  p: Pending,
  caller: PmCaller,
  rawArgs: HubArgs<"graph.create">,
  context?: HubCallContext,
): HubResult<"graph.create"> {
  g.persona.assertPmNotArchived(caller.pmId);
  const project = g.projects.activeProjectOf(caller.pmId);
  if (project === null) throw fail("invalid", `你还没有项目，先用 ${HUB_COMMAND} project create --folder <主文件夹> 建一个`);
  const { spec, list, sequential } = parseCreateSpec(rawArgs.specJson);
  const title = validateGraphTitle(rawArgs.title ?? spec.title ?? "");
  const goal = validateGraphGoal(spec.goal);
  assertActiveGraphQuota(g, project.id);
  const steps = list.map((n, index) => normalizeNewStep(n, index, list, sequential, caller.vendor as AgentVendor, g.modelCatalog));
  for (const step of steps) assertStepSandboxRequest(g, caller.pmId, caller.vendor as AgentVendor, step, context?.capabilityInventory);
  const edges = edgesOf(steps, spec.edges);
  const topoOrder = validateDagAndOrder(
    steps.map((n) => n.key),
    edges,
  );
  assertReviewStepsHaveTarget(
    steps.map((n) => ({ ...n, status: "pending" })),
    edges,
  );
  const rankOf = new Map<TaskNodeKey, number>(topoOrder.map((k, idx) => [k, idx]));
  const conversationId = caller.conversationId ?? g.persona.privateConversation(caller.pmId)?.id ?? project.conversation_id;
  const graphRow = insertGraphIn(
    g,
    caller,
    { projectId: project.id, conversationId, title, goal, originMsgId: spec.originMsgId ?? null },
    steps,
    edges,
    rankOf,
  );
  const progress = recomputeGraphProgressIn(g, p, graphRow, caller, context);
  const graph = publishGraphIn(g, p, graphRow.id, "task_graph.created");
  const progressNote = unlockedNoteOf(progress, graph).replace(/^；/u, "");
  const hasBareDispatched = progress.dispatched.some((d) => !graph.nodes.find((n) => n.key === d.key)?.role);
  const roleReminder = hasBareDispatched ? (g.options.workers?.()?.bareRoleDispatchReminderIn?.(p, caller.id, project.id) ?? null) : null;
  return {
    text: [`已创建${formatGraphText(graph, true, { ...g, pmVendor: caller.vendor })}`, progressNote, roleReminder].filter(Boolean).join("\n"),
    data: { graph },
  };
}
