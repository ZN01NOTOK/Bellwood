import { assertOwnerTurn } from "../search-grant.ts";
import { grantSearch } from "../search-cursor.ts";
import { checkBeforeStart } from "./before-start.ts";
import { stageResourceWork } from "./manual-resume.ts";
import { graphSlot } from "./resources.ts";
import { observesUnsandboxed } from "./resource-readiness.ts";
import { needsStartReceipt, prepareWorkStart } from "../task-groups.ts";
import { normalizeName, normalizeWorkerTitle } from "../../../shared/domain.ts";
import { checkWorkerGroup } from "../../../shared/worker-group.ts";
import { HUB_LIMITS } from "../../../shared/hub-limits.ts";
import type { AgentSessionRow, WorkerId } from "../../../shared/domain.ts";
import { HUB_HELP_ONLY_COMMANDS, type HubArgs, type HubResult, type ProjectCard, type WorkerStartQueuedResult } from "../../../shared/hub.ts";
import type { HubCallContext } from "../../../shared/ledger.ts";
import { TAKEOVER_PREDECESSORS_MAX } from "../../../shared/limits.ts";
import { HUB_COMMAND } from "../../../shared/names.ts";
import { reviewTakeoverWorkspaceNote } from "../../../shared/review.ts";
import { DESIGN_VENDORS, vendorLabel, vendorSpec, type AgentVendor } from "../../../shared/vendors.ts";
import type { ResolvedWorkerRole } from "../../../shared/worker-roles.ts";
import { SETUP_RECEIPT_NOTE, buildWorkerFirstMessage } from "../../prompt.ts";
import { checkReadonlyWorkerSandbox } from "../../driver/kernel-readonly.ts";
import { WORKER_NEEDS_OS_SANDBOX_MESSAGE } from "../../driver/write-scope.ts";
import {
  INHERIT_WORKER_CAPABILITIES,
  blockedWorkerCapabilities,
  vendorSupportsAnyCapabilityIsolation,
  vendorSupportsCapabilityIsolation,
  workerCapabilitiesOf,
  type CapabilityInventory,
  type CapabilityPolicy,
  type WorkerCapabilities,
} from "../../../shared/pm-capabilities.ts";
import { assertHubLimit, fail } from "../context.ts";
import type { Pending } from "../context.ts";
import { readPmCapabilityPolicy } from "../pm-capabilities.ts";
import { toWorkerRecord } from "../rows.ts";
import type { ProjectDbRow, WorkerDbRow } from "../rows.ts";
import { renderGraphStepTask } from "../task-graph-handoff.ts";
import type { StepWorkspacePlan, WorkerBindTarget } from "../task-graphs.ts";
import { newestFirst } from "../takeover.ts";
import type { TakeoverPredecessor } from "../takeover.ts";
import { workerRow, workerSession } from "./ctx.ts";
import {
  assertAgentVendor,
  checkTargetVendorUsable,
  resolveWorkerModelEffort,
  insertWorkerRowsIn,
  insertWorkerSessionIn,
  kickOffWorkerIn,
  probeWorkspaceForStep,
  reusableWorktree,
  type InheritedWorkspace,
  type WorkspaceProbe,
} from "./create.ts";
import { assertWorktreeFree, endWorkerIn, type EndedWorker } from "./lifecycle.ts";
import { bareRoleDispatchReminderIn } from "./dispatch.ts";
import { isWorkerInFlight } from "./lines.ts";
import { cancelQueuedWorkerPmNoticesIn } from "./stale-notices.ts";
import { WORKTREE_DIRTY_NOTE, describeWorkspace, newReviewJson, notStarted, validMaxTimeMs, validTask } from "./text.ts";
import { requireSandboxRequest } from "./sandbox.ts";
import { admitQueueHeadIn, enqueueWorkerIn, queueStartRefusal } from "./queue.ts";
import { queueStateOf, queueStateText } from "./queue-state.ts";
import { registerReviewIn } from "./review-start.ts";
import { workerDesignConflict } from "../../../shared/worker-protection.ts";
import { workerQueueConflict } from "../../../shared/worker-queue.ts";
import type { PmCaller, WorkersCtx } from "./types.ts";

type StartArgs = HubArgs<"worker.start">;
type Takeover = ReturnType<typeof planTakeover>;
type ReviewPlan = Extract<StepWorkspacePlan, { kind: "review" }>;
type UpstreamInherit = Extract<StepWorkspacePlan, { kind: "inherit" }>;
type StartTask = { title: string; task: string; pmNote: string | null; stepHasBrief: boolean };
type StartAgent = { vendor: AgentVendor; setting: ReturnType<typeof resolveWorkerModelEffort>; readonly: boolean; capabilities: WorkerCapabilities };
type StartWorkspace = {
  reviewPlan: ReviewPlan | null;
  inherit: WorkerDbRow | null;
  upstreamInherit: UpstreamInherit | null;
  effectiveInherit: (InheritedWorkspace & { fromWorkerId: WorkerId }) | null;
  probe: WorkspaceProbe;
  workspace: "worktree" | "main";
  detachedReadonly: boolean;
};

