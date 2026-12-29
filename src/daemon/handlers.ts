import {
  DriverError,
  DriverShutdownError,
  QUEUED_RECHECK_MS, STOPPED_RECHECK_MS,
  RATE_LIMIT_RECHECK_MAX_MS,
  RATE_LIMIT_RECHECK_PAD_MS,
  SessionTokenRevokedError,
  WORKER_FIRST_TURN_RECHECK_MS,
  diffReviewSnapshot,
  isAgentVendor,
  isChecklistReminder, PM_NOTICE_BATCH_CHARS,
  isQuotaExhausted,
  systemEventOf,
  type ActionHandler,
  type ActionResult,
  type ActionRow,
  type AgentVendor,
  type Driver,
  type Ledger,
  type Message,
  type ReviewObservation,
  type ReviewSnapshot,
  type SessionStore,
  type SessionTokens,
  type UpstreamGitNav,
  type WorkerHandoffNavSourceTarget,
  type WorkerId,
  type WorkerPr,
  type WorkerPrProbeResult,
  type WorktreeTask,
} from "../shared/index.ts";
import type { AddWorktreeOptions, AddWorktreeResult, BranchTip, DiffFileStat, GitOptions, ResolveBranchTip, WorktreeSyncResult } from "./git/index.ts";
import type { SqliteLedger } from "./ledger/index.ts";
import { GitError } from "./git/git.ts";
import { assertReviewWorkspace, checkReviewCheckout, openReviewCheckout } from "./git/review-checkout.ts";
import { activeQuotaObservation, type ActiveQuotaReader } from "./quota/vendor-health.ts";
import type { SessionTmpStore } from "./session-tmp.ts";
import type { SideChatMemoryStore } from "./side-chat-memory.ts";
import type { SetupRunner } from "./setup/index.ts";


export interface HandlerDeps {
  workerExit?: import("./worker-exit.ts").WorkerExit;
  driver: Pick<Driver, "start" | "send" | "end" | "isBusy">;
  ledger: Pick<
    Ledger,
    | "getMessage"
    | "isSystemMessageCurrent"
    | "retireStaleSystemMessage"
    | "reconcileWorktreeBranches"
    | "onActionFailed"
    | "refreshSessionState"
    | "stopMessage"
    | "waitsForTurnCompletion"
    | "waitsForFirstTurn"
    | "queueWaitingSession"
    | "reviewWorkspaceFor"
    | "waitsForHandover"
    | "waitsForStop"
    | "fallbackOnHold"
    | "graphDeliveryProbeTarget"
    | "enrichDeliveryNoteMessage"
    | "workerHandoffNavTarget"
    | "enrichWorkerHandoffNav"
    | "deliveryOf"
  > & Partial<Pick<SqliteLedger, "pmPlan" | "pmNotice" | "waitsForResume">>;
  sessions: Pick<SessionStore, "get">;
  observedQuota?: ActiveQuotaReader;
  defaultModelId?: (vendor: AgentVendor) => string | null;
  tokens: Pick<SessionTokens, "revoke">;
  probeDiffNumstat?: (repoFolder: string, branch: string, options?: GitOptions & { baseCommit?: string | null; range?: { readonly from: string; readonly to: string } }) => Promise<readonly DiffFileStat[] | null>;
  probeHandoffGitNav?: (repoFolder: string | null, source: WorkerHandoffNavSourceTarget, options?: GitOptions) => Promise<UpstreamGitNav | null>;
  probePr?: (cwd: string, branch: string) => Promise<WorkerPrProbeResult>;
  shutdownSignal?: AbortSignal;
  now?: () => number;
}

const isSessionEnded = (error: unknown): error is DriverError => error instanceof DriverError && error.code === "session_ended";

export function createSessionStartHandler(deps: Pick<HandlerDeps, "driver" | "workerExit" | "shutdownSignal"> & { ledger?: Pick<HandlerDeps["ledger"], "queueWaitingSession"> }): ActionHandler<"session.start"> {
  return async (action) => {
    const { sessionId } = action.params;
    try {
      if (deps.workerExit?.canStartBrief(action.params) === false) return { kind: "done", skipped: true };
      if (deps.ledger?.queueWaitingSession?.(sessionId) === true) return { kind: "done", skipped: true };
      if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
      if (action.params.executionId) await deps.driver.start(sessionId, action.params.executionId);
      else await deps.driver.start(sessionId);
    } catch (error) {
      if (isSessionEnded(error)) return { kind: "done", skipped: true };
      if (deps.shutdownSignal?.aborted && error instanceof DriverShutdownError) return SHUTTING_DOWN_RESULT;
      throw error;
    }
    return { kind: "done" };
  };
}

