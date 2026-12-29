import { plainReportOf, PLAIN_REPORT_LABELS } from "../../shared/worker.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { GroupPage, GroupReport } from "../../shared/task-groups.ts";
import { reviewFactText } from "../../shared/review.ts";

function evidence(r: GroupReport): string {
  const source = r.source.kind === "group" ? `G${r.source.group.id} ${r.source.group.name}` : r.source.kind === "unknown" ? "未知" : "未归组";
  const review = r.reviewFact ? "，" + reviewFactText(r.reviewFact, r.reportedVerdict)
    : r.reportedVerdict ? `，自述 ${r.reportedVerdict}，验证提交 ${r.reportedCommit ?? "未知"}（未核验）` : "";
  const plain = plainReportOf(r);
  const status = plain ? PLAIN_REPORT_LABELS[plain] : r.status;
  return `M${r.messageId} #${r.workerId} ${r.beforeJoin ? "加入前，" : ""}当时${source}，${status ?? "未知"} ${r.summary ?? ""}${review}`;
}

export function groupView(data: GroupPage) {
  const groupState = (g: { status?: string }) => g.status === "closed" ? "（已收工）" : "（未收工）";
  const lines = data.kind === "groups" ? [] : [`G${data.group.id} ${data.group.name}${groupState(data.group)}`];
  switch (data.kind) {
    case "groups":
      for (const g of data.items) {
        const recent = g.recentMember ? `，最近加入 #${g.recentMember.workerId} ${g.recentMember.title}` : "";
        lines.push(`G${g.id} ${g.name}${groupState(g)}${g.matchedName ? "（旧名：" + g.matchedName + "）" : ""}${recent}`);
      }
      break;
    case "members":
      if (!data.next) lines.push(data.group.status === "closed"
        ? `继续前用 ${HUB_COMMAND} group set ${data.group.id} --status open 重开`
        : `办完或用户要求结束时，确认没有在岗成员后用 ${HUB_COMMAND} group set ${data.group.id} --status closed 收工`);
      for (const m of data.items) {
        const state = m.status === "ended" ? `已收工 ${m.endedAt}` : m.sandboxApprovalPending ? "等待沙箱确认" : m.queued ? "排队中（未开工）" : m.preparing ? "准备中" : m.activity ?? "未知";
        const role = m.roleName ? `，${m.roleName} r${m.roleRevision}` : "";
        lines.push(`#${m.workerId} ${m.title}${role}，${state}${m.purgedAt !== null ? "（对话已清理）" : ""}`);
        if (m.latestReport) lines.push(evidence(m.latestReport));
      }
      break;
    case "history":
      for (const e of data.items) {
        const other = e.otherGroupId ? ` G${e.otherGroupId}` : "";
        const action = e.kind === "renamed" ? `改名 ${e.previousName} → ${e.name}`
          : e.kind === "joined" ? `#${e.workerId} 加入${other ? "，来自" + other : ""}${e.legacyLabel ? "，原标签 " + e.legacyLabel : ""}`
          : e.kind === "left" ? `#${e.workerId} 移出${other ? "，移到" + other : ""}`
          : e.kind === "ended" ? `#${e.workerId} 收工` : e.report ? evidence(e.report) : `M${e.messageId} 原汇报不可用`;
        lines.push(`${e.at} ${action}`);
      }
      break;
    case "reports":
      lines.push(...data.items.map(evidence));
      break;
    case "original":
      lines.push(data.items[0]!.text);
  }
  if (!data.items.length) lines.push("本页没有记录");
  if (data.next) lines.push(`下一页：保留原查询，使用 --cursor ${data.next}`);
  return { text: lines.join("\n"), data };
}
