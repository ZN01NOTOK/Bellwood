import { collectPmContextSnapshot, livePmContext } from "./pm-context-snapshot.ts";
import { agentTextOf } from "../../shared/attachments.ts";
import { workerEventOf, type AgentSessionRow, type ConversationId,  type MessageId, type SessionId } from "../../shared/domain.ts";
import type { SessionPreambleOptions } from "../../shared/driver.ts";
import type { HandoverId } from "../../shared/handover.ts";
import {
  HANDOVER_RECENT_CHARS,
  HANDOVER_RECENT_MAX_BYTES,
  HANDOVER_USER_WORDS_CHARS,
  HANDOVER_USER_WORDS_ENTRY_MAX_CHARS,
  VENDOR_SWITCH_CONTEXT_MAX_BYTES,
} from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { isRewoundMessage } from "../../shared/rewind.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { workerLineText } from "../../shared/worker.ts";
import { getAgentSession, type Db } from "../store/index.ts";
import {
  assembleBudgetedPreamble,
  computePreambleByteBudget,
  fitLegacyPreambleToBudget,
  type PreambleBudgetOptions,
} from "./handover-budget.ts";
import {
  pickRecent,
  pickUserWordsEntriesNewestFirst,
  recentEntriesNewestFirst,
  type RecentMessage,
} from "./handover-recent.ts";
import { HANDOVER_FALLBACK_STALE_HINT, HANDOVER_STALE_HINT, sessionPreambleHeader } from "./handover-text.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import {
  VENDOR_SWITCH_ANCHOR_HINT,
  VENDOR_SWITCH_TRUNCATED_HINT,
  describeGenerationTranscripts,
  formatPmAgentText,
  vendorSwitchPreambleHeader,
  type TranscriptLookup,
} from "./vendor-switch-context.ts";

export interface HandoverPreambleRow {
  id: HandoverId;
  conversation_id: ConversationId;
  from_session_id: SessionId;
  to_session_id: SessionId | null;
  auto: number;
  method: string | null;
  cut_message_id: MessageId | null;
  text: string | null;
  preamble: string | null;
  skills_section: string | null;
}

export interface RenewedMessageMeta {
  handoverId?: HandoverId;
  fromSessionId?: SessionId;
  auto?: boolean;
  turnStartId?: number;
  seen?: boolean;
}

const NOT_HANDOVER_TURN = "COALESCE(json_extract(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.handover'), 0) != 1";
const USER_WORDS_HEADING = "## 用户历代原话（按时间顺序，保留原话）";
const USER_WORDS_TRUNCATED_HINT = "（注：更早的用户原话已按消息预算省略，以下为离当前最近的用户原话）";
const RECENT_PAGE = 100;

export function* recentRowsOf(
  db: Db,
  conversationId: ConversationId,
  upTo = Number.MAX_SAFE_INTEGER - 1,
  excludeSessionId?: SessionId,
  senderOnly?: "user",
): Generator<RecentMessage> {
  const senderFilter =
    senderOnly === "user"
      ? "m.sender = 'user' AND m.status IN ('replied', 'failed', 'stopped')"
      : `((m.sender = 'agent' AND ${NOT_HANDOVER_TURN}) OR (m.sender = 'user' AND m.status IN ('replied', 'failed', 'stopped')))`;
  let before = upTo + 1;
  for (;;) {
    const rows =
      excludeSessionId === undefined
        ? db.all<MessageDbRow & { generation: number | null }>(
            `SELECT m.*, s.generation AS generation FROM messages m LEFT JOIN agent_sessions s ON s.id = m.session_id
             WHERE m.conversation_id = ? AND m.id < ? AND m.kind = 'text'
               AND ${senderFilter}
             ORDER BY m.id DESC LIMIT ?`,
            conversationId,
            before,
            RECENT_PAGE,
          )
        : db.all<MessageDbRow & { generation: number | null }>(
            `SELECT m.*, s.generation AS generation FROM messages m LEFT JOIN agent_sessions s ON s.id = m.session_id
             WHERE m.conversation_id = ? AND m.id < ? AND m.kind = 'text'
               AND (m.session_id IS NULL OR m.session_id != ?)
               AND ${senderFilter}
             ORDER BY m.id DESC LIMIT ?`,
            conversationId,
            before,
            excludeSessionId,
            RECENT_PAGE,
          );
    for (const row of rows) {
      const msg = toMessage(row);
      if (isRewoundMessage(msg)) continue;
      const isUser = msg.sender === "user";
      yield {
        id: row.id,
        sender: isUser ? "user" : "agent",
        text: isUser ? agentTextOf(msg) : formatPmAgentText(msg, db),
        generation: row.generation ?? 1,
        createdAt: row.created_at,
      };
    }
    if (rows.length < RECENT_PAGE) return;
    before = rows.at(-1)!.id;
  }
}