function rateLimitWaitMs(
  deps: Pick<HandlerDeps, "sessions" | "observedQuota" | "defaultModelId" | "now">,
  sessionId: number,
): number | null {
  const nowMs = (deps.now ?? Date.now)();
  const session = deps.sessions.get(sessionId);
  if (!session) return null;
  let waitMs: number | null = null;
  const info = session.rateLimit;
  if (info && isQuotaExhausted(info) && info.resetsAt !== null) {
    const wait = info.resetsAt * 1000 - nowMs;
    if (wait > 0) waitMs = wait;
  }
  if (deps.observedQuota && isAgentVendor(session.vendor)) {
    const obs = activeQuotaObservation(deps.observedQuota, session.vendor, session.model, {
      defaultModelId: deps.defaultModelId?.(session.vendor) ?? null,
      at: nowMs,
    });
    if (obs !== null && obs.kind === "limited") {
      const deadlineMs = obs.resetsAt !== null ? obs.resetsAt * 1000 : obs.expiresAt;
      const wait = deadlineMs - nowMs;
      if (wait > 0) waitMs = waitMs === null ? wait : Math.max(waitMs, wait);
    }
  }
  return waitMs;
}

function waitsForRateLimitReset(
  action: ActionRow<"session.send">,
  message: Pick<Message, "sender" | "meta">,
): boolean {
  const { source, resend, recovery } = action.params;
  if (systemEventOf(message)?.event === "turn.continued") {
    return resend === true || recovery === true || action.attempts > 0;
  }
  return source === "system" || message.sender === "system" || resend === true || recovery === true || action.attempts > 0;
}

function canSendTo(message: Message | null, sessionId: number): message is Message {
  return message !== null && !isChecklistReminder(message) && message.sessionId === sessionId &&
    (message.status === "queued" || message.status === "delivered" || message.status === "processing");
}

type NoticeLedger = Pick<HandlerDeps["ledger"], "isSystemMessageCurrent" | "retireStaleSystemMessage">;

function stopStaleNotice(ledger: NoticeLedger, message: Message): boolean {
  if (message.sender !== "system" || ledger.isSystemMessageCurrent?.(message.id) !== false) return false;
  ledger.retireStaleSystemMessage?.(message.id);
  return true;
}

export function canDeliverSystemMessage(
  ledger: Pick<HandlerDeps["ledger"], "getMessage"> & NoticeLedger, sessionId: number, messageId: number,
): boolean {
  const message = ledger.getMessage(messageId);
  return canSendTo(message, sessionId) && !stopStaleNotice(ledger, message);
}

// A resume moves the held inputs forward itself, so this delay only bounds the polling while someone stays stopped.
const STOPPED_RESULT: ActionResult = { kind: "later", delayMs: STOPPED_RECHECK_MS, reason: "stopped_by_user" };
const SHUTTING_DOWN_RESULT: ActionResult = { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "shutting_down" };

function recheckAfterAwait(
  deps: Pick<HandlerDeps, "ledger" | "shutdownSignal">,
  sessionId: number,
  messageId: number,
): { ok: true; message: Message } | { ok: false; result: ActionResult } {
  if (deps.shutdownSignal?.aborted) return { ok: false, result: SHUTTING_DOWN_RESULT };
  const refreshed = deps.ledger.getMessage(messageId);
  if (!canSendTo(refreshed, sessionId)) return { ok: false, result: { kind: "done", skipped: true } };
  if (deps.ledger.waitsForStop?.(sessionId)) return { ok: false, result: { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "session_stopping" } };
  if (deps.ledger.waitsForTurnCompletion(sessionId)) return { ok: false, result: { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "turn_completion" } };
  if (deps.ledger.waitsForFirstTurn(sessionId, messageId)) return { ok: false, result: { kind: "later", delayMs: WORKER_FIRST_TURN_RECHECK_MS, reason: "worker_not_started" } };
  if (deps.ledger.waitsForHandover(messageId)) return { ok: false, result: { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "handover" } };
  if (deps.ledger.waitsForResume?.(sessionId, messageId)) return { ok: false, result: STOPPED_RESULT };
  return { ok: true, message: refreshed };
}

