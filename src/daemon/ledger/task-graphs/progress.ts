import { readStepNoOuterSandbox, sandboxApprovalPendingForStep } from "../sandbox-approvals.ts";
import { DEFAULT_AGENT_VENDOR, type AgentVendor } from "../../../shared/vendors.ts";
import type { AgentSessionRow, MessageId, TaskGraphId, TaskNodeKey } from "../../../shared/domain.ts";
import type { HubCallContext } from "../../../shared/ledger.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import type { PmNoticeSubject } from "../../../shared/pm-notice.ts";
import { UserBlockedError } from "../../../shared/user-blockers.ts";
import { readWorkerCapabilities } from "../capability-rows.ts";
import type { Pending } from "../context.ts";
import type { LedgerPersona } from "../persona.ts";
import { wakeGraphPmIn } from "../pm-notices.ts";
import { stopQueuedDeliveryNotesIn } from "./delivery.ts";
import { reviewDeliveryProblem, reviewTargetOfStep } from "./review-evidence.ts";
import {
  buildStepFirstMessage,
  formatStepUserBlockedMessage,
  formatStepWaitingPmMessage,
  renderGraphStepTask,
} from "../task-graph-handoff.ts";
import { userBlockedPmNote } from "../user-blockers.ts";
import { artifactWithoutWaitReason, artifactWithWaitReason, decisionOf, hasText, readStoredArtifact, readyOutcomeOf, serializeArtifact, withoutReviewEvidence, workerIdsOf } from "./rows.ts";
import { admitStep, queueStep, unqueueSteps } from "./slots.ts";
import { validateDagAndOrder } from "./spec.ts";
import { buildGraphMaps, getGraphRow, hasPendingStepAsk, pendingAsk, pushSlimGraphIn, stepAskOf, touchGraph } from "./store.ts";
import { collectDirectUpstreams } from "./upstream.ts";
import { resolveWorkspacePlan } from "./workspace.ts";
import {
  emptyProgress,
  type GraphMaps,
  type ProgressResult,
  type TaskGraphCtx,
  type TaskGraphDbRow,
  type TaskGraphWorkersBridge,
  type TaskNodeDbRow,
  type TurnedStep,
} from "./types.ts";

interface ProgressRun {
  graphRow: TaskGraphDbRow;
  maps: GraphMaps;
  t: number;
  result: ProgressResult;
  pmSession: AgentSessionRow | null;
  pm: ReturnType<LedgerPersona["pmRow"]>;
  bridge: TaskGraphWorkersBridge | undefined;
  callerSession: AgentSessionRow | null | undefined;
  context: HubCallContext | undefined;
}

type StepPos = { index: number; total: number };
type PmRow = NonNullable<ReturnType<LedgerPersona["pmRow"]>>;
type DispatchPrep = { directUpstreams: ReturnType<typeof collectDirectUpstreams>; renderedTask: string };

function setStepState(g: TaskGraphCtx, run: ProgressRun, node: TaskNodeDbRow, status: string, waitingFor: string | null, waitReason?: "failed"): void {
  const artifactJson = waitReason !== undefined ? artifactWithWaitReason(node, waitReason) : artifactWithoutWaitReason(node, true);
  node.status = status;
  node.waiting_for = waitingFor;
  node.artifact_json = artifactJson;
  g.db.run("UPDATE task_graph_steps SET status = ?, waiting_for = ?, artifact_json = ?, updated_at = ? WHERE id = ?", status, waitingFor, artifactJson, run.t, node.id);
}

