import { readStepNoOuterSandbox, writeStepNoOuterSandbox } from "../sandbox-approvals.ts";
import { assertStepSandboxRequest } from "./sandbox.ts";
import { taskNodeStatusText } from "../../../shared/domain.ts";
import type { TaskEdge, TaskGraph, TaskNodeKey } from "../../../shared/domain.ts";
import type {
  CreateTaskGraphNodeInput,
  HubArgs,
  HubResult,
  PatchTaskGraphNodeInput,
  PatchTaskGraphSpecInput,
} from "../../../shared/hub.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { HubCallContext } from "../../../shared/ledger.ts";
import { checkHubLimit, formatHubLimitViolations, type HubLimitViolation } from "../../../shared/hub-limits.ts";
import type { AgentVendor } from "../../../shared/vendors.ts";
import type { CapabilityInventory, WorkerCapabilities } from "../../../shared/pm-capabilities.ts";
import { readWorkerCapabilities, writeWorkerCapabilities } from "../capability-rows.ts";
import { fail, type Pending } from "../context.ts";
import { syncDeliveryNoteAfterProgressIn } from "./delivery.ts";
import { markStepDoneIn } from "./lifecycle.ts";
import { invalidateStaleReviewIn, recomputeGraphProgressIn } from "./progress.ts";
import { artifactWithoutWaitReason, toTaskNode } from "./rows.ts";
import {
  assertReviewStepsHaveTarget,
  edgeSig,
  normalizeNewStep,
  parseSpecJson,
  patchSpecSchema,
  validateDagAndOrder,
  validateGraphGoal,
  validateGraphTitle,
  validateNodeKey,
  validateNodeTitle,
  validateStepAgentSetting,
  validateStepBase,
  validateStepBrief,
  validateStepCapabilities,
  validateStepMaxTime,
  validateStepRole,
  validateStepSlot,
  type NewStep,
} from "./spec.ts";
import { writeStepSlot } from "./slots.ts";
import { getGraphRow, insertEdgeRow, insertStepRow, listStepRows, publishGraphIn, resolveGraphForPm, writeStepRole } from "./store.ts";
import { formatGraphText, unlockedNoteOf } from "./text.ts";
import type { PmCaller, TaskEdgeDbRow, TaskGraphCtx, TaskGraphDbRow, TaskNodeDbRow } from "./types.ts";

interface PatchLists {
  add: CreateTaskGraphNodeInput[];
  addSequential: boolean;
  update: PatchTaskGraphNodeInput[];
  remove: TaskNodeKey[];
  skip: TaskNodeKey[];
}

interface PreparedUpdate {
  cur: TaskNodeDbRow;
  nextTitle: string;
  nextBrief: string | null;
  nextRole: string | null;
  agent: { vendor: AgentVendor | null; model: string | null; effort: string | null };
  nextMaxTimeMs: number | null;
  nextBase: string | null;
  nextReadonly: number;
  nextNoOuterSandbox: boolean;
  nextCapabilities: WorkerCapabilities | null;
  nextConfirm: number;
  nextReview: number;
  nextSlot: string | null | undefined;
}

const isLocked = (n: TaskNodeDbRow): boolean => n.status === "running" || n.status === "done" || n.active_worker_id !== null;
const statusOf = (n: TaskNodeDbRow): string => taskNodeStatusText(toTaskNode(n), "pm");

function parsePatchSpec(raw: unknown): { patch: PatchTaskGraphSpecInput; lists: PatchLists } {
  const patch = parseSpecJson<PatchTaskGraphSpecInput>(raw, patchSpecSchema, "patch", {
    empty: "patch JSON 不能为空",
    badJson: "patch 内容不是合法的 JSON",
  });
  for (const [a, b] of [["addSteps", "addNodes"], ["updateSteps", "updateNodes"], ["removeSteps", "removeNodes"], ["skipSteps", "skipNodes"]] as const) {
    if (patch[a] !== undefined && patch[b] !== undefined) throw fail("invalid", `patch 中 ${a} 和 ${b} 只能传其中一个`);
  }
  return {
    patch,
    lists: {
      add: patch.addSteps ?? patch.addNodes ?? [],
      addSequential: patch.addSteps !== undefined && patch.addEdges === undefined,
      update: patch.updateSteps ?? patch.updateNodes ?? [],
      remove: patch.removeSteps ?? patch.removeNodes ?? [],
      skip: patch.skipSteps ?? patch.skipNodes ?? [],
    },
  };
}