async function maybeEnrichWorkerHandoffNav(
  deps: HandlerDeps,
  sessionId: number,
  messageId: number,
  current: Message,
  stale: () => boolean,
): Promise<{ ok: true; message: Message } | { ok: false; result: ActionResult }> {
  if (deps.shutdownSignal?.aborted) return { ok: false, result: SHUTTING_DOWN_RESULT };
  let navTarget = deps.ledger.workerHandoffNavTarget?.(messageId) ?? null;
  if (navTarget === null) return { ok: true, message: current };
  const reconcile = deps.ledger.reconcileWorktreeBranches?.({ graphId: navTarget.graphId });
  if (reconcile) {
    await reconcile;
    if (stale()) return { ok: false, result: { kind: "done", skipped: true } };
    const afterReconcile = recheckAfterAwait(deps, sessionId, messageId);
    if (!afterReconcile.ok) return afterReconcile;
    current = afterReconcile.message;
    navTarget = deps.ledger.workerHandoffNavTarget?.(messageId) ?? null;
    if (navTarget === null) return { ok: true, message: current };
  }
  const gitByKey: Record<string, UpstreamGitNav | null> = {};
  if (deps.probeHandoffGitNav) {
    const probeOpts: GitOptions = deps.shutdownSignal ? { signal: deps.shutdownSignal } : {};
    await Promise.all(
      navTarget.sources.map(async (source) => {
        gitByKey[source.key] = await deps.probeHandoffGitNav!(navTarget!.repoFolder, source, probeOpts).catch(() => null);
      }),
    );
    if (deps.shutdownSignal?.aborted) return { ok: false, result: SHUTTING_DOWN_RESULT };
  }
  if (stale()) return { ok: false, result: { kind: "done", skipped: true } };
  deps.ledger.enrichWorkerHandoffNav?.(messageId, { gitByKey });
  return recheckAfterAwait(deps, sessionId, messageId);
}

function pmInput(deps: HandlerDeps, message: Message, session: number, busy: boolean, replay: boolean) {
  const plan = replay ? undefined : deps.ledger.pmPlan?.(session, message.id, busy, true);
  const messageIds = [message.id];
  const project = (m: Message) => {
    const parts = deps.ledger.deliveryOf(m);
    const notice = deps.ledger.pmNotice?.(session, m.id, !!plan?.following.length && m.kind === "worker");
    const label = `【消息 #${m.id}${notice?.pending ? "，待跟进" : ""}】`;
    const chunk = [label, ...parts.prefixes, parts.text].join("\n");
    const single = notice?.pending ? { prefixes: [], text: chunk } : parts;
    return { single, chunk, size: chunk.length + (notice?.extra ?? 0) };
  };
  const first = project(message);
  if (!plan || plan.priority === 0) return { ...first.single, messageIds, user: plan?.priority === 0, delay: 0, admitNotice: undefined, firstNotice: undefined };
  const chunks = [first.chunk];
  let size = first.size;
  for (const id of plan.following) {
    const next = deps.ledger.getMessage(id);
    if (next?.status !== "queued" || next.sessionId !== session || stopStaleNotice(deps.ledger, next)) continue;
    if (deps.ledger.graphDeliveryProbeTarget?.(id) || deps.ledger.waitsForHandover(id)) break;
    const item = project(next);
    size += 2 + item.size;
    if (size > PM_NOTICE_BATCH_CHARS) break;
    chunks.push(item.chunk);
    messageIds.push(id);
  }
  return {
    ...(chunks.length === 1 ? first.single : { prefixes: [], text: chunks.join("\n\n") }),
    messageIds, user: false, delay: plan.delay, firstNotice: chunks.length > 1 ? first.single : undefined,
    admitNotice: () => !deps.shutdownSignal?.aborted && !deps.ledger.waitsForResume?.(session, message.id) && deps.ledger.pmPlan?.(session, message.id, busy)?.delay === 0,
  };
}