export function invalidateStaleReviewIn(g: TaskGraphCtx, p: Pending, node: TaskNodeDbRow, t: number, via: "patch" | "delivery" | "retry" | "reconcile"): boolean {
  if (node.skipped !== 0 || (node.active_worker_id !== null && via !== "retry" && via !== "reconcile")) return false;
  const { artifact, checkpointPending, waitReason } = readStoredArtifact(node.artifact_json);
  const ask = stepAskOf(g, node);
  const clearGate = ask?.gateRef?.checkpoint === true;
  const ordinaryAskId = ask !== null && !clearGate ? node.gate_ask_message_id : null;
  const hasReportFiles = artifact?.deliverables?.some((file) => file.origin?.messageId !== ordinaryAskId);
  if (node.status !== "done" && !checkpointPending && !clearGate && !artifact?.reviewVerdict && !artifact?.verifiedCommit && !hasReportFiles) return false;
  const unanswered = pendingAsk(ask);
  if (clearGate && node.gate_ask_message_id !== null && unanswered) {
    g.messages.settleAskIn(p, node.gate_ask_message_id, { by: "close" });
  }
  if (node.status !== "running" && (node.status === "done" || checkpointPending || clearGate)) {
    const waitingForAnswer = !clearGate && unanswered;
    const waitForPm = via === "reconcile" || (via === "patch" && node.status === "waiting");
    node.status = waitingForAnswer || waitForPm ? "waiting" : "pending";
    node.waiting_for = waitingForAnswer ? "user" : waitForPm ? "pm" : null;
  }
  const remainingWait = node.status === "waiting" && waitReason !== "review_failed" ? waitReason : undefined;
  node.artifact_json = serializeArtifact(withoutReviewEvidence(artifact, ordinaryAskId), false, undefined, remainingWait);
  if (clearGate) {
    node.gate_question = null;
    node.gate_options_json = null;
    node.gate_summary_md = null;
    node.gate_recommended = null;
    node.gate_ask_message_id = null;
    node.decision_json = null;
  }
  g.db.run(
    `UPDATE task_graph_steps
        SET status = ?, waiting_for = ?, artifact_json = ?, gate_question = ?, gate_options_json = ?,
            gate_summary_md = ?, gate_recommended = ?, gate_ask_message_id = ?, decision_json = ?,
            updated_at = ?
      WHERE id = ?`,
    node.status, node.waiting_for, node.artifact_json, node.gate_question, node.gate_options_json,
    node.gate_summary_md, node.gate_recommended, node.gate_ask_message_id, node.decision_json, t,
    node.id,
  );
  return true;
}

export function publishReconciledDeliveryIn(g: TaskGraphCtx, p: Pending, graphId: TaskGraphId): void {
  const graphRow = getGraphRow(g.db, graphId);
  if (graphRow?.status === "active") {
    const maps = buildGraphMaps(g.db, graphId);
    const t = g.now();
    let invalidated = false;
    for (const step of maps.nodeRows) {
      if (step.review !== 1 || step.skipped !== 0 || step.artifact_json === null) continue;
      const target = reviewTargetOfStep(g.db, step);
      if (target?.snapshot != null && reviewDeliveryProblem(g.db, { graphRow, step, ...maps }, target) !== null) {
        if (invalidateStaleReviewIn(g, p, step, t, "reconcile")) invalidated = true;
      }
    }
    if (invalidated) stopQueuedDeliveryNotesIn(g, p, graphRow.conversation_id, graphId);
  }
  pushSlimGraphIn(g, p, graphId);
}

function retractIfUpstreamReopened(g: TaskGraphCtx, run: ProgressRun, node: TaskNodeDbRow): boolean {
  if (node.status !== "waiting" || node.active_worker_id !== null || workerIdsOf(node).length > 0 || node.decision_json !== null) {
    return false;
  }
  const artifactJson = artifactWithoutWaitReason(node);
  node.status = "pending";
  node.waiting_for = null;
  node.artifact_json = artifactJson;
  g.db.run(
    "UPDATE task_graph_steps SET status = 'pending', waiting_for = NULL, artifact_json = ?, updated_at = ? WHERE id = ?",
    artifactJson,
    run.t,
    node.id,
  );
  return true;
}