function planTakeover(w: WorkersCtx, target: WorkerBindTarget, projectId: number, noWorktree: boolean) {
  const allNewestFirst = newestFirst(target.workerIds, target.workerIds.length)
    .map((id) => workerRow(w, id))
    .filter((x): x is WorkerDbRow => x !== null);
  const predecessors = allNewestFirst.slice(0, TAKEOVER_PREDECESSORS_MAX);
  const inherit = noWorktree ? null : (allNewestFirst.find((x) => reusableWorktree(x, projectId)) ?? null);
  const first = allNewestFirst.at(-1) ?? null;
  const openById = new Map<WorkerId, WorkerDbRow>();
  if (target.activeWorkerId !== null) {
    const active = workerRow(w, target.activeWorkerId);
    if (active !== null && active.status === "open") openById.set(active.id, active);
  }
  for (const x of allNewestFirst) {
    if (x.status === "open") openById.set(x.id, x);
  }
  return { predecessors, inherit, originalTask: first?.task ?? null, openOld: [...openById.values()] };
}

const graphStepTask = (bindTarget: WorkerBindTarget, brief: string, pmNote?: string | null): string =>
  renderGraphStepTask({
    goal: bindTarget.graphGoal,
    stepTitle: bindTarget.nodeTitle,
    index: bindTarget.index,
    total: bindTarget.total,
    brief,
    review: bindTarget.review,
    ...(pmNote !== undefined ? { pmNote } : {}),
  });

const pmNoteOf = (args: StartArgs): string | null =>
  typeof args.task === "string" && args.task.trim() !== "" ? validTask(args.task, "项目经理的补充") : null;

function resolveStartTask(args: StartArgs, bindTarget: WorkerBindTarget | undefined, takeover: Takeover | null): StartTask {
  const latest = takeover?.predecessors[0] ?? null;
  const stepHasBrief = bindTarget !== undefined && bindTarget.brief !== null && bindTarget.brief.trim() !== "";
  const explicitTitle = typeof args.title === "string" ? args.title.trim() : "";
  assertHubLimit("worker.title", explicitTitle);
  const fallbackTitle = stepHasBrief && bindTarget !== undefined ? bindTarget.nodeTitle : (latest?.title ?? bindTarget?.nodeTitle ?? "");
  const title = explicitTitle !== ""
    ? normalizeName(explicitTitle, HUB_LIMITS["worker.title"].max)
    : normalizeWorkerTitle(fallbackTitle);
  if (title === null) throw fail("invalid", "Worker 的标题不能是空的，也不能带换行等控制字符");
  if (stepHasBrief && bindTarget !== undefined) {
    const pmNote = pmNoteOf(args);
    const task = graphStepTask(bindTarget, bindTarget.brief!, pmNote);
    assertHubLimit("worker.task", task);
    return { title, task, pmNote, stepHasBrief };
  }
  if (takeover !== null && takeover.originalTask !== null) {
    const pmNote = pmNoteOf(args);
    const task = pmNote === null ? takeover.originalTask : `${takeover.originalTask.trimEnd()}\n\n## 项目经理的补充（换人接手时）\n\n${pmNote.trim()}`;
    assertHubLimit("worker.task", task);
    return { title, task, pmNote, stepHasBrief };
  }
  return { title, task: validTask(args.task, "任务说明"), pmNote: null, stepHasBrief };
}

function resolveStartAgent(w: WorkersCtx, caller: PmCaller, args: StartArgs, bindTarget: WorkerBindTarget | undefined): StartAgent {
  let vendor = (bindTarget?.vendor ?? caller.vendor) as AgentVendor;
  if (args.vendor !== undefined) {
    assertAgentVendor(args.vendor);
    vendor = args.vendor as AgentVendor;
    checkTargetVendorUsable(w, vendor);
  } else if (bindTarget?.vendor !== null && bindTarget?.vendor !== undefined) {
    assertAgentVendor(bindTarget.vendor);
    checkTargetVendorUsable(w, vendor);
  } else if (args.design && !DESIGN_VENDORS.includes(vendor)) {
    vendor = DESIGN_VENDORS[0]!;
    checkTargetVendorUsable(w, vendor);
  }
  if (args.design && !DESIGN_VENDORS.includes(vendor)) {
    throw fail("invalid", `${vendorLabel(vendor)} 不能发布设计。去掉 --vendor，或改用 ${DESIGN_VENDORS.join("、")}`);
  }
  const reuseStepModel = bindTarget !== undefined && args.vendor === undefined;
  const givenModel = typeof args.model === "string" ? args.model.trim() || null : reuseStepModel ? bindTarget.model : null;
  if (givenModel !== null) assertHubLimit("worker.model", givenModel);
  const givenEffort = args.effort === undefined && reuseStepModel ? bindTarget.effort ?? undefined : args.effort;
  const setting = resolveWorkerModelEffort(w, {
    vendor,
    model: givenModel,
    effort: typeof givenEffort === "string" ? givenEffort.trim() || undefined : givenEffort,
    defaults: vendor === caller.vendor ? { model: caller.model, effort: caller.effort } : null,
  });
  const readonly = !!args.review || (args.readonly !== undefined ? args.readonly === true : (bindTarget?.readonly ?? false));
  return { vendor, setting, readonly, capabilities: resolveStartCapabilities(args, bindTarget) };
}