export function createSessionSendHandler(deps: HandlerDeps): ActionHandler<"session.send"> {
  return async (action): Promise<ActionResult> => {
    if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
    const { sessionId, messageId, source, resend, recovery } = action.params;
    const stale = () => {
      if (deps.workerExit?.gate.checkAction(action) !== false) return false;
      deps.ledger.onActionFailed(action, "原执行已失效");
      return true;
    };
    if (stale()) return { kind: "done", skipped: true };
    let message = deps.ledger.getMessage(messageId);
    if (!canSendTo(message, sessionId)) return { kind: "done", skipped: true };
    if (stopStaleNotice(deps.ledger, message)) return { kind: "done", skipped: true };
    if (deps.ledger.waitsForStop?.(sessionId)) return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "session_stopping" };
    if (deps.workerExit?.allowed(sessionId, undefined, action.params.executionId) === false) return { kind: "done", skipped: true };
    if (deps.ledger.waitsForTurnCompletion(sessionId)) return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "turn_completion" };
    // Hold until the Worker has started and its brief is written, so the session does not start early.
    if (deps.ledger.waitsForFirstTurn(sessionId, messageId)) return { kind: "later", delayMs: WORKER_FIRST_TURN_RECHECK_MS, reason: "worker_not_started" };
    // Hold while the PM writes a handover or the new session has not received it yet.
    if (deps.ledger.waitsForHandover(messageId)) return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "handover" };
    if (deps.ledger.waitsForResume?.(sessionId, messageId)) return STOPPED_RESULT;
    if (waitsForRateLimitReset(action, message)) {
      const wait = rateLimitWaitMs(deps, sessionId);
      if (wait !== null) {
        if (deps.ledger.fallbackOnHold?.(sessionId)) return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "handover" };
        return { kind: "later", delayMs: Math.min(wait + RATE_LIMIT_RECHECK_PAD_MS, RATE_LIMIT_RECHECK_MAX_MS), reason: "rate_limited" };
      }
    }
    if (source === "system" && !resend && !recovery) {
      if (message.status !== "queued" && deps.sessions.get(sessionId)?.role === "pm") return { kind: "done", skipped: true };
      const plan = deps.ledger.pmPlan?.(sessionId, messageId, !!deps.driver.isBusy?.(sessionId));
      if (plan?.delay) return { kind: "later", delayMs: plan.delay, reason: "pm_notice" };
    }
    let probeTarget = deps.ledger.graphDeliveryProbeTarget?.(messageId) ?? null;
    if (probeTarget !== null && deps.ledger.reconcileWorktreeBranches) {
      await deps.ledger.reconcileWorktreeBranches({ graphId: probeTarget.graphId });
      if (stale()) return { kind: "done", skipped: true };
      const checked = recheckAfterAwait(deps, sessionId, messageId);
      if (!checked.ok) return checked.result;
      message = checked.message;
      probeTarget = deps.ledger.graphDeliveryProbeTarget?.(messageId) ?? null;
    }
    if (probeTarget !== null && (deps.probeDiffNumstat || deps.probePr)) {
      const fileMap = new Map<string, DiffFileStat>();
      let probedAnyDiff = false;
      const prs: Record<string, WorkerPr> = {};
      await Promise.all(
        probeTarget.branches.map(async (b) => {
          const [diffStats, prRes] = await Promise.all([
            probeTarget.repoFolder !== null && deps.probeDiffNumstat
              ? deps.probeDiffNumstat(probeTarget.repoFolder, b.branch, {
                  baseCommit: b.baseCommit,
                  ...(deps.shutdownSignal ? { signal: deps.shutdownSignal } : {}),
                }).catch(() => null)
              : Promise.resolve(null),
            deps.probePr ? deps.probePr(b.cwd, b.branch).catch(() => null) : Promise.resolve(null),
          ]);
          if (diffStats !== null) {
            probedAnyDiff = true;
            for (const item of diffStats) {
              const prev = fileMap.get(item.file);
              if (!prev) {
                fileMap.set(item.file, { ...item });
              } else {
                fileMap.set(item.file, {
                  file: item.file,
                  added: prev.added === null || item.added === null ? null : prev.added + item.added,
                  deleted: prev.deleted === null || item.deleted === null ? null : prev.deleted + item.deleted,
                });
              }
            }
          }
          if (prRes !== null && !("unavailable" in prRes)) {
            prs[b.branch] = prRes;
          }
        }),
      );
      if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
      if (stale()) return { kind: "done", skipped: true };
      deps.ledger.enrichDeliveryNoteMessage?.(messageId, {
        ...(probedAnyDiff ? { files: [...fileMap.values()] } : {}),
        prs,
      });
      const checked = recheckAfterAwait(deps, sessionId, messageId);
      if (!checked.ok) return checked.result;
      message = checked.message;
    }
    const workspace = deps.ledger.reviewWorkspaceFor?.(sessionId);
    if (workspace) {
      try {
        await assertReviewWorkspace(workspace, workspace.path, deps.shutdownSignal);
      } catch (error) {
        if (!deps.shutdownSignal?.aborted || error !== deps.shutdownSignal.reason) throw error;
        if (stale() || !canSendTo(deps.ledger.getMessage(messageId), sessionId)) return { kind: "done", skipped: true };
        return SHUTTING_DOWN_RESULT;
      }
      const checked = recheckAfterAwait(deps, sessionId, messageId);
      if (!checked.ok) return checked.result;
      message = checked.message;
    }
    const navChecked = await maybeEnrichWorkerHandoffNav(deps, sessionId, messageId, message, stale);
    if (stale()) return { kind: "done", skipped: true };
    if (!navChecked.ok) return navChecked.result;
    if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
    message = navChecked.message.sender === "system" ? deps.ledger.getMessage(messageId) : navChecked.message;
    if (!canSendTo(message, sessionId)) return { kind: "done", skipped: true };
    if (stopStaleNotice(deps.ledger, message)) return { kind: "done", skipped: true };
    let result;
    const input = source === "system" || message.sender === "system"
      ? pmInput(deps, message, sessionId, !!deps.driver.isBusy?.(sessionId), !!(resend || recovery || source !== "system")) : undefined;
    if (input?.delay) return { kind: "later", delayMs: input.delay, reason: "pm_notice" };
    const interruptIfBusy = input?.user ? "decision" : (source === "user" && message.sender !== "system" && !resend && !recovery);
    const { prefixes, text } = input ?? deps.ledger.deliveryOf(message);
    try {
      if (deps.workerExit?.allowed(sessionId, undefined, action.params.executionId) === false) return { kind: "done", skipped: true };
      result = await deps.driver.send(sessionId, {
        ...(action.params.executionId ? { executionId: action.params.executionId } : {}),
        messageIds: input?.messageIds ?? [messageId],
        ...(input?.admitNotice && {
          admitNotice: input.admitNotice,
          retryNotice: (id: number) => {
            const queued = deps.ledger.getMessage(id);
            return queued?.sessionId === sessionId && queued.status === "queued" && queued.meta?.noticeRetry === true;
          },
        }),
        ...(input?.firstNotice && { firstNotice: input.firstNotice }),
        source,
        text,
        ...(prefixes.length > 0 ? { prefixes } : {}),
        ...(resend ? { resend: true } : {}),
        ...(recovery ? { recovery: true } : {}),
        ...(interruptIfBusy ? { interruptIfBusy } : {}),
      });
    } catch (error) {
      if (stale()) return { kind: "done", skipped: true };
      if (deps.shutdownSignal?.aborted && error instanceof DriverShutdownError) return SHUTTING_DOWN_RESULT;
      if (!isSessionEnded(error)) throw error;
      const now = deps.ledger.getMessage(messageId);
      if (now === null || now.sessionId !== sessionId) return { kind: "done", skipped: true };
      if (now.status === "queued") deps.ledger.onActionFailed(action, "这个会话已经结束，发不出去了");
      else deps.ledger.stopMessage(messageId, sessionId);
      return { kind: "done", skipped: true };
    }
    if (stale()) return { kind: "done", skipped: true };
    if (result.kind === "queued") return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "session_busy" };
    // The message was reclaimed while send was in flight, so its result is ignored.
    if (result.kind !== "written") return { kind: "done", skipped: true };
    const after = deps.ledger.getMessage(messageId);
    if (after?.sessionId === sessionId && after.status === "queued") return { kind: "later", delayMs: QUEUED_RECHECK_MS, reason: "requeued" };
    return { kind: "done" };
  };
}

