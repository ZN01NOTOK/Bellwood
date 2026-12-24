import { createBranchOwners } from "./branch-owners.ts";
import { listGraphWorktrees } from "./graph-worktrees.ts";
import { workWindow } from "./work-window.ts";
import { taskGroupPage } from "./task-group-pages.ts";
import { setGroupIn } from "./task-groups.ts";
import { PENDING_APP_APPROVALS_SNAPSHOT_MAX, PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX, type PmId, type RouterSlice, type WaitingCoverage } from "../../shared/index.ts";
import { createWaitingCards, pendingCardsOfPm } from "./pending-cards.ts";
import { createSideChatOperations } from "./workers/side-chat.ts";
import type { LedgerContext } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import type { LedgerProjects } from "./projects.ts";
import type { LedgerSessions } from "./sessions.ts";
import { isReviewWorktreeSession, isWorkerCleanable, isWorktreeCleaned, listEndedWorktreeWorkers } from "./workers/cleanup.ts";
import { createWorkersCtx, ownWorker, workerRow, workerSession } from "./workers/ctx.ts";
import { isWorkerInFlight } from "./workers/lines.ts";
import { clearRoleDispatchReminders, dispatchStepWorkerIn, forgetRoleDispatchReminder } from "./workers/dispatch.ts";
import { afterDriverEvent, clearEndedSessionIn, settleStoppedSteeredPmTurnIn, settleTurn, turnFactsOf } from "./workers/driver-events.ts";
import {
  deliverToWorkerIn,
  endIn,
  endOpenWorkersIn,
  endWorkerConversationIn,
  maxTimeIn,
  resumeUserBlockedWorkerIn,
  sendIn,
  stopWorkersIn,
} from "./workers/lifecycle.ts";
import { launchContextFor, list, reviewForShow, status, workerPrTarget, workerStartFolder, workerTranscriptTarget } from "./workers/queries.ts";
import { noticeUnresentShutdownTurnsIn } from "./workers/restart-recovery.ts";
import { startIn } from "./workers/start.ts";
import { recordReviewCheckout, reviewWorkspaceFor } from "./workers/review-start.ts";
import { clearAllMaxTime, clearMaxTime, recoverTurnTimeouts, turnMaxTimeOf } from "./workers/timers.ts";
import type { LedgerWorkersOptions, WorkersCtx } from "./workers/types.ts";
import { queueWaiting } from "./workers/queue-state.ts";
import {
  actionFailedIn,
  getReviewVerifyTask,
  getWorktreeSyncTask,
  getWorktreeTask,
  noteWorkspaceCheckout,
  onReviewVerified,
  onSetupStarted,
  onWorktreeCreated,
  onWorktreeSynced,
  recordReviewSnapshot,
  recoverWorktrees,
  waitsForFirstTurn,
} from "./workers/worktree.ts";

export { assertWorkerOpenForUser, notStarted } from "./workers/text.ts";
export type { EndedWorktreeCandidate, ReportMessage } from "./workers/types.ts";

export type LedgerWorkers = ReturnType<typeof createLedgerWorkers>;