function resolveStartCapabilities(args: StartArgs, bindTarget: WorkerBindTarget | undefined): WorkerCapabilities {
  if (args.caps === undefined && args.allow === undefined) return bindTarget?.capabilities ?? INHERIT_WORKER_CAPABILITIES;
  const caps = workerCapabilitiesOf(args.caps, args.allow);
  if ("error" in caps) throw fail("invalid", caps.error);
  return caps;
}

function inheritsUpstreamWorktree(w: WorkersCtx, bindTarget: WorkerBindTarget | undefined, candidate: WorkerDbRow | null): boolean {
  if (bindTarget?.base !== "main" || candidate === null || candidate.worktree_path === null) return false;
  const ownerId = w.db.get<{ id: number }>("SELECT min(id) AS id FROM workers WHERE worktree_path = ?", candidate.worktree_path)?.id;
  return ownerId !== undefined && !bindTarget.workerIds.includes(ownerId);
}

function resolveStartWorkspace(
  w: WorkersCtx,
  project: ProjectDbRow,
  card: ProjectCard,
  args: StartArgs,
  context: HubCallContext,
  bindTarget: WorkerBindTarget | undefined,
  takeover: Takeover | null,
  useDetachedReadonly: boolean,
): StartWorkspace {
  const reviewPlan: ReviewPlan | null = args.review ? { kind: "review", branch: args.review.branch }
    : bindTarget?.workspacePlan.kind === "review" ? bindTarget.workspacePlan : null;
  if (reviewPlan !== null && args.noWorktree === true) {
    throw fail("invalid", `审查步骤只能在 detached 检出被审分支 ${reviewPlan.branch} 的独立审查目录里干活，不能用 --no-worktree`);
  }
  const forceDetached = reviewPlan === null && useDetachedReadonly;
  const candidateInherit = forceDetached ? null : (takeover?.inherit ?? null);
  const inherit = reviewPlan === null && !inheritsUpstreamWorktree(w, bindTarget, candidateInherit) ? candidateInherit : null;
  const upstreamInherit =
    !forceDetached && args.noWorktree !== true && inherit === null && bindTarget?.workspacePlan.kind === "inherit"
      ? bindTarget.workspacePlan
      : null;
  const effectiveInherit =
    inherit !== null
      ? { fromWorkerId: inherit.id, worktreePath: inherit.worktree_path!, branch: inherit.branch!, baseCommit: inherit.base_commit! }
      : upstreamInherit;
  let probe: WorkspaceProbe = { isRepoWithCommit: false, hasUncommittedChanges: false };
  if (args.noWorktree !== true && effectiveInherit === null && reviewPlan === null) {
    probe = forceDetached && bindTarget?.workspacePlan.kind === "inherit"
      ? { isRepoWithCommit: true, hasUncommittedChanges: false }
      : probeWorkspaceForStep(w, project.id, card.mainFolder, context, bindTarget !== undefined);
  }
  const workspace = effectiveInherit !== null || reviewPlan !== null || probe.isRepoWithCommit ? "worktree" : "main";
  return { reviewPlan, inherit, upstreamInherit, effectiveInherit, probe, workspace, detachedReadonly: forceDetached && workspace === "worktree" };
}