export function createSessionEndHandler(
  deps: Pick<HandlerDeps, "driver" | "tokens" | "workerExit"> & {
    ledger: Pick<Ledger, "refreshSessionState"> & Partial<Pick<SqliteLedger, "trimEndedWorkerSteps">>;
    setup?: Pick<SetupRunner, "cancel" | "cancelAndWait">;
    sessionTmp?: Pick<SessionTmpStore, "remove">;
    sideChatMemory?: Pick<SideChatMemoryStore, "remove">;
    reapSessionProcesses?: (sessionId: number, verify?: boolean) => Promise<import("./resources/session-processes.ts").SessionReapCheck | number[] | void>;
    onSessionEnded?: (sessionId: number) => void;
  },
): ActionHandler<"session.end"> {
  return async (action) => {
    const { sessionId } = action.params;
    const protectedEnd = deps.workerExit?.bindEnd(action.params);
    if (protectedEnd?.stale()) return { kind: "done", skipped: true };
    if (deps.setup?.cancelAndWait) await deps.setup.cancelAndWait(sessionId);
    else deps.setup?.cancel(sessionId);
    if (protectedEnd?.stale()) return { kind: "done", skipped: true };
    // Wait for the current turn because the agent may still call hub; the token is revoked only after the session ends.
    if (protectedEnd) await deps.driver.end(sessionId, protectedEnd.stale);
    else await deps.driver.end(sessionId);
    if (protectedEnd?.stale()) return { kind: "done", skipped: true };
    protectedEnd?.assertEnded();
    deps.tokens.revoke(sessionId);
    const removeTmp = () => deps.sessionTmp?.remove(sessionId).catch(() => {});
    const removeMemory = () => deps.sideChatMemory?.remove(sessionId).catch(() => {});
    let complete = false;
    try {
      if (protectedEnd) {
        const result = await deps.reapSessionProcesses?.(sessionId, true);
        complete = !!result && !Array.isArray(result) && result.complete === true;
      } else await deps.reapSessionProcesses?.(sessionId);
    } catch {
      // Ordinary cleanup is best effort. Protected cleanup requires a positive result.
    }
    if (protectedEnd?.stale()) return { kind: "done", skipped: true };
    if (!protectedEnd) {
      await removeTmp();
      await removeMemory();
    }
    deps.ledger.trimEndedWorkerSteps?.(sessionId);
    // The driver writes ended directly with no event, so push it for the UI.
    deps.ledger.refreshSessionState(sessionId);
    protectedEnd?.finish(complete, async () => { await Promise.all([removeTmp(), removeMemory()]); });
    deps.onSessionEnded?.(sessionId);
    return { kind: "done" };
  };
}