function validatePatchText(patch: PatchTaskGraphSpecInput, lists: PatchLists): void {
  const checks = [
    checkHubLimit("graph.title", patch.title?.trim() ?? ""),
    checkHubLimit("graph.goal", patch.goal?.trim() ?? ""),
    ...[...lists.add, ...lists.update].flatMap(({ key, title, brief, base }) => [
      checkHubLimit("step.key", key.trim(), key),
      checkHubLimit("step.title", title?.trim() ?? "", key),
      checkHubLimit("step.brief", brief?.trim() ?? "", key),
      checkHubLimit("step.base", base?.trim() ?? "", key),
    ]),
  ];
  const violations = checks.filter((check): check is HubLimitViolation => check !== null);
  if (violations.length > 0) throw fail("invalid", formatHubLimitViolations(violations, { noEffect: "这次改图没有生效" }));
}

function collectDoneSteps(
  rawKeys: readonly TaskNodeKey[],
  lists: PatchLists,
  nodes: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>,
): TaskNodeDbRow[] {
  const removed = new Set(lists.remove.map((key) => key.trim()));
  const skipped = new Set(lists.skip.map((key) => key.trim()));
  const seen = new Set<TaskNodeKey>();
  const errors = new Set<string>();
  const steps: TaskNodeDbRow[] = [];
  for (const raw of rawKeys) {
    const key = raw.trim();
    const node = nodes.get(key);
    if (seen.has(key)) errors.add(`doneSteps 中重复出现了「${key}」`);
    if (node === undefined) errors.add(`doneSteps 中的步骤「${key}」不存在`);
    else if (!seen.has(key)) steps.push(node);
    if (removed.has(key)) errors.add(`步骤「${key}」不能同时出现在 doneSteps 和 removeSteps`);
    if (skipped.has(key)) errors.add(`步骤「${key}」不能同时出现在 doneSteps 和 skipSteps`);
    seen.add(key);
  }
  if (errors.size > 0) throw fail("invalid", `${[...errors].join("\n")}\n这次改图没有生效`);
  for (const step of steps) {
    if (step.status !== "done" && (step.status !== "waiting" || step.waiting_for !== "pm")) {
      throw fail("conflict", `步骤「${step.node_key}」${statusOf(step)}，doneSteps 只能放行等项目经理处理的步骤。这次改图没有生效`);
    }
  }
  return steps;
}

function takeRemovals(nodesByKey: Map<TaskNodeKey, TaskNodeDbRow>, rawRemove: readonly TaskNodeKey[]): Set<TaskNodeKey> {
  const removeKeySet = new Set<TaskNodeKey>(rawRemove.map(validateNodeKey));
  for (const rmKey of removeKeySet) {
    const target = nodesByKey.get(rmKey);
    if (target === undefined) throw fail("not_found", `要删除的节点「${rmKey}」不存在`);
    if (isLocked(target)) throw fail("conflict", `节点「${rmKey}」${statusOf(target)}，不允许通过 patch 删除（历史与在跑节点受保护）`);
    nodesByKey.delete(rmKey);
  }
  return removeKeySet;
}

function normalizeAdded(g: TaskGraphCtx, lists: PatchLists, nodesByKey: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>, vendor: AgentVendor): NewStep[] {
  const added = lists.add.map((n, index) => {
    const key = validateNodeKey(n.key);
    if (nodesByKey.has(key)) throw fail("conflict", `节点「${key}」已存在`);
    return normalizeNewStep(n, index, lists.add, lists.addSequential, vendor, g.modelCatalog);
  });
  const seen = new Set<TaskNodeKey>();
  for (const a of added) {
    if (seen.has(a.key)) throw fail("invalid", `新增步骤中重复出现了「${a.key}」`);
    seen.add(a.key);
  }
  return added;
}