/** Read the predecessor records before closing the old Worker, which is ended as incomplete. */
function endPredecessorsIn(w: WorkersCtx, p: Pending, takeover: Takeover | null, bindTarget: WorkerBindTarget | undefined) {
  let predecessors: TakeoverPredecessor[] | null = null;
  const endedOld: EndedWorker[] = [];
  if (takeover !== null && bindTarget !== undefined) {
    const openIds = new Set(takeover.openOld.map((x) => x.id));
    const inFlightIds = new Set(takeover.openOld.filter((x) => !notStarted(x) && isWorkerInFlight(w, x)).map((x) => x.id));
    predecessors = takeover.predecessors.map((x) => ({
      worker: x,
      session: workerSession(w, x),
      endedNote: openIds.has(x.id)
        ? inFlightIds.has(x.id)
          ? "换人时它还在跑这一轮，后台已打断它，并按“没做完”把它收工（节点不标完成）。"
          : "换人时它还开着（没在跑），后台已按“没做完”把它收工（节点不标完成）。"
        : "它已经收工了。",
    }));
    const latest = takeover.predecessors[0];
    if (latest?.status === "ended") cancelQueuedWorkerPmNoticesIn(w, p, latest);
    for (const old of takeover.openOld) {
      endedOld.push(endWorkerIn(w, p, old, { notifyGraph: false }));
    }
  }
  return { predecessors, endedOld };
}

function takeoverWorkspaceNote(
  worker: WorkerDbRow,
  card: ProjectCard,
  args: StartArgs,
  space: StartWorkspace,
  bindTarget: WorkerBindTarget,
  takeover: Takeover,
): string {
  const { reviewPlan, inherit, upstreamInherit } = space;
  const branches = [...new Set(takeover.predecessors.map((x) => x.branch).filter((b): b is string => b !== null && b !== ""))];
  const branchNote = branches.length === 0 ? "" : `前任的分支 ${branches.join("、")} 还在，要的话自己合进来。`;
  if (reviewPlan !== null) {
    return reviewTakeoverWorkspaceNote(worker.worktree_path!, reviewPlan.branch);
  }
  if (inherit !== null) {
    return `你就在前任 Worker #${inherit.id} 的工作目录 ${inherit.worktree_path} 和分支 ${inherit.branch} 上，没提交的改动都还在，先看 git status 和 git log。`;
  }
  if (upstreamInherit !== null) {
    return `前任没有建成工作目录，你接着用上一步（Worker #${upstreamInherit.fromWorkerId}）的工作目录 ${upstreamInherit.worktreePath} 和分支 ${upstreamInherit.branch}：它的提交、没提交的文件和装好的依赖都在，不要另开分支。${branchNote}`;
  }
  if (args.noWorktree === true) {
    return `这次按项目经理的要求直接在项目主文件夹 ${card.mainFolder} 里干（--no-worktree），没有接手前任的工作目录。${branchNote}`;
  }
  if (space.workspace === "main") {
    return `你在项目主文件夹 ${card.mainFolder} 里干活，和前任是同一个目录，前任没提交的改动也都还在，先看 git status。`;
  }
  if (worker.branch === null) {
    if (bindTarget.workspacePlan.kind === "fork") {
      return `你在新开的一次性只读 worktree ${worker.worktree_path}（detached HEAD，用完即毁）里，从上游分支 ${bindTarget.workspacePlan.baseBranch} 最新提交开始。${branchNote}`;
    }
    if (bindTarget.workspacePlan.kind === "inherit") {
      return `你在新开的一次性只读 worktree ${worker.worktree_path}（detached HEAD，用完即毁）里，从上游分支 ${bindTarget.workspacePlan.branch} 最新提交开始，不与上游共享可写目录。${branchNote}`;
    }
    return `你在新开的一次性只读 worktree ${worker.worktree_path}（detached HEAD，用完即毁）里，从主文件夹最后一次提交开始。${branchNote}`;
  }
  if (bindTarget.workspacePlan.kind === "fork") {
    return `前任没有还能接手的工作目录（已清理或没建成），你在新开的 worktree ${worker.worktree_path}（分支 ${worker.branch}）里，从上游分支 ${bindTarget.workspacePlan.baseBranch} 最新提交开始。${branchNote}`;
  }
  if (bindTarget.base === "main" && takeover.inherit !== null) {
    return `本步已改为从主干新开分支（base: main），不接手上游的工作目录，你在新开的 worktree ${worker.worktree_path}（分支 ${worker.branch}）里，从主文件夹最后一次提交开始。${branchNote}`;
  }
  return `前任没有还能接手的工作目录（已清理或没建成），你在新开的 worktree ${worker.worktree_path}（分支 ${worker.branch}）里，从主文件夹最后一次提交开始。${branchNote}`;
}

function takeoverBaseTask(bindTarget: WorkerBindTarget, takeover: Takeover, brief: StartTask): string {
  if (brief.stepHasBrief) return graphStepTask(bindTarget, bindTarget.brief!);
  if (takeover.originalTask !== null && !takeover.originalTask.includes("## 你这一步：")) return graphStepTask(bindTarget, takeover.originalTask);
  return takeover.originalTask ?? brief.task;
}

