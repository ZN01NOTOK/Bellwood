import { handoverThreshold } from "./handover-threshold.ts";
import { pmPlan } from "./pm-delivery-class.ts";
import { waitsForResume } from "./manual-stop.ts";
import { openGroupSnapshot } from "./group-status.ts";
import type { BeforeWorkerStart } from "./workers/before-start.ts";
import { retireObsolete, retireInterrupted } from "./workers/stale-input.ts";
import { finishResourceRecovery, recoveringResources } from "./workers/resource-readiness.ts";
import { prepareResources } from "./task-graphs/resource-recovery.ts";
import { observeBranchResult } from "./workers/branch-result.ts";
import { upgradeReportTriggers } from "./trigger-event-rules.ts";
import { workCapabilities } from "./trigger-event-gate.ts";
import { matchTriggerEventIn } from "./trigger-event-match.ts";
import { publishTriggerResultsIn } from "./trigger-event-summary.ts";
import { reconcileTriggerWakesIn } from "./trigger-wake-currency.ts";
import { recoverResultReceiptsIn } from "./trigger-delivery.ts";
import { installResourceGuard } from "./workers/resources.ts";
import { installGraphEvidence } from "./task-groups.ts";
import { createPmDelivery } from "./pm-delivery.ts";
import { releaseUnreadAskHintsIn } from "./ask-reminder.ts";
import { enqueueDueAgendaReminders } from "./pm-agenda-reminders.ts";
import { rollbackRestartMemoryRemindersIn, runMemoryAuditTick, syncPmMemoryAudit, syncRoleMemoryAudit } from "./memory-audit-loop.ts";
import { createMemoryStore, type MemoryStore } from "../memory/store.ts";
import { createMemoryEnvStore, type MemoryEnvStore } from "../memory/env-store.ts";
import { isChecklistToolCall } from "./checklist.ts";
import type { WorktreeBranchProbe } from "../git/worktree-branch.ts";
import { createLedgerBranchSync } from "./workers/branch-sync.ts";
import { isSystemMessageCurrent } from "./notice-currency.ts";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LedgerSnapshot } from "../../shared/api.ts";
import { sanitizeAgentText } from "../../shared/agent-text.ts";
import { agentMessageDedupeKey } from "../../shared/domain.ts";
import type { AgentSessionRow, ConversationId, Message, MessageId, Pm, PmId, SessionId, WorkerId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import type { CreatePmInput, CreatePmResult, Ledger, ResolveFolder } from "../../shared/ledger.ts";
import { WORKER_PURGE_BATCH_ROWS } from "../../shared/limits.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import type { AgentTextMeta } from "../../shared/sent-files.ts";
import type { BusySessionSnapshot } from "../self-reload-busy.ts";
import type { LocalLink } from "../sent-files.ts";
import { getAgentSession } from "../store/index.ts";
import type { Db } from "../store/index.ts";
import { createLedgerContext } from "./context.ts";
import type { LedgerContext, LedgerContextOptions, LedgerFiles, Pending } from "./context.ts";
import { createResolveFolder, writeFileAtomic as defaultWriteFileAtomic } from "./files.ts";
import { createLedgerHandover } from "./handover.ts";
import type { HandoverOptions } from "./handover.ts";
import { createLedgerHubCommands } from "./hub-commands.ts";
import { forgetSearch } from "./search-cursor.ts";
import { createLedgerLaunchContext } from "./launch-context.ts";
import { createLedgerLoadedSkills } from "./loaded-skills.ts";
import { createLedgerMessages } from "./messages.ts";
import { createLedgerTurns, type LedgerTurns, type SettledTurn } from "./turns.ts";
import { createLedgerTurnTools } from "./turn-tools.ts";
import { toolForHistory } from "./tool-summary.ts";
import { createLedgerTurnResume } from "./turn-resume.ts";
import { createLedgerFallback } from "./fallback.ts";
import { createWorkerActivity } from "./worker-activity.ts";
import { createTurnReceiptSettlement, failSessionSendIn } from "./settle-turn.ts";
import { createDriverEventDrain } from "./driver-events.ts";
import { createTurnCompletionLedger, type TurnEndedEvent } from "./turn-completions.ts";
import { createLedgerPersona } from "./persona.ts";
import { createLedgerPmCapabilities } from "./pm-capabilities.ts";
import { createLedgerPmPins } from "./pm-pins.ts";
import { createLedgerProjectCatalog } from "./project-catalog.ts";
import type { LedgerProjectCatalog, ProjectCatalogLedgerOptions } from "./project-catalog.ts";
import { createLedgerProjects } from "./projects.ts";
import { PM_SELECT, toHealth, toPm, toProject, toProjectFolder } from "./rows.ts";
import type { HealthDbRow, PmDbRow, ProjectDbRow, ProjectFolderDbRow } from "./rows.ts";
import { createLedgerRouter } from "./router.ts";
import type { LedgerRouter } from "./router.ts";
import { createTriggerChecks } from "./trigger-checks.ts";
import { createLedgerTriggers, type TriggerRunnerLedger } from "./triggers.ts";
import { installTriggerLinkClose } from "./trigger-store.ts";
import { createLedgerSentFiles } from "./sent-files.ts";
import { createLedgerSessions, idle } from "./sessions.ts";
import { createStopSettlement, settleStoppedSession } from "./stop-settlement.ts";
import { completedWorkPage } from "./completed-work.ts";
import { createLedgerSnapshotQueries } from "./snapshot.ts";
import { createLedgerSteps } from "./steps.ts";
import { createLedgerTaskGraphs } from "./task-graphs.ts";
import { installSlotAdmission } from "./task-graphs/slots.ts";
import { createLedgerTakeover } from "./takeover.ts";
import { createSkillFiles, type SkillFiles } from "../skill-files.ts";
import { createLedgerUserBlockers } from "./user-blockers.ts";
import { taskGraphManualNote } from "../task-graph-skill.ts";
import { createLedgerWorkerRetention, type WorkerPurgeBatch } from "./worker-retention.ts";
import { createDbTableRetention, type TableRetentionBatch } from "./db-table-retention.ts";
import { createLedgerWorkerView } from "./worker-view.ts";
import { createLedgerWorkerRoles } from "./worker-roles.ts";
import { assertWorkerOpenForUser, createLedgerWorkers, notStarted } from "./workers.ts";
import { installWorkerKindGuards } from "./workers/kind.ts";
import type { EndedWorktreeCandidate } from "./workers.ts";

export interface SqliteLedger extends Ledger {
  pmNotice: ReturnType<typeof createPmDelivery>["pmNotice"];
  waitsForResume(sessionId: SessionId, messageId: MessageId): boolean;
  pmPlan(session: number, id: number, busy: boolean, collect?: boolean): ReturnType<typeof pmPlan>;
  readonly appApprovals: ReturnType<typeof createLedgerWorkers>["appApprovals"];
  archivePm(pmId: PmId): Pm;
  unarchivePm(pmId: PmId): Pm;
  purgeExpiredArchivedPms(nowMs?: number): PmId[];
  purgeExpiredWorkerConversations(nowMs?: number, maxRows?: number): WorkerPurgeBatch;
  purgeExpiredRouterAndGraphRecords(nowMs?: number, maxRows?: number): { rows: number; more: boolean };
  purgeGrowingTables(nowMs?: number, maxRows?: number): TableRetentionBatch;
  trimEndedWorkerSteps(sessionId: SessionId): number;
  readonly branchOwners: ReturnType<typeof createLedgerWorkers>["cleanup"]["branchOwners"];
  listEndedWorktreeWorkers(): EndedWorktreeCandidate[];
  isReviewWorktreeSession(sessionId: SessionId): boolean;
  isWorkerCleanable(workerId: WorkerId): boolean;
  getRouterSettings: LedgerRouter["getSettings"];
  exportRouterConfig: LedgerRouter["exportConfig"];
  applyRemoteRouterConfig: LedgerRouter["applyRemoteConfig"];
  createRouterCommand: LedgerRouter["createCommand"];
  updateRouterCommand: LedgerRouter["updateCommand"];
  claimRouterCommandRetry: LedgerRouter["claimCommandRetry"];
  routerCommandDeliveries: LedgerRouter["commandDeliveries"];
  postedUserMessageId: ReturnType<typeof createLedgerMessages>["postedUserMessageId"];
  getRouterCommand: LedgerRouter["getCommand"];
  getRouterItem: LedgerRouter["getItem"];
  resolveRouterItem: LedgerRouter["resolveItem"];
  answerAsk: LedgerRouter["answerAsk"];
  decideTaskNode: ReturnType<typeof createLedgerTaskGraphs>["decideNode"];
  listRouterCommands: LedgerRouter["listCommands"];
  createRouterAssistantSession: LedgerRouter["createAssistantSession"];
  endRouterAssistantSession: LedgerRouter["endAssistantSession"];
  recordRouterWorkerOrigin: LedgerRouter["recordWorkerOrigin"];
  resolveRouterLocalPmOrProject: LedgerRouter["resolveLocalPmOrProject"];
  projectCatalog: Omit<LedgerProjectCatalog, "afterDriverEvent" | "markForcedIn">;
  resolveRouterLocalWorker: LedgerRouter["resolveLocalWorker"];
  listRouterLocalWorkers: LedgerRouter["listLocalWorkers"];
  /**
   * Sends each due background-wait reminder to the owning PM and delivers held reports whose wake grace passed; the daemon
   * calls it on its own tick. Returns how many reminders were enqueued.
   */
  runDueBackgroundWaits(nowMs?: number): number;
  busySessionSnapshots(): BusySessionSnapshot[];
  /** Enqueues one overdue-agenda reminder per idle PM with due items; returns how many reminders were enqueued. */
  runDueAgendaReminders(nowMs?: number): number;
  /** Audits every active PM's memory and updates memory_audit_state; returns how many owners have findings. */
  runMemoryAudit(nowMs?: number): number;
  /** What the trigger runner reads and settles; triggers belong to the PM, not to a session. */
  readonly triggers: TriggerRunnerLedger;
  readonly triggerChecks: ReturnType<typeof createTriggerChecks>;
  /** Call before closing the database. Pending driver events are flushed in order without attachments, and later events are dropped. */
  close(): void;
}

export interface LedgerOptions {
  workerExit?: LedgerContextOptions["workerExit"];
  worktreeBranchProbe?: WorktreeBranchProbe;
  newBranchPr?: typeof import("../git/pr.ts").newBranchPr;
  now?: () => number;
  deviceId?: LedgerContextOptions["deviceId"];
  deviceName?: () => string;
  onRouterConfigChanged?: LedgerContextOptions["onRouterConfigChanged"];
  models?: LedgerContextOptions["models"];
  observedQuota?: LedgerContextOptions["observedQuota"];
  knownCommands?: LedgerContextOptions["knownCommands"];
  /** Fixture override for the first seq; production starts each boot at 0 and clients scope seq by the UI server boot ID. */
  initialSeq?: number;
  changeBufferSize?: number;
  osSandboxed?: LedgerContextOptions["osSandboxed"];
  readonlyKernelSandboxed?: LedgerContextOptions["readonlyKernelSandboxed"];
  workerPlatform?: NodeJS.Platform;
  beforeWorkerStart?: BeforeWorkerStart;
  pmHomeRoot: string;
  sideChatHomeDir?: string;
  personasDir?: string;
  pmMemoryDir?: string;
  roleMemoryDir?: string;
  roleMemoryDirOf?: (sessionId: SessionId) => string | null;
  pmEnvDir?: string;
  roleEnvDir?: string;
  memoryEnv?: MemoryEnvStore;
  dataHome?: string;
  worktreesDir?: string;
  extraWorktreeRoots?: () => readonly string[];
  launchDir?: string;
  setupLogsDir?: string;
  sentFilesDir?: string;
  uploadsDir?: string;
  shareTmpDirs?: string[];
  userHome?: string;
  resolveFolder?: ResolveFolder;
  writeFileAtomic?: (file: string, content: string) => void;
  findTranscript?: HandoverOptions["findTranscript"];
  autoRenew?: HandoverOptions["autoRenew"];
  log?: (line: string) => void;
  skillFiles?: SkillFiles;
  onHandoverClaimable?: HandoverOptions["onHandoverClaimable"];
  onHandoverAbort?: HandoverOptions["onHandoverAbort"];
  onCatalogClaimable?: ProjectCatalogLedgerOptions["onCatalogClaimable"];
  onStopSettled?: (sessionId: SessionId) => void;
  isSessionBusy?: HandoverOptions["isSessionBusy"];
  isSessionExclusiveHeld?: HandoverOptions["isSessionExclusiveHeld"];
}

function buildLedgerFiles(options: LedgerOptions, userHome: string, dataHome: string): LedgerFiles {
  return {
    pmHomeRoot: options.pmHomeRoot,
    sideChatHomeDir: options.sideChatHomeDir ?? join(dataHome, "side-chat-home"),
    personasDir: options.personasDir,
    pmMemoryDir: options.pmMemoryDir ?? (options.dataHome !== undefined ? join(options.dataHome, "state", "pm-memory") : undefined),
    roleMemoryDir: options.roleMemoryDir ?? (options.dataHome !== undefined ? join(options.dataHome, "state", "role-memory") : undefined),
    pmEnvDir: options.pmEnvDir ?? (options.dataHome !== undefined ? join(options.dataHome, "state", "pm-env") : undefined),
    roleEnvDir: options.roleEnvDir ?? (options.dataHome !== undefined ? join(options.dataHome, "state", "role-env") : undefined),
    pmMemoryFallbackDir: join(options.pmHomeRoot, ".pm-memory"),
    worktreesDir: options.worktreesDir ?? join(dataHome, "worktrees"),
    extraWorktreeRoots: options.extraWorktreeRoots,
    launchDir: options.launchDir,
    setupLogsDir: options.setupLogsDir,
    userHome,
    resolveFolder: options.resolveFolder ?? createResolveFolder({ dataHome, userHome }),
    writeFile: options.writeFileAtomic ?? defaultWriteFileAtomic,
  };
}

function applyPreview(
  db: Db, sessions: ReturnType<typeof createLedgerSessions>, sessionId: SessionId,
  event: Extract<DriverEvent, { type: "agent.text_delta" | "agent.tool_preview" }>,
) {
  if (event.parentToolUseId !== undefined) return;
  if (event.type === "agent.tool_preview" && isChecklistToolCall(event.name)) return;
  const session = getAgentSession(db, sessionId);
  if (session === null || session.status === "ended") return;
  if (event.type === "agent.tool_preview") sessions.applyToolPreview(session, toolForHistory(event));
  else if (session.role !== "assistant") sessions.applyStreamingDelta(session, event);
}

function scopeDriverEvent(
  sessionId: SessionId,
  event: Exclude<DriverEvent, TurnEndedEvent>,
  getMessage: (id: MessageId) => Message | null,
  runningTurnOf: LedgerTurns["runningTurnOf"],
): Exclude<DriverEvent, TurnEndedEvent> | null {
  switch (event.type) {
    case "agent.tool":
      return toolForHistory(event);
    case "message.delivered":
    case "message.processing":
    case "message.cancelled":
    case "message.requeued": {
      if (event.messageIds.length === 0) return event;
      const owned = event.messageIds.filter((id) => getMessage(id)?.sessionId === sessionId);
      return owned.length === 0 ? null : { ...event, messageIds: owned };
    }
    case "session.exited":
    case "driver.error": {
      if (!event.messageIds?.length) return event;
      // Input rejection and startup failure can precede delivery of a new attempt.
      const beforeDelivery = event.type === "driver.error" ? event.code === "invalid_input" : event.reason === "startup_failed";
      let staleRetry = false, active = false;
      const messageIds = event.messageIds.filter(id => {
        const m = getMessage(id);
        if (m?.sessionId !== sessionId) return false;
        const inFlight = m.status === "delivered" || m.status === "processing";
        if (!beforeDelivery && !inFlight && m.meta?.noticeRetry === true) {
          staleRetry = true;
          return false;
        }
        active ||= inFlight || m.status === "queued";
        return true;
      });
      // An old exit still clears live state after a driver error, but cannot end a newer turn.
      if (staleRetry && !active && runningTurnOf(sessionId)) return null;
      return { ...event, messageIds };
    }
    default:
      return event;
  }
}

function reconcileTurnWorktree(
  db: Db, id: SessionId, options: LedgerOptions, branches: ReturnType<typeof createLedgerBranchSync>, signal: AbortSignal,
) {
  if (options.worktreeBranchProbe === undefined) return null;
  const workerId = getAgentSession(db, id)?.workerId;
  return workerId == null ? null : branches.reconcileWorkerGraph(workerId, signal,
    (path, branch, head, abort, stillCurrent) => observeBranchResult(db, id, path, branch, head, abort, options.newBranchPr, stillCurrent));
}

function sessionRoleOf(db: Db, sessionId: SessionId): SqliteLedger["sessionRole"] extends (id: SessionId) => infer R ? R : never {
  const s = getAgentSession(db, sessionId);
  if (s === null) return null;
  if (s.role === "pm" && s.pmId === null) return null;
  if (s.role === "worker" && s.workerId === null) return null;
  return s.role;
}

function sanitizeDriverEvent(event: DriverEvent): DriverEvent {
  if (event.type !== "agent.text") return event;
  const clean = sanitizeAgentText(event.text);
  return clean === event.text ? event : { ...event, text: clean };
}

function recordsTurnCompletion(db: Db, sessionId: SessionId): boolean {
  try {
    const session = getAgentSession(db, sessionId);
    return session !== null && session.role !== "assistant" && session.conversationId !== null;
  } catch (error) {
    // Settlement checks the session again once SQLite answers.
    console.error(`${LOG_PREFIX} turn.ended (session ${sessionId}): session lookup failed, recording the outcome anyway:`, error);
    return true;
  }
}

async function driverTextMeta(
  db: Db, sentFiles: ReturnType<typeof createLedgerSentFiles>, sessionId: SessionId, event: DriverEvent, links: readonly LocalLink[], signal: AbortSignal,
) {
  if (event.type !== "agent.text" || links.length === 0) return null;
  const session = getAgentSession(db, sessionId);
  if (session === null || session.role === "assistant" || session.conversationId === null) return null;
  if (db.get("SELECT 1 AS x FROM messages WHERE dedupe_key = ?", agentMessageDedupeKey(sessionId, event.uuid)) !== undefined) return null;
  return sentFiles.metaFor(session, links, signal);
}

function onTurnCompletionOverflow({ db, write, reportHealthIn, workerExit }: LedgerContext, sessionId: SessionId): void {
  const error = `Turn completion queue is full for session ${sessionId}`;
  console.error(`${LOG_PREFIX} ${error}`);
  try {
    write((p) => {
      workerExit?.unavailable(sessionId);
      reportHealthIn(p, "store", error);
      const session = getAgentSession(db, sessionId);
      if (session?.conversationId != null) p.stops.push({ sessionId, conversationId: session.conversationId });
    });
  } catch (failure) {
    console.error(`${LOG_PREFIX} ${error}:`, failure);
  }
}

type EndedSettlementDeps = {
  db: Db;
  now: () => number;
  messages: ReturnType<typeof createLedgerMessages>;
  turns: ReturnType<typeof createLedgerTurns>;
};

function interruptRunningTurnIn(deps: EndedSettlementDeps, p: Pending, session: AgentSessionRow): void {
  if (deps.turns.runningTurnOf(session.id) === null) return;
  deps.turns.settleExit(p, session, {
    type: "session.exited",
    reason: "interrupt",
    exitCode: null,
    signal: null,
    hadResult: false,
    messageIds: [],
    at: deps.now(),
  });
}

function settleEndedMessagesIn(deps: EndedSettlementDeps, p: Pending, rows: readonly { id: MessageId }[], ownerSessionId?: SessionId): void {
  for (const { id: messageId } of rows) {
    if (!deps.turns.stopInputIn(p, messageId, "session_ended")) {
      deps.messages.transition(p, messageId, "stopped", null, ownerSessionId);
    }
  }
}

function settleEndedWorkerConversationIn(deps: EndedSettlementDeps, p: Pending, conversationId: ConversationId): void {
  const runningTurns = deps.db.all<{ session_id: SessionId }>(
    "SELECT DISTINCT session_id FROM turns WHERE conversation_id = ? AND status = 'running' ORDER BY session_id",
    conversationId,
  );
  for (const { session_id: sessionId } of runningTurns) {
    const turnSession = getAgentSession(deps.db, sessionId);
    if (turnSession !== null) interruptRunningTurnIn(deps, p, turnSession);
  }
  const stuck = deps.db.all<{ id: MessageId }>(
    "SELECT id FROM messages WHERE conversation_id = ? AND status IN ('queued', 'delivered', 'processing') ORDER BY id",
    conversationId,
  );
  settleEndedMessagesIn(deps, p, stuck);
}

function settleEndedWorkersAfterRestartIn(deps: EndedSettlementDeps, p: Pending): void {
  const rows = deps.db.all<{ conversationId: ConversationId }>(
    `SELECT w.worker_conversation_id AS conversationId
     FROM workers w
     WHERE w.status = 'ended'
       AND NOT EXISTS (
         SELECT 1 FROM agent_sessions s
         JOIN turn_completions c ON c.session_id = s.id
         WHERE s.conversation_id = w.worker_conversation_id
       )
       AND (
         EXISTS (
           SELECT 1 FROM messages m
           WHERE m.conversation_id = w.worker_conversation_id
             AND m.status IN ('queued', 'delivered', 'processing')
         )
         OR EXISTS (
           SELECT 1 FROM turns t
           WHERE t.conversation_id = w.worker_conversation_id
             AND t.status = 'running'
         )
       )
     ORDER BY w.id`,
  );
  for (const { conversationId } of rows) settleEndedWorkerConversationIn(deps, p, conversationId);
}

function createSessionStateRefresh(
  ctx: LedgerContext,
  { messages, sessions, turns, workers }: {
    messages: ReturnType<typeof createLedgerMessages>;
    sessions: ReturnType<typeof createLedgerSessions>;
    turns: ReturnType<typeof createLedgerTurns>;
    workers: ReturnType<typeof createLedgerWorkers>;
  },
) {
  const { db, now, write } = ctx;
  const settleDeps: EndedSettlementDeps = { db, now, messages, turns };
  return (id: SessionId) => write((p) => {
    const session = getAgentSession(db, id);
    const worker = session?.workerId == null
      ? null
      : db.get<{ status: string; worker_conversation_id: ConversationId }>(
          "SELECT status, worker_conversation_id FROM workers WHERE id = ?",
          session.workerId,
        ) ?? null;
    const ended = session !== null && (session.status === "ended" || worker?.status === "ended");
    if (ended) {
      p.after.push(() => { forgetSearch(ctx, id); messages.checklist.forget(id); workers.forgetRoleDispatchReminder(id); });
      if (session.role === "worker") workers.clearEndedSessionIn(p, session);
      else db.run("DELETE FROM session_background_tasks WHERE session_id = ?", id);
      if (session.status === "ended" && session.pid === null) {
        if (
          worker?.status === "ended" &&
          db.get("SELECT 1 FROM agent_sessions WHERE conversation_id = ? AND pid IS NOT NULL LIMIT 1", worker.worker_conversation_id) === undefined
        ) {
          settleEndedWorkerConversationIn(settleDeps, p, worker.worker_conversation_id);
        } else {
          interruptRunningTurnIn(settleDeps, p, session);
          const stuck = db.all<{ id: MessageId }>(
            "SELECT id FROM messages WHERE session_id = ? AND status IN ('queued', 'delivered', 'processing') ORDER BY id",
            id,
          );
          settleEndedMessagesIn(settleDeps, p, stuck, id);
        }
      }
    }
    const wait = ended ? null : workers.backgroundWaits.waitOf(id);
    sessions.updateLive(p, id, (live) => {
      idle(live);
      if (ended) {
        live.backgroundTasks = undefined;
        live.backgroundTaskList = undefined;
      } else if (wait !== null && turns.runningTurnOf(id) === null) {
        live.activity = "background";
        live.backgroundTasks = wait.activeCount;
        live.backgroundTaskList = wait.tasks;
      }
    });
  });
}

function busySessionSnapshotsOf(
  db: Db,
  sessions: ReturnType<typeof createLedgerSessions>,
  workers: ReturnType<typeof createLedgerWorkers>,
): BusySessionSnapshot[] {
  const waitSessionIds = db
    .all<{ session_id: SessionId }>("SELECT session_id FROM turn_background_waits WHERE active_count > 0")
    .map((r) => r.session_id);
  const ids = [...new Set([...sessions.workingSessionIds(), ...waitSessionIds])];
  const out: BusySessionSnapshot[] = [];
  for (const sessionId of ids) {
    const session = getAgentSession(db, sessionId);
    if (session === null || session.status === "ended" || session.status === "broken") continue;
    const live = sessions.liveOf(sessionId);
    const wait = workers.backgroundWaits.waitOf(sessionId);
    const bgTasks =
      live.backgroundTaskList && live.backgroundTaskList.length > 0
        ? live.backgroundTaskList
        : wait !== null && wait.activeCount > 0
          ? wait.tasks
          : undefined;
    if (live.activity === "idle" && bgTasks === undefined) continue;
    const workerTitle =
      session.workerId !== null ? db.get<{ title: string }>("SELECT title FROM workers WHERE id = ?", session.workerId)?.title : undefined;
    const pmName = session.pmId !== null ? db.get<{ name: string }>("SELECT name FROM pms WHERE id = ?", session.pmId)?.name : undefined;
    out.push({
      sessionId,
      role: session.role,
      activity: live.activity === "idle" ? "background" : live.activity,
      ...(session.workerId !== null ? { workerId: session.workerId } : {}),
      ...(workerTitle !== undefined ? { workerTitle } : {}),
      ...(pmName !== undefined ? { pmName } : {}),
      ...(bgTasks !== undefined && bgTasks.length > 0 ? { backgroundTasks: bgTasks } : {}),
    });
  }
  return out;
}

function createMemoryChangedSync(db: Db, memoryStore: MemoryStore, now: () => number, closing: AbortController) {
  return (owner: { kind: "pm"; pmId: PmId } | { kind: "role"; roleId: number }) => {
    if (closing.signal.aborted) return;
    if (owner.kind === "pm") syncPmMemoryAudit({ db, memoryStore }, owner.pmId, now());
    else syncRoleMemoryAudit({ db, memoryStore }, owner.roleId, now());
  };
}

function buildMemoryStore(files: LedgerFiles): MemoryStore {
  return createMemoryStore({
    pmMemoryDir: files.pmMemoryDir ?? files.pmMemoryFallbackDir,
    ...(files.roleMemoryDir !== undefined ? { roleMemoryDir: files.roleMemoryDir } : {}),
  });
}

function buildMemoryEnvStore(files: LedgerFiles, existing?: MemoryEnvStore): MemoryEnvStore {
  if (existing !== undefined) return existing;
  return createMemoryEnvStore({
    pmEnvDir: files.pmEnvDir ?? join(files.pmHomeRoot, ".pm-env"),
    ...(files.roleEnvDir !== undefined ? { roleEnvDir: files.roleEnvDir } : {}),
  });
}

function failedExitMessageIds(
  exited: SettledTurn | null,
  event: Extract<DriverEvent, { type: "session.exited" | "driver.error" }>,
): MessageId[] {
  const ids = new Set<MessageId>();
  if (exited !== null) {
    for (const input of exited.inputs) if (input.outcome === "failed") ids.add(input.messageId);
  }
  if (event.type === "driver.error" || event.reason === "crash" || event.reason === "startup_failed") {
    for (const id of event.messageIds ?? []) ids.add(id);
  }
  return [...ids];
}

export function installLedgerGuards(db: Db) {
  installSlotAdmission(db);
  installTriggerLinkClose(db);
  installWorkerKindGuards(db);
  installGraphEvidence(db);
  installResourceGuard(db);
}

export function createLedger(db: Db, options: LedgerOptions): SqliteLedger {
  installLedgerGuards(db);
  options = { ...options, workerExit: prepareResources(db, options.workerExit) };
  const ctx = createLedgerContext(db, options);
  const { log, write, subscribe, reportHealthIn, changeListeners, actionListeners, stopListeners } = ctx;
  const userHome = options.userHome ?? homedir();
  const dataHome = options.dataHome ?? dirname(options.pmHomeRoot);
  const files = buildLedgerFiles(options, userHome, dataHome);
  const stopSettlement = createStopSettlement({
    hasPendingDriverEvents: (id) => driverEvents.hasPending(id),
    hasPendingTurnCompletions: (id) => completions.blocksSend(id),
    settleNow: (id, stopId) => settleStoppedSession(ctx, { sessions, messages, turns, workers }, id, stopId),
  });
  const sessions = createLedgerSessions(ctx, (id) => { forgetSearch(ctx, id); messages.checklist.forget(id); stopSettlement.forget(id); workers.forgetRoleDispatchReminder(id); }, (id) => turns.runningTurnOf(id)?.id ?? null, options.onStopSettled);
  const { sessionState } = sessions;
  const sentFiles = createLedgerSentFiles(db, {
    sentFilesDir: options.sentFilesDir ?? join(dataHome, "sent-files"),
    uploadsDir: options.uploadsDir ?? join(dataHome, "uploads"),
    worktreesDir: files.worktreesDir,
    ...(files.extraWorktreeRoots ? { extraWorktreeRoots: files.extraWorktreeRoots } : {}),
    dataHome,
    ...(files.pmMemoryDir !== undefined ? { pmMemoryDir: files.pmMemoryDir } : {}),
    userHome,
    tmpDirs: options.shareTmpDirs ?? ["/tmp", tmpdir()],
  });
  const assertUserCanPost = (id: ConversationId) => {
    persona.assertConversationNotArchived(id);
    assertWorkerOpenForUser(db, id);
  };
  const messages = createLedgerMessages(ctx, sessions, {
    assertUserCanPost,
    afterUserPost: (p, id, text) => { workers.sideChats.autoTitleIn(p, id, text); handover.userPostedIn(p, id); },
    onIndependentAskCreated: (p, session, message, askOptions) => router.bridgeAskIn(p, session, message, askOptions),
    ownsInput: (id) => turns.ownsInput(id),
    requestTurnStop: (p, id, source) => turns.requestStopIn(p, id, source),
    afterUserStop: (p, session) => { workers.settleStoppedSteeredPmTurnIn(p, session); }, abortHandoverOnStop: (p, id) => handover.stopExclusiveIn(p, id),
    nextStopId: stopSettlement.nextStopId,
    stopTakenInput: (p, id, source) => turns.stopInputIn(p, id, source),
    turns: () => turns,
  });
  ctx.beforeCommit = p => reconcileTriggerWakesIn(ctx, messages, p);
  const steps = createLedgerSteps(ctx);
  const tools = createLedgerTurnTools(ctx);
  const turns = createLedgerTurns(ctx, {
    closeTurnActivity(session, turnId, endedAt) {
      if (tools.count(turnId) > 0) {
        tools.closeOpen(turnId, endedAt);
        tools.trimSession(session.id);
      }
      if (session.role === "worker") steps.trim(session.id);
    },
    releaseChecklist: messages.checklist.release, projectInputStatus: messages.projectInputStatus, pendingStopSource: sessions.pendingStopSource,
    failureReasonOfTurn: (session, event) => handover.failureReasonOfTurn(session, event),
  });
  const snapshotQueries = createLedgerSnapshotQueries(db, { sessionState, turnsFor: turns.summariesFor });
  const closing = new AbortController();
  const memoryStore = buildMemoryStore(files);
  const memoryEnv = buildMemoryEnvStore(files, options.memoryEnv);
  const onMemoryChanged = createMemoryChangedSync(db, memoryStore, ctx.now, closing);
  const persona = createLedgerPersona(ctx, sessions, messages, files, {
    switchVendorIn: (p, conversationId, agent) => handover.switchVendorIn(p, conversationId, agent),
    clearVendorSwitchIn: (conversationId) => handover.clearVendorSwitchIn(conversationId),
    cancelHandoverIn: (p, conversationId) => handover.cancelHandoverIn(p, conversationId),
    endOpenWorkersIn: (p, pmId) => workers.endOpenWorkersIn(p, pmId),
    onMemoryChanged,
    assertRoleMemoryAccess: (roleId, mode) => workerRoles.assertRoleMemoryAccess(roleId, mode),
    onPurgeOwners: (pmId, roleIds) => { memoryEnv.deleteOwner({ kind: "pm", pmId }); for (const roleId of roleIds) memoryEnv.deleteOwner({ kind: "role", roleId }); },
  }, memoryStore, memoryEnv);
  const triggerChecks = createTriggerChecks(ctx, persona, sessions, publishTriggerResultsIn);
  const workerRoles = createLedgerWorkerRoles(ctx, messages, persona, memoryStore, { onMemoryChanged, listEnvKeys: memoryEnv.listKeys });
  const projects = createLedgerProjects(ctx, sessions, messages, persona, files, (p, projectId) =>
    projectCatalog.markForcedIn(p, projectId, "project_created"),
  );
  const projectCatalog = createLedgerProjectCatalog(ctx, projects, { onCatalogClaimable: options.onCatalogClaimable });
  const router = createLedgerRouter(ctx, sessions, messages, persona, projects, projectCatalog.cardOf);
  const effectiveLaunchDir = files.launchDir ?? join(dataHome, "state", "launch");
  const userBlockers = createLedgerUserBlockers(ctx, sessions, messages, () => ({
    releaseStepsIn: taskGraphs.releaseUserBlockedStepsIn,
    notifyStepsIn: taskGraphs.notifyUserBlockedStepsIn,
    resumeWorkerIn: workers.resumeUserBlockedWorkerIn,
  }));
  const taskGraphs = createLedgerTaskGraphs(ctx, sessions, messages, persona, projects, router, {
    launchDir: effectiveLaunchDir, workerPlatform: options.workerPlatform,
    workers: () => workers,
    userBlockers,
    onGraphFinishedIn: (p, projectId) => projectCatalog.markForcedIn(p, projectId, "graph_finished"),
  });
  subscribe(ctx.commitListeners, () => { if (!recoveringResources(db)) taskGraphs.drainSlotsAfterCommit(); });
  const activityOf = createWorkerActivity(steps, turns, tools);
  const workers = createLedgerWorkers(ctx, sessions, messages, persona, projects, {
    beforeWorkerStart: options.beforeWorkerStart,
    turns, workerRoles, onTriggerEventIn: (p, fact) => matchTriggerEventIn(ctx, p, fact, triggerChecks.scheduleIn),
    worktreesDir: files.worktreesDir, sideChatHomeDir: files.sideChatHomeDir, platform: options.workerPlatform,
    ...(files.extraWorktreeRoots ? { extraWorktreeRoots: files.extraWorktreeRoots } : {}),
    taskGraphs, userBlockers,
    takeover: createLedgerTakeover(ctx, activityOf, { findTranscript: options.findTranscript }),
    reconcileWorkerGraph: (workerId) => branches.reconcileWorkerGraph(workerId),
    log: options.log,
  });
  const loadedSkills = createLedgerLoadedSkills(ctx, options.skillFiles ?? createSkillFiles({ launchDir: files.launchDir, userHome }), effectiveLaunchDir);
  const handover = createLedgerHandover(ctx, sessions, messages, persona, loadedSkills, {
    findTranscript: options.findTranscript, autoRenew: options.autoRenew, log: options.log,
    onHandoverClaimable: options.onHandoverClaimable, onHandoverAbort: options.onHandoverAbort,
    isSessionBusy: options.isSessionBusy, isSessionExclusiveHeld: options.isSessionExclusiveHeld,
    hasPendingDriverEvents: (sessionId) => driverEvents.hasPending(sessionId),
    hasPendingTurnCompletions: (sessionId) => completions.blocksSend(sessionId),
    onRenewedIn: (p, conversationId) => {
      const project = db.get<{ id: number }>("SELECT id FROM projects WHERE conversation_id = ? AND status = 'active'", conversationId);
      if (project !== undefined) projectCatalog.markForcedIn(p, project.id, "handover_switched");
    },
  });
  const triggers = createLedgerTriggers(ctx, sessions, messages, persona, { publishGraph: taskGraphs.publishBranchChange });
  const turnResume = createLedgerTurnResume(ctx, { sessions, messages, persona, turns, turnTools: tools, assertUserCanPost, afterUserRetry: (p, id) => handover.userPostedIn(p, id) });
  const fallback = createLedgerFallback(ctx, { sessions, messages, persona, turns, turnTools: tools, hasActiveHandoverIn: handover.hasActiveIn });
  const workerRetention = createLedgerWorkerRetention(ctx, files);
  const tableRetention = createDbTableRetention(ctx);
  const workerView = createLedgerWorkerView(ctx, steps, {
    ownWorker: workers.ownWorker,
    workerSession: workers.workerSession,
    notStarted,
    liveOf: sessions.liveOf,
    turns, tools, activityOf,
    turnMaxTimeOf: workers.turnMaxTimeOf,
    isWorktreeCleaned: workers.isWorktreeCleaned,
  });
  const hub = createLedgerHubCommands(ctx, persona, projects, workers, messages, triggers, workerView, router, taskGraphs, workerRoles, taskGraphManualNote, options.workerPlatform ?? process.platform);
  const launch = createLedgerLaunchContext(db, persona, projects, workers, handover.point, workerRoles);
  const { assertStart, init, ...capabilities } = createLedgerPmCapabilities(ctx);

  const createPm = (input: CreatePmInput): CreatePmResult =>
    write((p) => {
      if (input.capabilities !== undefined) assertStart(input.capabilities);
      const created = persona.createPmIn(p, input);
      const project = input.folder === undefined ? null : projects.createProjectIn(p, { pmId: created.pm.id, folder: input.folder }).project;
      if (input.capabilities !== undefined) init(created.pm.id, input.capabilities);
      return { ...created, project };
    });
  const branches = createLedgerBranchSync(ctx, taskGraphs.publishBranchChange, closing.signal, options.worktreeBranchProbe);
  const pmDelivery = createPmDelivery(ctx, { roleMemoryDirOf: options.roleMemoryDirOf });
  const noticeCurrent = (id: MessageId) => isSystemMessageCurrent(db, id, ctx.now(), workers.isWorkerInFlight, workers.backgroundWaits.isReminderCurrent);
  const applyDriverEventNow = (sessionId: SessionId, event: Exclude<DriverEvent, TurnEndedEvent>, textMeta: AgentTextMeta | null) => {
    if (ctx.workerExit?.gate.original(sessionId, event.executionId) === false) return;
    if (event.type === "agent.tool_update") return sessions.activities.progress(sessionId, event);
    if (event.type === "agent.text_delta" || event.type === "agent.tool_preview") return applyPreview(db, sessions, sessionId, event);
    const session = getAgentSession(db, sessionId);
    if (session === null || session.role === "assistant") return;
    write((p) => {
      const scoped = scopeDriverEvent(session.id, event, messages.getMessage, turns.runningTurnOf);
      if (scoped === null) return;
      if (scoped.type === "agent.tool" && isChecklistToolCall(scoped.name)) return;
      if (scoped.type === "message.processing" || scoped.type === "turn.started" || scoped.type === "session.started") turns.afterDriverEvent(p, session, scoped);
      const exited = scoped.type === "session.exited" || scoped.type === "driver.error" ? turns.settleExit(p, session, scoped) : null;
      const stopSource = exited?.turn.stopSource ?? (scoped.type === "session.exited" ? sessions.pendingStopSource(session.id) : null);
      if (session.role === "pm") pmDelivery.recordEventIn(session.id, scoped);
      const result = messages.applyEvent(p, session, scoped, textMeta, exited);
      if (result === "blank_text") return;
      turns.recordOutputIn(p, session, scoped);
      if (scoped.type === "agent.thinking" || scoped.type === "agent.text") steps.afterDriverEvent(p, session, scoped);
      if (scoped.type === "agent.tool_result" || scoped.type === "agent.tool_running" || (scoped.type === "agent.tool" && result !== "duplicate_tool")) {
        const turnId = scoped.type === "agent.tool_result" ? null : turns.runningTurnOf(session.id)?.id ?? null;
        tools.afterDriverEvent(p, session, turnId, scoped);
      }
      loadedSkills.afterDriverEvent(session, scoped);
      workers.afterDriverEvent(p, session, scoped, stopSource, exited);
      handover.afterDriverEvent(p, session, scoped);
      if (scoped.type === "session.exited" || scoped.type === "driver.error") fallback.maybeFallbackIn(p, session.id, failedExitMessageIds(exited, scoped));
      triggers.afterDriverEvent(p, session, scoped);
      projectCatalog.afterDriverEvent(p, session, scoped);
      if (ctx.workerExit && (scoped.type === "session.exited" || scoped.type === "driver.error" || scoped.type === "background.changed")) p.after.push(() => ctx.workerExit?.recheck(session.id));
    });
  };

  const completions = createTurnCompletionLedger(ctx, {
    apply: createTurnReceiptSettlement(db, { workerExit: ctx.workerExit, reportHealthIn, turns, messages, workers, handover, triggers, projectCatalog, maybeFallbackIn: fallback.maybeFallbackIn }),
    onSettled: (receipt) => { driverEvents.onSettled(receipt); if (!closing.signal.aborted) stopSettlement.onSessionDrained(receipt.sessionId); },
    onOverflow: (sessionId) => onTurnCompletionOverflow(ctx, sessionId),
  });
  const driverEvents = createDriverEventDrain({
    completions, beforeTurn: (id, signal) => reconcileTurnWorktree(db, id, options, branches, signal),
    factsFor(sessionId, event) { return { worker: workers.turnFactsOf(getAgentSession(db, sessionId)!, event) }; },
    apply: applyDriverEventNow,
    localLinks: sentFiles.localLinks, textMetaFor: (id, event, links, signal) => driverTextMeta(db, sentFiles, id, event, links, signal),
    onOverflow: (sessionId) => onTurnCompletionOverflow(ctx, sessionId),
    onSessionDrained: (id) => { if (!closing.signal.aborted) handover.onSessionQuiescent(id); },
    onActivityLoss: sessions.activities.invalidate,
    onQueueEmpty: (id) => { if (!closing.signal.aborted) { stopSettlement.onSessionDrained(id); ctx.workerExit?.recheck(id); } },
  });
  ctx.workerExit?.setPendingEvents(id => closing.signal.aborted || driverEvents.hasPending(id));
  ctx.workerExit?.setLedger({ write, busy: (e, ended) => workers.appApprovals.busy(e.workerId) || sessions.liveOf(e.sessionId).activity === "stopping" ||
    completions.blocksSend(e.sessionId) || (!ended && workers.isWorkerInFlight(e.workerId)) });
  return {
    postUserMessage: messages.postUserMessage,
    postedUserMessageId: messages.postedUserMessageId,
    requestStop(conversationId) {
      workers.clearMaxTime(conversationId);
      return messages.requestStop(conversationId);
    },
    ...workers.sideChats.api,
    endWorkerConversation: id => write(p => workers.endWorkerConversationIn(p, id)),
    rewindLastUserMessage(conversationId) {
      const rewound = messages.rewindLastUserMessage(conversationId);
      if (rewound !== null) workers.clearMaxTime(conversationId);
      return rewound;
    },
    composerTarget: (conversationId) =>
      messages.composerTarget(conversationId, files.worktreesDir, files.extraWorktreeRoots?.()),

    snapshot(): LedgerSnapshot {
      const activeTaskGraphs = taskGraphs.activeSnapshotGraphs();
      const { conversations, sessions } = snapshotQueries.snapshotConversations(activeTaskGraphs);
      return {
        ...openGroupSnapshot(db),
        workCapabilities: { ...workCapabilities(), windows: true }, seq: log.seq, pms: db.all<PmDbRow>(`${PM_SELECT} ORDER BY p.id`).map(toPm),
        projects: db.all<ProjectDbRow>("SELECT * FROM projects WHERE status = 'active' ORDER BY id").map(toProject),
        folders: db.all<ProjectFolderDbRow>(
          `SELECT f.* FROM project_folders f JOIN projects p ON p.id = f.project_id
           WHERE f.removed_at IS NULL AND p.status = 'active' ORDER BY f.id`,
        ).map(toProjectFolder),
        conversations, sessions, health: db.all<HealthDbRow>("SELECT * FROM health ORDER BY module, vendor").map(toHealth),
        triggers: triggers.all(), schedules: [], fallback: fallback.getDefaultFallback(), handoverThreshold: handoverThreshold(ctx), activeTaskGraphs, ...workers.waitingSnapshot(router.snapshotSlice()),
      };
    },

    messagesBefore(conversationId, before) {
      const page = messages.messagesBefore(conversationId, before);
      return { ...page, turns: turns.summariesFor(conversationId, page.messages) };
    },
    messagesAfter: messages.messagesAfter,
    lookupConversations: snapshotQueries.lookupConversations,
    pendingCards: workers.pendingCards, waitingCards: workers.waitingCards, taskGroupPage: (id, q) => q.window === undefined ? workers.taskGroupPage(id, q) : workers.workWindow(id, q),
    completedWork: (pmId, cursor, limit) => completedWorkPage(db, pmId, cursor, limit),
    currentChangeSeq: () => log.seq,
    changesSince: (seq) => log.since(seq),
    onStream: sessions.channel.subscribe, streamPreview: sessions.channel.previewOf,
    onChange: (listener) => subscribe(changeListeners, listener),
    onStopRequested: (listener) => subscribe(stopListeners, listener),
    settleStop: (id, stopId, state) => { if (!closing.signal.aborted) stopSettlement.settleStop(id, stopId, state); },
    onActionEnqueued: (listener) => subscribe(actionListeners, listener),

    applyDriverEvent(sessionId, event) {
      if (closing.signal.aborted) {
        console.error(`${LOG_PREFIX} driver event ${event.type} (session ${sessionId}) after ledger close: dropped`);
        return;
      }
      if (ctx.workerExit?.gate.original(sessionId, event.executionId) === false) return;
      if (event.type === "turn.ended" && !recordsTurnCompletion(db, sessionId)) return;
      driverEvents.push(sessionId, sanitizeDriverEvent(event));
    },
    settleDriverEvents: driverEvents.wait,
    async shareHubFiles(sessionId, args, signal) {
      const session = getAgentSession(db, sessionId);
      return session === null ? [] : sentFiles.filesForArgs(session, args, signal === undefined ? closing.signal : AbortSignal.any([closing.signal, signal]));
    },
    refreshSessionState: createSessionStateRefresh(ctx, { messages, sessions, turns, workers }),
    recoverAfterRestart() {
      write(p => upgradeReportTriggers(ctx, p, sessions, persona));
      completions.recover();
      if (ctx.workerExit) write(p => retireInterrupted(ctx, p));
      const recovered = sessions.recoverAfterRestart(turns.recoverAfterRestartIn, (p) => {
        recoverResultReceiptsIn(ctx, p, messages);
        releaseUnreadAskHintsIn(db);
        rollbackRestartMemoryRemindersIn(db, ctx.now());
        settleEndedWorkersAfterRestartIn({ db, now: ctx.now, messages, turns }, p);
        workers.noticeUnresentShutdownTurnsIn(p, turns);
      });
      workers.recoverLifecycles();
      handover.recoverAfterRestart();
      router.recoverAfterRestart();
      finishResourceRecovery(db, taskGraphs.drainSlotsAfterCommit);
      return recovered;
    },

    createPm,
    archivePm: persona.archivePm,
    unarchivePm: persona.unarchivePm,
    purgeExpiredArchivedPms: persona.purgeExpiredArchivedPms,
    purgeExpiredWorkerConversations: workerRetention.purgeBatch,
    purgeGrowingTables: (nowMs = ctx.now(), maxRows = WORKER_PURGE_BATCH_ROWS) => tableRetention.purgeAllBatch(nowMs, maxRows),
    trimEndedWorkerSteps: tableRetention.trimEndedWorkerSteps,
    purgeExpiredRouterAndGraphRecords(nowMs = ctx.now(), maxRows = WORKER_PURGE_BATCH_ROWS) {
      let rows = router.purgeExpiredBatch(nowMs, maxRows);
      if (rows < maxRows) rows += taskGraphs.purgeExpiredBatch(nowMs, maxRows - rows);
      return { rows, more: rows >= maxRows };
    },

    getMessage: messages.getMessage,
    pmPlan: (session, id, busy, collect) => pmPlan(db, session, id, ctx.now(), busy, noticeCurrent, collect),
    turnReplyOf: messages.turnReplyOf,
    sentFileAllows(sessionId, realPath) {
      const session = getAgentSession(db, sessionId);
      return session !== null && sentFiles.allows(session, realPath);
    },
    onActionFailed(action, error) {
      write((p) => {
        if (retireObsolete(ctx, p, messages, action)) return;
        failSessionSendIn(db, p, action, error, { turns, messages }); workers.actionFailedIn(p, action, error); handover.actionFailedIn(p, action);
        if (action.type === "session.send") fallback.maybeFallbackIn(p, action.params.sessionId, [action.params.messageId]);
        triggers.actionFailedIn(p, action);
        if (action.type === "session.send") p.after.push(() => ctx.workerExit?.recheck(action.params.sessionId));
      });
    },
    onSessionQuiescent(sessionId) {
      if (closing.signal.aborted) return;
      handover.onSessionQuiescent(sessionId);
      triggers.sessionIdle(sessionId);
      ctx.workerExit?.recheck(sessionId);
    },
    stopMessage: messages.stopMessage, turnsLostOnShutdown: messages.turnsLostOnShutdown,

    reportHealth(module, error, vendor) {
      write((p) => reportHealthIn(p, module, error, vendor));
    },

    getPersona: (pmId) => persona.getPersona(pmId),
    ...workerRoles.api,
    ...persona.memoryApi,
    ...capabilities,
    setProjectSetupCommand: (projectId, command) => write((p) => projects.setSetupCommandIn(p, projectId, command)),
    setPmLook: persona.setPmLook, ...createLedgerPmPins(ctx, persona),
    pmProjectMainFolder: projects.pmProjectMainFolder, pmProjectFolders: projects.pmProjectFolders,
    editPersona: persona.editPersona, revertPersonaChange: persona.revertPersonaChange,

    ...turnResume, setDefaultFallback: fallback.setDefaultFallback, setPmFallback: fallback.setPmFallback, fallbackOnHold: fallback.fallbackOnHold,
    setHandoverThreshold: handover.setHandoverThreshold,
    renewSession: handover.renewSession,
    waitsForHandover: handover.waitsForHandover,
    runAutoRenew: handover.runAutoRenew,
    sessionPreamble: handover.sessionPreamble,
    claimHandover: handover.claimHandover,
    handoverForked: handover.handoverForked,
    handoverWritten: handover.handoverWritten,
    handoverFailed: handover.handoverFailed,
    handoverCleaned: handover.handoverCleaned,
    uncleanedHandovers: handover.uncleanedHandovers,

    ...hub,
    searchBatches: (id, args) => hub.searchBatches(id, args, closing.signal),
    sessionRole: (sessionId) => sessionRoleOf(db, sessionId),
    workerStartFolder: (sessionId) => workers.workerStartFolder(getAgentSession(db, sessionId)),
    workerPrTarget: (sessionId, workerId) => workers.workerPrTarget(getAgentSession(db, sessionId), workerId),
    reviewForShow: (sessionId, workerId) => workers.reviewForShow(getAgentSession(db, sessionId), workerId),
    workerTranscriptTarget: (sessionId, workerId) => workers.workerTranscriptTarget(getAgentSession(db, sessionId), workerId),
    ...branches,
    isSystemMessageCurrent: noticeCurrent,
    retireStaleSystemMessage: messages.retireStaleSystemMessage,
    graphPrTargets: (sessionId, graphId) => taskGraphs.graphPrTargets(getAgentSession(db, sessionId), graphId),
    graphNeedsCapabilityInventory: (sessionId, command, body) =>
      taskGraphs.graphNeedsCapabilityInventory(getAgentSession(db, sessionId), command, body),
    graphAutoDispatchVendors: (sessionId, command, body) =>
      taskGraphs.graphAutoDispatchVendors(getAgentSession(db, sessionId), command, body),
    graphDeliveryProbeTarget: taskGraphs.graphDeliveryProbeTarget, enrichDeliveryNoteMessage: taskGraphs.enrichDeliveryNoteMessage,
    workerHandoffNavTarget: taskGraphs.workerHandoffNavTarget, enrichWorkerHandoffNav: taskGraphs.enrichWorkerHandoffNav,

    runDueBackgroundWaits: (nowMs = ctx.now()) => workers.backgroundWaits.runDue(nowMs),
    busySessionSnapshots: () => busySessionSnapshotsOf(db, sessions, workers),
    runDueAgendaReminders: (nowMs = ctx.now()) =>
      closing.signal.aborted ? 0 : enqueueDueAgendaReminders(ctx, nowMs, (id) => sessions.liveOf(id).activity !== "idle" || (options.isSessionBusy?.(id) ?? false)),
    runMemoryAudit: (nowMs = ctx.now()) =>
      closing.signal.aborted ? 0 : runMemoryAuditTick({ db, memoryStore, reconcilePmMemoryIndex: persona.reconcilePmMemoryIndex, reconcileRoleMemoryIndex: workerRoles.reconcileRoleMemoryIndex }, nowMs),
    triggerChecks, triggers: triggers.runner, ...triggers.userApi,

    getLaunchContext: launch.getLaunchContext,
    personaUpdate: persona.personaUpdate,
    ...workers.worktree,
    waitsForTurnCompletion: completions.blocksSend,
    waitsForFirstTurn: workers.waitsForFirstTurn, waitsForStop: (id) => sessions.liveOf(id).activity === "stopping", queueWaitingSession: workers.queueWaitingSession,

    syncPersonaFiles: persona.syncPersonaFiles,
    ...workers.cleanup,
    getRouterDigest: router.getDigest,
    getRouterSettings: router.getSettings,
    exportRouterConfig: router.exportConfig,
    applyRemoteRouterConfig: router.applyRemoteConfig,
    listRouterItems: router.listItems,
    resolveRouterItem: router.resolveItem,
    answerAsk: router.answerAsk,
    recheckUserBlocker: userBlockers.recheck, decideSandboxApproval: workers.decide, getSandboxApproval: workers.getById,
    appApprovals: workers.appApprovals, decideAppApproval: workers.decideAppApproval, userBlockerVendor: userBlockers.vendorOf,
    deliveryOf: pmDelivery.deliveryOf,
    pmNotice: pmDelivery.pmNotice, waitsForResume: (id, messageId) => waitsForResume(db, id, messageId),
    deliverySuffix: pmDelivery.deliverySuffix,
    archiveAllRouterReports: router.archiveAllReports,
    updateRouterSettings: router.updateSettings,
    createRouterCommand: router.createCommand,
    updateRouterCommand: router.updateCommand,
    claimRouterCommandRetry: router.claimCommandRetry,
    routerCommandDeliveries: router.commandDeliveries,
    getRouterCommand: router.getCommand,
    getRouterItem: router.getItem,
    listRouterCommands: router.listCommands,
    createRouterAssistantSession: router.createAssistantSession,
    endRouterAssistantSession: router.endAssistantSession,
    recordRouterWorkerOrigin: router.recordWorkerOrigin,
    resolveRouterLocalPmOrProject: router.resolveLocalPmOrProject,
    resolveRouterLocalWorker: router.resolveLocalWorker,
    listRouterLocalWorkers: router.listLocalWorkers,
    projectCatalog: {
      scanAtStartup: projectCatalog.scanAtStartup,
      claimCatalog: projectCatalog.claimCatalog,
      catalogWritten: projectCatalog.catalogWritten,
      catalogFailed: projectCatalog.catalogFailed,
      cardOf: projectCatalog.cardOf,
      detailOf: projectCatalog.detailOf,
      hasQueued: projectCatalog.hasQueued,
    },
    decideTaskNode: taskGraphs.decideNode,
    skipTaskNode: taskGraphs.skipNode,
    cancelTaskGraph: taskGraphs.cancelGraph,
    clearVendorRateLimitRejections: sessions.clearVendorRateLimitRejections,
    close(): void {
      void triggerChecks.stop();
      closing.abort(); forgetSearch(ctx); ctx.workerExit?.stopLaunching(); stopSettlement.close(); driverEvents.close(); completions.close(); workers.closeLifecycles();
    },
  };
}
