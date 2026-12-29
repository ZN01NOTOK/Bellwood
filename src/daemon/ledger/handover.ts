import { dropAgendaCursorIn } from "./pm-agenda.ts";
import { CHECKLIST_REMINDER_SQL } from "./checklist-reminders.ts";
// Handover runs in the background on a fork of the PM session and swaps sessions between two turns, so the user keeps chatting throughout.
import { describeFailure } from "../../shared/errors.ts";
import { systemEventOf, systemMessageDedupeKey } from "../../shared/domain.ts";
import type { AgentSessionRow, ConversationId, MessageId, PmId, SessionId, TokenUsage } from "../../shared/domain.ts";
import type { DriverEvent, SessionPreambleOptions } from "../../shared/driver.ts";
import type { AnyActionRow } from "../../shared/actions.ts";
import type { ForkRef, ForkerKind, HandoverCleanJob, HandoverFailure, HandoverId, HandoverJob, HandoverStatus } from "../../shared/handover.ts";
import {
  AUTO_RENEW_IDLE_MS,
  AUTO_RENEW_MAX_ATTEMPTS,
  AUTO_RENEW_RETRY_BACKOFF_MS,
  HANDOVER_POST_CUT_MAX_CHARS,
  HANDOVER_READY_MAX_MS,
  HANDOVER_RECENT_CHARS,
  HANDOVER_TIMEOUT_MS,
} from "../../shared/limits.ts";
import { handoverExclusiveSessionOf, handoverTokenThresholdOf, isAgentVendor, vendorLabel, vendorSpec, type AgentSetting, type AgentVendor } from "../../shared/vendors.ts";
import { commandNameOf } from "../../vendors/types.ts";
import { deletePendingSessionSend, hasRunningSessionAction } from "../actions/index.ts";
import { getAgentSession, type Db } from "../store/index.ts";
import type { LedgerContext, Pending } from "./context.ts";
import { clearConsumedHandoverBlobsIn } from "./db-table-retention.ts";
import { sideChatKindOfSession } from "./workers/kind.ts";
import { generationAnchorOfDb, sideChatSessionPreamble } from "./pm-context-snapshot.ts";
import { buildBudgetedSessionPreamble, recentRowsOf } from "./handover-preamble.ts";
import { pickRecent } from "./handover-recent.ts";
import {
  HANDOVER_EMPTY_REASON,
  HANDOVER_NOT_WRITTEN_TEXT,
  handoverRequestText,
} from "./handover-text.ts";
import type { LedgerLoadedSkills } from "./loaded-skills.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import { toMessage, toPm } from "./rows.ts";
import type { MessageDbRow } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";

export { HANDOVER_EMPTY_REASON, HANDOVER_NOT_WRITTEN_TEXT, HANDOVER_STALE_HINT } from "./handover-text.ts";

type FindTranscript = (ref: { vendor: string; vendorSessionId: string; cwd: string }) => string | null;

export interface HandoverOptions {
  findTranscript?: FindTranscript;
  autoRenew?: { contextTokens?: number; idleMs?: number; timeoutMs?: number };
  log?: (line: string) => void;
  onHandoverClaimable?: () => void;
  onHandoverAbort?: (handoverId: HandoverId) => void;
  onRenewedIn?: (p: Pending, conversationId: ConversationId) => void;
  isSessionBusy?: (sessionId: SessionId) => boolean;
  isSessionExclusiveHeld?: (sessionId: SessionId) => boolean;
  hasPendingDriverEvents?: (sessionId: SessionId) => boolean;
  hasPendingTurnCompletions?: (sessionId: SessionId) => boolean;
}

/** These failure reasons do not count against the retry budget. */
const HANDOVER_REASONS = {
  empty: HANDOVER_EMPTY_REASON,
  error: "error",
  timeout: "timeout",
  failed: "failed",
  stopped: "stopped",
  restart: "restart",
  shutdown: "shutdown",
  userMessage: "user_message",
  stale: "stale",
  postCut: "post_cut",
} as const;
const UNCOUNTED: ReadonlySet<string> = new Set([HANDOVER_REASONS.restart, HANDOVER_REASONS.shutdown, HANDOVER_REASONS.userMessage, HANDOVER_REASONS.stale, HANDOVER_REASONS.postCut]);
const ABANDONED: ReadonlySet<string> = new Set([HANDOVER_REASONS.stale, HANDOVER_REASONS.postCut]);
const reasonKind = (reason: string | null) => (reason ?? "").split(":")[0]!;
const withDetail = (kind: string, detail: string) => (detail === "" ? kind : `${kind}: ${detail}`);

interface HandoverDbRow {
  id: HandoverId;
  conversation_id: ConversationId;
  from_session_id: SessionId;
  to_session_id: SessionId | null;
  to_vendor: string | null;
  to_model: string | null;
  to_effort: string | null;
  auto: number;
  method: string | null;
  status: HandoverStatus;
  cut_message_id: MessageId | null;
  fork_ref: string | null;
  text: string | null;
  preamble: string | null;
  skills_section: string | null;
  failure_reason: string | null;
  created_at: number;
  ready_at: number | null;
  updated_at: number;
}

type HandoverMeta = {
  event: "handover.requested" | "session.renewed";
  sessionId: SessionId;
  handoverId?: HandoverId;
  fromSessionId?: SessionId;
  auto?: boolean;
  requestedAt?: number;
  startedAt?: number;
  turnStartId?: number;
  writing?: boolean;
  abandoned?: boolean;
  interruptedBy?: "user";
  seen?: boolean;
};

/** Same condition as the partial unique index handovers_active, so queries can use it. */
const ACTIVE = "status IN ('queued', 'forking', 'writing', 'ready')";
const IN_FLIGHT = new Set(["queued", "delivered", "processing"]);
const IS_R = "sender = 'system' AND kind = 'text' AND json_extract(meta, '$.event') = 'session.renewed'";
const VENDOR_SWITCH_METHOD = "vendor_switch";
const FALLBACK_SWITCH_METHOD = "fallback";
const isVendorSwitchRow = (row: Pick<HandoverDbRow, "method">): boolean =>
  row.method === VENDOR_SWITCH_METHOD || row.method === "direct";
const isSameSessionWriting = (row: Pick<HandoverDbRow, "method" | "status">): boolean =>
  row.method === "same_session" && row.status === "writing";

