import { SIDE_CHAT_PREAMBLE_MAX_BYTES, SIDE_CHAT_RUNNING_TURN_PREVIEW_CHARS, VENDOR_SWITCH_TRANSCRIPTS_MAX } from "../../shared/limits.ts";
import { pendingAsksSection } from "../../shared/pending-asks.ts";
import { preambleAgendaSection } from "../../shared/pm-agenda.ts";
import { pendingAsksOfPm } from "./pending-asks.ts";
import { pmAgendaOf } from "./pm-agenda.ts";
import { PROCESS_MESSAGE_KINDS_SQL } from "./checklist.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import { collectGenerationEntriesNewestFirst, VENDOR_SWITCH_TRUNCATED_HINT } from "./vendor-switch-context.ts";
import { assembleBudgetedPreamble, computePreambleByteBudget, type HistoryEntry } from "./handover-budget.ts";
import type { AgentSessionRow, ConversationId, Message, MessageId, PmId, SessionId } from "../../shared/domain.ts";
import type { SessionPreambleOptions } from "../../shared/driver.ts";
import type { Db } from "../store/index.ts";
import type { GenerationAnchor, PriorSessionTranscriptRef, TranscriptLookup } from "./vendor-switch-context.ts";

const RECENT_PAGE = 100;

export interface RunningTurnSummary {
  turnId: number;
  inputPreview: string;
  lastToolName: string | null;
}

export interface PmContextSnapshotInput {
  pmId: PmId;
  pmConversationId: ConversationId;
  upToMessageId?: MessageId | null;
  targetSessionId: SessionId;
  sourceSessionId?: SessionId | null;
  maxHistoryBytes: number;
  findTranscript: TranscriptLookup;
  at: number;
}

export interface PmContextSnapshotResult {
  anchor: GenerationAnchor;
  historyEntriesNewestFirst: HistoryEntry[];
  historyTruncated: boolean;
  priorSessions: PriorSessionTranscriptRef[];
  pendingAsksText: string;
  agendaText: string | null;
  runningTurn: RunningTurnSummary | null;
}

export interface SideChatPreambleInput {
  session: AgentSessionRow;
  pmId: PmId;
  pmConversationId: ConversationId;
  sourceSessionId: SessionId | null;
  forkCutMessageId: MessageId;
  findTranscript: TranscriptLookup;
  at: number;
  options?: SessionPreambleOptions;
}

export function generationAnchorOfDb(db: Db, conversationId: ConversationId, upTo: number, targetSessionId: SessionId): GenerationAnchor {
  const row = db.get<{ text: string; cut_message_id: number | null; to_session_id: number | null }>(
    `SELECT text, cut_message_id, to_session_id
       FROM handovers
      WHERE conversation_id = ?
        AND coalesce(cut_message_id, 0) <= ? AND coalesce(to_session_id, 0) <= ?
        AND status = 'switched'
        AND (method IS NULL OR method NOT IN ('direct', 'vendor_switch', 'fallback'))
        AND text IS NOT NULL
        AND trim(text) != ''
      ORDER BY id DESC
      LIMIT 1`,
    conversationId, upTo, targetSessionId,
  );
  if (row !== undefined) {
    return { summaryText: row.text, cutMessageId: row.cut_message_id ?? 0, startSessionId: row.to_session_id ?? 0 };
  }
  const msg = db.get<{ id: number; text: string; session_id: number | null }>(
    `SELECT m.id, m.text,
            CASE WHEN json_valid(m.meta) THEN CAST(json_extract(m.meta, '$.sessionId') AS INTEGER) END AS session_id
       FROM messages m
      WHERE m.conversation_id = ? AND m.id <= ?
        AND m.sender = 'system' AND m.kind = 'text'
        AND CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.event') = 'session.renewed' ELSE 0 END
        AND trim(m.text) != ''
        AND NOT EXISTS (
              SELECT 1 FROM handovers h
               WHERE h.id = CASE WHEN json_valid(m.meta) THEN CAST(json_extract(m.meta, '$.handoverId') AS INTEGER) END
                 AND h.method IN ('direct', 'vendor_switch', 'fallback')
            )
      ORDER BY m.id DESC
      LIMIT 1`,
    conversationId, upTo,
  );
  if (msg !== undefined) {
    return { summaryText: msg.text, cutMessageId: msg.id, startSessionId: msg.session_id ?? 0 };
  }
  return { summaryText: null, cutMessageId: 0, startSessionId: 0 };
}