export function createLedgerWorkers(
  ctx: LedgerContext,
  sessions: LedgerSessions,
  messages: LedgerMessages,
  persona: LedgerPersona,
  projects: LedgerProjects,
  options: LedgerWorkersOptions,
) {
  const w = createWorkersCtx(ctx, sessions, messages, persona, projects, options);
  const bind =
    <A extends unknown[], R>(fn: (w: WorkersCtx, ...args: A) => R) =>
    (...args: A): R =>
      fn(w, ...args);
  return {
    sideChats: createSideChatOperations(w),
    ...w.sandboxApprovals,
    appApprovals: w.appApprovals.broker,
    decideAppApproval: w.appApprovals.store.decide,
    pendingCards: (pmId: PmId) => pendingCardsOfPm(ctx, pmId),
    waitingCards: createWaitingCards(ctx, { sandbox: w.sandboxApprovals, app: w.appApprovals.store }),
    waitingSnapshot({ router, decisionsTruncated }: { router: RouterSlice; decisionsTruncated: boolean }) {
      const sandbox = w.sandboxApprovals.listPendingSummaries(PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX + 1);
      const app = w.appApprovals.store.listPendingSummaries(PENDING_APP_APPROVALS_SNAPSHOT_MAX + 1);
      const pendingSandboxApprovals = sandbox.slice(0, PENDING_SANDBOX_APPROVALS_SNAPSHOT_MAX);
      const pendingAppApprovals = app.slice(0, PENDING_APP_APPROVALS_SNAPSHOT_MAX);
      const waitingCoverage: WaitingCoverage = {
        version: 1, decisionsTruncated,
        sandboxTruncated: sandbox.length > pendingSandboxApprovals.length, appTruncated: app.length > pendingAppApprovals.length,
        serverNow: ctx.now(),
      };
      return {
        router, waitingCoverage,
        ...(pendingSandboxApprovals.length > 0 ? { pendingSandboxApprovals } : {}),
        ...(pendingAppApprovals.length > 0 ? { pendingAppApprovals } : {}),
      };
    },
    recoverLifecycles() {
      w.appApprovals.store.endAllAtStartup();
      recoverWorktrees(w);
      w.backgroundWaits.recover();
      recoverTurnTimeouts(w);
    },
    closeLifecycles() {
      w.appApprovals.broker.close();
      clearAllMaxTime(w);
      clearRoleDispatchReminders(w);
      sessions.clearAllStreaming();
    },
    startIn: bind(startIn),
    setGroupIn: bind(setGroupIn),
    taskGroupPage: bind(taskGroupPage), workWindow: bind(workWindow),
    dispatchStepWorkerIn: bind(dispatchStepWorkerIn),
    forgetRoleDispatchReminder: bind(forgetRoleDispatchReminder),
    sendIn: bind(sendIn),
    maxTimeIn: bind(maxTimeIn),
    endIn: bind(endIn),
    endWorkerConversationIn: bind(endWorkerConversationIn),
    stopWorkersIn: bind(stopWorkersIn),
    isWorkerInFlight: (workerId: number) => {
      const worker = workerRow(w, workerId);
      return worker !== null && isWorkerInFlight(w, worker);
    },
    deliverToWorkerIn: bind(deliverToWorkerIn),
    resumeUserBlockedWorkerIn: bind(resumeUserBlockedWorkerIn),
    endOpenWorkersIn: bind(endOpenWorkersIn),
    list: bind(list),
    status: bind(status),
    afterDriverEvent: bind(afterDriverEvent),
    clearEndedSessionIn: bind(clearEndedSessionIn),
    settleStoppedSteeredPmTurnIn: bind(settleStoppedSteeredPmTurnIn),
    settleTurn: bind(settleTurn),
    turnFactsOf: bind(turnFactsOf),
    backgroundWaits: w.backgroundWaits,
    waitsForFirstTurn: bind(waitsForFirstTurn),
    queueWaitingSession: (sessionId: number) => {
      const workerId = w.db.get<{ worker_id: number | null }>("SELECT worker_id FROM agent_sessions WHERE id = ?", sessionId)?.worker_id;
      return workerId !== undefined && workerId !== null && queueWaiting(w.db, workerId);
    },
    worktree: {
      getWorktreeTask: bind(getWorktreeTask),
      onSetupStarted: bind(onSetupStarted),
      onWorktreeCreated: bind(onWorktreeCreated),
      recordReviewSnapshot: bind(recordReviewSnapshot),
      recordReviewCheckout: bind(recordReviewCheckout),
      reviewWorkspaceFor: bind(reviewWorkspaceFor),
      noteWorkspaceCheckout: bind(noteWorkspaceCheckout),
      getWorktreeSyncTask: bind(getWorktreeSyncTask),
      onWorktreeSynced: bind(onWorktreeSynced),
      getReviewVerifyTask: bind(getReviewVerifyTask),
      onReviewVerified: bind(onReviewVerified),
    },
    noticeUnresentShutdownTurnsIn: bind(noticeUnresentShutdownTurnsIn),
    actionFailedIn: bind(actionFailedIn),
    workerStartFolder: bind(workerStartFolder),
    workerPrTarget: bind(workerPrTarget),
    reviewForShow: bind(reviewForShow),
    workerTranscriptTarget: bind(workerTranscriptTarget),
    ownWorker: bind(ownWorker),
    workerSession: bind(workerSession),
    launchContextFor: bind(launchContextFor),
    clearMaxTime: bind(clearMaxTime),
    turnMaxTimeOf: bind(turnMaxTimeOf),
    maxTimeTimers: w.maxTimeTimers,
    isWorktreeCleaned: bind(isWorktreeCleaned),
    cleanup: {
      branchOwners: createBranchOwners(w.db),
      listEndedWorktreeWorkers: bind(listEndedWorktreeWorkers),
      listGraphWorktrees: () => listGraphWorktrees(w.db),
      isReviewWorktreeSession: bind(isReviewWorktreeSession),
      isWorkerCleanable: bind(isWorkerCleanable),
    },
  };
}