function patchedEdges(
  existingEdges: readonly TaskEdgeDbRow[],
  removeKeySet: ReadonlySet<TaskNodeKey>,
  patch: PatchTaskGraphSpecInput,
  added: readonly NewStep[],
  updates: readonly PatchTaskGraphNodeInput[],
  nodesByKey: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>,
): TaskEdge[] {
  const edgeSet = new Map<string, TaskEdge>();
  const put = (fromKey: TaskNodeKey, toKey: TaskNodeKey) => edgeSet.set(edgeSig(fromKey, toKey), { fromKey, toKey });
  for (const e of existingEdges) {
    if (!removeKeySet.has(e.from_key) && !removeKeySet.has(e.to_key)) put(e.from_key, e.to_key);
  }
  for (const rm of patch.removeEdges ?? []) {
    const fk = validateNodeKey(rm.from);
    const tk = validateNodeKey(rm.to);
    const target = nodesByKey.get(tk);
    if (target !== undefined && isLocked(target)) throw fail("conflict", `节点「${tk}」${statusOf(target)}，不能移除其前置依赖`);
    edgeSet.delete(edgeSig(fk, tk));
  }
  for (const a of added) for (const dep of a.deps) put(dep, a.key);
  for (const u of updates) {
    const uk = validateNodeKey(u.key);
    const target = nodesByKey.get(uk);
    if (target === undefined) throw fail("not_found", `要更新的节点「${uk}」不存在`);
    if (isLocked(target)) throw fail("conflict", `步骤「${uk}」${statusOf(target)}，已开工或已完成的步骤不允许通过 patch 修改`);
    if (u.deps === undefined) continue;
    for (const [sig, edge] of [...edgeSet.entries()]) if (edge.toKey === uk) edgeSet.delete(sig);
    for (const dep of u.deps.map(validateNodeKey)) put(dep, uk);
  }
  for (const ae of patch.addEdges ?? []) {
    const fk = validateNodeKey(ae.from);
    const tk = validateNodeKey(ae.to);
    const target = nodesByKey.get(tk);
    if (target !== undefined && isLocked(target)) {
      throw fail("conflict", `节点「${tk}」${statusOf(target)}，不能向其追加前置依赖`);
    }
    put(fk, tk);
  }
  return [...edgeSet.values()];
}

function prepareUpdate(
  g: TaskGraphCtx,
  u: PatchTaskGraphNodeInput,
  cur: TaskNodeDbRow,
  vendor: AgentVendor,
  pmId: number,
  inventory?: CapabilityInventory,
): PreparedUpdate {
  const nextTitle = u.title !== undefined ? validateNodeTitle(u.title) : cur.title;
  const nextBrief = u.brief !== undefined ? validateStepBrief(u.brief, cur.node_key) : cur.brief;
  const nextRole = u.role !== undefined ? validateStepRole(u.role, cur.node_key) : cur.role;
  const vendorChanged = u.vendor !== undefined && (u.vendor?.trim() || null) !== cur.vendor;
  const agent = validateStepAgentSetting(
    {
      vendor: u.vendor !== undefined ? u.vendor : cur.vendor,
      model: u.model !== undefined ? u.model : vendorChanged ? null : cur.model,
      effort: u.effort !== undefined ? u.effort : vendorChanged ? null : cur.effort,
    },
    vendor,
    g.modelCatalog,
  );
  const nextMaxTimeMs = u.maxTime !== undefined ? validateStepMaxTime(u.maxTime) : cur.max_time_ms;
  const nextReadonly = u.readonly !== undefined ? (u.readonly ? 1 : 0) : cur.readonly;
  const nextCapabilities = u.caps !== undefined || u.allow !== undefined ? validateStepCapabilities(u.caps, u.allow) : null;
  const nextNoOuterSandbox = u.noOuterSandbox ?? readStepNoOuterSandbox(g.db, cur.id);
  const nextConfirm = u.confirm !== undefined ? (u.confirm ? 1 : 0) : cur.confirm;
  const nextReview = u.review !== undefined ? (u.review ? 1 : 0) : cur.review;
  const nextBase = validateStepBase(u.base !== undefined ? u.base : cur.base, nextReview === 1);
  const nextSlot = u.slot !== undefined ? validateStepSlot(u.slot, cur.node_key) : undefined;
  assertStepSandboxRequest(g, pmId, vendor, {
    noOuterSandbox: nextNoOuterSandbox, vendor: agent.vendor, readonly: nextReadonly, review: nextReview,
    capabilities: nextCapabilities ?? readWorkerCapabilities(g.db, { table: "task_graph_step_capabilities", stepId: cur.id }),
  }, inventory);
  return { cur, nextTitle, nextBrief, nextRole, agent, nextMaxTimeMs, nextBase, nextReadonly, nextNoOuterSandbox, nextCapabilities, nextConfirm, nextReview, nextSlot };
}