export type ObserveReview = (repo: string, branch: string, before: ReviewSnapshot) => Promise<ReviewObservation>;

/** Only the remote recorded at review start is probed; a review that started without a reachable remote is checked locally, so going offline cannot fail it. */
export function createReviewObserver(deps: {
  resolveCommit: (folder: string, ref: string) => Promise<string | null>;
  remoteBranchHead: (repo: string, branch: string, remote?: string) => Promise<{ name: string; sha: string | null } | undefined>;
  probePr: (cwd: string, branch: string) => Promise<WorkerPrProbeResult>;
}): ObserveReview {
  return async (repo, branch, before) => {
    const [sha, remote, pr] = await Promise.all([
      deps.resolveCommit(repo, `refs/heads/${branch}`),
      before.remote === null ? null : deps.remoteBranchHead(repo, branch, before.remote.name),
      before.pr === null ? null : deps.probePr(repo, branch),
    ]);
    return { sha, remote: remote ?? null, pr };
  };
}

export interface WorktreeHandlerDeps {
  workerExit?: import("./worker-exit.ts").WorkerExit;
  shutdownSignal?: AbortSignal;
  ledger: Pick<Ledger, "reconcileWorkerGraph" | "getWorktreeTask" | "onSetupStarted" | "onWorktreeCreated" | "recordReviewSnapshot" | "noteWorkspaceCheckout"> & Partial<Pick<Ledger, "onActionFailed" | "recordReviewCheckout">>;
  resolveTip: ResolveBranchTip;
  probePr: (cwd: string, branch: string) => Promise<WorkerPrProbeResult>;
  addWorktree: (options: AddWorktreeOptions) => Promise<AddWorktreeResult>;
  setup: Pick<SetupRunner, "start">;
  setupLogPath: (workerId: WorkerId) => string;
  sessionTmp?: Pick<SessionTmpStore, "allocate">;
  sessionTagEnv?: (sessionId: number) => string;
  onDisposableWorktreeEnded?: (workerId: WorkerId) => void;
  onReviewWorktreeEnded?: (workerId: WorkerId) => void;
  resolveWorktreePlacement?: (task: {
    workerId: WorkerId;
    sessionId: number;
    repo: string;
    worktreePath: string;
  }) => Promise<{
    worktreePath: string;
    prepareDir?: (worktreePath: string) => Promise<void> | void;
  }>;
}

/** Review and fork checkouts start from the branch's delivered tip (local or remote, cross-checked with the upstream report), never a stale local ref. */
async function startingTip(deps: WorktreeHandlerDeps, repo: string, checkout: WorktreeTask["checkout"]): Promise<{ branch: string; tip: BranchTip } | null> {
  const branch = checkout.kind === "review" ? checkout.branch : checkout.base;
  if (branch === undefined) return null;
  return { branch, tip: await deps.resolveTip(repo, branch, checkout.expected ?? null) };
}

async function recordReviewStart(deps: WorktreeHandlerDeps, workerId: WorkerId, repo: string, branch: string, sha: string, tip: BranchTip): Promise<void> {
  const seen = await deps.probePr(repo, branch);
  const pr = seen !== null && !("unavailable" in seen) ? seen : null;
  deps.ledger.recordReviewSnapshot(workerId, { sha, local: tip.local, remote: tip.remote, pr });
}

const isDisposableCheckout = (kind: WorktreeTask["checkout"]["kind"]): boolean =>
  kind === "review" || kind === "detached";