function* generationMessagesNewestFirstOf(
  db: Db,
  conversationId: ConversationId,
  cutMessageId: MessageId,
  targetSessionId: SessionId,
  upTo: number,
): Generator<Message> {
  let before = upTo + 1;
  for (;;) {
    const page = db.all<MessageDbRow>(
      `SELECT * FROM messages
        WHERE conversation_id = ? AND id > ? AND id < ? AND kind NOT IN ${PROCESS_MESSAGE_KINDS_SQL}
          AND NOT (session_id = ? AND sender IN ('user', 'agent'))
        ORDER BY id DESC
        LIMIT ?`,
      conversationId,
      cutMessageId,
      before,
      targetSessionId,
      RECENT_PAGE,
    );
    for (const row of page) yield toMessage(row);
    if (page.length < RECENT_PAGE) return;
    before = page.at(-1)!.id;
  }
}

function priorGenerationSessionsOfDb(
  db: Db,
  conversationId: ConversationId,
  startSessionId: SessionId,
  beforeSessionId: SessionId,
): PriorSessionTranscriptRef[] {
  return db
    .all<{ id: number; vendor: string; vendor_session_id: string; cwd: string }>(
      `SELECT s.id, s.vendor, s.vendor_session_id, s.cwd
         FROM agent_sessions s
        WHERE s.conversation_id = ?
          AND s.id >= ?
          AND s.id < ?
          AND (
            s.has_completed_turn = 1
            OR EXISTS (
              SELECT 1 FROM messages m
               WHERE m.session_id = s.id
                 AND (m.sender = 'agent' OR m.status IN ('replied', 'failed', 'stopped'))
            )
          )
        ORDER BY s.id DESC
        LIMIT ?`,
      conversationId,
      startSessionId,
      beforeSessionId,
      VENDOR_SWITCH_TRANSCRIPTS_MAX,
    )
    .map((r) => ({ id: r.id, vendor: r.vendor, vendorSessionId: r.vendor_session_id, cwd: r.cwd }));
}

export function livePmContext(db: Db, pmId: PmId | null, at: number) {
  const pendingAsksText = `## 在等用户的提问卡（账本实时状态）\n\n${pendingAsksSection(pmId === null ? [] : pendingAsksOfPm(db, pmId), at)}`;
  let agendaText: string | null = null;
  if (pmId !== null) {
    const agenda = pmAgendaOf(db, pmId, at);
    if (agenda.graphs.length > 0 || agenda.outside.length > 0 || agenda.userCards > 0) {
      agendaText = preambleAgendaSection(agenda, at);
    }
  }
  return { pendingAsksText, agendaText };
}
export function runningTurnSummaryOf(db: Db, sessionId: SessionId, at = Date.now(), upTo = Number.MAX_SAFE_INTEGER): RunningTurnSummary | null {
  return db.get<RunningTurnSummary>(`SELECT t.id AS turnId, coalesce((SELECT CASE
      WHEN length(m.text) > ? OR json_array_length(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.attachments') > 0
      THEN '（输入已省略，消息 #' || m.id || '）' ELSE m.text END FROM turn_inputs i JOIN messages m ON m.id = i.message_id
    WHERE i.turn_id = t.id AND m.id <= ? AND (m.sender != 'user' OR json_type(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.rewound') IS NOT 'true') ORDER BY i.message_id LIMIT 1), '') AS inputPreview,
    (SELECT name FROM turn_tools WHERE turn_id = t.id AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1) AS lastToolName
    FROM turns t WHERE t.session_id = ? AND t.started_at <= ? AND (t.ended_at IS NULL OR t.ended_at > ?) ORDER BY t.id DESC LIMIT 1`,
    SIDE_CHAT_RUNNING_TURN_PREVIEW_CHARS, upTo, at, sessionId, at, at) ?? null;
}

