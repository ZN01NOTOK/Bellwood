import type { PendingCard, PmId } from "../../shared/index.ts";
import { pendingAsksOfPm } from "./pending-asks.ts";
import { fail } from "./context.ts";
import { createSideChatOperations } from "./workers/side-chat.ts";
import type { LedgerContext } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import type { LedgerProjects } from "./projects.ts";
import type { LedgerSessions } from "./sessions.ts";
import { isReviewWorktreeSession, isWorkerCleanable, isWorktreeCleaned, listEndedWorktreeWorkers } from "./workers/cleanup.ts";
import { createWorkersCtx, ownWorker, workerRow, workerSession } from "./workers/ctx.ts";
import { isWorkerInFlight } from "./workers/lines.ts";
import { bareRoleDispatchReminderIn, clearRoleDispatchReminders, dispatchStepWorkerIn, forgetRoleDispatchReminder } from "./workers/dispatch.ts";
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
import { launchContextFor, list, status, workerPrTarget, workerStartFolder, workerTranscriptTarget } from "./workers/queries.ts";
import { noticeUnresentShutdownTurnsIn } from "./workers/restart-recovery.ts";
import { startIn } from "./workers/start.ts";
import { clearAllMaxTime, clearMaxTime, recoverTurnTimeouts, turnMaxTimeOf } from "./workers/timers.ts";
import type { LedgerWorkersOptions, WorkersCtx } from "./workers/types.ts";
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
    pendingCards(pmId: PmId): PendingCard[] {
      if (!ctx.db.get("SELECT 1 FROM pms WHERE id = ? AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id = pms.id)", pmId)) {
        throw fail("not_found", "Active project manager not found");
      }
      const cards: PendingCard[] = [];
      for (const ask of pendingAsksOfPm(ctx.db, pmId)) {
        if (ask.messageId !== null) cards.push({ askMessageId: ask.messageId, question: ask.question, createdAt: ask.askedAt });
      }
      for (const a of w.appApprovals.store.listPendingSummaries(pmId)) {
        if (a.messageId !== null) cards.push({ askMessageId: a.messageId, question: `Allow ${a.appName}`, createdAt: a.createdAt });
      }
      for (const a of w.sandboxApprovals.listPendingSummaries(pmId)) {
        if (a.messageId !== null) cards.push({ askMessageId: a.messageId, question: `Worker #${a.workerId} (${a.workerTitle})`, createdAt: a.createdAt, sandboxApprovalId: a.id });
      }
      return cards;
    },
    approvalSnapshot() {
      const pendingSandboxApprovals = w.sandboxApprovals.listPendingSummaries();
      const pendingAppApprovals = w.appApprovals.store.listPendingSummaries();
      return {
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
    dispatchStepWorkerIn: bind(dispatchStepWorkerIn),
    bareRoleDispatchReminderIn: bind(bareRoleDispatchReminderIn),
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
    getWorktreeTask: bind(getWorktreeTask),
    onSetupStarted: bind(onSetupStarted),
    waitsForFirstTurn: bind(waitsForFirstTurn),
    onWorktreeCreated: bind(onWorktreeCreated),
    recordReviewSnapshot: bind(recordReviewSnapshot),
    noteWorkspaceCheckout: bind(noteWorkspaceCheckout),
    getWorktreeSyncTask: bind(getWorktreeSyncTask),
    onWorktreeSynced: bind(onWorktreeSynced),
    getReviewVerifyTask: bind(getReviewVerifyTask),
    onReviewVerified: bind(onReviewVerified),
    noticeUnresentShutdownTurnsIn: bind(noticeUnresentShutdownTurnsIn),
    actionFailedIn: bind(actionFailedIn),
    workerStartFolder: bind(workerStartFolder),
    workerPrTarget: bind(workerPrTarget),
    workerTranscriptTarget: bind(workerTranscriptTarget),
    ownWorker: bind(ownWorker),
    workerSession: bind(workerSession),
    launchContextFor: bind(launchContextFor),
    clearMaxTime: bind(clearMaxTime),
    turnMaxTimeOf: bind(turnMaxTimeOf),
    maxTimeTimers: w.maxTimeTimers,
    isWorktreeCleaned: bind(isWorktreeCleaned),
    listEndedWorktreeWorkers: bind(listEndedWorktreeWorkers),
    isReviewWorktreeSession: bind(isReviewWorktreeSession),
    isWorkerCleanable: bind(isWorkerCleanable),
  };
}