function takeoverMessage(
  w: WorkersCtx,
  start: { worker: WorkerDbRow; session: AgentSessionRow; card: ProjectCard; args: StartArgs; agent: StartAgent; brief: StartTask; space: StartWorkspace },
  bindTarget: WorkerBindTarget,
  takeover: Takeover,
  predecessors: TakeoverPredecessor[],
): string | null {
  const { worker, session, brief, space } = start;
  const workspaceNote = takeoverWorkspaceNote(worker, start.card, start.args, space, bindTarget, takeover);
  const upstreamHandoff = bindTarget.buildUpstreamHandoff(session.id, space.effectiveInherit?.fromWorkerId ?? null);
  return (
    w.options.takeover?.takeoverMessage({
      graph: { id: bindTarget.graphId, title: bindTarget.graphTitle },
      node: { key: bindTarget.nodeKey, title: bindTarget.nodeTitle, index: bindTarget.index, total: bindTarget.total },
      worker: { id: worker.id, title: worker.title },
      predecessors,
      workspaceNote,
      task: takeoverBaseTask(bindTarget, takeover, brief),
      upstreamHandoff,
      pmNote: brief.pmNote,
    }) ?? null
  );
}

function capabilitiesReceiptNote(
  caps: WorkerCapabilities,
  project: CapabilityPolicy,
  vendor: AgentVendor,
  inventory?: CapabilityInventory,
): string {
  if (caps.mode === "inherit") return "";
  if (!vendorSupportsAnyCapabilityIsolation(vendor, inventory)) {
    return `。注意：${vendorLabel(vendor)} 不支持按会话隔离外接能力，--caps ${caps.mode} 不会生效，仍沿用其本机全局配置`;
  }
  const skillSharedNote = vendorSupportsCapabilityIsolation(vendor, "skill", inventory)
    ? ""
    : `（${vendorLabel(vendor)} 不支持按会话隔离 Skill，仅 MCP 受控）`;
  if (caps.mode === "none") return `。它不带外接能力（不挂 MCP、Skill、连接器；读写文件、终端和 hub 照常）${skillSharedNote}`;
  const blocked = blockedWorkerCapabilities(project, caps, inventory, vendor);
  const mounted = caps.allow.filter((key) => !blocked.includes(key));
  const head = mounted.length === 0 ? "。点名的外接能力一项都挂不上，等于不带" : `。外接能力只挂 ${mounted.join("、")}`;
  const blockedNote = blocked.length === 0 ? "" : `；${blocked.join("、")} 在这个项目的能力设置里是关的，挂不上，要用先请用户在项目资料页的 Capabilities 里打开（${HUB_HELP_ONLY_COMMANDS.caps}）`;
  return `${head}${blockedNote}${skillSharedNote}`;
}

const freshWorktree = (space: StartWorkspace) => space.workspace === "worktree" && space.effectiveInherit === null;

function startReceipt(
  w: WorkersCtx,
  worker: WorkerDbRow,
  project: ProjectDbRow,
  card: ProjectCard,
  args: StartArgs,
  start: { agent: StartAgent; brief: StartTask; space: StartWorkspace; role: ResolvedWorkerRole | null },
  handover: { bindTarget: WorkerBindTarget | undefined; takeover: Takeover | null; endedOld: EndedWorker[] },
  inventory?: CapabilityInventory,
): string {
  const { id, title } = worker;
  const { agent, brief, space, role } = start;
  const { bindTarget, takeover, endedOld } = handover;
  const roleTag = role === null ? "" : `（角色：${role.name} r${role.revision}）`;
  const notes: string[] = [];
  if (takeover !== null && bindTarget !== undefined) {
    const old =
      endedOld.length === 0
        ? ""
        : `已先把节点上还挂着的 ${endedOld.map((e) => `Worker #${e.ended.id}${e.interrupted ? "（打断了它正在跑的那一轮）" : ""}`).join("、")} 收工，节点不标完成；`;
    notes.push(
      `${old}已派出 Worker #${id}“${title}”${roleTag}接手任务图 #${bindTarget.graphId} 的节点「${bindTarget.nodeKey}」，${describeWorkspace(worker, card.mainFolder)}` +
        `。前任（最近 ${takeover.predecessors.length} 个）的汇报、最后的文字、最后几步操作和原始记录路径已自动放进它的第一条消息${brief.pmNote === null ? "" : "，你的正文作为补充放在最后"}`,
    );
    if (space.inherit !== null) notes.push(`；它接着用前任 Worker #${space.inherit.id} 的工作目录和分支，前任会话结束后它才开工`);
  } else {
    notes.push(`已派出 Worker #${id}“${title}”${roleTag}，${describeWorkspace(worker, card.mainFolder)}`);
  }
  if (space.workspace === "main" && args.noWorktree !== true) notes.push("（主文件夹不是有提交的 git 仓库，所以没建 worktree）");
  if (agent.readonly) notes.push("。它是只读的，只看不改");
  notes.push(capabilitiesReceiptNote(agent.capabilities, readPmCapabilityPolicy(w.db, worker.pm_id), agent.vendor, inventory));
  notes.push(`。你交办的一轮结束后，汇报会自动发给你；打回用 ${HUB_COMMAND} worker send ${id} --stdin，收工用 ${HUB_COMMAND} worker end ${id}。`);
  if (freshWorktree(space)) {
    if (args.review) notes.push(`只读审查 ${args.review.expectedCommit}，不会执行项目准备命令。`);
    else if (project.setup_command !== null) notes.push(SETUP_RECEIPT_NOTE);
    if (space.probe.hasUncommittedChanges) notes.push(WORKTREE_DIRTY_NOTE);
  }
  return notes.join("");
}