export function collectPmContextSnapshot(db: Db, input: PmContextSnapshotInput): PmContextSnapshotResult {
  const { pmConversationId, targetSessionId, pmId } = input;
  const upTo = input.upToMessageId ?? Number.MAX_SAFE_INTEGER - 1;
  const anchor = generationAnchorOfDb(db, pmConversationId, upTo, input.sourceSessionId ?? targetSessionId);
  const history = collectGenerationEntriesNewestFirst(generationMessagesNewestFirstOf(db, pmConversationId, anchor.cutMessageId, targetSessionId,
    upTo), { db, targetSessionId, maxBytes: Math.max(input.maxHistoryBytes, 0),
      ...(input.upToMessageId != null ? { forkCut: input.upToMessageId } : {}) });
  return { anchor, historyEntriesNewestFirst: history.entries, historyTruncated: history.truncated,
    priorSessions: priorGenerationSessionsOfDb(db, pmConversationId, anchor.startSessionId, targetSessionId),
    ...livePmContext(db, pmId, input.at), runningTurn: input.sourceSessionId ? runningTurnSummaryOf(db, input.sourceSessionId, input.at, upTo) : null };
}

export function buildSideChatPreamble(db: Db, input: SideChatPreambleInput): string | null {
  const { session, pmId, pmConversationId, sourceSessionId, forkCutMessageId, findTranscript, at, options } = input;
  const maxHistoryBytes = Math.min(SIDE_CHAT_PREAMBLE_MAX_BYTES, computePreambleByteBudget(session.vendor, options?.reservedBytes));
  const snap = collectPmContextSnapshot(db, { pmId, pmConversationId, targetSessionId: session.id, sourceSessionId,
    upToMessageId: forkCutMessageId, maxHistoryBytes, findTranscript, at });
  const running = snap.runningTurn;
  const header = "这是主对话分叉时的项目背景。";
  const withTurn = running ? `${header}\n当前轮次：${running.inputPreview} ${running.lastToolName ?? ""}` : header;
  return assembleBudgetedPreamble({
    header: Buffer.byteLength(withTurn) <= maxHistoryBytes ? withTurn : header,
    skillsIndex: null, summaryHeading: "本代起点", summaryBody: snap.anchor.summaryText, historyHeading: "分叉前对话",
    historyEntriesNewestFirst: snap.historyEntriesNewestFirst, historyEmptyText: "暂无对话", historyTruncatedHint: VENDOR_SWITCH_TRUNCATED_HINT,
    pendingAsksSection: snap.pendingAsksText, agendaSection: snap.agendaText,
  }, { vendor: session.vendor, historyMaxBytes: maxHistoryBytes, ...options, maxSingleMessageBytes: maxHistoryBytes + (options?.reservedBytes ?? 0) }).text;
}

export function sideChatSessionPreamble(db: Db, session: AgentSessionRow, findTranscript: TranscriptLookup, options?: SessionPreambleOptions) {
  if (session.hasCompletedTurn || db.get("SELECT 1 FROM session_preamble_seen WHERE session_id = ?", session.id)) return null;
  const source = db.get<Pick<SideChatPreambleInput, "pmId" | "pmConversationId" | "sourceSessionId" | "forkCutMessageId" | "at">>(
    `SELECT s.pm_id AS pmId, w.pm_conversation_id AS pmConversationId, s.source_session_id AS sourceSessionId, s.fork_cut_message_id AS forkCutMessageId, s.created_at AS at
      FROM worker_side_chats s JOIN workers w ON w.id = s.worker_id WHERE s.worker_id = ?`, session.workerId);
  return source ? buildSideChatPreamble(db, { session, ...source, findTranscript, options }) : null;
}
