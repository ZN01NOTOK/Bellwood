import { checkHubLimit, formatHubLimitViolations } from "./hub-limits.ts";

export function checkWorkerGroup(raw: string, graphStep: boolean): string | null {
  if (graphStep) return "--group 只用于独立 Worker，不能和 --node 或 --graph 同用";
  if (typeof raw !== "string" || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(raw) || raw.trim() === "") {
    return "--group 事项名不能为空，也不能带换行或控制字符";
  }
  const violation = checkHubLimit("worker.group", raw.trim());
  return violation === null ? null : formatHubLimitViolations([violation]);
}
