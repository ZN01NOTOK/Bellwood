import { WorkerStartReminder } from "./workers/before-start.ts";
import { checkWorkerInput } from "../worker-input.ts";
import { assertWorkCaller } from "./work-requests.ts";
import { groupView } from "./task-group-view.ts";
import { workCapabilities } from "./trigger-event-gate.ts";
import { inspectWorkStart, needsStartReceipt } from "./task-groups.ts";
import { formatPmAgenda } from "../../shared/pm-agenda.ts";
import { ackResults } from "./pm-results.ts";
import { activeStop, heldNotices, pmStoppedLine, resumePmIn } from "./manual-stop.ts";
import { pendingAsksSection } from "../../shared/pending-asks.ts";
import { chatNote, quietChats, pmAgendaOf } from "./pm-agenda.ts";
import { formatModelQuotaStatus, formatVendorQuotaStatus } from "../quota/observed-quota.ts";
import { z } from "zod";
import { validateAskOptions } from "../../shared/domain.ts";
import type { AgentSessionRow, PmId, SessionId } from "../../shared/domain.ts";
import { feishuGuestTurnBlockReason, feishuOriginOf } from "../../shared/feishu.ts";
import { sideChatKindOfSession } from "./workers/kind.ts";
import { ASK_CARD_TELL_USER, ASK_CARD_WHERE, hubCommandAllowed } from "../../shared/hub.ts";
import { HUB_CHECKLIST_COMMAND, HUB_CHECKLIST_USAGE, hubChecklistRequestSchema } from "../../shared/hub-checklist.ts";
import type { HubArgs, HubBucketQuota, HubCommand, HubModelQuota, HubResult, HubVendorModels, ProjectCard, WorkerStartQueuedResult } from "../../shared/hub.ts";
import { LedgerRequestError, type HubCallContext, type ResolvedTerminalHubTarget } from "../../shared/ledger.ts";
import { HUB_CALL_RESULT_MAX_BYTES, HUB_REQUEST_TIMEOUT_MS, HUB_SEARCH_BATCH_MS } from "../../shared/limits.ts";
import type { HubFileArg } from "../../shared/deliverables.ts";
import type { SentFile } from "../../shared/sent-files.ts";
import { deliverablesOfFileArgs, fileArgsProblem } from "../deliverables.ts";
import { HUB_COMMAND, LOG_PREFIX } from "../../shared/names.ts";
import { AGENT_VENDORS, WILDCARD_QUOTA_BUCKET, bundledModelCatalog, effortLabel, effortsFor, isAgentVendor, resolveQuotaBucket } from "../../shared/vendors.ts";
import type { AgentVendor, ModelCatalog } from "../../shared/vendors.ts";
import { getAgentSession } from "../store/index.ts";
import { assertHubLimit, fail } from "./context.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { summarizeArgs, truncateField } from "./files.ts";
import type { LedgerMessages } from "./messages.ts";
import { pendingAsksOfPm, askListIn, askShowIn } from "./pending-asks.ts";
import type { LedgerPersona } from "./persona.ts";
import type { LedgerProjects } from "./projects.ts";
import type { LedgerRouter } from "./router.ts";
import type { LedgerTriggers } from "./triggers.ts";
import type { LedgerTaskGraphs } from "./task-graphs.ts";
import type { LedgerWorkerRoles } from "./worker-roles.ts";
import { runRoleHubCommand } from "./hub-role-commands.ts";
import { runLedgerSearch } from "./search.ts";
import { holdSearch, workerSearchGrant } from "./search-cursor.ts";
import { ownerInput, SEARCH_OWNER_REQUIRED } from "./search-grant.ts";
import { AUDIT_INSERT, observeSearch, searchConflict } from "./search-proof.ts";
import type { createLedgerWorkerView } from "./worker-view.ts";
import type { LedgerWorkers } from "./workers.ts";
import { formatHubCapabilities } from "../../shared/hub-caps.ts";
import { CAPABILITY_KINDS, type CapabilityKind } from "../../shared/pm-capabilities.ts";
import { readPmCapabilityPolicy } from "./pm-capabilities.ts";
import { describeSelfReload } from "../self-reload.ts";

const projectCreateArgsSchema = z.object({
  folder: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
});

const modelsArgsSchema = z.object({
  vendor: z.custom<AgentVendor>(isAgentVendor).optional(),
  refresh: z.boolean().optional(),
});

const capsArgsSchema = z.object({
  kind: z.enum(CAPABILITY_KINDS).optional(),
  vendor: z.custom<AgentVendor>(isAgentVendor).optional(),
  all: z.boolean().optional(),
});

const askArgsSchema = z.object({
  text: z.string().refine((s) => s.trim() !== ""),
  options: z.custom<string[]>((v) => v !== undefined).optional(),
  recommended: z.string().optional(),
  node: z.string().optional(),
  graphId: z.number().int().positive().optional(),
  replaceItemId: z.number().int().positive().optional(),
});

const fileArgsSchema = z.array(z.object({ label: z.string().nullable(), path: z.string() })).optional();