function writeUpdateIn(g: TaskGraphCtx, u: PreparedUpdate, t: number): void {
  const { cur } = u;
  g.db.run(
    `UPDATE task_graph_steps
        SET title = ?, brief = ?, vendor = ?, model = ?, effort = ?, readonly = ?, max_time_ms = ?,
            confirm = ?, review = ?, base = ?, updated_at = ?
      WHERE id = ?`,
    u.nextTitle,
    u.nextBrief,
    u.agent.vendor,
    u.agent.model,
    u.agent.effort,
    u.nextReadonly,
    u.nextMaxTimeMs,
    u.nextConfirm,
    u.nextReview,
    u.nextBase,
    t,
    cur.id,
  );
  writeStepRole(g.db, cur.id, u.nextRole);
  writeStepNoOuterSandbox(g.db, cur.id, u.nextNoOuterSandbox);
  if (u.nextCapabilities !== null) writeWorkerCapabilities(g.db, { table: "task_graph_step_capabilities", stepId: cur.id }, u.nextCapabilities);
  if (u.nextSlot !== undefined) writeStepSlot(g.db, cur.id, u.nextSlot);
}

function applySkips(g: TaskGraphCtx, rawSkip: readonly TaskNodeKey[], nodesByKey: ReadonlyMap<TaskNodeKey, TaskNodeDbRow>, t: number): void {
  for (const skRaw of rawSkip) {
    const sk = validateNodeKey(skRaw);
    const cur = nodesByKey.get(sk);
    if (cur === undefined) throw fail("not_found", `要跳过的节点「${sk}」不存在`);
    if (isLocked(cur)) throw fail("conflict", `节点「${sk}」${statusOf(cur)}，无法跳过`);
    g.db.run("UPDATE task_graph_steps SET status = 'done', waiting_for = NULL, skipped = 1, artifact_json = ?, updated_at = ? WHERE id = ?", artifactWithoutWaitReason(cur), t, cur.id);
  }
}

interface PatchPlan {
  graphRow: TaskGraphDbRow;
  patch: PatchTaskGraphSpecInput;
  lists: PatchLists;
  existingNodes: TaskNodeDbRow[];
  nodesByKey: Map<TaskNodeKey, TaskNodeDbRow>;
  removeKeySet: Set<TaskNodeKey>;
  added: NewStep[];
  updates: PreparedUpdate[];
  doneSteps: TaskNodeDbRow[];
  finalEdges: TaskEdge[];
  changedTargets: Set<TaskNodeKey>;
  rankOf: Map<TaskNodeKey, number>;
  nextGoal: string | null | undefined;
}

