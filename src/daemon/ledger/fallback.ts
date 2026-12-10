import { describeFailure } from "../../shared/errors.ts";
import {
  isAgentVendor,
  isChecklistReminder,
  isHandoverTraffic,
  type AgentSessionRow,
  type AgentVendor,
  type ConversationId,
  type FallbackChoice,
  type Message,
  type MessageId,
  type Pm,
  type PmFallbackChoice,
  type PmId,
  type SessionId,
} from "../../shared/index.ts";
import { getAgentSession } from "../store/index.ts";
import { fail, type LedgerContext, type Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import { toPm } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";
import { hasTurnSideEffects } from "./turn-resume.ts";
import type { LedgerTurnTools } from "./turn-tools.ts";
import type { LedgerTurns } from "./turns.ts";

export interface LedgerFallback {
  getDefaultFallback(): FallbackChoice;
  setDefaultFallback(vendor: FallbackChoice): FallbackChoice;
  setPmFallback(pmId: PmId, vendor: PmFallbackChoice): Pm;
  maybeFallbackIn(p: Pending, sessionId: SessionId, failedMessageIds: readonly MessageId[]): boolean;
  fallbackOnHold(sessionId: SessionId): boolean;
}

export interface FallbackDeps {
  sessions: Pick<LedgerSessions, "currentSession">;
  messages: Pick<LedgerMessages, "getMessage">;
  persona: Pick<LedgerPersona, "pmRow" | "requirePm" | "isPmArchived" | "assertPmNotArchived" | "editPersonaChecked">;
  turns: Pick<LedgerTurns, "runningTurnOf" | "turnTakingInput">;
  turnTools: Pick<LedgerTurnTools, "count">;
  hasActiveHandoverIn: (conversationId: ConversationId) => boolean;
}

interface AutoFallbackTarget {
  readonly pmId: PmId;
  readonly conversationId: ConversationId;
  readonly session: AgentSessionRow;
  readonly targetVendor: AgentVendor;
}

export function createLedgerFallback(ctx: LedgerContext, deps: FallbackDeps): LedgerFallback {
  const { db, now, write, enqueue } = ctx;
  const { sessions, messages, persona, turns, turnTools, hasActiveHandoverIn } = deps;

  const getDefaultFallback = (): FallbackChoice => {
    const row = db.get<{ vendor: string }>("SELECT vendor FROM fallback_default WHERE id = 1");
    return row !== undefined && isAgentVendor(row.vendor) ? row.vendor : "off";
  };

  const effectiveFallbackOf = (pmId: PmId): AgentVendor | null => {
    const row = db.get<{ vendor: string | null }>("SELECT vendor FROM pm_fallbacks WHERE pm_id = ?", pmId);
    if (row !== undefined) return row.vendor !== null && isAgentVendor(row.vendor) ? row.vendor : null;
    const global = getDefaultFallback();
    return global === "off" ? null : global;
  };

  const setDefaultFallback = (vendor: FallbackChoice): FallbackChoice => {
    if (vendor !== "off" && !isAgentVendor(vendor)) throw fail("invalid", `不支持的备用厂商：${String(vendor)}`);
    return write((p) => {
      const current = getDefaultFallback();
      if (vendor !== current) {
        if (vendor === "off") {
          db.run("DELETE FROM fallback_default WHERE id = 1");
        } else {
          db.run(
            `INSERT INTO fallback_default (id, vendor, updated_at) VALUES (1, ?, ?)
             ON CONFLICT (id) DO UPDATE SET vendor = excluded.vendor, updated_at = excluded.updated_at`,
            vendor,
            now(),
          );
        }
        p.changes.push({ type: "fallback.updated", data: { vendor } });
      }
      return vendor;
    });
  };

  const setPmFallback = (pmId: PmId, choice: PmFallbackChoice): Pm => {
    if (choice !== "default" && choice !== "off" && !isAgentVendor(choice)) {
      throw fail("invalid", `不支持的备用厂商：${String(choice)}`);
    }
    return write((p) => {
      persona.requirePm(pmId);
      persona.assertPmNotArchived(pmId);
      const existing = db.get<{ vendor: string | null }>("SELECT vendor FROM pm_fallbacks WHERE pm_id = ?", pmId);
      const current: PmFallbackChoice =
        existing === undefined ? "default" : existing.vendor === null ? "off" : isAgentVendor(existing.vendor) ? existing.vendor : "default";
      const changed = choice !== current;
      if (changed) {
        if (choice === "default") {
          db.run("DELETE FROM pm_fallbacks WHERE pm_id = ?", pmId);
        } else {
          db.run(
            `INSERT INTO pm_fallbacks (pm_id, vendor, updated_at) VALUES (?, ?, ?)
             ON CONFLICT (pm_id) DO UPDATE SET vendor = excluded.vendor, updated_at = excluded.updated_at`,
            pmId,
            choice === "off" ? null : choice,
            now(),
          );
        }
      }
      const pm = toPm(persona.pmRow(pmId)!);
      if (changed) p.changes.push({ type: "pm.updated", data: { pm } });
      return pm;
    });
  };

  // G1, G2, G5, G6: PM session only, healthy fallback vendor != current, no active handover, at most 1 hop and never overriding a fallback Undo.
  const resolveAutoFallbackTarget = (sessionId: SessionId): AutoFallbackTarget | null => {
    const session = getAgentSession(db, sessionId);
    if (session === null || session.role !== "pm" || session.pmId === null || session.conversationId === null) return null;
    if (sessions.currentSession(session.conversationId)?.id !== session.id) return null;
    const conv = db.get<{ kind: string }>("SELECT kind FROM conversations WHERE id = ?", session.conversationId);
    if (conv?.kind !== "pm") return null;
    const pm = persona.pmRow(session.pmId);
    if (pm === null || persona.isPmArchived(pm.id)) return null;

    const targetVendor = effectiveFallbackOf(pm.id);
    if (targetVendor === null || targetVendor === pm.vendor || targetVendor === session.vendor) return null;
    if (!ctx.vendorModelHealth(targetVendor, null).healthy) return null;

    if (hasActiveHandoverIn(session.conversationId)) return null;

    const lastVendorChange = db.get<{ actor: string; reverted_actor: string | null }>(
      `SELECT c.actor, r.actor AS reverted_actor
         FROM persona_changes c
         LEFT JOIN persona_changes r ON r.id = c.revert_of
        WHERE c.pm_id = ? AND c.vendor_before <> c.vendor_after
        ORDER BY c.id DESC
        LIMIT 1`,
      pm.id,
    );
    if (lastVendorChange !== undefined && (lastVendorChange.actor === "fallback" || lastVendorChange.reverted_actor === "fallback")) {
      return null;
    }

    return { pmId: pm.id, conversationId: session.conversationId, session, targetVendor };
  };

  const maybeFallbackIn = (p: Pending, sessionId: SessionId, failedMessageIds: readonly MessageId[]): boolean => {
    if (failedMessageIds.length === 0) return false;
    const target = resolveAutoFallbackTarget(sessionId);
    if (target === null) return false;

    const uniqueIds = [...new Set(failedMessageIds)].sort((a, b) => a - b);
    const vendor = isAgentVendor(target.session.vendor) ? target.session.vendor : null;
    const msgs: Message[] = [];
    for (const id of uniqueIds) {
      const msg = messages.getMessage(id);
      if (msg === null || msg.conversationId !== target.conversationId || msg.sessionId !== target.session.id || msg.status !== "failed") {
        return false;
      }
      if (isHandoverTraffic(msg) || isChecklistReminder(msg)) return false;
      // G3: only clear quota or auth failures trigger automatic fallback.
      if (msg.failureReason === null) return false;
      const kind = describeFailure(msg.failureReason, { vendor }).kind;
      if (kind !== "quota" && kind !== "auth") return false;
      // G4: zero side effects only; never replay a turn that already produced output or ran tools.
      const turn = turns.turnTakingInput(msg.id);
      if (turn !== null && hasTurnSideEffects(turn, turnTools)) return false;
      msgs.push(msg);
    }

    // Re-queue onto the old session first so switchIn carries every message in strict FIFO order.
    const t = now();
    for (const msg of msgs) {
      db.run(
        "UPDATE messages SET status = 'queued', failure_reason = NULL, meta = json_remove(meta, '$.deliveryConfirmed'), session_id = ?, updated_at = ? WHERE id = ?",
        target.session.id,
        t,
        msg.id,
      );
      enqueue(p, {
        type: "session.send",
        params: {
          sessionId: target.session.id,
          messageId: msg.id,
          source: msg.sender === "user" || msg.sender === "pm" ? "user" : "system",
        },
      });
      p.changes.push({ type: "message.updated", data: { message: messages.getMessage(msg.id)! } });
    }
    persona.editPersonaChecked(p, target.pmId, { vendor: target.targetVendor }, { actor: "fallback" });
    return true;
  };

  const fallbackOnHold = (sessionId: SessionId): boolean =>
    write((p) => {
      const target = resolveAutoFallbackTarget(sessionId);
      if (target === null || turns.runningTurnOf(sessionId) !== null) return false;
      return persona.editPersonaChecked(p, target.pmId, { vendor: target.targetVendor }, { actor: "fallback" }) !== null;
    });

  return { getDefaultFallback, setDefaultFallback, setPmFallback, maybeFallbackIn, fallbackOnHold };
}