const recordArgsSchema = z.record(z.string(), z.unknown());

function hubAuditArgs(command: string, args: unknown) {
  if (command === "search") return {};
  const parsedArgs = recordArgsSchema.safeParse(args);
  if (!parsedArgs.success) return {};
  if (command === "worker.start") delete parsedArgs.data.confirmStart;
  if (command.startsWith("trigger.") && parsedArgs.data.event !== undefined) parsedArgs.data.event = "[event]";
  return summarizeArgs(parsedArgs.data);
}

function describeProject(card: ProjectCard | null): string {
  if (card === null) return `还没有项目。用户让你建项目时，用 ${HUB_COMMAND} project create --folder <主文件夹> 建。`;
  const others = card.otherFolders.length === 0 ? "没有附加文件夹" : `附加文件夹 ${card.otherFolders.join("、")}`;
  return `管着项目“${card.name}”：主文件夹 ${card.mainFolder}，${others}。`;
}

function describeSetup(card: ProjectCard | null, setupCommand: string | null): string {
  if (card === null) return "";
  return setupCommand === null
    ? `\n准备命令：没配（建 worktree 后不跑东西；要配用 ${HUB_COMMAND} project setup --stdin）。`
    : `\n准备命令（建好 worktree 后先跑它，跑完 Worker 再开工）：\n${setupCommand}`;
}

const commandLine = (command: HubCommand) => `${HUB_COMMAND} ${command.replace(".", " ")}`;

function toHubVendorModels(catalog: ModelCatalog, quota: HubVendorModels["quota"]): HubVendorModels {
  const keys = new Set<string>([
    ...catalog.efforts,
    ...(catalog.defaultEfforts ?? []),
    ...(catalog.defaultEffort ? [catalog.defaultEffort] : []),
    ...catalog.models.flatMap((m) => m.efforts ?? []),
  ]);
  const buckets = quota?.buckets ?? [];
  const wildcard = buckets.find((b) => b.bucket === WILDCARD_QUOTA_BUCKET && b.status !== "ok");
  return {
    vendor: catalog.vendor,
    label: catalog.label,
    source: catalog.source,
    availability: catalog.availability,
    ...(quota === undefined ? {} : { quota }),
    defaultModel: catalog.defaultModel,
    defaultModelId: catalog.defaultModelId,
    defaultEffort: catalog.defaultEffort ?? null,
    defaultEfforts: [...effortsFor(catalog, null)],
    efforts: [...catalog.efforts],
    effortLabels: Object.fromEntries([...keys].map((e) => [e, effortLabel(e, catalog.vendor, catalog)])),
    models: catalog.models.map((m) => {
      const bucketName = resolveQuotaBucket(catalog.vendor, m.id);
      const matched = buckets.find((b) => b.bucket === bucketName && b.status !== "ok") ?? wildcard;
      const modelQuota: HubModelQuota | undefined =
        matched !== undefined && matched.status !== "ok"
          ? {
              status: matched.status,
              source: matched.source,
              bucket: matched.bucket,
              resetsAt: matched.resetsAt,
              observedAt: matched.observedAt,
              reason: matched.reason,
            }
          : undefined;
      return {
        id: m.id,
        label: m.label,
        efforts: [...effortsFor(catalog, m.id)],
        ...(modelQuota === undefined ? {} : { quota: modelQuota }),
      };
    }),
  };
}

function formatVendorEffort(vendor: AgentVendor, effort: string, labels?: Readonly<Record<string, string>>): string {
  const label = labels?.[effort] ?? effortLabel(effort, vendor);
  return label !== effort ? `${effort}（${label}）` : effort;
}

function formatDefaultModelText(entry: HubVendorModels): string {
  if (entry.defaultModelId !== null && entry.defaultModel !== null && entry.defaultModelId !== entry.defaultModel) {
    return `${entry.defaultModelId}（${entry.defaultModel}）`;
  }
  return entry.defaultModelId ?? entry.defaultModel ?? "默认";
}

function isActiveUnhealthyBucket(bucket: HubBucketQuota, now: number): boolean {
  if (bucket.status === "ok") return false;
  if (bucket.status === "auth_failed") return true;
  return bucket.resetsAt === null || bucket.resetsAt * 1000 > now;
}

function sameDisplayedModelQuota(a: HubModelQuota, b: HubModelQuota): boolean {
  return a.status === b.status && a.resetsAt === b.resetsAt && a.reason === b.reason;
}

function formatUnlistedBucketTag(bucket: HubBucketQuota): string {
  return bucket.status === "auth_failed" ? `${bucket.bucket} 鉴权失败` : `${bucket.bucket} 限额已用完`;
}

