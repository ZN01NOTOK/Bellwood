import type { AgentSessionRow, PmId } from "../../shared/domain.ts";
import type { HubArgs, HubResult } from "../../shared/hub.ts";
import { ROLE_SCORECARD_LONG_WINDOW_DAYS, ROLE_SCORECARD_SHORT_WINDOW_DAYS } from "../../shared/limits.ts";
import { formatMemoryFindings } from "../../shared/memory-audit.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { WORKER_REPORT_STATUS_LABELS } from "../../shared/worker.ts";
import type { RoleRateMetric, WorkerRoleBareBaseline, WorkerRoleDetail, WorkerRoleView } from "../../shared/worker-roles.ts";
import { fail, type Pending } from "./context.ts";
import type { LedgerProjects } from "./projects.ts";
import type { LedgerWorkerRoles } from "./worker-roles.ts";

export type RoleHubCommand = "role.list" | "role.show" | "role.set" | "role.remove";

const pad = (n: number): string => String(n).padStart(2, "0");

function formatDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1)} KB`;
  return `${bytes} B`;
}

function pctNumber(count: number, total: number): number {
  return Math.round((count / total) * 100);
}

function formatRate(count: number, total: number): string {
  if (total === 0) return "暂无样本";
  return `${pctNumber(count, total)}%（${count}/${total}）`;
}

function formatMetric(metric: RoleRateMetric): string {
  return formatRate(metric.count, metric.total);
}

const REPORT_STATUS_LABELS: Readonly<Record<string, string>> = {
  ...WORKER_REPORT_STATUS_LABELS,
  unformatted: "没按格式",
};

function formatRecentWorkerState(w: { reportStatus: string | null; status: string }): string {
  if (w.reportStatus !== null) return REPORT_STATUS_LABELS[w.reportStatus] ?? w.reportStatus;
  return w.status === "ended" ? "已收工" : "进行中";
}

function formatRecentSummary(role: Pick<WorkerRoleView, "recentWorkers">): string {
  if (role.recentWorkers.length === 0) return "";
  const items = role.recentWorkers.map((w) => `#${w.workerId} ${formatRecentWorkerState(w)}`);
  return ` | 最近：${items.join("、")}`;
}

function formatListScorecard(role: WorkerRoleView): string {
  const s = role.scorecard;
  const parts: string[] = [
    `${ROLE_SCORECARD_SHORT_WINDOW_DAYS}天 ${s.uses7d} / ${ROLE_SCORECARD_LONG_WINDOW_DAYS}天 ${s.uses14d}`,
  ];
  if (s.lastUsedAt !== null) parts.push(`最后 ${formatDay(s.lastUsedAt)}`);
  if (s.revisionCount > 0) parts.push(`修订 ${s.revisionCount} 次`);
  if (s.settled14d > 0) parts.push(`首轮通过 ${formatRate(s.firstPass14d, s.settled14d)}`);
  if (s.deliveredReviewFail.total > 0) parts.push(`被审 FAIL ${formatMetric(s.deliveredReviewFail)}`);
  if (s.asReviewerFail.total > 0) parts.push(`审查判 FAIL ${formatMetric(s.asReviewerFail)}`);
  if (s.rework.total > 0 || s.timeout.total > 0 || s.problem.total > 0) {
    parts.push(`返工 ${formatMetric(s.rework)}，超时 ${formatMetric(s.timeout)}，问题 ${formatMetric(s.problem)}`);
  }
  if (s.revisionComparison !== null) {
    const c = s.revisionComparison;
    parts.push(
      `修订对比 r${c.beforeRevisionMax}->r${c.currentRevision} ${pctNumber(c.before.count, c.before.total)}%->${pctNumber(c.after.count, c.after.total)}%`,
    );
  }
  return ` | ${parts.join(" | ")}`;
}