function reportsAfterOf(db: Db, conversationId: ConversationId, cut: MessageId): string[] {
  return db
    .all<MessageDbRow & { ordinary: number }>(
      `SELECT m.*, ${ordinaryWorkerSql} ordinary FROM messages m LEFT JOIN workers w ON w.id=m.worker_id
        WHERE m.conversation_id=? AND m.id>? AND m.kind='worker' AND m.status IS NOT NULL AND m.status!='queued' ORDER BY m.id`,
      conversationId,
      cut,
    )
    .flatMap((row) => {
      const meta = workerEventOf(toMessage(row));
      if (meta === null) return [];
      const natural = !!row.ordinary && meta.status === "unformatted" && !meta.reviewFact;
      const line = workerLineText({ ...meta, natural, summary: null }).replace(/^Worker/, "");
      const where = `${HUB_COMMAND} worker show ${meta.workerId}${meta.event === "report" ? " --report" : ""}`;
      return [`- #${meta.workerId}${line}，全文 \`${where}\``];
    });
}

export function buildBudgetedSessionPreamble(input: {
  db: Db;
  session: AgentSessionRow;
  hRow: HandoverPreambleRow | undefined;
  renewedRow: MessageDbRow | undefined;
  renewedMeta: RenewedMessageMeta | undefined;
  rowById: (id: HandoverId) => HandoverPreambleRow | undefined;
  findTranscript: TranscriptLookup;
  at: number;
  options?: SessionPreambleOptions;
}): string | null {
  const { db, session, hRow, renewedRow, renewedMeta, rowById, findTranscript, at, options } = input;
  if (session.conversationId === null) return null;

  const budgetOpts: PreambleBudgetOptions = {
    vendor: session.vendor,
    ...(options?.reservedBytes !== undefined ? { reservedBytes: options.reservedBytes } : {}),
  };

  if (hRow !== undefined && hRow.method === "vendor_switch") {
    const { anchor, historyEntriesNewestFirst, priorSessions, pendingAsksText, agendaText } = collectPmContextSnapshot(db, {
      pmId: session.pmId!, pmConversationId: session.conversationId, targetSessionId: session.id, at, findTranscript,
      maxHistoryBytes: Math.min(VENDOR_SWITCH_CONTEXT_MAX_BYTES, computePreambleByteBudget(session.vendor, options?.reservedBytes)),
    });
    const fromSession = getAgentSession(db, hRow.from_session_id);
    return assembleBudgetedPreamble(
      {
        header: vendorSwitchPreambleHeader({
          fromVendor: fromSession?.vendor ?? session.vendor,
          toVendor: session.vendor,
          hasSkills: hRow.skills_section !== null,
          transcriptSummary: describeGenerationTranscripts(priorSessions, findTranscript),
        }),
        skillsIndex: hRow.skills_section,
        summaryHeading: "## 本代起点摘要（上次会话换代时保存的背景）",
        summaryBody: anchor.summaryText !== null && anchor.summaryText.trim() !== "" ? `${VENDOR_SWITCH_ANCHOR_HINT}\n\n${anchor.summaryText}` : null,
        historyHeading: "## 本代完整对话与 Worker 汇报记录",
        historyEntriesNewestFirst,
        historyEmptyText: "（本代尚无历史消息）",
        historyTruncatedHint: VENDOR_SWITCH_TRUNCATED_HINT,
        pendingAsksSection: pendingAsksText,
        agendaSection: agendaText,
      },
      { ...budgetOpts, historyMaxBytes: VENDOR_SWITCH_CONTEXT_MAX_BYTES },
    ).text;
  }

  if (renewedRow === undefined || renewedRow.status !== null || renewedMeta?.seen === true) return null;
  const { pendingAsksText, agendaText } = livePmContext(db, session.pmId, at);
  const handoverRow = hRow ?? (renewedMeta?.handoverId !== undefined ? rowById(renewedMeta.handoverId) : undefined);
  if (handoverRow?.preamble != null) {
    const live = agendaText === null ? [pendingAsksText] : [pendingAsksText, agendaText];
    return fitLegacyPreambleToBudget(handoverRow.preamble, live, budgetOpts).text;
  }

  const fromSession =
    handoverRow !== undefined
      ? getAgentSession(db, handoverRow.from_session_id)
      : renewedMeta?.fromSessionId === undefined
        ? null
        : getAgentSession(db, renewedMeta.fromSessionId);
  const cut = handoverRow !== undefined ? (handoverRow.cut_message_id ?? 0) : (renewedMeta?.turnStartId ?? renewedRow.id);
  const upTo = handoverRow !== undefined ? Number.MAX_SAFE_INTEGER - 1 : cut;
  const { picked, omittedId } = pickRecent(recentRowsOf(db, session.conversationId, upTo, session.id), cut, HANDOVER_RECENT_CHARS);
  const userWordsEntriesNewestFirst = pickUserWordsEntriesNewestFirst(
    recentRowsOf(db, session.conversationId, (picked[0]?.id ?? (upTo + 1)) - 1, session.id, "user"),
    HANDOVER_USER_WORDS_CHARS,
    HANDOVER_USER_WORDS_ENTRY_MAX_CHARS,
  );
  const history = recentEntriesNewestFirst(picked);
  if (omittedId !== undefined) history.push(`（更早的消息已省略，回查用 \`${HUB_COMMAND} search --at ${omittedId}\`）`);
  const handoverText = handoverRow?.text ?? renewedRow.text;
  const skills = handoverRow?.skills_section ?? null;
  const transcriptPath =
    fromSession === null
      ? null
      : findTranscript({ vendor: fromSession.vendor, vendorSessionId: fromSession.vendorSessionId, cwd: fromSession.cwd });
  return assembleBudgetedPreamble(
    {
      header: sessionPreambleHeader({
        auto: handoverRow !== undefined ? handoverRow.auto === 1 : renewedMeta?.auto === true,
        hasSkills: skills !== null,
        transcriptPath,
        fromVendor: fromSession?.vendor,
        toVendor: session.vendor,
      }),
      skillsIndex: skills,
      summaryHeading: "## 交接",
      summaryBody:
        handoverText.trim() === ""
          ? "（上一个会话没有写交接）"
          : `${handoverRow?.method === "fallback" ? HANDOVER_FALLBACK_STALE_HINT : HANDOVER_STALE_HINT}\n\n${handoverText}`,
      userWordsHeading: USER_WORDS_HEADING,
      userWordsEntriesNewestFirst,
      userWordsTruncatedHint: USER_WORDS_TRUNCATED_HINT,
      historyHeading: "## 最近的原话",
      historyEntriesNewestFirst: history,
      historyEmptyText: "（没有）",
      historyTruncatedHint: "（注：更早的原话已按消息预算省略，以下为离当前最近的内容）",
      reportsHeading: "## 交接之后到的 Worker 汇报（交接里没有，只列目录）",
      reports: handoverRow !== undefined ? reportsAfterOf(db, session.conversationId, cut) : [],
      pendingAsksSection: pendingAsksText,
      agendaSection: agendaText,
    },
    { ...budgetOpts, historyMaxBytes: HANDOVER_RECENT_MAX_BYTES },
  ).text;
}