function formatVendorModelsBlock(entry: HubVendorModels, now: number): string {
  const unavailable = entry.availability === "not_installed" || entry.availability === "signed_out";
  const modelStatuses = unavailable ? entry.models.map(() => null) : entry.models.map((m) => (m.quota ? formatModelQuotaStatus(m.quota, now) : null));
  const activeUnhealthy = unavailable ? [] : (entry.quota?.buckets ?? []).filter((b) => isActiveUnhealthyBucket(b, now));
  const wildcardUnhealthy = activeUnhealthy.find((b) => b.bucket === WILDCARD_QUOTA_BUCKET);
  const listedBuckets = new Set(entry.models.map((m) => resolveQuotaBucket(entry.vendor, m.id)));
  const unlistedUnhealthy = activeUnhealthy.filter((b) => b.bucket !== WILDCARD_QUOTA_BUCKET && !listedBuckets.has(b.bucket));
  const allListedShareSameLimit =
    entry.models.length > 0 &&
    unlistedUnhealthy.length === 0 &&
    modelStatuses[0] !== null &&
    entry.models.every(
      (m, i) => modelStatuses[i] !== null && m.quota !== undefined && entry.models[0]!.quota !== undefined && sameDisplayedModelQuota(m.quota, entry.models[0]!.quota),
    );

  let status: string;
  let showPerModel = false;
  if (unavailable || wildcardUnhealthy !== undefined) {
    status = formatVendorQuotaStatus(entry.availability, entry.quota, now);
  } else if (allListedShareSameLimit) {
    status = modelStatuses[0]!;
  } else if (modelStatuses.some((s) => s !== null) || unlistedUnhealthy.length > 0) {
    const allListedUnhealthy = entry.models.length > 0 && unlistedUnhealthy.length === 0 && modelStatuses.every((s) => s !== null);
    if (allListedUnhealthy && entry.quota?.status !== "partial") {
      status = formatVendorQuotaStatus(entry.availability, entry.quota, now);
    } else {
      status =
        unlistedUnhealthy.length > 0
          ? `部分受限（${unlistedUnhealthy.map(formatUnlistedBucketTag).join("、")}）`
          : "部分受限";
    }
    showPerModel = true;
  } else {
    status = formatVendorQuotaStatus(entry.availability, entry.quota, now);
  }

  const defaultModel = formatDefaultModelText(entry);
  const defaultEffort = entry.defaultEffort === null ? "默认" : formatVendorEffort(entry.vendor, entry.defaultEffort, entry.effortLabels);
  const header = `${entry.vendor}（${entry.label}），状态: ${status}，默认模型: ${defaultModel}，默认思考程度: ${defaultEffort}`;
  const modelLines = entry.models.map((m, i) => {
    const name = m.label && m.label !== m.id ? `${m.id}（${m.label}）` : m.id;
    const effortText = m.efforts.length > 0 ? m.efforts.map((e) => formatVendorEffort(entry.vendor, e, entry.effortLabels)).join(", ") : "不可调";
    const modelStatus = showPerModel ? modelStatuses[i] : null;
    const suffix = modelStatus === null ? "" : `，状态: ${modelStatus}`;
    return `  - ${name}，思考程度: ${effortText}${suffix}`;
  });
  return [header, ...modelLines].join("\n");
}

interface PmStatusDeps {
  persona: Pick<LedgerPersona, "pmRow">;
  projects: Pick<LedgerProjects, "activeProjectOf" | "projectCard">;
  db: LedgerContext["db"];
  now: number;
  taskGraphManual: (sessionId: SessionId) => string;
}

function pmStatusIn(deps: PmStatusDeps, caller: AgentSessionRow & { pmId: PmId }, context: HubCallContext, after?: number): HubResult<"status"> {
  const pm = deps.persona.pmRow(caller.pmId)!;
  const row = deps.projects.activeProjectOf(pm.id);
  const project = row === null ? null : deps.projects.projectCard(row);
  const setupCommand = row?.setup_command ?? null;
  const agenda = pmAgendaOf(deps.db, pm.id, deps.now, after);
  const summaries = agenda.graphs.map((graph) => ({
    id: graph.graphId, title: graph.title, totalNodes: graph.stepCount, doneCount: graph.doneCount,
    runningCount: graph.steps.filter((step) => step.state.kind === "running").length,
    waitingPmCount: graph.steps.filter((step) => step.state.kind === "waiting_pm").length,
    waitingUserCount: graph.steps.filter((step) => step.state.kind === "waiting_user").length,
    readyToFinish: graph.readyToFinish,
  }));
  const stop = activeStop(deps.db, caller.conversationId!);
  const stopped = stop === null ? "" : `${pmStoppedLine(stop)}现在留着 ${heldNotices(deps.db, caller.conversationId!)} 条。`;
  const manual = summaries.length > 0 ? deps.taskGraphManual(caller.id) : "";
  const selfReload = context.selfReload !== undefined && describeSelfReload(context.selfReload) !== "" ? context.selfReload : undefined;
  const reloadNote = selfReload === undefined ? "" : `\n${describeSelfReload(selfReload)}`;
  return {
    text: `${[stopped, formatPmAgenda(agenda, deps.now), chatNote(quietChats(deps.db, caller.conversationId!))].filter(Boolean).join("\n")}${agenda.userCards ? "\n" + pendingAsksSection(pendingAsksOfPm(deps.db, pm.id), deps.now) : ""}\n\n你是项目经理“${pm.name}”，${describeProject(project)}${describeSetup(project, setupCommand)}${manual === "" ? "" : `\n${manual}`}${reloadNote}`,
    data: {
      role: "pm",
      turnId: deps.db.get<{ id: number }>("SELECT id FROM turns WHERE session_id=? AND status='running'", caller.id)?.id ?? null,
      workCapabilities: workCapabilities(),
      pm: { id: pm.id, name: pm.name },
      sessionId: caller.id,
      conversationId: caller.conversationId ?? -1,
      project,
      setupCommand,
      ...(summaries.length > 0 ? { activeTaskGraphs: summaries } : {}),
      ...(selfReload !== undefined ? { selfReload } : {}),
    },
  };
}