export function createWorktreeCreateHandler(deps: WorktreeHandlerDeps): ActionHandler<"worktree.create"> {
  return async (action) => {
    const { workerId } = action.params;
    const stale = () => {
      if (deps.workerExit?.gate.checkAction(action) !== false) return false;
      deps.ledger.onActionFailed?.(action, "原执行已失效");
      return true;
    };
    if (stale()) return { kind: "done", skipped: true };
    let initialTask: WorktreeTask | null = null;
    let notifyOnExit = true;
    let threw = false;
    const notifyEndedDisposable = (): void => {
      const notify = deps.onDisposableWorktreeEnded ?? deps.onReviewWorktreeEnded;
      if (notify === undefined) return;
      if (initialTask !== null && !isDisposableCheckout(initialTask.checkout.kind)) return;
      const latest = initialTask?.status === "ended" ? initialTask : deps.ledger.getWorktreeTask(workerId);
      if (latest !== null && isDisposableCheckout(latest.checkout.kind) && latest.status === "ended") {
        notify(workerId);
      }
    };
    try {
      await deps.ledger.reconcileWorkerGraph?.(workerId);
      if (stale()) return { kind: "done", skipped: true };
      const task = deps.ledger.getWorktreeTask(workerId);
      initialTask = task;
      if (task === null || task.status === "ended") return { kind: "done" };
      const launch = deps.workerExit?.bind(task.sessionId, "checkout", action.params.executionId);
      if (launch && (!launch.valid() || launch.execution.workerId !== workerId)) return { kind: "done", skipped: true };
      const placement = deps.resolveWorktreePlacement
        ? await deps.resolveWorktreePlacement({
            workerId,
            sessionId: task.sessionId,
            repo: task.repo,
            worktreePath: task.worktreePath,
          })
        : { worktreePath: task.worktreePath };
      if (stale() || (launch && !launch.valid())) return { kind: "done", skipped: true };
      const effectiveWorktreePath = placement.worktreePath;
      const { checkout } = task;
      if (launch && (checkout.kind !== "branch" || checkout.base)) throw new Error("Unsupported protected checkout");
      if (checkout.kind === "review" && checkout.independent) {
        await openReviewCheckout(deps, task, checkout.independent, placement);
        return { kind: "done" };
      }
      const start = await startingTip(deps, task.repo, checkout);
      if (stale() || (launch && !launch.valid())) return { kind: "done", skipped: true };
      const { baseCommit } = await deps.addWorktree({
        ...(launch ? { launch, signal: deps.shutdownSignal } : {}),
        repoFolder: task.repo,
        worktreePath: effectiveWorktreePath,
        branch: checkout.kind === "branch" ? checkout.branch : null,
        ...(start === null ? {} : { base: start.tip.commit }),
        ...(placement.prepareDir ? { prepareDir: placement.prepareDir } : {}),
      });
      if (start !== null) {
        if (checkout.kind === "review") await recordReviewStart(deps, workerId, task.repo, start.branch, baseCommit, start.tip);
        deps.ledger.noteWorkspaceCheckout(workerId, { branch: start.branch, commit: baseCommit, findings: start.tip.findings });
      }
      if (stale() || (launch && !launch.valid())) return { kind: "done", skipped: true };
      if (task.setupCommand === null) {
        if (action.params.executionId) deps.ledger.onWorktreeCreated(workerId, baseCommit, undefined, action.params.executionId);
        else deps.ledger.onWorktreeCreated(workerId, baseCommit);
        return { kind: "done" };
      }
      // The Worker may have ended while the worktree was being created; onSetupStarted checks again.
      const preparing = action.params.executionId ? deps.ledger.onSetupStarted(workerId, action.params.executionId) : deps.ledger.onSetupStarted(workerId);
      if (!preparing) {
        if (isDisposableCheckout(checkout.kind)) {
          (deps.onDisposableWorktreeEnded ?? deps.onReviewWorktreeEnded)?.(workerId);
          notifyOnExit = false;
        }
        return { kind: "done" };
      }
      const tmpDir = deps.sessionTmp?.allocate(task.sessionId);
      const sessionTagEnv = deps.sessionTagEnv?.(task.sessionId);
      const started = deps.setup.start({
        ...(launch ? { launch } : {}),
        workerId,
        sessionId: task.sessionId,
        command: task.setupCommand,
        cwd: effectiveWorktreePath,
        rootPath: task.repo,
        logPath: deps.setupLogPath(workerId),
        ...(tmpDir === undefined ? {} : { tmpDir }),
        ...(sessionTagEnv === undefined ? {} : { sessionTagEnv }),
        onDone: (outcome) => {
          try {
            if (stale() || (launch && !launch.matches())) return;
            if (action.params.executionId) deps.ledger.onWorktreeCreated(workerId, baseCommit, outcome, action.params.executionId);
            else deps.ledger.onWorktreeCreated(workerId, baseCommit, outcome);
          } finally {
            notifyEndedDisposable();
          }
        },
      });
      if (started) notifyOnExit = false;
      return { kind: "done" };
    } catch (error) {
      if (stale()) return { kind: "done", skipped: true };
      threw = true;
      if (initialTask?.checkout.kind === "review" && initialTask.checkout.independent) {
        if (deps.shutdownSignal?.aborted && error === deps.shutdownSignal.reason) {
          return deps.ledger.getWorktreeTask(workerId)?.status === "open" ? SHUTTING_DOWN_RESULT : { kind: "done", skipped: true };
        }
        if (error instanceof GitError && error.kind === "path_taken" && action.lastError) throw new Error(action.lastError);
      }
      throw error;
    } finally {
      if (notifyOnExit) {
        if (threw) {
          try {
            notifyEndedDisposable();
          } catch {}
        } else {
          notifyEndedDisposable();
        }
      }
    }
  };
}