function firstMessageOf(
  w: WorkersCtx,
  start: { worker: WorkerDbRow; session: AgentSessionRow; card: ProjectCard; args: StartArgs; agent: StartAgent; brief: StartTask; space: StartWorkspace; role: ResolvedWorkerRole | null },
  bindTarget: WorkerBindTarget | undefined,
  takeover: Takeover | null,
  predecessors: TakeoverPredecessor[] | null,
): string {
  const takeoverText =
    takeover !== null && bindTarget !== undefined && predecessors !== null ? takeoverMessage(w, start, bindTarget, takeover, predecessors) : null;
  if (takeoverText !== null) return takeoverText;
  const { brief, role } = start;
  const baseRecord = toWorkerRecord(start.worker);
  const workerRecord = role === null ? baseRecord : { ...baseRecord, roleName: role.name };
  const design = start.args.design ? vendorSpec(start.agent.vendor).capabilities.design : undefined;
  if (bindTarget === undefined) return buildWorkerFirstMessage({ project: start.card, worker: workerRecord, task: brief.task, design });
  return bindTarget.buildFirstMessage(start.session.id, {
    inheritedFromWorkerId: start.space.effectiveInherit?.fromWorkerId ?? null,
    worker: workerRecord,
    project: start.card,
    brief: brief.stepHasBrief ? bindTarget.brief! : brief.task,
    pmNote: brief.pmNote,
  });
}

export function startIn(
  w: WorkersCtx, p: Pending, caller: PmCaller, args: StartArgs, context: HubCallContext,
): HubResult<"worker.start"> | WorkerStartQueuedResult {
  if (args.slot === undefined && args.node === undefined) return dispatchIn(w, p, caller, args, context);
  if (w.ctx.activePending() !== p) throw new Error("Resource dispatch outside a ledger write");
  // A caller may catch a busy resource and commit other work in the same transaction.
  return stageResourceWork(w.db, p, staged => dispatchIn(w, staged, caller, args, context));
}