function capsIn(
  db: LedgerContext["db"],
  pmId: PmId,
  nowMs: number,
  args: unknown,
  context: HubCallContext,
  workerPlatform: string,
): HubResult<"caps"> {
  const parsed = capsArgsSchema.safeParse(args);
  if (!parsed.success) {
    throw fail("invalid", `--kind 只能是 ${CAPABILITY_KINDS.join("、")}，--vendor 只能是 ${AGENT_VENDORS.join("、")}`);
  }
  const policy = readPmCapabilityPolicy(db, pmId);
  const inventory = context.capabilityInventory ?? { scannedAt: nowMs, items: [], groups: [], truncated: false };
  return formatHubCapabilities(
    policy,
    inventory,
    {
      ...(parsed.data.kind !== undefined ? { kind: parsed.data.kind as CapabilityKind } : {}),
      ...(parsed.data.vendor !== undefined ? { vendor: parsed.data.vendor } : {}),
      ...(parsed.data.all === true ? { all: true } : {}),
    },
    workerPlatform,
  );
}

/** Attachments are copied by the agent API outside the transaction; if any copy is missing the whole command is rejected. */
function sharedFileArgs(raw: unknown, context: HubCallContext): { args: HubFileArg[]; files: SentFile[] } | undefined {
  const parsed = fileArgsSchema.safeParse(raw);
  if (!parsed.success) throw fail("invalid", "--file 要写成 [标签=]路径");
  const args = parsed.data ?? [];
  if (args.length === 0) return undefined;
  assertHubLimit("files", args);
  for (const arg of args) {
    if (arg.label !== null) assertHubLimit("fileLabel", arg.label.trim());
  }
  const files = context.sharedFiles;
  if (files === undefined || files.length !== args.length || files.some((f, i) => f.href !== args[i]!.path)) {
    throw new Error("--file 的副本要在进事务之前存好（agent 接口先调 shareHubFiles，结果放进 HubCallContext.sharedFiles）");
  }
  const problem = fileArgsProblem(files);
  if (problem !== null) throw fail("invalid", problem);
  return { args, files: [...files] };
}

