import { handoverEligibility } from "./handover-threshold.ts";
import type { AnyActionRow } from "../../shared/actions.ts";
import type { MessageId, SessionId } from "../../shared/domain.ts";
import { isAgentVendor } from "../../shared/vendors.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { getAgentSession, type Db } from "../store/index.ts";
import type { createLedgerHandover } from "./handover.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerProjectCatalog } from "./project-catalog.ts";
import type { LedgerTriggers } from "./triggers.ts";
import type { TurnCompletionEffects } from "./turn-completions.ts";
import type { LedgerTurns } from "./turns.ts";
import type { LedgerWorkers } from "./workers.ts";

interface SettlementDeps {
  workerExit?: LedgerContext["workerExit"];
  reportHealthIn: LedgerContext["reportHealthIn"];
  turns: LedgerTurns;
  messages: LedgerMessages;
  workers: LedgerWorkers;
  handover: ReturnType<typeof createLedgerHandover>;
  triggers: Pick<LedgerTriggers, "afterDriverEvent">;
  projectCatalog: LedgerProjectCatalog;
  maybeFallbackIn?: (p: Pending, sessionId: SessionId, failedMessageIds: readonly MessageId[]) => boolean;
}

export function createTurnReceiptSettlement(db: Db, deps: SettlementDeps): TurnCompletionEffects["apply"] {
  const { turns, messages, workers, handover, triggers, projectCatalog } = deps;
  return (p, receipt, facts, previousRun) => {
    if (deps.workerExit?.gate.original(receipt.sessionId, receipt.event.executionId) === false) return;
    const session = getAgentSession(db, receipt.sessionId);
    if (session === null || session.role === "assistant" || session.conversationId === null) return;
    if (!previousRun && receipt.event.ok && !receipt.event.interrupted && isAgentVendor(session.vendor)) deps.reportHealthIn(p, "driver", null, session.vendor);
    const settled = turns.settle(p, session, receipt.event, previousRun, facts);
    if (settled === null) {
      if (previousRun) workers.backgroundWaits.recoverSessionIn(p, session.id);
      if (turns.runningTurnOf(session.id) === null) {
        messages.recordSteerInterrupted(p, session, receipt.event);
        messages.settleTurn(p, session);
        handover.afterDriverEvent(p, session, receipt.event);
        projectCatalog.afterDriverEvent(p, session, receipt.event);
      }
      return;
    }
    const event = { ...receipt.event, messageIds: settled.inputs.map((input) => input.messageId) };
    const eligible = previousRun ? undefined : handoverEligibility(db, session, settled.turn.startedAt, event.mainWindow);
    messages.recordSteerInterrupted(p, session, event);
    messages.settleTurn(p, session, eligible);
    workers.settleTurn(p, session, event, facts.worker, previousRun, settled);
    if (previousRun) workers.backgroundWaits.recoverSessionIn(p, session.id);
    handover.afterDriverEvent(p, session, event);
    if (!previousRun) {
      const failedIds = settled.inputs.filter((input) => input.outcome === "failed").map((input) => input.messageId);
      if (failedIds.length > 0) deps.maybeFallbackIn?.(p, session.id, failedIds);
    }
    triggers.afterDriverEvent(p, session, event);
    projectCatalog.afterDriverEvent(p, session, event);
  };
}

export function failSessionSendIn(db: Db, p: Pending, action: AnyActionRow, error: string, deps: Pick<SettlementDeps, "turns" | "messages">): void {
  if (action.type !== "session.send") return;
  const { messageId, sessionId, resend } = action.params;
  const message = resend ? deps.messages.getMessage(messageId) : null;
  const turn = message?.status === "processing" && message.sessionId === sessionId ? deps.turns.turnTakingInput(messageId) : null;
  const session = turn?.outcome === "interrupted" ? getAgentSession(db, sessionId) : deps.messages.actionFailedIn(p, action, error);
  if (session !== null) deps.turns.recordFailedStartIn(p, session, messageId, error);
}