function planPatch(g: TaskGraphCtx, caller: PmCaller, args: HubArgs<"graph.patch">, context?: HubCallContext): PatchPlan {
  const { patch, lists } = parsePatchSpec(args.specJson);
  validatePatchText(patch, lists);
  const graphRow = resolveGraphForPm(g.db, caller.pmId, { graphId: args.graphId, requireActive: true });
  const existingNodes = listStepRows(g.db, graphRow.id);
  const existingEdges = g.db.all<TaskEdgeDbRow>("SELECT * FROM task_graph_edges WHERE graph_id = ?", graphRow.id);
  const nodesByKey = new Map<TaskNodeKey, TaskNodeDbRow>(existingNodes.map((n) => [n.node_key, n]));
  const doneSteps = collectDoneSteps(patch.doneSteps ?? [], lists, nodesByKey);
  const removeKeySet = takeRemovals(nodesByKey, lists.remove);
  const vendor = caller.vendor as AgentVendor;
  const added = normalizeAdded(g, lists, nodesByKey, vendor);
  for (const step of added) assertStepSandboxRequest(g, caller.pmId, vendor, step, context?.capabilityInventory);
  const finalEdges = patchedEdges(existingEdges, removeKeySet, patch, added, lists.update, nodesByKey);
  const topoOrder = validateDagAndOrder([...nodesByKey.keys(), ...added.map((a) => a.key)], finalEdges);
  const rankOf = new Map<TaskNodeKey, number>(topoOrder.map((k, idx) => [k, idx]));
  const nextGoal = patch.goal !== undefined ? validateGraphGoal(patch.goal) : undefined;
  const updates = lists.update.map((u) => prepareUpdate(g, u, nodesByKey.get(validateNodeKey(u.key))!, vendor, caller.pmId, context?.capabilityInventory));
  const updatedByKey = new Map(updates.map((u) => [u.cur.node_key, u]));
  const doneKeys = new Set(doneSteps.map((step) => step.node_key));
  const skipKeys = new Set(lists.skip.map((raw) => raw.trim()));
  assertReviewStepsHaveTarget(
    [
      ...[...nodesByKey.values()].map((n) => {
        const u = updatedByKey.get(n.node_key);
        return {
          key: n.node_key,
          review: u?.nextReview ?? n.review,
          base: u !== undefined ? u.nextBase : n.base,
          status: doneKeys.has(n.node_key) ? "done" : n.status,
          skipped: skipKeys.has(n.node_key) ? 1 : n.skipped,
        };
      }),
      ...added.map((a) => ({ ...a, status: "pending", skipped: 0 })),
    ],
    finalEdges,
  );
  const changedTargets = changedDependencyTargets(existingEdges, finalEdges);
  for (const u of updates) {
    if (u.cur.base !== u.nextBase || u.cur.review !== u.nextReview || u.cur.brief !== u.nextBrief || u.cur.role !== u.nextRole) {
      changedTargets.add(u.cur.node_key);
    }
  }
  for (const key of changedTargets) {
    if (nodesByKey.get(key)?.review !== 1 && updatedByKey.get(key)?.nextReview !== 1) changedTargets.delete(key);
  }
  return { graphRow, patch, lists, existingNodes, nodesByKey, removeKeySet, added, updates, doneSteps, finalEdges, rankOf, nextGoal, changedTargets };
}

function changedDependencyTargets(before: TaskEdgeDbRow[], after: TaskEdge[]): Set<TaskNodeKey> {
  const removed = new Map(before.map((e) => [edgeSig(e.from_key, e.to_key), e.to_key]));
  const changed = new Set<TaskNodeKey>();
  for (const edge of after) {
    if (!removed.delete(edgeSig(edge.fromKey, edge.toKey))) changed.add(edge.toKey);
  }
  return new Set([...changed, ...removed.values()]);
}

