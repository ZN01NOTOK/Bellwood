import type { ToolUpdate } from "../../shared/driver.ts";
import { BACKGROUND_TASK_ID_MAX_CHARS } from "../../shared/limits.ts";
import { activityTitle } from "../../shared/tool-activity.ts";

function id(value: unknown) {
  return typeof value === "string" && value && value.length <= BACKGROUND_TASK_ID_MAX_CHARS ? value : undefined;
}

export function claudeUpdate(obj: Record<string, unknown>, at: number): ToolUpdate | null {
  if (obj.isReplay || obj.ambient) return null;
  const toolUseId = id(obj.tool_use_id);
  const parentToolUseId = id(obj.parent_tool_use_id);
  if (obj.parent_tool_use_id != null && !parentToolUseId) return null;
  if (obj.type === "tool_progress" && toolUseId) {
    const elapsed = obj.elapsed_time_seconds;
    const startedAt = typeof elapsed === "number" && elapsed >= 0 && elapsed * 1000 < at ? at - Math.round(elapsed * 1000) : at;
    return { type: "agent.tool_update", at, parentToolUseId, toolUseId, startedAt };
  }
  if (obj.type === "tool_use_summary") {
    const ids = obj.preceding_tool_use_ids;
    const single = Array.isArray(ids) && ids.length === 1 ? id(ids[0]) : undefined;
    const title = activityTitle(obj.summary);
    return single && title ? { type: "agent.tool_update", at, parentToolUseId, toolUseId: single, historyOnly: true, title } : null;
  }
  const taskId = id(obj.task_id);
  const runId = id(obj.run_id);
  if (obj.type !== "system" || !taskId || (obj.run_id != null && !runId)) return null;
  if (!["task_started", "task_progress", "task_updated", "task_notification"].includes(String(obj.subtype))) return null;
  const patch = obj.subtype === "task_updated" ? obj.patch : obj;
  if (!patch || typeof patch !== "object") return null;
  const data = patch as Record<string, unknown>;
  if (data.status === "pending") return null;
  const update: ToolUpdate = { type: "agent.tool_update", at, parentToolUseId, toolUseId, taskId, runId };
  if (typeof data.is_backgrounded === "boolean") update.background = data.is_backgrounded;
  if (data.task_type === "mcp_task") update.background = true;
  if ("description" in data) update.title = activityTitle(data.description);
  if (obj.subtype === "task_progress" && "summary" in data) update.title = activityTitle(data.summary);
  if (obj.subtype === "task_notification" || obj.subtype === "task_updated") {
    if (data.status === "completed" || data.status === "failed") update.outcome = data.status;
    if (data.status === "killed" || data.status === "stopped") update.outcome = "cancelled";
  }
  return update;
}