function formatBareBaselineLine(b: WorkerRoleBareBaseline): string {
  const parts: string[] = [
    `${ROLE_SCORECARD_SHORT_WINDOW_DAYS}天 ${b.uses7d} / ${ROLE_SCORECARD_LONG_WINDOW_DAYS}天 ${b.uses14d}`,
  ];
  if (b.lastUsedAt !== null) parts.push(`最后 ${formatDay(b.lastUsedAt)}`);
  if (b.settled14d > 0) parts.push(`首轮通过 ${formatRate(b.firstPass14d, b.settled14d)}`);
  if (b.deliveredReviewFail.total > 0) parts.push(`被审 FAIL ${formatMetric(b.deliveredReviewFail)}`);
  if (b.asReviewerFail.total > 0) parts.push(`审查判 FAIL ${formatMetric(b.asReviewerFail)}`);
  if (b.rework.total > 0 || b.timeout.total > 0 || b.problem.total > 0) {
    parts.push(`返工 ${formatMetric(b.rework)}，超时 ${formatMetric(b.timeout)}，问题 ${formatMetric(b.problem)}`);
  }
  return `同项目无角色裸派基线（${ROLE_SCORECARD_LONG_WINDOW_DAYS}天）：${parts.join(" | ")}`;
}

function formatRoleListText(roles: readonly WorkerRoleView[], bareBaseline: WorkerRoleBareBaseline): string {
  if (roles.length === 0) {
    if (bareBaseline.uses14d === 0) return "当前项目还没有配置 Worker 角色。";
    return `当前项目还没有配置 Worker 角色。\n${formatBareBaselineLine(bareBaseline)}`;
  }
  const lines = roles.map((r) => {
    const files = r.fileCount === null ? "文件未读取" : `${r.fileCount} 个文件`;
    const findings = r.findingCount > 0 ? ` | ${r.findingCount} 项待整理` : "";
    return `- ${r.name}（${r.summary}）| r${r.revision} | ${formatSize(r.memoryBytes)} | ${files}${findings}${formatListScorecard(r)}${formatRecentSummary(r)}`;
  });
  const baseLine = bareBaseline.uses14d > 0 ? `\n${formatBareBaselineLine(bareBaseline)}` : "";
  return `项目 Worker 角色：\n${lines.join("\n")}${baseLine}`;
}

function formatDetailScorecard(role: WorkerRoleDetail): string {
  const s = role.scorecard;
  const b = role.bareBaseline;
  const lines: string[] = [
    `- 用量：近 ${ROLE_SCORECARD_SHORT_WINDOW_DAYS} 天 ${s.uses7d} 次，近 ${ROLE_SCORECARD_LONG_WINDOW_DAYS} 天 ${s.uses14d} 次；最后使用：${s.lastUsedAt === null ? "暂无" : formatDay(s.lastUsedAt)}；修订：${s.revisionCount} 次（当前 r${role.revision}）`,
    `- 首轮通过率：${formatRate(s.firstPass14d, s.settled14d)}`,
    `- 下游审查判 FAIL（作为被审交付）：${formatMetric(s.deliveredReviewFail)}`,
    `- 下游审查判 FAIL（自身作为审查步）：${formatMetric(s.asReviewerFail)}`,
    `- 返工：${formatMetric(s.rework)}；超时：${formatMetric(s.timeout)}；问题：${formatMetric(s.problem)}`,
  ];
  if (s.revisionComparison !== null) {
    const c = s.revisionComparison;
    lines.push(
      `- 修订前后首轮通过率对比：r${c.beforeRevisionMax} 及之前 ${formatMetric(c.before)} -> r${c.currentRevision} ${formatMetric(c.after)}`,
    );
  }
  if (s.byRevision.length > 0) {
    const revSummary = s.byRevision
      .map((rv) => {
        const revFail = rv.deliveredReviewTotal > 0 ? `，被审 FAIL ${formatRate(rv.deliveredReviewFail, rv.deliveredReviewTotal)}` : "";
        return `r${rv.revision}（用量 ${rv.uses}，首轮通过 ${formatRate(rv.firstPass, rv.settled)}，返工 ${rv.rework}${revFail}）`;
      })
      .join("；");
    lines.push(`- 按版本拆分：${revSummary}`);
  }
  lines.push(`- ${formatBareBaselineLine(b)}`);
  return `--- 客观成绩单（近 ${ROLE_SCORECARD_LONG_WINDOW_DAYS} 天） ---\n${lines.join("\n")}`;
}