function insertFallbackHandoverRow(
  db: Db,
  row: HandoverDbRow,
  session: AgentSessionRow,
  cutMessageId: MessageId,
  t: number,
): HandoverDbRow {
  const anchor = generationAnchorOfDb(db, row.conversation_id, Number.MAX_SAFE_INTEGER - 1, session.id);
  const summary = anchor.summaryText !== null && anchor.summaryText.trim() !== "" ? anchor.summaryText : "";
  return db.get<HandoverDbRow>(
    `INSERT INTO handovers (conversation_id, from_session_id, auto, method, status, to_vendor, to_model, to_effort, cut_message_id, text, ready_at, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    row.conversation_id,
    row.from_session_id,
    FALLBACK_SWITCH_METHOD,
    row.to_vendor,
    row.to_model,
    row.to_effort,
    cutMessageId,
    summary,
    t,
    t,
    t,
  )!;
}

function uncleanedHandoversOf(db: Db): HandoverCleanJob[] {
  return db
    .all<{ id: number; fork_ref: string; vendor: string }>(
      `SELECT h.id, h.fork_ref, s.vendor FROM handovers h JOIN agent_sessions s ON s.id = h.from_session_id
       WHERE h.cleaned_at IS NULL AND h.fork_ref IS NOT NULL AND h.status NOT IN ('forking', 'writing') ORDER BY h.id`,
    )
    .map((row) => ({ handoverId: row.id, vendor: row.vendor, ref: JSON.parse(row.fork_ref) as ForkRef }));
}

const HELD_MESSAGES_SQL =
  "SELECT * FROM messages WHERE conversation_id = ? AND session_id = ? AND status = 'queued' ORDER BY CASE WHEN sender = 'system' AND json_valid(meta) AND json_extract(meta, '$.event') = 'turn.continued' THEN 0 ELSE 1 END, id";

const MOVE_HELD_MESSAGE_SQL =
  `UPDATE messages SET session_id=?, updated_at=?, meta=CASE
     WHEN kind='worker' AND sender='system' AND json_valid(meta)
       AND meta->'$.pendingTriggerReceipts.sessionId'=CAST(session_id AS TEXT)
     THEN json_set(meta,'$.pendingTriggerReceipts.sessionId',CAST(? AS INTEGER)) ELSE meta END
   WHERE id=? AND session_id=?`;

export function createLedgerHandover(
  ctx: LedgerContext,
  sessions: LedgerSessions,
  messages: LedgerMessages,
  persona: LedgerPersona,
  loadedSkills: Pick<LedgerLoadedSkills, "carryIn">,
  options: HandoverOptions = {},
) {
  const { db, now, write, enqueue } = ctx;
  const { currentSession, insertSession, updateLive, liveOf } = sessions;
  const { getMessage, insertSystemMessage, transition } = messages;
  const { pmRow, requirePm, isPmArchived, assertPmNotArchived, privateConversation } = persona;
  const findTranscript = options.findTranscript ?? (() => null);
  const thresholdOf = (vendor: string) => options.autoRenew?.contextTokens ?? handoverTokenThresholdOf(vendor);
  const idleMs = options.autoRenew?.idleMs ?? AUTO_RENEW_IDLE_MS;
  const timeoutMs = options.autoRenew?.timeoutMs ?? HANDOVER_TIMEOUT_MS;
  const log = options.log ?? (() => {});
  const onClaimable = options.onHandoverClaimable ?? (() => {});
  const onAbort = options.onHandoverAbort ?? (() => {});
  const isSessionBusy = options.isSessionBusy ?? (() => false);
  const isSessionExclusiveHeld = options.isSessionExclusiveHeld ?? (() => false);
  const hasPendingDriverEvents = options.hasPendingDriverEvents ?? (() => false);
  const hasPendingTurnCompletions = options.hasPendingTurnCompletions ?? (() => false);

  /** Only a cache; the database is the source of truth and a startup query rebuilds it. */
  const queue = new Set<ConversationId>();
  const busyDeferred = new Set<ConversationId>();
  const dropQueued = (conversationId: ConversationId) => {
    queue.delete(conversationId);
    busyDeferred.delete(conversationId);
  };
  for (const row of db.all<{ id: number; vendor: string; context: number | null }>(
    `SELECT s.conversation_id AS id, s.vendor,
            CASE WHEN json_valid(s.token_usage) THEN json_extract(s.token_usage, '$.context') END AS context
       FROM agent_sessions s
       LEFT JOIN pm_archives a ON a.pm_id = s.pm_id
       WHERE s.role = 'pm' AND s.conversation_id IS NOT NULL AND s.status NOT IN ('ended', 'broken') AND a.pm_id IS NULL`,
  )) {
    if ((row.context ?? 0) >= thresholdOf(row.vendor)) queue.add(row.id);
  }
  for (const { id } of db.all<{ id: number }>(`SELECT conversation_id AS id FROM handovers WHERE ${ACTIVE}`)) {
    queue.add(id);
  }

  const metaOf = (row: Pick<MessageDbRow, "meta">): HandoverMeta => JSON.parse(row.meta!) as HandoverMeta;
  const setMeta = (id: MessageId, meta: HandoverMeta) => db.run("UPDATE messages SET meta = ? WHERE id = ?", JSON.stringify(meta), id);
  const transcriptOf = (session: AgentSessionRow) => findTranscript({ vendor: session.vendor, vendorSessionId: session.vendorSessionId, cwd: session.cwd });
  const maxMessageId = () => db.get<{ id: number | null }>("SELECT max(id) AS id FROM messages")!.id ?? 0;

  const activeOf = (conversationId: ConversationId): HandoverDbRow | undefined =>
    db.get<HandoverDbRow>(`SELECT * FROM handovers WHERE conversation_id = ? AND ${ACTIVE}`, conversationId);
  const rowOf = (id: HandoverId): HandoverDbRow | undefined => db.get<HandoverDbRow>("SELECT * FROM handovers WHERE id = ?", id);

  const inFlightTo = (session: AgentSessionRow) =>
    db.get("SELECT 1 AS x FROM messages WHERE conversation_id = ? AND session_id = ? AND status IN ('delivered', 'processing') LIMIT 1", session.conversationId, session.id) !==
    undefined;

  const isExclusiveRow = (row: Pick<HandoverDbRow, "method" | "from_session_id">, session?: AgentSessionRow | null): boolean => {
    if (row.method === "same_session") return true;
    if (row.method !== null) return false;
    const resolved = session === undefined ? getAgentSession(db, row.from_session_id) : session;
    return resolved !== null && handoverExclusiveSessionOf(resolved.vendor);
  };

  const hasPendingConversationWork = (conversationId: ConversationId): boolean =>
    db.get(`SELECT 1 AS x FROM messages WHERE conversation_id = ? AND status IN ('queued', 'delivered', 'processing') AND NOT ${CHECKLIST_REMINDER_SQL} LIMIT 1`, conversationId) !== undefined;

  const isQuiescent = (session: AgentSessionRow, opts?: { allowBackgroundTasks?: boolean }): boolean => {
    const live = liveOf(session.id);
    if (live.activity !== "idle") return false;
    if (!opts?.allowBackgroundTasks && (live.backgroundTasks ?? 0) > 0) return false;
    if (inFlightTo(session)) return false;
    if (hasRunningSessionAction(db, session.id)) return false;
    if (isSessionBusy(session.id)) return false;
    if (hasPendingDriverEvents(session.id)) return false;
    if (hasPendingTurnCompletions(session.id)) return false;
    return true;
  };

  const canClaimQueued = (row: HandoverDbRow, session: AgentSessionRow, t = now()): boolean => {
    const exclusive = isExclusiveRow(row, session);
    if (exclusive && (isSessionExclusiveHeld(session.id) || hasPendingConversationWork(row.conversation_id))) return false;
    if (exclusive && row.auto === 1 && t - Math.max(row.updated_at, session.lastEventAt ?? 0) < idleMs) return false;
    return isQuiescent(session, { allowBackgroundTasks: !exclusive });
  };

  const attemptsOf = (fromSessionId: SessionId): { counted: number; until: number } => {
    const rows = db.all<Pick<HandoverDbRow, "failure_reason" | "updated_at">>(
      "SELECT failure_reason, updated_at FROM handovers WHERE from_session_id = ? AND auto = 1 AND status IN ('failed', 'abandoned')",
      fromSessionId,
    );
    let counted = 0;
    let last = 0;
    for (const row of rows) {
      const kind = reasonKind(row.failure_reason);
      if (!UNCOUNTED.has(kind)) counted++;
      else if (kind !== HANDOVER_REASONS.stale) continue;
      last = Math.max(last, row.updated_at);
    }
    return { counted, until: last === 0 ? 0 : last + AUTO_RENEW_RETRY_BACKOFF_MS * 2 ** (Math.max(counted, 1) - 1) };
  };

  const insertRow = (
    p: Pending,
    session: AgentSessionRow,
    auto: boolean,
    target?: { to_vendor: string | null; to_model: string | null; to_effort: string | null },
  ): HandoverDbRow => {
    const t = now();
    const row = db.get<HandoverDbRow>(
      `INSERT INTO handovers (conversation_id, from_session_id, auto, status, to_vendor, to_model, to_effort, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?) RETURNING *`,
      session.conversationId,
      session.id,
      auto ? 1 : 0,
      target?.to_vendor ?? null,
      target?.to_model ?? null,
      target?.to_effort ?? null,
      t,
      t,
    )!;
    p.after.push(() => queue.add(row.conversation_id), onClaimable);
    return row;
  };

  const autoAllowed = (session: AgentSessionRow) =>
    session.role === "pm" &&
    (session.pmId === null || !isPmArchived(session.pmId)) &&
    session.usage.context >= thresholdOf(session.vendor) &&
    session.status !== "ended" &&
    session.status !== "broken" &&
    attemptsOf(session.id).counted < AUTO_RENEW_MAX_ATTEMPTS;

  const stillCurrent = (session: AgentSessionRow | null): session is AgentSessionRow =>
    session !== null && session.status !== "ended" && session.status !== "broken" && currentSession(session.conversationId!)?.id === session.id;

  const failRow = (p: Pending, row: HandoverDbRow, reason: string) => {
    // Once same_session enters writing, the original vendor session may already hold the handover prompt and must be sealed.
    if (isSameSessionWriting(row)) {
      const session = getAgentSession(db, row.from_session_id);
      if (stillCurrent(session) && (session.pmId === null || !isPmArchived(session.pmId))) {
        log(`[handover] same_session #${row.id} 写交接未完成（${reason}），封存原会话 ${session.id} 并以空交接切到新会话`);
        switchIn(p, row, session, "", undefined, reason);
        return;
      }
      db.run("UPDATE handovers SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ?", reason, now(), row.id);
      p.after.push(() => dropQueued(row.conversation_id));
      return;
    }
    const kind = reasonKind(reason);
    db.run(
      "UPDATE handovers SET status = ?, failure_reason = ?, updated_at = ? WHERE id = ?",
      ABANDONED.has(kind) ? "abandoned" : "failed",
      reason,
      now(),
      row.id,
    );
    const session = getAgentSession(db, row.from_session_id);
    if (UNCOUNTED.has(kind)) {
      if (stillCurrent(session)) insertRow(p, session, row.auto === 1, row);
      return;
    }
    if (row.auto === 1) {
      const { counted } = attemptsOf(row.from_session_id);
      if (counted >= AUTO_RENEW_MAX_ATTEMPTS) {
        if (!stillCurrent(session) || (session.pmId !== null && isPmArchived(session.pmId))) {
          log(`[auto-renew] 项目经理 ${row.from_session_id} 号会话自动换新会话试了 ${counted} 次都没写成交接，当前会话已不可切代：${reason}`);
          p.after.push(() => dropQueued(row.conversation_id));
          return;
        }
        const fallback = insertFallbackHandoverRow(db, row, session, maxMessageId(), now());
        log(`[auto-renew] 项目经理 ${row.from_session_id} 号会话自动换新会话试了 ${counted} 次都没写成交接（${reason}），改走${fallback.text ? "上一代锚点" : "空交接"}兜底切到新会话`);
        p.after.push(() => queue.add(row.conversation_id));
        trySwitch(p, fallback);
        return;
      }
      if (stillCurrent(session)) insertRow(p, session, true);
      return;
    }
    const detail = kind === HANDOVER_REASONS.error || kind === HANDOVER_REASONS.failed ? reason.slice(kind.length + 1).trim() : "";
    const vendor = isAgentVendor(session?.vendor) ? session.vendor : undefined;
    const failure = detail === "" ? undefined : describeFailure(detail, { vendor });
    const noticeText =
      row.to_vendor !== null
        ? `换到 ${vendorLabel(row.to_vendor)} 没成：${failure === undefined || failure.kind === "unknown" ? HANDOVER_NOT_WRITTEN_TEXT : failure.text}，还在用 ${vendorLabel(session?.vendor ?? "")}`
        : failure === undefined || failure.kind === "unknown"
          ? HANDOVER_NOT_WRITTEN_TEXT
          : `${HANDOVER_NOT_WRITTEN_TEXT}：${failure.text}`;
    insertSystemMessage(
      p,
      row.conversation_id,
      { event: "handover.failed", handoverId: row.id, attempt: 1, ...(vendor ? { vendor } : {}), ...(detail === "" ? {} : { rawReason: detail }) },
      noticeText,
    );
    if (row.to_vendor !== null && session?.pmId != null) {
      p.changes.push({ type: "pm.updated", data: { pm: toPm(pmRow(session.pmId)!) } });
    }
    // Do not retry immediately; the conversation re-enters the queue at the end of the next turn.
    p.after.push(() => dropQueued(row.conversation_id));
  };

  /** If too much happened after the cut point, the handover is abandoned and rewritten. */
  const switchIn = (p: Pending, row: HandoverDbRow, old: AgentSessionRow, handover: string, turnStartId?: MessageId, failureReason?: string): boolean => {
    const conversationId = row.conversation_id;
    const vendorSwitch = row.method === VENDOR_SWITCH_METHOD;
    const cut = row.cut_message_id ?? 0;
    if (!vendorSwitch) {
      const recent = pickRecent(recentRowsOf(db, conversationId), cut, HANDOVER_RECENT_CHARS);
      if (!isVendorSwitchRow(row) && row.method !== "same_session" && row.method !== FALLBACK_SWITCH_METHOD && row.to_vendor === null && recent.postCutChars > HANDOVER_POST_CUT_MAX_CHARS) {
        failRow(p, row, withDetail(HANDOVER_REASONS.postCut, `${recent.postCutChars} 字`));
        return false;
      }
    }
    const auto = row.auto === 1;
    const vendor = (row.to_vendor ?? old.vendor) as AgentVendor;
    const model = row.to_vendor !== null ? row.to_model : old.model;
    const effort = row.to_vendor !== null ? row.to_effort : old.effort;
    const next = insertSession(p, {
      conversationId,
      pmId: old.pmId,
      cwd: old.cwd,
      addDirs: old.addDirs,
      generation: old.generation + 1,
      vendor,
      model,
      effort,
    });
    const skills = loadedSkills.carryIn(conversationId, old.generation, next, { vendorSwitch });
    // A quota hit on the old session carries over to a same-vendor successor, otherwise its first message fails again; cross-vendor switches do not copy it.
    if (vendor === old.vendor && old.rateLimit !== null) {
      db.run("UPDATE agent_sessions SET rate_limit = ? WHERE id = ?", JSON.stringify(old.rateLimit), next.id);
      updateLive(p, next.id, () => {});
    }
    if (row.to_vendor !== null && old.pmId !== null) {
      db.run("UPDATE pms SET vendor = ?, default_model = ?, effort = ? WHERE id = ?", vendor, model, effort, old.pmId);
      p.changes.push({ type: "pm.updated", data: { pm: toPm(pmRow(old.pmId)!) } });
    }
    enqueue(p, { type: "session.end", params: { sessionId: old.id, generation: old.generation } });
    dropAgendaCursorIn(db, old.id);
    if (!vendorSwitch) {
      insertSystemMessage(
        p,
        conversationId,
        { event: "session.renewed", sessionId: next.id, fromSessionId: old.id, handoverId: row.id, ...(turnStartId !== undefined ? { turnStartId } : {}), ...(auto ? { auto } : {}) },
        handover,
      );
    }
    // Held messages move to the new session; the driver prepends the opening brief to the first one.
    messages.stopChecklistReminderIn(p, old.id);
    const held = db.all<MessageDbRow>(HELD_MESSAGES_SQL, conversationId, old.id);
    for (const message of held) {
      deletePendingSessionSend(db, old.id, message.id);
      db.run(MOVE_HELD_MESSAGE_SQL, next.id, now(), next.id, message.id, old.id);
      enqueue(p, { type: "session.send", params: { sessionId: next.id, messageId: message.id, source: message.sender === "user" || message.sender === "pm" ? "user" : "system" } });
      p.changes.push({ type: "message.updated", data: { message: getMessage(message.id)! } });
    }
    // Prespawn the new process so the first reply does not wait for startup.
    enqueue(p, { type: "session.start", params: { sessionId: next.id, generation: next.generation } });
    const t = now();
    db.run(
      "UPDATE handovers SET status = 'switched', to_session_id = ?, text = ?, cut_message_id = ?, preamble = NULL, skills_section = ?, failure_reason = ?, switched_at = ?, updated_at = ? WHERE id = ?",
      next.id,
      vendorSwitch ? null : handover,
      vendorSwitch ? null : row.cut_message_id,
      skills,
      failureReason ?? null,
      t,
      t,
      row.id,
    );
    p.after.push(() => dropQueued(conversationId));
    if (!vendorSwitch) options.onRenewedIn?.(p, conversationId);
    return true;
  };

  const trySwitch = (p: Pending, row: HandoverDbRow): boolean => {
    const old = getAgentSession(db, row.from_session_id);
    if (!stillCurrent(old) || !isQuiescent(old)) return false;
    return switchIn(p, row, old, row.text ?? "");
  };

  const claimHandover = (): HandoverJob | null => {
    if (queue.size === 0) return null;
    return write(() => {
      const t = now();
      for (const conversationId of queue) {
        if (busyDeferred.has(conversationId)) continue;
        const row = activeOf(conversationId);
        if (row === undefined || row.status !== "queued" || row.method === "in_session") continue;
        const session = getAgentSession(db, row.from_session_id);
        if (!stillCurrent(session) || !canClaimQueued(row, session, t)) continue;
        if (row.auto === 1 && t < attemptsOf(session.id).until) continue;
        db.run("UPDATE handovers SET status = 'forking', cut_message_id = ?, started_at = ?, updated_at = ? WHERE id = ?", maxMessageId(), t, t, row.id);
        const auto = row.auto === 1;
        const sameSession = isExclusiveRow(row, session);
        return {
          handoverId: row.id,
          conversationId,
          session,
          auto,
          prompt: handoverRequestText({ auto, transcriptPath: transcriptOf(session), forked: !sameSession, ...(sameSession ? { sameSession: true } : {}), fromVendor: session.vendor, toVendor: row.to_vendor }),
        };
      }
      return null;
    });
  };

  const handoverForked = (handoverId: HandoverId, fork: { kind: ForkerKind; ref: ForkRef }): boolean =>
    write(() => {
      const row = rowOf(handoverId);
      if (row === undefined) return false;
      const writing = row.status === "forking";
      db.run(
        "UPDATE handovers SET fork_ref = ?, method = ?, status = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(fork.ref),
        writing ? fork.kind : (row.method ?? fork.kind),
        writing ? "writing" : row.status,
        now(),
        handoverId,
      );
      return writing;
    });

  const handoverWritten = (handoverId: HandoverId, result: { text: string; usage: TokenUsage }): void =>
    write((p) => {
      const row = rowOf(handoverId);
      if (row === undefined || row.status !== "writing" || row.method === "in_session") return;
      const t = now();
      db.run("UPDATE handovers SET usage = ?, updated_at = ? WHERE id = ?", JSON.stringify(result.usage), t, handoverId);
      if (result.text.trim() === "") {
        failRow(p, row, HANDOVER_REASONS.empty);
        return;
      }
      db.run("UPDATE handovers SET status = 'ready', text = ?, ready_at = ?, updated_at = ? WHERE id = ?", result.text, t, t, handoverId);
      trySwitch(p, { ...row, status: "ready", text: result.text, ready_at: t });
    });

  const handoverFailed = (handoverId: HandoverId, failure: HandoverFailure): void =>
    write((p) => {
      const row = rowOf(handoverId);
      if (row === undefined || (row.status !== "forking" && row.status !== "writing") || row.method === "in_session") return;
      if (failure.kind === "unsupported") {
        db.run("UPDATE handovers SET status = 'queued', method = 'in_session', failure_reason = ?, updated_at = ? WHERE id = ?", failure.detail, now(), handoverId);
        return;
      }
      if (failure.kind === "busy") {
        db.run(
          "UPDATE handovers SET status = 'queued', method = NULL, fork_ref = NULL, started_at = NULL, failure_reason = NULL, updated_at = ? WHERE id = ?",
          now(),
          handoverId,
        );
        p.after.push(() => {
          queue.add(row.conversation_id);
          busyDeferred.add(row.conversation_id);
        });
        return;
      }
      failRow(p, row, withDetail(failure.kind, failure.detail));
    });

  const handoverCleaned = (handoverId: HandoverId): void => {
    db.run("UPDATE handovers SET cleaned_at = ? WHERE id = ? AND cleaned_at IS NULL", now(), handoverId);
  };

  const uncleanedHandovers = (): HandoverCleanJob[] => uncleanedHandoversOf(db);

  const recoverAfterRestart = (): void => {
    busyDeferred.clear();
    write((p) => {
      const rows = db.all<HandoverDbRow>("SELECT * FROM handovers WHERE status IN ('forking', 'writing') AND (method IS NULL OR method != 'in_session')");
      for (const row of rows) failRow(p, row, HANDOVER_REASONS.restart);
    });
  };

  const renewSession = (pmId: PmId): { handoverId: HandoverId } =>
    write((p) => {
      requirePm(pmId);
      assertPmNotArchived(pmId);
      const conversation = privateConversation(pmId)!;
      const active = activeOf(conversation.id);
      if (active !== undefined) {
        const wasAuto = active.auto === 1;
        if (wasAuto) db.run("UPDATE handovers SET auto = 0, updated_at = ? WHERE id = ?", now(), active.id);
        const session = active.status === "queued" && active.method !== "in_session" ? getAgentSession(db, active.from_session_id) : null;
        const claimable = stillCurrent(session) && canClaimQueued(wasAuto ? { ...active, auto: 0 } : active, session);
        p.after.push(() => {
          const clearedDeferred = busyDeferred.delete(conversation.id);
          queue.add(conversation.id);
          if (claimable && (clearedDeferred || wasAuto)) onClaimable();
        });
        return { handoverId: active.id };
      }
      return { handoverId: insertRow(p, currentSession(conversation.id)!, false).id };
    });

  const cancelHandoverIn = (p: Pending, conversationId: ConversationId): void => {
    const active = activeOf(conversationId);
    if (active !== undefined) {
      if (active.method === "in_session") {
        const session = getAgentSession(db, active.from_session_id);
        const request = session === null ? undefined : requestOf(session);
        if (request !== undefined) {
          endWriting(request);
          if (request.status === "queued") transition(p, request.id, "stopped");
        }
      } else if (active.status === "forking" || active.status === "writing") {
        p.after.push(() => onAbort(active.id));
      }
      db.run(
        "UPDATE handovers SET status = 'abandoned', failure_reason = 'archived', updated_at = ? WHERE id = ?",
        now(),
        active.id,
      );
    }
    dropQueued(conversationId);
    p.after.push(() => dropQueued(conversationId));
  };

  const switchVendorIn = (p: Pending, conversationId: ConversationId, agent: AgentSetting): void => {
    const session = currentSession(conversationId);
    if (session === null) return;
    const active = activeOf(conversationId);
    if (active !== undefined) {
      if (!isVendorSwitchRow(active) && active.method !== FALLBACK_SWITCH_METHOD && active.status === "ready" && (active.text ?? "").trim() !== "") {
        const updated = db.get<HandoverDbRow>(
          "UPDATE handovers SET to_vendor = ?, to_model = ?, to_effort = ?, auto = 0, updated_at = ? WHERE id = ? RETURNING *",
          agent.vendor,
          agent.model,
          agent.effort,
          now(),
          active.id,
        )!;
        queue.add(conversationId);
        trySwitch(p, updated);
        return;
      }
      if (active.method === "in_session") {
        const request = requestOf(session);
        if (request !== undefined) {
          if (request.status === "queued") {
            transition(p, request.id, "stopped");
          } else if (request.status === "delivered" || request.status === "processing") {
            endWriting(request);
            messages.requestTurnStop?.(p, session.id, "handover");
            p.stops.push({ conversationId, sessionId: session.id });
          }
        }
      } else if (active.status === "forking" || active.status === "writing") {
        p.after.push(() => onAbort(active.id));
      }
      const t = now();
      const updated = db.get<HandoverDbRow>(
        `UPDATE handovers
            SET status = 'ready', method = ?, auto = 0,
                to_vendor = ?, to_model = ?, to_effort = ?,
                cut_message_id = NULL, text = NULL, preamble = NULL, ready_at = ?, updated_at = ?
          WHERE id = ? RETURNING *`,
        VENDOR_SWITCH_METHOD,
        agent.vendor,
        agent.model,
        agent.effort,
        t,
        t,
        active.id,
      )!;
      queue.add(conversationId);
      trySwitch(p, updated);
      return;
    }
    const t = now();
    const row = db.get<HandoverDbRow>(
      `INSERT INTO handovers (conversation_id, from_session_id, auto, method, status, to_vendor, to_model, to_effort, cut_message_id, text, ready_at, created_at, updated_at)
       VALUES (?, ?, 0, ?, 'ready', ?, ?, ?, NULL, NULL, ?, ?, ?) RETURNING *`,
      conversationId,
      session.id,
      VENDOR_SWITCH_METHOD,
      agent.vendor,
      agent.model,
      agent.effort,
      t,
      t,
      t,
    )!;
    queue.add(conversationId);
    trySwitch(p, row);
  };

  const clearVendorSwitchIn = (conversationId: ConversationId): void => {
    const active = activeOf(conversationId);
    if (active === undefined || active.to_vendor === null) return;
    if (isVendorSwitchRow(active)) {
      db.run(
        "UPDATE handovers SET status = 'abandoned', failure_reason = ?, to_vendor = NULL, to_model = NULL, to_effort = NULL, updated_at = ? WHERE id = ?",
        HANDOVER_REASONS.userMessage,
        now(),
        active.id,
      );
      const old = getAgentSession(db, active.from_session_id);
      if (old === null || !autoAllowed(old)) dropQueued(conversationId);
      return;
    }
    db.run("UPDATE handovers SET to_vendor = NULL, to_model = NULL, to_effort = NULL, updated_at = ? WHERE id = ?", now(), active.id);
  };

  const requestOf = (session: AgentSessionRow): MessageDbRow | undefined =>
    db.get<MessageDbRow>(
      "SELECT * FROM messages WHERE dedupe_key = ?",
      systemMessageDedupeKey(session.conversationId!, { event: "handover.requested", sessionId: session.id }),
    );

  const renewedOf = (session: AgentSessionRow): MessageDbRow | undefined =>
    db.get<MessageDbRow>(
      `SELECT * FROM messages WHERE conversation_id = ? AND ${IS_R} AND json_extract(meta, '$.sessionId') = ? ORDER BY id DESC LIMIT 1`,
      session.conversationId,
      session.id,
    );

  const requestIn = (p: Pending, session: AgentSessionRow, row: HandoverDbRow) => {
    const t = now();
    const auto = row.auto === 1;
    const text = handoverRequestText({ auto, transcriptPath: transcriptOf(session), forked: false, fromVendor: session.vendor, toVendor: row.to_vendor });
    const meta: HandoverMeta = { event: "handover.requested", sessionId: session.id, handoverId: row.id, ...(auto ? { auto: true } : {}), requestedAt: t };
    const existing = requestOf(session);
    if (existing === undefined) {
      const created = db.get<MessageDbRow>(
        `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
         VALUES (?, ?, 'system', 'text', ?, ?, ?, 'queued', ?, ?) RETURNING *`,
        session.conversationId,
        session.id,
        text,
        JSON.stringify(meta),
        systemMessageDedupeKey(session.conversationId!, { event: "handover.requested", sessionId: session.id }),
        t,
        t,
      )!;
      p.changes.push({ type: "message.created", data: { message: toMessage(created) } });
      enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: created.id, source: "system" } });
    } else if (!IN_FLIGHT.has(existing.status!)) {
      // A stop that the driver has not finished yet keeps the same request queued rather than creating a new one.
      const writing = metaOf(existing).writing === true;
      db.run(
        "UPDATE messages SET status = 'queued', failure_reason = NULL, text = ?, meta = ?, updated_at = ? WHERE id = ?",
        text,
        JSON.stringify({ ...meta, ...(writing ? { writing } : {}) }),
        t,
        existing.id,
      );
      enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: existing.id, source: "system" } });
      p.changes.push({ type: "message.updated", data: { message: getMessage(existing.id)! } });
    }
    db.run("UPDATE handovers SET status = 'writing', started_at = ?, updated_at = ? WHERE id = ?", t, t, row.id);
  };

  const handoverTextOf = (old: AgentSessionRow, request: MessageDbRow): string =>
    db
      .all<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = ? AND session_id = ? AND sender = 'agent' AND kind = 'text' AND id > ? ORDER BY id",
        old.conversationId,
        old.id,
        metaOf(request).turnStartId ?? request.id,
      )
      .map((r) => r.text)
      .join("\n\n");

  const inSessionOf = (conversationId: ConversationId): HandoverDbRow | undefined => {
    const row = activeOf(conversationId);
    return row?.method === "in_session" && row.status === "writing" ? row : undefined;
  };

  const settleInSession = (p: Pending, conversationId: ConversationId) => {
    const row = inSessionOf(conversationId);
    if (row === undefined) return;
    const session = getAgentSession(db, row.from_session_id);
    const request = session === null ? undefined : requestOf(session);
    if (request === undefined || (request.status !== "failed" && request.status !== "stopped")) return;
    const meta = metaOf(request);
    const reason =
      request.status === "failed"
        ? request.failure_reason === HANDOVER_EMPTY_REASON
          ? HANDOVER_REASONS.empty
          : withDetail(HANDOVER_REASONS.failed, request.failure_reason ?? "")
        : meta.interruptedBy === "user"
          ? HANDOVER_REASONS.userMessage
          : meta.abandoned === true
            ? HANDOVER_REASONS.timeout
            : HANDOVER_REASONS.stopped;
    failRow(p, row, reason);
  };

  const abandonIn = (p: Pending, session: AgentSessionRow, request: MessageDbRow, meta: HandoverMeta) => {
    if (request.status === "queued" || meta.abandoned === true) {
      setMeta(request.id, { ...meta, abandoned: true });
      if (request.status !== "processing") {
        transition(p, request.id, "stopped");
        settleInSession(p, session.conversationId!);
      } else {
        endWriting(request);
        const row = inSessionOf(session.conversationId!);
        if (row !== undefined) failRow(p, row, HANDOVER_REASONS.timeout);
      }
      return;
    }
    setMeta(request.id, { ...meta, abandoned: true, startedAt: now() });
    messages.requestTurnStop?.(p, session.id, "handover");
    p.stops.push({ conversationId: session.conversationId!, sessionId: session.id });
  };

  const abortExclusiveIn = (p: Pending, conversationId: ConversationId, reason: string, allowWriting = false): boolean => {
    const row = activeOf(conversationId);
    if (row === undefined || (row.status !== "forking" && !(allowWriting && row.status === "writing")) || !isExclusiveRow(row)) return false;
    failRow(p, row, reason);
    p.after.push(() => onAbort(row.id));
    return true;
  };

  const stopExclusiveIn = (p: Pending, conversationId: ConversationId): boolean => abortExclusiveIn(p, conversationId, HANDOVER_REASONS.stopped, true);

  const userPostedIn = (p: Pending, conversationId: ConversationId) => {
    if (abortExclusiveIn(p, conversationId, HANDOVER_REASONS.userMessage)) return;
    const row = inSessionOf(conversationId);
    if (row === undefined) return;
    const session = getAgentSession(db, row.from_session_id)!;
    const request = requestOf(session);
    if (request === undefined || !IN_FLIGHT.has(request.status!)) return;
    const meta = metaOf(request);
    if (meta.interruptedBy === "user") return;
    setMeta(request.id, { ...meta, interruptedBy: "user" });
    if (request.status === "queued") {
      transition(p, request.id, "stopped");
      settleInSession(p, conversationId);
      return;
    }
    messages.requestTurnStop?.(p, session.id, "handover");
    p.stops.push({ conversationId, sessionId: session.id });
  };

  const endWriting = (request: MessageDbRow) => {
    const meta = metaOf(request);
    if (meta.writing === true) setMeta(request.id, { ...meta, writing: false });
  };

  const failureReasonOfTurn = (session: AgentSessionRow, event: Extract<DriverEvent, { type: "turn.ended" }>): string | null => {
    if (session.role !== "pm" || !event.ok || session.conversationId === null) return null;
    const row = inSessionOf(session.conversationId);
    if (row?.from_session_id !== session.id) return null;
    const request = requestOf(session);
    return request !== undefined && event.messageIds.includes(request.id) && handoverTextOf(session, request).trim() === ""
      ? HANDOVER_EMPTY_REASON
      : null;
  };

  const inSessionWritten = (p: Pending, session: AgentSessionRow, request: MessageDbRow) => {
    const row = inSessionOf(session.conversationId!);
    if (row === undefined || row.from_session_id !== session.id || !stillCurrent(session)) return;
    const handover = handoverTextOf(session, request);
    if (handover.trim() === "") return;
    const t = now();
    db.run("UPDATE handovers SET status = 'ready', text = ?, ready_at = ?, updated_at = ? WHERE id = ?", handover, t, t, row.id);
    switchIn(p, { ...row, status: "ready", text: handover }, session, handover, metaOf(request).turnStartId);
  };
  const markPreambleSeenIn = (session: AgentSessionRow) => {
    db.run("INSERT OR IGNORE INTO session_preamble_seen (session_id, seen_at) VALUES (?, ?)", session.id, now());
    clearConsumedHandoverBlobsIn(db, session.id);
    const renewed = renewedOf(session);
    if (renewed !== undefined && metaOf(renewed).seen !== true) setMeta(renewed.id, { ...metaOf(renewed), seen: true });
  };
  const hasNonCommandTurnMessage = (session: AgentSessionRow, messageIds: readonly MessageId[]): boolean => {
    if (messageIds.length === 0) return false;
    const rows = db.all<{ sender: string; text: string }>(
      `SELECT sender, text FROM messages WHERE id IN (${messageIds.map(() => "?").join(", ")}) AND session_id = ?`,
      ...messageIds,
      session.id,
    );
    const prefix = isAgentVendor(session.vendor) ? vendorSpec(session.vendor).composer.commandPrefix : "/";
    return rows.some((r) => r.sender !== "user" || commandNameOf(r.text, prefix) === null);
  };
  const afterDriverEvent = (p: Pending, session: AgentSessionRow, event: DriverEvent) => {
    if (event.type === "message.processing" && event.preamble && session.role === "worker" && sideChatKindOfSession(db, session.id) === "side_chat") {
      db.run("INSERT OR IGNORE INTO session_preamble_seen (session_id, seen_at) VALUES (?, ?)", session.id, now());
    }
    if (session.role !== "pm" || session.conversationId === null) return;
    const conversationId = session.conversationId;
    if (event.type === "message.processing") {
      if (session.generation > 1 && (event.preamble === true || hasNonCommandTurnMessage(session, event.messageIds))) {
        markPreambleSeenIn(session);
      }
      if (inSessionOf(conversationId) === undefined) return;
      const request = requestOf(session);
      if (request === undefined) return;
      if (event.messageIds.includes(request.id)) {
        const max = maxMessageId();
        const { abandoned: _, ...meta } = metaOf(request);
        setMeta(request.id, { ...meta, turnStartId: max, startedAt: now(), writing: true });
        if (meta.handoverId !== undefined) db.run("UPDATE handovers SET cut_message_id = ?, updated_at = ? WHERE id = ?", max, now(), meta.handoverId);
      } else endWriting(request);
      return;
    }
    if (event.type === "background.changed") {
      if (event.count === 0 && queue.has(conversationId)) {
        p.after.push(() => busyDeferred.delete(conversationId));
        const row = activeOf(conversationId);
        if (row?.status === "ready") trySwitch(p, row);
        else if (row?.status === "queued" && row.method !== "in_session" && canClaimQueued(row, session)) p.after.push(onClaimable);
      }
      return;
    }
    if (event.type === "message.requeued" || event.type === "message.cancelled") {
      if (!queue.has(conversationId) || !stillCurrent(session)) return;
      p.after.push(() => busyDeferred.delete(conversationId));
      const row = activeOf(conversationId);
      if (row?.status === "ready" && row.from_session_id === session.id) trySwitch(p, row);
      else if (row?.status === "queued" && row.method !== "in_session" && canClaimQueued(row, session)) p.after.push(onClaimable);
      return;
    }
    if (event.type !== "turn.ended" && event.type !== "session.exited" && event.type !== "driver.error") return;
    if (
      event.type === "turn.ended" &&
      event.ok &&
      !event.interrupted &&
      session.generation > 1 &&
      hasNonCommandTurnMessage(session, event.messageIds)
    ) {
      markPreambleSeenIn(session);
    }
    if (!queue.has(conversationId) && activeOf(conversationId) === undefined &&
        (event.type !== "turn.ended" || session.usage.context < thresholdOf(session.vendor))) return;
    const request = inSessionOf(conversationId) === undefined ? undefined : requestOf(session);
    if (request !== undefined && event.type !== "driver.error") endWriting(request);
    settleInSession(p, conversationId);
    if (event.type === "driver.error") return;
    if (request !== undefined && event.type === "turn.ended" && event.ok && !event.interrupted && event.messageIds.includes(request.id)) {
      const fresh = db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ?", request.id)!;
      if (fresh.status === "replied") inSessionWritten(p, session, fresh);
      return;
    }
    if (!stillCurrent(session)) return;
    const row = activeOf(conversationId);
    if (row?.status === "ready" && row.from_session_id === session.id) {
      trySwitch(p, row);
      return;
    }
    if (row === undefined && event.type === "turn.ended") {
      if (autoAllowed(session)) insertRow(p, session, true);
      return;
    }
    if (row?.status === "queued" && row.method !== "in_session") {
      p.after.push(() => busyDeferred.delete(conversationId));
      if (canClaimQueued(row, session)) p.after.push(onClaimable);
    }
  };
  const actionFailedIn = (p: Pending, action: AnyActionRow) => {
    if (action.type !== "session.send") return;
    const message = getMessage(action.params.messageId);
    if (message !== null && message.sessionId === action.params.sessionId) settleInSession(p, message.conversationId);
  };
  const sessionPreamble = (sessionId: SessionId, options?: SessionPreambleOptions): string | null => {
    const session = getAgentSession(db, sessionId);
    if (session?.role === "worker") return sideChatSessionPreamble(db, session, findTranscript, options);
    if (session === null || session.role !== "pm" || session.conversationId === null || session.generation <= 1) return null;
    if (db.get("SELECT 1 AS x FROM session_preamble_seen WHERE session_id = ?", sessionId) !== undefined) return null;

    const hRow = db.get<HandoverDbRow>(
      "SELECT * FROM handovers WHERE to_session_id = ? AND status = 'switched' ORDER BY id DESC LIMIT 1",
      sessionId,
    );
    const renewedRow = hRow?.method === VENDOR_SWITCH_METHOD ? undefined : renewedOf(session);
    return buildBudgetedSessionPreamble({
      db,
      session,
      hRow,
      renewedRow,
      renewedMeta: renewedRow === undefined ? undefined : metaOf(renewedRow),
      rowById: rowOf,
      findTranscript,
      at: now(),
      options,
    });
  };
  const waitsForHandover = (messageId: MessageId): boolean => {
    const message = db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ?", messageId);
    if (message === undefined) return false;
    if (systemEventOf(toMessage(message))?.event === "handover.requested") {
      if (message.session_id === null) return false;
      const session = getAgentSession(db, message.session_id);
      if (session === null) return false;
      return (
        liveOf(session.id).activity !== "idle" ||
        inFlightTo(session) ||
        isSessionBusy(session.id) ||
        isSessionExclusiveHeld(session.id) ||
        hasPendingDriverEvents(session.id) ||
        hasPendingTurnCompletions(session.id)
      );
    }
    if (message.status !== "queued") return false;
    if (message.session_id !== null && isSessionExclusiveHeld(message.session_id)) return true;
    if (!queue.has(message.conversation_id)) return false;
    const row = activeOf(message.conversation_id);
    if (row === undefined || message.session_id !== row.from_session_id) return false;
    if (row.status === "ready") return (liveOf(row.from_session_id).backgroundTasks ?? 0) === 0;
    if ((row.status === "forking" || row.status === "writing") && isExclusiveRow(row)) return true;
    if (row.method !== "in_session" || row.status !== "writing") return false;
    const session = getAgentSession(db, row.from_session_id);
    const request = session === null ? undefined : requestOf(session);
    return request !== undefined && IN_FLIGHT.has(request.status!);
  };

  const onSessionQuiescent = (sessionId: SessionId): void => {
    if (queue.size === 0) return;
    const session = getAgentSession(db, sessionId);
    if (session === null || session.role !== "pm" || session.conversationId === null || !queue.has(session.conversationId)) return;
    busyDeferred.delete(session.conversationId);
    const row = activeOf(session.conversationId);
    if (row === undefined || row.from_session_id !== sessionId) return;
    if (row.status === "ready" && isQuiescent(session)) {
      write((p) => {
        const fresh = activeOf(session.conversationId!);
        if (fresh?.status === "ready" && fresh.from_session_id === sessionId) trySwitch(p, fresh);
      });
    } else if (row.status === "queued" && row.method !== "in_session" && canClaimQueued(row, session)) {
      onClaimable();
    }
  };

  const runAutoRenew = (): void => {
    if (queue.size === 0) return;
    const t = now();
    for (const conversationId of [...queue]) {
      const session = currentSession(conversationId);
      const row = activeOf(conversationId);
      if (session === null || session.role !== "pm" || session.status === "ended" || session.status === "broken") {
        if (row === undefined) dropQueued(conversationId);
        continue;
      }
      if (row === undefined) {
        if (autoAllowed(session)) write((p) => insertRow(p, session, true));
        else dropQueued(conversationId);
        continue;
      }
      const live = liveOf(session.id);
      if (row.status === "ready") {
        if (!isVendorSwitchRow(row) && row.method !== "same_session" && row.method !== FALLBACK_SWITCH_METHOD && t - (row.ready_at ?? row.updated_at) >= HANDOVER_READY_MAX_MS) write((p) => failRow(p, row, HANDOVER_REASONS.stale));
        else if (row.from_session_id === session.id && isQuiescent(session)) write((p) => trySwitch(p, row));
        continue;
      }
      if (row.method !== "in_session") {
        const exclusiveAutoReady = row.auto === 1 && isExclusiveRow(row, session) && t >= attemptsOf(session.id).until;
        if (row.status === "queued" && (busyDeferred.delete(conversationId) || exclusiveAutoReady) && canClaimQueued(row, session, t)) onClaimable();
        continue;
      }
      if (row.status === "queued") {
        if (!isQuiescent(session)) continue;
        if (row.auto === 1) {
          if (t - Math.max(row.updated_at, session.lastEventAt ?? 0) < idleMs) continue;
          if (hasPendingConversationWork(conversationId)) continue;
        }
        write((p) => requestIn(p, session, row));
        continue;
      }
      if (row.status !== "writing") continue;
      const request = requestOf(session);
      if (request === undefined || !IN_FLIGHT.has(request.status!)) continue;
      const meta = metaOf(request);
      if (request.status === "queued" && live.activity !== "idle") continue;
      const since = meta.startedAt ?? meta.requestedAt ?? request.created_at;
      if (t - since >= timeoutMs) write((p) => abandonIn(p, session, request, meta));
    }
  };

  return {
    hasActiveIn: (conversationId: ConversationId) => activeOf(conversationId) !== undefined,
    renewSession,
    cancelHandoverIn,
    switchVendorIn,
    clearVendorSwitchIn,
    waitsForHandover,
    onSessionQuiescent,
    afterDriverEvent,
    failureReasonOfTurn,
    actionFailedIn,
    userPostedIn,
    stopExclusiveIn,
    sessionPreamble,
    runAutoRenew,
    recoverAfterRestart,
    claimHandover,
    handoverForked,
    handoverWritten,
    handoverFailed,
    handoverCleaned,
    uncleanedHandovers,
  };
}