export interface WorktreeSyncHandlerDeps {
  workerExit?: HandlerDeps["workerExit"];
  ledger: Pick<Ledger, "reconcileWorkerGraph" | "getWorktreeSyncTask" | "onWorktreeSynced">;
  syncWorktree: (repo: string, worktreePath: string, branch: string, expected: string | null) => Promise<WorktreeSyncResult>;
}

export function createWorktreeSyncHandler(deps: WorktreeSyncHandlerDeps): ActionHandler<"worktree.sync"> {
  return async (action) => {
    const { workerId } = action.params;
    if (deps.workerExit?.gate.checkAction(action) === false) return { kind: "done", skipped: true };
    await deps.ledger.reconcileWorkerGraph?.(workerId);
    const task = deps.ledger.getWorktreeSyncTask(workerId);
    if (task?.kind === "wait") return { kind: "later", delayMs: WORKER_FIRST_TURN_RECHECK_MS, reason: "worktree_busy" };
    if (task === null) {
      deps.ledger.onWorktreeSynced(workerId, null);
      return { kind: "done" };
    }
    const { tip, outcome } = await deps.syncWorktree(task.repo, task.worktreePath, task.branch, task.expected);
    if (tip === null || outcome.kind === "not_on_branch") {
      deps.ledger.onWorktreeSynced(workerId, null);
      return { kind: "done" };
    }
    const commit = outcome.kind === "fast_forwarded" ? outcome.to : (tip.local ?? tip.commit);
    deps.ledger.onWorktreeSynced(workerId, { branch: task.branch, commit, findings: tip.findings, sync: outcome });
    return { kind: "done" };
  };
}

export interface ReviewVerifyHandlerDeps {
  shutdownSignal?: AbortSignal;
  ledger: Pick<Ledger, "getReviewVerifyTask" | "onReviewVerified">;
  observeReview: ObserveReview;
}

export function createReviewVerifyHandler(deps: ReviewVerifyHandlerDeps): ActionHandler<"review.verify"> {
  return async (action) => {
    const task = deps.ledger.getReviewVerifyTask(action.params.workerId, action.params);
    if (task === null) return { kind: "done" };
    if (task.independent) {
      if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
      let check;
      try {
        check = await checkReviewCheckout(task.repo, task.independent, deps.shutdownSignal);
      } catch (error) {
        if (deps.shutdownSignal?.aborted && error === deps.shutdownSignal.reason) return SHUTTING_DOWN_RESULT;
        throw error;
      }
      if (deps.shutdownSignal?.aborted) return SHUTTING_DOWN_RESULT;
      deps.ledger.onReviewVerified(action.params, { problems: [], check });
      return { kind: "done" };
    }
    const now = await deps.observeReview(task.repo, task.branch, task.snapshot);
    deps.ledger.onReviewVerified(action.params, { problems: diffReviewSnapshot(task.branch, task.snapshot, now) });
    return { kind: "done" };
  };
}

/** Issuing for a revoked session throws SessionTokenRevokedError, which the driver turns into a non-retryable error. */
export function endedOnRevokedTokens(tokens: Pick<SessionTokens, "issue">): Pick<SessionTokens, "issue"> {
  return {
    issue(sessionId) {
      try {
        return tokens.issue(sessionId);
      } catch (error) {
        if (error instanceof SessionTokenRevokedError) throw new DriverError("session_ended", `session ${sessionId}: ${error.message}`);
        throw error;
      }
    },
  };
}
