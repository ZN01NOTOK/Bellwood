import { APP_APPROVAL_SETTLED_LABELS } from "../../shared/app-approval.ts";
import { splitAgentText } from "../../shared/attachments.ts";
import type { AskMeta, Message } from "../../shared/domain.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { Db } from "../store/index.ts";
import { readRouterItem } from "./router.ts";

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
  if (ask.appApprovalRef && ask.chosenOption === APP_APPROVAL_SETTLED_LABELS.revoked) return "授权已撤销";
  if (row?.status === "expired") return "已过期";
  if (ask.closed) return "已关闭";
  if (row?.status === "revoked") return "授权已撤销";
  if (row?.status === "denied" || row?.status === "rejected") return "已拒绝";
  if (row?.status === "approved" || row?.status === "allowed") return "仅本次运行已批准";
  return row?.status === "pending" ? "待用户确认" : "授权状态未知";
}

export function askHistoryStatus(message: Message, ask: AskMeta, db?: Db): string {
  if (ask.appApprovalRef || ask.sandboxApprovalRef) return approvalStatus(db, message, ask);
  if (ask.closed) return "已关闭";
  const item = db && !ask.gateRef && !ask.blockerRef ? decisionOf(db, message) : null;
  if (item?.status === "superseded") return "已关闭";
  const resolution = item?.status === "resolved" ? item.resolution : null;
  const choice = resolution ? resolution.chosenOption : ask.chosenOption;
  const note = resolution?.note || ask.answerNote;
  if (!ask.answered && item?.status !== "resolved") return choice || note ? "状态未知" : "待用户确认";
  if (typeof note !== "string" || !note.trim()) return choice ? `已选「${choice}」` : "已结束，回答内容未知";

  const { text, attachments } = splitAgentText(note);
  const extra = attachments.length === 0 ? "补充说明" : text ? "补充说明和附件" : "附件";
  const ref = ask.gateRef ? `--message ${message.id}` : item?.status === "resolved" && resolution?.note === note ? item.id : null;
  const source = ref === null ? `消息 #${message.id}，详情不可查` : `先查 \`${HUB_COMMAND} ask show ${ref}\``;
  const answer = choice ? `已选「${choice}」` : "已回答，未选择选项";
  return `有${extra}，${source}；${answer}`;
}