function resolvePmTerminalTarget(
  deps: {
    pmSession: LedgerPersona["pmSession"];
    guestTurnBlockReason: (session: AgentSessionRow, command: HubCommand) => string | null;
    resolveTerminalFolderId: LedgerProjects["resolveTerminalFolderId"];
  },
  sessionId: SessionId,
  command: HubCommand,
  folder?: string,
): ResolvedTerminalHubTarget {
  const caller = deps.pmSession(sessionId);
  if (caller === null) return { ok: false, code: "forbidden", message: "这个会话不是项目经理的会话，不能用 hub" };
  const guestBlock = deps.guestTurnBlockReason(caller, command);
  if (guestBlock !== null) return { ok: false, code: "forbidden", message: guestBlock };
  try {
    const folderId = deps.resolveTerminalFolderId(caller.pmId, folder);
    return { ok: true, pmId: caller.pmId, ...(folderId !== undefined ? { folderId } : {}) };
  } catch (error) {
    if (error instanceof LedgerRequestError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
}

function terminalHubResultIn<C extends "terminal.run" | "terminal.read" | "terminal.send" | "terminal.end">(
  assertPmNotArchived: LedgerPersona["assertPmNotArchived"],
  caller: AgentSessionRow & { pmId: PmId },
  context: HubCallContext,
): HubResult<C> {
  assertPmNotArchived(caller.pmId);
  const outcome = context.terminalOutcome;
  if (!outcome) throw fail("conflict", "项目终端服务尚未就绪");
  if (!outcome.ok) throw fail(outcome.code, outcome.message);
  return { text: outcome.text, data: outcome.data as HubResult<C>["data"] };
}

function attachGraphManual(taskGraphManual: PmStatusDeps["taskGraphManual"]) {
  return <T extends { text: string }>(sessionId: SessionId, run: () => T): T => {
    const note = taskGraphManual(sessionId);
    try {
      const result = run();
      return note === "" ? result : { ...result, text: `${result.text}\n\n${note}` };
    } catch (error) {
      if (note !== "" && error instanceof LedgerRequestError) throw new LedgerRequestError(error.code, `${error.message}\n${note}`);
      throw error;
    }
  };
}

function recordHubCall(ctx: LedgerContext, sessionId: SessionId, command: string, args: unknown, ok: boolean, errorCode: string | null, result: string) {
  const { db, now } = ctx;
  db.run(
    AUDIT_INSERT,
    sessionId,
    command,
    JSON.stringify(hubAuditArgs(command, args)),
    ok ? 1 : 0,
    errorCode,
    command === "search" ? "[search]" : truncateField(result, HUB_CALL_RESULT_MAX_BYTES),
    now(),
  );
}

function* runSearchBatches(
  ctx: LedgerContext, sessionId: SessionId, args: HubArgs<"search">, signal: AbortSignal,
  resolve: () => AgentSessionRow & { pmId: PmId },
): Generator<void | Promise<void>, HubResult<"search">> {
  const { db, write } = ctx;
  const deadline = performance.now() + HUB_REQUEST_TIMEOUT_MS;
  signal.throwIfAborted();
  const held = holdSearch(ctx, sessionId);
  try {
    const caller = resolve();
    const query = runLedgerSearch(ctx, caller, args, deadline);
    const started = performance.now();
    let batches = 0;
    function check(attempt: number) {
      signal.throwIfAborted();
      if (performance.now() >= deadline) {
        searchConflict({ reason: "timeout" }, query.mode, query.continuation, attempt, batches, performance.now() - started);
        throw fail("conflict", "索引尚未完成，请重试");
      }
      const current = resolve();
      if (!held.valid() || current.generation !== caller.generation || current.role !== caller.role || current.pmId !== caller.pmId) {
        throw fail("forbidden", "当前会话已变化，请重新查询");
      }
      query.check();
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      const watch = observeSearch(db);
      try {
        for (const _ of watch.prepare()) {
          yield;
          check(attempt);
        }
        if (!watch.check()) continue;
        const proof = watch.proof(query.conversation, query.ceiling);
        const last = query.tail();
        const valid = () => watch.valid(proof) && query.tail() === last;
        const read = query.read(proof);
        try {
          let start = performance.now();
          let first = true;
          for (;;) {
            const step = watch.read(proof, () => read.next());
            if (step.done) {
              check(attempt);
              if (!watch.check() || !valid()) break;
              write(() => recordHubCall(ctx, sessionId, "search", args, true, null, ""));
              check(attempt);
              if (!watch.check() || !valid()) {
                searchConflict(watch.reason(), query.mode, query.continuation, attempt, batches, performance.now() - started);
                throw fail("conflict", "查询结束时资料发生变化，请重试");
              }
              return step.value;
            }
            if (step.value || first || performance.now() - start >= HUB_SEARCH_BATCH_MS) {
              first = false;
              batches++;
              yield step.value;
              check(attempt);
              if (!valid()) break;
              start = performance.now();
            }
          }
          searchConflict(watch.reason(), query.mode, query.continuation, attempt, batches, performance.now() - started);
        } finally { read.return(undefined as never); }
      } finally { watch.release(); }
    }
    throw fail("conflict", "相关资料持续变化，请稍后重试，或用 --at 核对");
  } catch (error) {
    signal.throwIfAborted();
    if (getAgentSession(db, sessionId)) {
      const code = error instanceof LedgerRequestError ? error.code : "internal";
      write(() => recordHubCall(ctx, sessionId, "search", args, false, code, ""));
    }
    throw error;
  } finally { held.release(); }
}

export function createLedgerHubCommands(
  ctx: LedgerContext,
  persona: LedgerPersona,
  projects: LedgerProjects,
  workers: LedgerWorkers,
  messages: LedgerMessages,
  triggers: LedgerTriggers,
  workerView: ReturnType<typeof createLedgerWorkerView>,
  router: LedgerRouter,
  taskGraphs: LedgerTaskGraphs,
  workerRoles: LedgerWorkerRoles,
  taskGraphManual: (sessionId: SessionId) => string = () => "",
  workerPlatform: string = process.platform,
) {
  const { db, now, write } = ctx;
  const withManual = attachGraphManual(taskGraphManual);
  const { pmSession, getPersona, editPersonaChecked, assertPmNotArchived } = persona;
  const { createProjectIn, attachIn, detachIn, setupIn } = projects;

  const runHub = (
    p: Pending,
    caller: AgentSessionRow & { pmId: PmId },
    command: Exclude<HubCommand, "checklist">,
    args: unknown,
    context: HubCallContext,
  ): HubResult<HubCommand> | WorkerStartQueuedResult => {
    switch (command) {
      case "status":
        return pmStatusIn({ persona, projects, db, now: now(), taskGraphManual }, caller, context, (args as HubArgs<"status">).after);
      case "ack":
        return ackResults(db, caller.pmId, (args as HubArgs<"ack">).messageIds);
      case "resume": return resumePmIn(ctx, p, caller, (args as HubArgs<"resume">).stopId);
      case "search": {
        const read = runLedgerSearch(ctx, caller, args as HubArgs<"search">).read();
        let step = read.next();
        while (!step.done) step = read.next();
        return step.value;
      }
      case "project.create": {
        const a = projectCreateArgsSchema.parse(args);
        const { project, mainFolder } = createProjectIn(p, {
          pmId: caller.pmId,
          folder: a.folder,
          ...(a.name !== undefined ? { name: a.name } : {}),
          ...(a.description !== undefined ? { description: a.description } : {}),
        });
        return {
          text: `已建好项目“${project.name}”，主文件夹 ${mainFolder.path}。下一条消息起你就在这个文件夹里工作（会自动按新设置重启，聊过的都在）。`,
          data: { project, mainFolder },
        };
      }
      case "project.attach":
        return attachIn(p, caller, args as HubArgs<"project.attach">);
      case "project.detach":
        return detachIn(p, caller, args as HubArgs<"project.detach">);
      case "project.setup":
        return setupIn(p, caller, args as HubArgs<"project.setup">);
      case "memory.show": {
        const { text, findings } = getPersona(caller.pmId, p);
        return { text, data: findings !== undefined && findings.length > 0 ? { text, findings } : { text } };
      }
      case "memory.set": {
        const change = editPersonaChecked(p, caller.pmId, args as HubArgs<"memory.set">, { actor: "pm", session: caller });
        const text =
          change === null ? "记忆和现在一样，没有改动。" : "已改好记忆，马上生效，聊过的不会丢；用户可以在资料页撤销。";
        return { text, data: { change } };
      }
      case "role.list": case "role.show": case "role.set": case "role.remove":
        return runRoleHubCommand({ projects, workerRoles }, p, caller, command, args);
      case "group.set": return workers.setGroupIn(p, caller.pmId, args as HubArgs<"group.set">);
      case "group.show": return groupView(workers.taskGroupPage(caller.pmId, args as HubArgs<"group.show">));
      case "worker.start":
        return workers.startIn(p, caller, args as HubArgs<"worker.start">, context);
      case "worker.send":
        return workers.sendIn(p, caller, args as HubArgs<"worker.send">, context.routerDeliveryId);
      case "worker.max-time":
        return workers.maxTimeIn(p, caller, args as HubArgs<"worker.max-time">);
      case "worker.end":
        return workers.endIn(p, caller, args as HubArgs<"worker.end">);
      case "worker.list":
        return workers.list(caller, args as HubArgs<"worker.list">, caller.role === "pm" && !guestTurnBlockReason(caller, "group.show"));
      case "worker.show":
        return workerView.show(caller, args as HubArgs<"worker.show">, context, caller.role === "pm" && !guestTurnBlockReason(caller, "group.show"));
      case "worker.log":
        return workerView.log(caller, args as HubArgs<"worker.log">);
      case "models": {
        const parsed = modelsArgsSchema.safeParse(args);
        if (!parsed.success) {
          throw fail("invalid", `厂商只能是 ${AGENT_VENDORS.join("、")}`);
        }
        const a = parsed.data;
        const targetVendors: readonly AgentVendor[] = a.vendor !== undefined ? [a.vendor] : AGENT_VENDORS;
        const vendors = targetVendors.map((vendor) => {
          const catalog =
            context.modelCatalogs?.find((c) => c.vendor === vendor) ?? ctx.modelCatalog(vendor) ?? bundledModelCatalog(vendor);
          return toHubVendorModels(catalog, context.vendorQuotas?.[vendor]);
        });
        return {
          text: vendors.map((entry) => formatVendorModelsBlock(entry, ctx.now())).join("\n\n"),
          data: { vendors },
        };
      }
      case "caps":
        return capsIn(db, caller.pmId, now(), args, context, workerPlatform);
      case "ask": {
        assertPmNotArchived(caller.pmId);
        const parsed = askArgsSchema.safeParse(args);
        if (!parsed.success) throw fail("invalid", "要问用户的话不能是空的");
        const { text, options, recommended, node, graphId, replaceItemId } = parsed.data;
        const fileArgs = sharedFileArgs((args as HubArgs<"ask">).files, context);
        if (graphId !== undefined && (node === undefined || node.trim() === "")) {
          throw fail("invalid", "--graph 要配合 --node <步骤> 一起用");
        }
        if (node !== undefined && node.trim() !== "") {
          if (replaceItemId !== undefined) throw fail("invalid", "--replace 不能和 --node 一起用");
          return taskGraphs.askOnStepIn(p, caller, {
            text,
            node: node.trim(),
            ...(graphId !== undefined ? { graphId } : {}),
            ...(options !== undefined ? { options } : {}),
            ...(recommended !== undefined ? { recommended } : {}),
            ...(fileArgs !== undefined ? { fileArgs } : {}),
          });
        }
        let normalizedOptions: string[] | undefined;
        if (options !== undefined) {
          const checked = validateAskOptions(options);
          if (!checked.ok) throw fail("invalid", checked.error);
          normalizedOptions = checked.options;
        }
        let resolvedRecommended: string | undefined;
        if (recommended !== undefined && recommended.trim() !== "") {
          const rec = recommended.trim();
          if (normalizedOptions === undefined) {
            throw fail("invalid", "--recommended 要配合 --option <选项>... 一起用");
          }
          let matched = normalizedOptions.find((o) => o === rec);
          if (matched === undefined && /^[1-9][0-9]*$/.test(rec)) {
            const idx = Number(rec) - 1;
            if (idx >= 0 && idx < normalizedOptions.length) matched = normalizedOptions[idx];
          }
          if (matched === undefined) {
            throw fail("invalid", `推荐项「${rec}」必须是选项之一`);
          }
          resolvedRecommended = matched;
        }
        router.prepareIndependentAskIn(p, caller.pmId, replaceItemId);
        const message = messages.insertAskMessage(p, caller, text, normalizedOptions, {
          ...(resolvedRecommended !== undefined ? { recommended: resolvedRecommended } : {}),
          ...(fileArgs !== undefined ? { fileArgs } : {}),
          skipRouterBridge: true,
        });
        const item = router.bridgeAskIn(p, caller, message, normalizedOptions, { replaceItemId });
        return {
          text: `已向用户提问${item === null ? "" : `，卡 #${item.id}`}：${ASK_CARD_WHERE}。${ASK_CARD_TELL_USER}。等用户回复再继续，别替用户拿主意。`,
          data: { messageId: message.id, ...(item !== null ? { item } : {}) },
        };
      }
      case "ask.close": {
        const a = args as HubArgs<"ask.close">;
        return "messageId" in a ? taskGraphs.closeStepAskIn(p, caller, a.messageId) : router.closeAskIn(p, caller, a);
      }
      case "ask.list":
        return askListIn(db, caller, now());
      case "ask.show":
        return askShowIn(db, caller, args as HubArgs<"ask.show">, now());
      case "trigger.test": case "trigger.add": case "trigger.list": case "trigger.show": case "trigger.edit": case "trigger.pause": case "trigger.resume": case "trigger.remove":
        return triggers.hubIn(p, { pmId: caller.pmId, session: caller, guest: !!guestTurnBlockReason(caller, "trigger.test") }, command, args);
      case "router.report": {
        const { files: rawFiles, ...rest } = args as HubArgs<"router.report">;
        const fileArgs = sharedFileArgs(rawFiles, context);
        return router.reportIn(p, caller, rest, fileArgs === undefined ? [] : deliverablesOfFileArgs(fileArgs.args, fileArgs.files, null));
      }
      case "graph.create":
        return withManual(caller.id, () => taskGraphs.createIn(p, caller, args as HubArgs<"graph.create">, context));
      case "graph.show":
        return taskGraphs.show(caller, args as HubArgs<"graph.show">);
      case "graph.list":
        return taskGraphs.list(caller, args as HubArgs<"graph.list">);
      case "graph.patch":
        return withManual(caller.id, () => taskGraphs.patchIn(p, caller, args as HubArgs<"graph.patch">, context));
      case "graph.done":
        return taskGraphs.doneIn(p, caller, args as HubArgs<"graph.done">, context);
      case "graph.decide":
        return taskGraphs.decideIn(p, caller, args as HubArgs<"graph.decide">, context);
      case "graph.skip":
        return taskGraphs.skipIn(p, caller, args as HubArgs<"graph.skip">, context);
      case "graph.cancel":
        return taskGraphs.cancelIn(p, caller, args as HubArgs<"graph.cancel">);
      case "graph.finish":
        return taskGraphs.finishIn(p, caller, args as HubArgs<"graph.finish">, context);
      case "terminal.run": case "terminal.read": case "terminal.send": case "terminal.end":
        return terminalHubResultIn(assertPmNotArchived, caller, context);
    }
  };

  const guestTurnBlockReason = (session: AgentSessionRow, command: HubCommand, search = false): string | null => {
    const rows = db.all<{ meta: string | null }>(
      "SELECT meta FROM messages INDEXED BY messages_in_flight WHERE session_id = ? AND status IN ('delivered', 'processing') AND sender = 'user' AND meta IS NOT NULL",
      session.id,
    );
    if (search) return rows.every(row => ownerInput(row.meta)) ? null : SEARCH_OWNER_REQUIRED;
    for (const row of rows) {
      const reason = feishuGuestTurnBlockReason(command, feishuOriginOf({ meta: JSON.parse(row.meta!) as Record<string, unknown> }));
      if (reason !== null) return reason;
    }
    return null;
  };

  const authorize = (session: AgentSessionRow | null, command: HubCommand, args: unknown) => {
    if (session === null || (session.role !== "pm" && session.role !== "worker")) {
      throw fail("forbidden", "这个会话不是项目经理或 Worker 的会话，不能用 hub");
    }
    const sideChat = session.role === "worker" && sideChatKindOfSession(db, session.id) === "side_chat";
    const grant = session.role === "worker" && !sideChat && command === "search" ? workerSearchGrant(ctx, session) : undefined;
    if (!grant && !hubCommandAllowed(session.role, command, sideChat ? "side_chat" : "task")) {
      if (sideChat) throw fail("forbidden", `侧聊分身只有只读权限，不能用 ${commandLine(command)}`);
      if (command === "search") throw fail("forbidden", "此 Worker 没有有效的项目历史检索授权，请由项目经理用 --search 重新派工");
      throw fail("forbidden", `Worker 只能用 ${commandLine("status")}、${HUB_CHECKLIST_COMMAND} 和已授权的检索，不能用 ${commandLine(command)}：要做的事写进汇报，交给项目经理`);
    }
    checkWorkerInput(command, args);
    if (session.role === "worker" && session.workerId === null) {
      throw fail("forbidden", "这个 Worker 会话没有对应的 Worker，不能用 hub");
    }
    return { session, sideChat, grant };
  };

  const callerOf = ({ session, grant }: ReturnType<typeof authorize>, command: HubCommand, args: unknown) => {
    if (grant) return { ...session, pmId: grant.pm, searchGrant: grant };
    if (session.role === "worker") {
      const owner = db.get<{ pmId: number }>("SELECT pm_id AS pmId FROM workers WHERE id = ?", session.workerId!);
      if (!owner) throw fail("forbidden", "Unknown side chat owner");
      return { ...session, pmId: owner.pmId };
    }
    const caller = pmSession(session.id);
    if (caller === null) throw fail("forbidden", "这个会话不是项目经理的会话，不能用 hub");
    const access = command === "worker.start" && needsStartReceipt(args as HubArgs<"worker.start">) ? "group.set"
      : command === "worker.send" && (args as HubArgs<"worker.send">).resume !== undefined ? "resume" : command;
    const guestBlock = guestTurnBlockReason(session, access, command === "worker.start" && !!(args as HubArgs<"worker.start">).search);
    if (guestBlock !== null) throw fail("forbidden", guestBlock);
    if (access === "group.set" || access === "ack" || access === "resume") assertWorkCaller(db, caller);
    return caller;
  };

  const dispatch = (
    p: Pending,
    input: AgentSessionRow | null,
    command: HubCommand,
    args: unknown,
    context: HubCallContext,
  ): HubResult<HubCommand> | WorkerStartQueuedResult => {
    const auth = authorize(input, command, args);
    const { session, sideChat } = auth;
    if (command === "checklist") {
      const request = hubChecklistRequestSchema.safeParse(args);
      if (!request.success) throw fail("invalid", `进度清单参数不对。\n用法：\n${HUB_CHECKLIST_USAGE}`);
      messages.checklist.fromHub(p, session, request.data);
      return { text: "已更新进度清单", data: null };
    }
    if (session.role === "worker" && command === "status") return sideChat ? workers.sideChats.status(session) : workers.status(session);
    return runHub(p, callerOf(auth, command, args), command, args, context);
  };

  const searchCaller = (id: SessionId) => callerOf(authorize(getAgentSession(db, id), "search", {}), "search", {});
  const searchBatches = (id: SessionId, args: HubArgs<"search">, signal: AbortSignal) =>
    runSearchBatches(ctx, id, args, signal, () => searchCaller(id));

  const hubCall = <C extends HubCommand>(sessionId: SessionId, command: C, args: HubArgs<C>, context: HubCallContext = {}): HubResult<C> => {
    const session = getAgentSession(db, sessionId);
    try {
      return write((p) => {
        const result = dispatch(p, session, command, args, context);
        const redact = command === "trigger.show" && (result as HubResult<"trigger.show">).data.trigger.event?.check;
        recordHubCall(ctx, sessionId, command, args, true, null, redact ? "[event]" : result.text);
        if (command === "status" && session?.role === "worker" && workerSearchGrant(ctx, session)) {
          result.text = `可用 ${HUB_COMMAND} search 查本项目可见历史，参数见 ${HUB_COMMAND} help search\n\n${result.text}`;
        }
        return result as HubResult<C>;
      });
    } catch (error) {
      if (session !== null) {
        const code = error instanceof LedgerRequestError ? error.code : "internal";
        const message = error instanceof Error ? error.message : String(error);
        try {
          write(p => recordHubCall(ctx, sessionId, command, args, false, code, error instanceof WorkerStartReminder ? error.auditIn(db, p) : message));
        } catch (recordError) {
          console.error(`${LOG_PREFIX} 记 hub_calls 失败:`, recordError);
        }
      }
      throw error;
    }
  };

  const resolveTerminalHubTarget = (sessionId: SessionId, command: HubCommand, folder?: string): ResolvedTerminalHubTarget =>
    resolvePmTerminalTarget({ pmSession, guestTurnBlockReason, resolveTerminalFolderId: projects.resolveTerminalFolderId }, sessionId, command, folder);

  const inspectDispatch = (id: SessionId, args: HubArgs<"worker.start">) =>
    needsStartReceipt(args) ? inspectWorkStart({ db, persona, projects }, guestTurnBlockReason, id, args) : undefined;
  return { hubCall, searchBatches, assertSearchAccess: searchCaller, resolveTerminalHubTarget, inspectDispatch };
}