function prepareDispatch(g: TaskGraphCtx, run: ProgressRun, node: TaskNodeDbRow, pos: StepPos): DispatchPrep {
  const { graphRow, maps } = run;
  return {
    directUpstreams: collectDirectUpstreams(g.db, graphRow, node.node_key, maps.byKey, maps.incoming),
    renderedTask: renderGraphStepTask({
      goal: graphRow.goal,
      stepTitle: node.title,
      index: pos.index,
      total: pos.total,
      brief: node.brief!,
      review: node.review === 1,
    }),
  };
}

function dispatchWorkerIn(
  g: TaskGraphCtx,
  p: Pending,
  run: ProgressRun,
  node: TaskNodeDbRow,
  pos: StepPos,
  prep: DispatchPrep,
  bridge: TaskGraphWorkersBridge,
  pm: PmRow,
): number {
  const { graphRow, maps, pmSession } = run;
  const { directUpstreams, renderedTask } = prep;
  const workspacePlan = resolveWorkspacePlan(g.db, { graphRow, step: node, ...maps });
  const worker = bridge.dispatchStepWorkerIn(p, {
    pmId: graphRow.pm_id,
    pmVendor: (pmSession?.vendor ?? pm.vendor ?? DEFAULT_AGENT_VENDOR) as AgentVendor,
    pmModel: pmSession?.model ?? pm.default_model ?? null,
    pmEffort: pmSession?.effort ?? pm.effort ?? null,
    title: node.title,
    task: renderedTask,
    role: node.role,
    vendor: (node.vendor as AgentVendor | null) ?? null,
    model: node.model,
    effort: node.effort,
    readonly: node.readonly === 1,
    capabilities: readWorkerCapabilities(g.db, { table: "task_graph_step_capabilities", stepId: node.id }),
    maxTimeMs: node.max_time_ms,
    sandboxStepId: readStepNoOuterSandbox(g.db, node.id) ? node.id : undefined,
    workspacePlan,
    buildFirstMessage: (sessionId, inheritedFromWorkerId, workerRecord, projectCard) =>
      buildStepFirstMessage({
        graph: { id: graphRow.id, title: graphRow.title, goal: graphRow.goal },
        step: {
          key: node.node_key,
          title: node.title,
          ...pos,
          brief: node.brief!,
          review: node.review === 1,
          decision: decisionOf(node),
          gateQuestion: node.gate_question,
        },
        worker: workerRecord,
        project: projectCard,
        directUpstreams,
        inheritedFromWorkerId,
        sessionId,
        launchDir: g.options.launchDir,
      }),
    context: run.context,
  });
  return worker.id;
}

function markDispatched(g: TaskGraphCtx, run: ProgressRun, node: TaskNodeDbRow, workerId: number): void {
  const prevIds = workerIdsOf(node);
  const nextIds = prevIds.includes(workerId) ? prevIds : [...prevIds, workerId];
  const sandboxPending = sandboxApprovalPendingForStep(g.db, node.id);
  const artifactJson = artifactWithoutWaitReason(node);
  node.status = sandboxPending ? "waiting" : "running";
  node.waiting_for = sandboxPending ? "user" : null;
  node.skipped = 0;
  node.active_worker_id = workerId;
  node.worker_ids_json = JSON.stringify(nextIds);
  node.artifact_json = artifactJson;
  g.db.run(
    `UPDATE task_graph_steps
        SET status = ?,
            waiting_for = ?,
            skipped = 0,
            active_worker_id = ?,
            worker_ids_json = ?,
            artifact_json = ?,
            updated_at = ?
      WHERE id = ?`,
    node.status,
    node.waiting_for,
    workerId,
    node.worker_ids_json,
    artifactJson,
    run.t,
    node.id,
  );
  run.result.dispatched.push({ key: node.node_key, title: node.title, workerId });
}

