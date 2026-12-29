import { APP_APPROVAL_SETTLED_LABELS } from "../../shared/app-approval.ts";
import { splitAgentText } from "../../shared/attachments.ts";
import type { AskMeta, Message, MessageId } from "../../shared/domain.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { Db } from "../store/index.ts";
import { readRouterItem, resolveWakeupRef } from "./router.ts";
import { systemWakeupKey } from "./system-wakeups.ts";

// Feishu collaborators can answer step cards, but the recorded display name cannot prove ownership.
export function stepSource(by: "user" | "pm", clientId?: string): "pm" | "user" | "unknown" {
  if (by === "pm") return "pm";
  return by === "user" && clientId && !clientId.startsWith("feishu:") ? "user" : "unknown";
}

function decisionOf(db: Db, message: Message) {
  const row = db.get<{ id: number }>(
    `SELECT i.id FROM router_items i JOIN conversations c ON c.id = i.conversation_id AND c.pm_id = i.pm_id
      WHERE i.ask_message_id = ? AND i.conversation_id = ? AND i.kind = 'decision' ORDER BY i.id DESC LIMIT 1`,
    message.id, message.conversationId,
  );
  const item = row && readRouterItem(db, row.id);
  return item?.kind === "decision" ? item : null;
}

function approvalStatus(db: Db | undefined, message: Message, ask: AskMeta): string {
  const ref = (ask.appApprovalRef ?? ask.sandboxApprovalRef)!;
  const table = ask.appApprovalRef ? "worker_app_approvals" : "worker_sandbox_approvals";
  const row = db?.get<{ status: string }>(
    `SELECT status FROM ${table} WHERE id = ? AND worker_id = ? AND conversation_id = ? AND message_id = ?`,
    ref.approvalId, ref.workerId, message.conversationId, message.id,
  );
  return approvalStatusLabel(ask, row?.status);
}

export const approvalLabels = {
  revoked: "授权已撤销",
  expired: "已过期",
  closed: "已关闭",
  denied: "已拒绝",
  allowed: "仅本次运行已批准",
  pending: "待用户确认",
  unknown: "授权状态未知",
} as const;

export function approvalStatusLabel(ask: AskMeta, status?: string): string {
  if (ask.appApprovalRef && ask.chosenOption === APP_APPROVAL_SETTLED_LABELS.revoked) return approvalLabels.revoked;
  if (status === "expired") return approvalLabels.expired;
  if (ask.closed) return approvalLabels.closed;
  if (status === "revoked") return approvalLabels.revoked;
  if (status === "denied" || status === "rejected") return approvalLabels.denied;
  if (status === "approved" || status === "allowed") return approvalLabels.allowed;
  return status === "pending" ? approvalLabels.pending : approvalLabels.unknown;
}

const UNKNOWN_AT_FORK = "分叉时状态未知";

export function askHistoryStatus(message: Message, ask: AskMeta, db?: Db, forkCut?: MessageId): string {
  if (ask.appApprovalRef || ask.sandboxApprovalRef) return forkCut === undefined ? approvalStatus(db, message, ask) : UNKNOWN_AT_FORK;
  if (ask.closed) return forkCut === undefined ? "已关闭" : UNKNOWN_AT_FORK;
  const item = db && !ask.gateRef && !ask.blockerRef ? decisionOf(db, message) : null;
  const resolution = item?.status === "resolved" ? item.resolution : null;
  if (forkCut !== undefined) {
    if (!ask.answered && !ask.answerNote && !ask.chosenOption && (!item || item.status === "pending")) return "待用户确认";
    // Only the resolution wakeup is ordered against the fork, mutable card rows have no historical version.
    if (!item || !resolution?.clientId) return UNKNOWN_AT_FORK;
    const key = systemWakeupKey(message.conversationId, "router", resolveWakeupRef(item.id, resolution.clientId));
    if (!db?.get("SELECT 1 FROM messages WHERE dedupe_key = ? AND conversation_id = ? AND id > ? AND id <= ?",
      key, message.conversationId, message.id, forkCut)) return UNKNOWN_AT_FORK;
  }
  if (item?.status === "superseded") return "已关闭";
  const choice = resolution ? resolution.chosenOption : ask.chosenOption;
  const note = forkCut === undefined ? resolution?.note || ask.answerNote : resolution?.note;
  if (!ask.answered && item?.status !== "resolved") return choice || note ? "状态未知" : "待用户确认";
  if (typeof note !== "string" || !note.trim()) return choice ? `已选「${choice}」` : "已结束，回答内容未知";

  const { text, attachments } = splitAgentText(note);
  const extra = attachments.length === 0 ? "补充说明" : text ? "补充说明和附件" : "附件";
  const ref = ask.gateRef ? `--message ${message.id}` : item?.status === "resolved" && resolution?.note === note ? item.id : null;
  const source = ref === null ? `消息 #${message.id}，详情不可查` : `先查 \`${HUB_COMMAND} ask show ${ref}\``;
  const answer = choice ? `已选「${choice}」` : "已回答，未选择选项";
  return `有${extra}，${source}；${answer}`;
}
