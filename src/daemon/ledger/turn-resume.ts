import {
  SYSTEM_MESSAGE_PREFIX,
  isAgentVendor,
  systemMessageDedupeKey,
  truncateChars,
  type AgentSessionRow,
  type ConversationId,
  type MessageId,
  type PmId,
  type SessionId,
  type SystemMessageMeta,
} from "../../shared/index.ts";
import { TURN_CONTINUED_TOOLS_MAX, TURN_CONTINUED_TOOL_LINE_MAX_CHARS } from "../../shared/limits.ts";
import { ConversationNotFoundError } from "../../shared/ledger.ts";
import type { TurnId } from "../../shared/turn.ts";
import type { AgentVendor } from "../../shared/vendors.ts";
import { fail, type LedgerContext, type Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";
import type { LedgerTurnTools, TurnToolRecord } from "./turn-tools.ts";
import type { LedgerTurns, TurnRecord } from "./turns.ts";

export interface LedgerTurnResume {
  retryMessage(messageId: MessageId, vendor?: AgentVendor): { messageId: MessageId };
  continueTurn(turnId: TurnId, vendor?: AgentVendor): { messageId: MessageId };
}

export interface TurnResumeDeps {
  sessions: Pick<LedgerSessions, "currentSession" | "dropRateLimitRejection">;
  messages: Pick<LedgerMessages, "getMessage">;
  persona: Pick<LedgerPersona, "pmRow" | "assertPmNotArchived" | "editPersonaChecked">;
  turns: Pick<LedgerTurns, "turnOf" | "turnTakingInput">;
  turnTools: Pick<LedgerTurnTools, "count" | "toolsOf">;
  assertUserCanPost: (conversationId: ConversationId) => void;
  afterUserRetry?: (p: Pending, conversationId: ConversationId) => void;
}

/** Single predicate shared by retry/continue routing and automatic fallback (G4). */
export function hasTurnSideEffects(
  turn: Pick<TurnRecord, "id" | "firstOutputId">,
  turnTools: Pick<LedgerTurnTools, "count">,
): boolean {
  return turn.firstOutputId !== null || turnTools.count(turn.id) > 0;
}

function formatToolSection(heading: string, tools: readonly TurnToolRecord[], limit: number): string[] {
  if (tools.length === 0 || limit <= 0) return [];
  const omitted = Math.max(0, tools.length - limit);
  const shown = omitted > 0 ? tools.slice(-limit) : tools;
  const lines = [heading];
  if (omitted > 0) lines.push(`- （更早 ${omitted} 条已省略）`);
  for (const tool of shown) {
    const raw = (tool.summary ?? tool.name).replace(/\s+/g, " ").trim();
    lines.push(`- ${truncateChars(raw === "" ? tool.name : raw, TURN_CONTINUED_TOOL_LINE_MAX_CHARS)}`);
  }
  return lines;
}

export function formatTurnContinuedText(tools: readonly TurnToolRecord[]): string {
  const header = `${SYSTEM_MESSAGE_PREFIX}上一轮在执行中途失败，请承接已有进展继续处理，不要重复执行已完成且会产生副作用的操作。`;
  if (tools.length === 0) return header;
  const done = tools.filter((t) => t.status === "done");
  const unconfirmed = tools.filter((t) => t.status !== "done");
  const total = done.length + unconfirmed.length;
  let unconfirmedLimit = unconfirmed.length;
  let doneLimit = done.length;
  if (total > TURN_CONTINUED_TOOLS_MAX) {
    const half = Math.ceil(TURN_CONTINUED_TOOLS_MAX / 2);
    unconfirmedLimit = Math.min(unconfirmed.length, Math.max(half, TURN_CONTINUED_TOOLS_MAX - done.length));
    doneLimit = Math.min(done.length, TURN_CONTINUED_TOOLS_MAX - unconfirmedLimit);
  }
  const sections = [
    ...formatToolSection("已完成工具：", done, doneLimit),
    ...formatToolSection("状态未确认工具（请先核查实际结果再决定是否重做）：", unconfirmed, unconfirmedLimit),
  ];
  return sections.length === 0 ? header : `${header}\n\n${sections.join("\n")}`;
}

export function createLedgerTurnResume(ctx: LedgerContext, deps: TurnResumeDeps): LedgerTurnResume {
  const { db, now, write, enqueue } = ctx;
  const { sessions, messages, persona, turns, turnTools, assertUserCanPost, afterUserRetry } = deps;

  const conversationExists = (id: ConversationId) =>
    db.get("SELECT 1 AS x FROM conversations WHERE id = ? AND kind != 'project_group'", id) !== undefined;

  const isPmConversation = (id: ConversationId) =>
    db.get<{ pm_id: number | null }>("SELECT pm_id FROM conversations WHERE id = ? AND kind = 'pm'", id);

  const assertSwitchTargetIn = (conversationId: ConversationId, session: AgentSessionRow, vendor: AgentVendor): PmId => {
    if (!isAgentVendor(vendor)) throw fail("invalid", `不支持的厂商：${String(vendor)}`);
    const conv = isPmConversation(conversationId);
    if (conv === undefined || conv.pm_id === null || session.role !== "pm" || session.pmId !== conv.pm_id) {
      throw fail("conflict", "只有项目经理对话支持切换厂商续跑");
    }
    const pm = persona.pmRow(conv.pm_id);
    if (pm === null) throw fail("conflict", "找不到对应的项目经理");
    persona.assertPmNotArchived(pm.id);
    if (vendor === pm.vendor || vendor === session.vendor) {
      throw fail("conflict", "目标厂商不能与当前厂商相同");
    }
    if (!ctx.vendorModelHealth(vendor, null).healthy) {
      throw fail("conflict", "目标厂商当前不可用或额度已耗尽");
    }
    return pm.id;
  };

  const requeueMessageIn = (p: Pending, sessionId: SessionId, messageId: MessageId, source: "user" | "system"): void => {
    const executionId = ctx.workerExit?.admit(p, sessionId);
    db.run(
      "UPDATE messages SET status = 'queued', failure_reason = NULL, meta = json_remove(meta, '$.deliveryConfirmed'), session_id = ?, updated_at = ? WHERE id = ?",
      sessionId,
      now(),
      messageId,
    );
    ctx.workerExit?.gate.tagInput(sessionId, messageId, executionId);
    sessions.dropRateLimitRejection(p, sessionId);
    enqueue(p, { type: "session.send", params: { sessionId, messageId, source, executionId } });
    p.changes.push({ type: "message.updated", data: { message: messages.getMessage(messageId)! } });
  };

  const retryMessage = (messageId: MessageId, vendor?: AgentVendor): { messageId: MessageId } =>
    write((p) => {
      const message = messages.getMessage(messageId);
      if (message === null || !conversationExists(message.conversationId)) {
        throw fail("not_found", `没有编号 ${messageId} 的消息`);
      }
      if (message.sender !== "user") throw fail("conflict", "只能重试自己发的消息");
      if (message.status !== "failed") throw fail("conflict", "只有发送失败的消息能重试");
      assertUserCanPost(message.conversationId);
      const session = sessions.currentSession(message.conversationId);
      if (session === null) throw new Error(`conversation ${message.conversationId} has no agent session`);
      if (vendor === undefined) {
        requeueMessageIn(p, session.id, messageId, "user");
        afterUserRetry?.(p, message.conversationId);
        return { messageId };
      }
      const pmId = assertSwitchTargetIn(message.conversationId, session, vendor);
      const turn = turns.turnTakingInput(messageId);
      if (turn !== null && hasTurnSideEffects(turn, turnTools)) {
        throw fail("conflict", "这一轮已有产出或工具调用，请改用续跑");
      }
      // Re-queue onto the old session first so switchIn carries this message in strict FIFO order.
      requeueMessageIn(p, session.id, messageId, "user");
      persona.editPersonaChecked(p, pmId, { vendor }, { actor: "user" });
      return { messageId };
    });

  const continueTurn = (turnId: TurnId, vendor?: AgentVendor): { messageId: MessageId } =>
    write((p) => {
      const turn = turns.turnOf(turnId);
      if (turn === null) throw fail("not_found", `没有编号 ${turnId} 的轮次`);
      if (!conversationExists(turn.conversationId)) throw new ConversationNotFoundError(turn.conversationId);
      const conv = isPmConversation(turn.conversationId);
      if (conv === undefined || conv.pm_id === null) throw fail("conflict", "只有项目经理对话支持续跑失败轮次");
      persona.assertPmNotArchived(conv.pm_id);
      if (turn.status !== "ended" || turn.outcome !== "failed") throw fail("conflict", "只能续跑已失败的轮次");
      const latest = db.get<{ id: TurnId; status: string; outcome: string | null }>(
        "SELECT id, status, outcome FROM turns WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
        turn.conversationId,
      );
      if (latest?.status !== "ended" || latest.outcome !== "failed") throw fail("conflict", "对话最后一轮没有失败，无需续跑");
      const anchor = db.get<{ id: TurnId }>(
        "SELECT id FROM turns WHERE conversation_id = ? AND first_output_id IS NOT NULL ORDER BY id DESC LIMIT 1",
        turn.conversationId,
      );
      if (anchor?.id !== turn.id) throw fail("conflict", "只能续跑对话里最后一个有产出的轮次");
      const session = sessions.currentSession(turn.conversationId);
      if (session === null || session.role !== "pm" || session.pmId !== conv.pm_id) {
        throw fail("conflict", "项目经理没有可用会话");
      }
      if (vendor !== undefined) assertSwitchTargetIn(turn.conversationId, session, vendor);

      const meta: SystemMessageMeta = { event: "turn.continued", sessionId: session.id, turnId: turn.id };
      const key = systemMessageDedupeKey(turn.conversationId, meta);
      const existingForTurn = db.get<MessageDbRow>("SELECT * FROM messages WHERE dedupe_key = ?", key);

      let messageId: MessageId;
      if (existingForTurn !== undefined) {
        if (existingForTurn.status !== "failed") throw fail("conflict", "这一轮已在续跑或已完成");
        if (
          db.get("SELECT 1 FROM turns WHERE conversation_id = ? AND id > ? AND (status != 'ended' OR outcome IS NOT 'failed') LIMIT 1", turn.conversationId, turn.id) !== undefined ||
          db.get("SELECT 1 FROM messages WHERE conversation_id = ? AND id > ? AND sender = 'user' LIMIT 1", turn.conversationId, existingForTurn.id) !== undefined
        ) {
          throw fail("conflict", "这一轮已被后续对话取代，无法续跑");
        }
        requeueMessageIn(p, session.id, existingForTurn.id, "system");
        messageId = existingForTurn.id;
      } else {
        if (latest.id !== turn.id) throw fail("conflict", "这一轮已被后续对话取代，无法续跑");
        const text = formatTurnContinuedText(turnTools.toolsOf(turn.id));
        const t = now();
        const row = db.get<MessageDbRow>(
          `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
           VALUES (?, ?, 'system', 'text', ?, ?, ?, 'queued', ?, ?) RETURNING *`,
          turn.conversationId,
          session.id,
          text,
          JSON.stringify(meta),
          key,
          t,
          t,
        )!;
        sessions.dropRateLimitRejection(p, session.id);
        enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: row.id, source: "system" } });
        p.changes.push({ type: "message.created", data: { message: toMessage(row) } });
        messageId = row.id;
      }

      if (vendor !== undefined) persona.editPersonaChecked(p, conv.pm_id, { vendor }, { actor: "user" });
      else afterUserRetry?.(p, turn.conversationId);
      return { messageId };
    });

  return { retryMessage, continueTurn };
}