function onDispatchErrorIn(g: TaskGraphCtx, p: Pending, run: ProgressRun, node: TaskNodeDbRow, pos: StepPos, error: unknown): void {
  const { graphRow, t } = run;
  const graph = { id: graphRow.id, title: graphRow.title };
  const step = { key: node.node_key, title: node.title, ...pos };
  const userBlockers = g.options.userBlockers;
  if (error instanceof UserBlockedError && userBlockers !== undefined) {
    const blocker = userBlockers.raiseIn(p, error.blocker.kind, error.blocker.vendor, graphRow.conversation_id);
    setStepState(g, run, node, "waiting", "user");
    userBlockers.blockStep(node.id, blocker.id);
    const note = userBlockedPmNote(blocker);
    run.result.userBlocked.push({ key: node.node_key, note });
    if (run.callerSession == null) {
      wakeGraphPmIn(g, p, graphRow, {
        kind: "graph.step_user_blocked", graphId: graph.id, nodeKey: node.node_key, blockerId: blocker.id,
      }, formatStepUserBlockedMessage({ graph, step, note }));
    }
    return;
  }
  const reason = error instanceof Error ? error.message : String(error);
  setStepState(g, run, node, "waiting", "pm", "failed");
  run.result.dispatchFailed.push({ key: node.node_key, title: node.title, index: pos.index, total: pos.total, reason });
  if (run.callerSession == null) {
    wakeGraphPmIn(g, p, graphRow, {
      kind: "graph.steps_waiting_pm", graphId: graph.id, stepKeys: [node.node_key], reason: `autodispatch-failed:${node.node_key}:${t}`,
    }, formatStepWaitingPmMessage({ graph, step, workerId: null, reasonLabel: "自动开工未成功", detailBody: reason }));
  }
}

function autoDispatchIn(
  g: TaskGraphCtx,
  p: Pending,
  run: ProgressRun,
  node: TaskNodeDbRow,
  pos: StepPos,
  bridge: TaskGraphWorkersBridge,
  pm: PmRow,
): void {
  const prep = prepareDispatch(g, run, node, pos);
  const mark = { changes: p.changes.length, actions: p.actions.length, stops: p.stops.length };
  g.db.exec("SAVEPOINT sp_auto_dispatch");
  try {
    const workerId = dispatchWorkerIn(g, p, run, node, pos, prep, bridge, pm);
    g.db.exec("RELEASE SAVEPOINT sp_auto_dispatch");
    markDispatched(g, run, node, workerId);
  } catch (error) {
    // A failed dispatch must leave no rows and no queued side effects behind.
    g.db.exec("ROLLBACK TO SAVEPOINT sp_auto_dispatch");
    g.db.exec("RELEASE SAVEPOINT sp_auto_dispatch");
    p.changes.length = mark.changes;
    p.actions.length = mark.actions;
    p.stops.length = mark.stops;
    onDispatchErrorIn(g, p, run, node, pos, error);
  }
}

function advanceReadyStepIn(g: TaskGraphCtx, p: Pending, run: ProgressRun, node: TaskNodeDbRow, orderIdx: number): boolean {
  if (hasText(node.gate_question) && node.decision_json === null) {
    const pendingAsk = hasPendingStepAsk(g, node);
    if (pendingAsk || node.gate_ask_message_id === null) {
      const waitingFor = pendingAsk ? "user" : "pm";
      setStepState(g, run, node, "waiting", waitingFor);
      run.result.turned.push({ key: node.node_key, title: node.title, waitingFor, question: node.gate_question });
      return false;
    }
  }
  const outcome = readyOutcomeOf(node);
  // Settling starts nothing, so it does not wait for a slot.
  if (outcome === "settle") {
    setStepState(g, run, node, "done", null);
    return true;
  }
  const admission = admitStep(g.db, node.graph_id, node.node_key);
  if (admission.kind === "queued") {
    queueStep(g.db, node.id, run.t);
    const { slot, position, holder } = admission;
    run.result.queued.push({ key: node.node_key, slot, position, holder, then: outcome });
    return false;
  }
  const { bridge, pm } = run;
  if (outcome === "start" && bridge !== undefined && pm !== null) {
    const { nodeRows } = run.maps;
    const pos = { index: nodeRows.findIndex((r) => r.node_key === node.node_key) + 1 || orderIdx + 1, total: nodeRows.length };
    autoDispatchIn(g, p, run, node, pos, bridge, pm);
    return false;
  }
  setStepState(g, run, node, "waiting", "pm");
  run.result.turned.push({ key: node.node_key, title: node.title, waitingFor: "pm" });
  return false;
}