function dispatchIn(
  w: WorkersCtx, p: Pending, caller: PmCaller, args: StartArgs, context: HubCallContext,
): HubResult<"worker.start"> | WorkerStartQueuedResult {
  w.persona.assertPmNotArchived(caller.pmId);
  if (args.group !== undefined) {
    const error = checkWorkerGroup(args.group, args.node !== undefined || args.graphId !== undefined);
    if (error !== null) throw fail("invalid", error);
  }
  const conflict = workerQueueConflict({ ...args }) ?? workerDesignConflict({ ...args });
  if (conflict !== null) throw fail("invalid", conflict);
  const project = w.projects.activeProjectOf(caller.pmId);
  if (project === null) throw fail("invalid", `你还没有项目，没法派 Worker：先用 ${HUB_COMMAND} project create --folder <主文件夹> 建一个`);
  const scope = context.dispatchScope;
  if (scope && (scope.pmId !== caller.pmId || scope.projectId !== project.id || scope.updatedAt !== project.updated_at ||
      scope.folder !== w.projects.projectCard(project).mainFolder)) throw fail("conflict", "预检期间项目已变化，请核对后再试");
  const dispatchPlan = needsStartReceipt(args) ? prepareWorkStart(w, p, project, args) : undefined;
  if (dispatchPlan?.replay) {
    const replay = withQueueState(w, dispatchPlan.replay);
    if (args.search) replay.text += "。重放不会重新授予检索权限。";
    return replay;
  }
  if (args.search) assertOwnerTurn(w.db, caller, args.turnId);
  if (scope?.replayOnly) throw fail("conflict", "原回执已不存在，请核对已有 Worker");
  const queueRefusal = args.queue === undefined ? null : queueStartRefusal(w);
  if (queueRefusal !== null) throw fail("invalid", queueRefusal);
  const bindTarget =
    args.node !== undefined && args.node.trim() !== "" ? w.options.taskGraphs?.prepareWorkerBind(caller.pmId, args.node, args.graphId) : undefined;
  const queued = bindTarget === undefined ? null : w.options.taskGraphs?.queueWorkerStartIn(p, bindTarget, args) ?? null;
  if (queued !== null) return queued;
  const takeover =
    bindTarget !== undefined && bindTarget.workerIds.length > 0 ? planTakeover(w, bindTarget, project.id, args.noWorktree === true) : null;
  const brief = resolveStartTask(args, bindTarget, takeover);
  const maxTimeMs = validMaxTimeMs(args.maxTimeMs ?? bindTarget?.maxTimeMs ?? undefined);
  const requestedRole = args.role !== undefined ? args.role : (bindTarget?.role ?? null);
  let resolvedRole: ResolvedWorkerRole | null = null;
  if (requestedRole !== null) {
    if (w.options.workerRoles === undefined) throw fail("invalid", "角色功能未启用");
    resolvedRole = w.options.workerRoles.resolveForDispatch(project.id, requestedRole);
  }
  if (caller.role === "pm" && dispatchPlan?.confirmation) checkBeforeStart(w, p, project, resolvedRole, dispatchPlan.confirmation, args.confirmStart);
  const agent = resolveStartAgent(w, caller, args, bindTarget);
  if (args.search && agent.readonly && vendorSpec(agent.vendor).capabilities.readonlyHubUnavailable?.some(os => os === (w.options.platform ?? process.platform))) {
    throw fail("invalid", `${w.options.platform ?? process.platform} 上只读 ${vendorLabel(agent.vendor)} 无法连接本地检索服务，请选可连接的厂商并保留沙箱`);
  }
  const sandboxRequest = args.noOuterSandbox === true || bindTarget?.noOuterSandbox === true;
  let useDetachedReadonly = false;
  if (!sandboxRequest) {
    if (agent.readonly) {
      const check = checkReadonlyWorkerSandbox({
        vendor: agent.vendor,
        platform: w.options.platform,
        osSandboxed: w.ctx.osSandboxed(),
        readonlyKernelSandboxed: w.ctx.readonlyKernelSandboxed(),
      });
      if (!check.ok) throw fail("invalid", check.message);
      useDetachedReadonly = check.enforcement === "win32_fusa_fallback";
      if (args.review && useDetachedReadonly) throw fail("invalid", "Windows 上独立审查需要完整的系统只读沙箱");
    } else if (!w.ctx.osSandboxed()) {
      throw fail("invalid", WORKER_NEEDS_OS_SANDBOX_MESSAGE);
    }
  }
  const computerUse = sandboxRequest ? requireSandboxRequest(w, caller.pmId, { ...agent, review: bindTarget?.review === true, inventory: context.capabilityInventory }) : null;
  const card = w.projects.projectCard(project);
  const space = resolveStartWorkspace(w, project, card, args, context, bindTarget, takeover, useDetachedReadonly);
  const enroll = w.ctx.workerExit?.enroll;
  const slot = bindTarget ? graphSlot(w.db, bindTarget.stepId, !!enroll && space.workspace === "worktree" &&
    !space.effectiveInherit && !space.reviewPlan && bindTarget.workspacePlan.kind === "fresh" && !sandboxRequest && !agent.readonly) : args.slot;
  const { predecessors, endedOld } = endPredecessorsIn(w, p, takeover, bindTarget);
  if (space.effectiveInherit !== null) assertWorktreeFree(w, space.effectiveInherit.worktreePath);
  const create = () => {
    const worker = insertWorkerRowsIn(w, p, {
      kind: "task",
      pmId: caller.pmId,
      project,
      title: brief.title,
      group: args.group?.trim(),
      taskGroup: dispatchPlan?.group,
      task: brief.task,
      ...agent.setting.overrides,
      readonly: agent.readonly,
      capabilities: agent.capabilities,
      design: args.design,
      workspace: space.workspace,
      inherit: space.effectiveInherit,
      review: space.reviewPlan !== null,
      detachedReadonly: space.detachedReadonly,
      reviewJson: args.review ? JSON.stringify({ branch: args.review.branch, independent: true, snapshot: null })
        : space.reviewPlan === null ? null : newReviewJson(space.reviewPlan),
      role: resolvedRole,
    });
    if (args.review) registerReviewIn(w, worker.id, args.review, context);
    const dispatch = dispatchPlan?.attach(worker.id);
    const session = insertWorkerSessionIn(
      w,
      p,
      worker,
      { cwd: worker.worktree_path ?? card.mainFolder, addDirs: worker.workspace === "worktree" ? [] : card.otherFolders },
      { vendor: agent.vendor, ...agent.setting.effective },
    );
    return { worker, session, dispatch };
  };
  const protect = enroll && (!bindTarget || slot) && space.workspace === "worktree" && !space.effectiveInherit;
  if (args.slot !== undefined && (!protect || args.review || args.takeover)) throw fail("invalid", "无法核实资源监护条件");
  if (protect && sandboxRequest && !(args.slot && observesUnsandboxed())) throw fail("invalid", "受保护启动需要系统沙箱");
  if (protect && agent.readonly) throw fail("invalid", "受保护启动暂不支持只读 Worker 的独立工具探测");
  const { worker, session, dispatch } = protect ? enroll(create, slot, !!sandboxRequest, bindTarget?.stepId) : create();
  if (args.search) p.after.push(grantSearch(w.ctx, worker, session));
  const start = { worker, session, card, args, agent, brief, space, role: resolvedRole };
  const explicitGroupStart = dispatch ? caller.role === "pm" && args.groupId !== undefined : undefined;
  const queue = args.queue === undefined ? null : queueStartIn(w, p, worker, args.queue, maxTimeMs, explicitGroupStart);
  if (queue === null) {
    kickOffWorkerIn(w, p, {
      deferTimer: !!dispatchPlan || !!bindTarget,
      explicitGroupStart,
      worker,
      session,
      firstMessageText: firstMessageOf(w, start, bindTarget, takeover, predecessors),
      maxTimeMs,
      sandbox: computerUse === null ? undefined : { capabilities: computerUse, stepId: bindTarget?.stepId ?? null },
      afterStartedLine:
        bindTarget === undefined
          ? undefined
          : () => w.options.taskGraphs?.bindWorkerStartedIn(p, bindTarget, worker.id, { vendor: agent.vendor, model: session.model, effort: session.effort }),
    });
  }
  const text = queue?.waiting
    ? queuedReceipt(worker, card, resolvedRole)
    : startReceipt(w, worker, project, card, args, { agent, brief, space, role: resolvedRole }, { bindTarget, takeover, endedOld }, context.capabilityInventory);
  const roleReminder = resolvedRole === null ? bareRoleDispatchReminderIn(w, p, caller.id, project.id) : null;
  let receipt = computerUse === null ? text : `Worker #${worker.id}“${worker.title}”正在等用户确认取消外层沙箱，批准后才开工。`;
  if (bindTarget && freshWorktree(space) && context.workspace?.kind === "ok" && context.workspace.hasUncommittedChanges === null) {
    receipt += "未检查主文件夹的未提交改动，新 worktree 只包含已提交的内容。";
  }
  if (args.design) receipt += "\n已允许它发布设计。汇报里的网址原样转给用户，没有网址就转告原因，用户没要求就不要重派。";
  if (args.search) receipt += "\n已授予本项目历史检索权限，收工、换代、归档或服务重启后失效。";
  if (queue !== null) receipt += `\n${queueStateText(queue, worker.id)}`;
  const finalText = roleReminder === null ? receipt : `${receipt}\n${roleReminder}`;
  const baseWorkerRecord = toWorkerRecord(worker);
  const workerRecord = resolvedRole === null ? baseWorkerRecord : { ...baseWorkerRecord, roleName: resolvedRole.name };
  const queueData = queue === null ? {} : { queue };
  if (dispatch && dispatchPlan?.group) {
    const included = dispatch.included.length ? `，已纳入 #${dispatch.included.join("、#")}` : "";
    return { text: `${finalText}\n任务组 G${dispatch.groupId} ${dispatchPlan.group.name}${included}，请求号 ${dispatch.requestId}`,
      data: { worker: { ...workerRecord, taskGroup: dispatchPlan.group }, ...queueData, dispatch } };
  }
  return { text: finalText, data: { worker: workerRecord, ...queueData } };
}

function queueStartIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, name: string, maxTimeMs: number, explicitGroupStart?: boolean) {
  enqueueWorkerIn(w.db, worker, name, maxTimeMs, explicitGroupStart);
  admitQueueHeadIn(w, p, { project_id: worker.project_id!, pm_id: worker.pm_id, name });
  return queueStateOf(w.db, worker.id)!;
}

function queuedReceipt(worker: WorkerDbRow, card: ProjectCard, role: ResolvedWorkerRole | null): string {
  const roleTag = role === null ? "" : `（角色：${role.name} r${role.revision}）`;
  return `已登记 Worker #${worker.id}“${worker.title}”${roleTag}，开工后${describeWorkspace(worker, card.mainFolder)}${worker.readonly === 1 ? "，只读" : ""}。`;
}

function withQueueState(w: WorkersCtx, replay: HubResult<"worker.start">): HubResult<"worker.start"> {
  const queue = queueStateOf(w.db, replay.data.worker.id);
  if (queue === null) return replay;
  const now = replay.data.worker.status === "ended" ? `队列 ${queue.name}：它已收工。` : queueStateText(queue, replay.data.worker.id);
  return { text: `${replay.text}\n${now}`, data: { ...replay.data, queue } };
}