function formatRoleDetailText(role: WorkerRoleDetail): string {
  const sections: string[] = [`角色“${role.name}”（r${role.revision}）：${role.summary}`];
  sections.push(role.memory.trim() === "" ? "（暂无正文）" : role.memory.trimEnd());
  if (role.findings.length > 0) {
    sections.push(`--- 待整理（${role.findings.length} 项） ---\n${formatMemoryFindings(role.findings, "zh")}`);
  }
  const files = role.files.filter((item) => !item.isDir);
  if (files.length > 0) {
    sections.push(`--- 记忆文件（${files.length} 个） ---\n${files.map((f) => `- ${f.path}（${formatSize(f.bytes)}）`).join("\n")}`);
  }
  if (role.envKeys.length > 0) {
    sections.push(`--- 私有环境变量（仅变量名） ---\n${role.envKeys.join("、")}`);
  }
  sections.push(formatDetailScorecard(role));
  if (role.recentWorkers.length > 0) {
    const workerLines = role.recentWorkers.map((w) => {
      const state = formatRecentWorkerState(w);
      const rev = w.roleRevision === null ? "" : `（r${w.roleRevision}）`;
      return `- #${w.workerId}  ${state}  ${formatDay(w.createdAt)}  ${w.title}${rev}`;
    });
    sections.push(`--- 最近 ${role.recentWorkers.length} 个 Worker ---\n${workerLines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function runRoleHubCommand(
  deps: { projects: Pick<LedgerProjects, "activeProjectOf">; workerRoles: LedgerWorkerRoles },
  p: Pending,
  caller: AgentSessionRow & { pmId: PmId },
  command: RoleHubCommand,
  args: unknown,
): HubResult<RoleHubCommand> {
  const project = deps.projects.activeProjectOf(caller.pmId);
  if (project === null) {
    if (command === "role.list") return { text: "还没有项目，没有配置角色。", data: { roles: [] } };
    throw fail("invalid", `你还没有项目，先用 ${HUB_COMMAND} project create --folder <主文件夹> 建一个`);
  }
  switch (command) {
    case "role.list": {
      const { roles, bareBaseline } = deps.workerRoles.listWithBaseline(project.id);
      return { text: formatRoleListText(roles, bareBaseline), data: { roles, bareBaseline } };
    }
    case "role.show": {
      const a = args as HubArgs<"role.show">;
      const role = deps.workerRoles.show(project.id, a.name, p);
      return { text: formatRoleDetailText(role), data: { role } };
    }
    case "role.set": {
      const a = args as HubArgs<"role.set">;
      const result = deps.workerRoles.setIn(
        p,
        { kind: "session", sessionId: caller.id },
        project.id,
        a.name,
        {
          ...(a.summary !== undefined ? { summary: a.summary } : {}),
          text: a.text,
          reason: a.reason,
        },
      );
      const text = result.created
        ? `已新建角色“${result.role.name}”（r${result.role.revision}）。之后派活加 --role ${result.role.name} 或在步骤里写 "role": "${result.role.name}" 即可生效。`
        : result.change === null
          ? `角色“${result.role.name}”没有变化（r${result.role.revision}）。`
          : `已保存角色“${result.role.name}”（r${result.role.revision}）。之后派的 Worker 生效，已在跑的不受影响。`;
      return { text, data: result };
    }
    case "role.remove": {
      const a = args as HubArgs<"role.remove">;
      const result = deps.workerRoles.removeIn(p, { kind: "session", sessionId: caller.id }, project.id, a.name, a.reason);
      return {
        text: `已归档角色“${result.name}”（目录和历史记录留着，用户可在项目资料页恢复）。已在跑的 Worker 不受影响，之后不能再用 --role ${result.name} 派活。`,
        data: result,
      };
    }
  }
}