export function recomputeGraphProgressIn(
  g: TaskGraphCtx,
  p: Pending,
  graphRow: TaskGraphDbRow,
  callerSession?: AgentSessionRow | null,
  context?: HubCallContext,
  opts: { retractBlockedWaiting?: boolean; unblockedBy?: ReadonlySet<TaskNodeKey> } = {},
): ProgressResult {
  const retractBlockedWaiting = opts.retractBlockedWaiting ?? true;
  const maps = buildGraphMaps(g.db, graphRow.id);
  if (maps.nodeRows.length === 0) return emptyProgress();
  const order = validateDagAndOrder(
    maps.nodeRows.map((n) => n.node_key),
    maps.edges,
  );
  const t = g.now();
  const pmSession = callerSession ?? g.sessions.currentSession(graphRow.conversation_id);
  const run: ProgressRun = {
    graphRow,
    maps,
    t,
    result: emptyProgress(),
    pmSession,
    pm: g.persona.pmRow(graphRow.pm_id),
    bridge: g.options.workers?.(),
    callerSession,
    context,
  };
  const notReady: number[] = [];
  const settled = new Set<TaskNodeKey>();
  const touched = new Set<TaskNodeKey>(opts.unblockedBy);
  for (let idx = 0; idx < order.length; idx++) {
    const key = order[idx]!;
    const node = maps.byKey.get(key)!;
    const incoming = maps.incoming.get(key) ?? [];
    const upsDone = incoming.every((u) => settled.has(u));
    const newlyUnblocked = upsDone && incoming.some((u) => touched.has(u));
    if (retractBlockedWaiting && !upsDone) {
      if (node.review !== 1 || !invalidateStaleReviewIn(g, p, node, t, "delivery")) {
        retractIfUpstreamReopened(g, run, node);
      }
    }
    if (node.status === "pending" && !upsDone) notReady.push(node.id);
    if (node.status === "pending" && upsDone) {
      if (advanceReadyStepIn(g, p, run, node, idx)) {
        settled.add(key);
        touched.add(key);
      }
    } else if (newlyUnblocked && node.status === "waiting" && node.waiting_for === "pm" && node.active_worker_id === null) {
      run.result.turned.push({ key: node.node_key, title: node.title, waitingFor: "pm" });
    } else if (node.status === "done" && upsDone) {
      settled.add(key);
      if (newlyUnblocked) touched.add(key);
    }
  }
  unqueueSteps(g.db, notReady);
  touchGraph(g.db, graphRow.id, run.t);
  return run.result;
}

export function wakePmForTurnedIn(
  g: TaskGraphCtx,
  p: Pending,
  graphRow: TaskGraphDbRow,
  turned: readonly TurnedStep[],
  lead: string,
  dedupeRef: string,
  decision?: Extract<PmNoticeSubject, { kind: "graph.steps_waiting_pm" }>["decision"],
): MessageId | null {
  const forPm = turned.filter((u) => u.waitingFor === "pm");
  if (forPm.length === 0) return null;
  const first: TaskNodeKey = forPm[0]!.key;
  const text = `【任务图 #${graphRow.id}「${graphRow.title}」】${lead}轮到了：${forPm.map((u) => `${u.key}（${u.title}${u.question === undefined ? "" : `：${u.question}`}）`).join("、")}，等你处理。` +
    `给它派 Worker 用 ${HUB_COMMAND} worker start --node ${first} --graph ${graphRow.id}，不需要了用 ${HUB_COMMAND} graph skip ${first} --graph ${graphRow.id}。`;
  return wakeGraphPmIn(g, p, graphRow, {
    kind: "graph.steps_waiting_pm", graphId: graphRow.id, stepKeys: forPm.map((u) => u.key), reason: dedupeRef, decision,
  }, text);
}