function applyPatchIn(g: TaskGraphCtx, p: Pending, plan: PatchPlan): void {
  const { graphRow, patch } = plan;
  const t = g.now();
  for (const key of plan.changedTargets) {
    const node = plan.nodesByKey.get(key);
    if (node) invalidateStaleReviewIn(g, p, node, t, "patch");
  }
  if (patch.title !== undefined) {
    g.db.run("UPDATE task_graphs SET title = ?, updated_at = ? WHERE id = ?", validateGraphTitle(patch.title), t, graphRow.id);
  }
  if (plan.nextGoal !== undefined) g.db.run("UPDATE task_graphs SET goal = ?, updated_at = ? WHERE id = ?", plan.nextGoal, t, graphRow.id);
  for (const rmKey of plan.removeKeySet) {
    g.db.run("DELETE FROM task_graph_steps WHERE graph_id = ? AND node_key = ?", graphRow.id, rmKey);
  }
  for (const a of plan.added) insertStepRow(g.db, graphRow.id, a, plan.rankOf.get(a.key) ?? 0, t);
  for (const u of plan.updates) writeUpdateIn(g, u, t);
  applySkips(g, plan.lists.skip, plan.nodesByKey, t);
  for (const [k, idx] of plan.rankOf) {
    g.db.run("UPDATE task_graph_steps SET sort_order = ? WHERE graph_id = ? AND node_key = ?", idx, graphRow.id, k);
  }
  g.db.run("DELETE FROM task_graph_edges WHERE graph_id = ?", graphRow.id);
  for (const e of plan.finalEdges) insertEdgeRow(g.db, graphRow.id, e);
  const orderedDone = [...plan.doneSteps].sort((a, b) => (plan.rankOf.get(a.node_key) ?? 0) - (plan.rankOf.get(b.node_key) ?? 0));
  for (const node of orderedDone) {
    if (node.status !== "done") markStepDoneIn(g, p, node, { nodeKey: node.node_key });
  }
}

export function formatUpdatedWaitingPmHint(graph: TaskGraph, updatedKeys: ReadonlySet<TaskNodeKey>): string {
  const waiting = graph.nodes.filter((node) => updatedKeys.has(node.key) && node.status === "waiting" && node.waitingFor === "pm");
  const first = waiting[0];
  if (!first) return "";
  const keys = waiting.map((node) => node.key).join("、");
  const stdin = first.brief?.trim() || first.workerIds.length > 0 ? "" : " --stdin";
  return `updateSteps 已更新「${keys}」，仍等你处理。要启动「${first.key}」，用 ${HUB_COMMAND} worker start --node ${first.key} --graph ${graph.id}${stdin}`;
}

export function patchIn(
  g: TaskGraphCtx,
  p: Pending,
  caller: PmCaller,
  args: HubArgs<"graph.patch">,
  context?: HubCallContext,
): HubResult<"graph.patch"> {
  g.persona.assertPmNotArchived(caller.pmId);
  const plan = planPatch(g, caller, args, context);
  const { graphRow, existingNodes } = plan;
  const wasAllSettled = existingNodes.length > 0 && existingNodes.every((n) => n.status === "done");
  const newlyDone = new Set<TaskNodeKey>([
    ...plan.doneSteps.filter((n) => n.status !== "done").map((n) => n.node_key),
    ...plan.lists.skip.map(validateNodeKey),
  ]);
  applyPatchIn(g, p, plan);
  const refreshedRow = getGraphRow(g.db, graphRow.id)!;
  const progress = recomputeGraphProgressIn(g, p, refreshedRow, caller, context, newlyDone.size > 0 ? { unblockedBy: newlyDone } : undefined);
  syncDeliveryNoteAfterProgressIn(g, p, refreshedRow, wasAllSettled);
  const graph = publishGraphIn(g, p, graphRow.id);
  const progressNote = unlockedNoteOf(progress, graph).replace(/^；/u, "");
  const doneNotes = plan.doneSteps.map((node) => `\n步骤「${node.node_key}」${node.status === "done" ? "已经完成" : "已放行"}。`).join("");
  const hint = formatUpdatedWaitingPmHint(graph, new Set(plan.updates.map((u) => u.cur.node_key)));
  const hasBareDispatched = progress.dispatched.some((d) => !graph.nodes.find((n) => n.key === d.key)?.role);
  const roleReminder = hasBareDispatched ? (g.options.workers?.()?.bareRoleDispatchReminderIn?.(p, caller.id, graphRow.project_id) ?? null) : null;
  return {
    text: [`已更新${formatGraphText(graph, true, { ...g, pmVendor: caller.vendor })}${doneNotes}`, progressNote, hint, roleReminder].filter(Boolean).join("\n"),
    data: { graph },
  };
}
