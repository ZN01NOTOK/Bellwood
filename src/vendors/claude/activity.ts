import type { ToolUpdate } from "../../shared/driver.ts";
import { BACKGROUND_TASK_ID_MAX_CHARS } from "../../shared/limits.ts";
import { toolUseCount } from "../../shared/tool-activity.ts";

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
  if (obj.subtype === "task_progress" && "usage" in data) {
    const usage = data.usage as { tool_uses?: unknown } | null;
    if (usage === null || (typeof usage === "object" && "tool_uses" in usage)) update.toolUses = toolUseCount(usage?.tool_uses);
  }
  if (obj.subtype === "task_notification" || obj.subtype === "task_updated") {
    if (data.status === "completed" || data.status === "failed") update.outcome = data.status;
    if (data.status === "killed" || data.status === "stopped") update.outcome = "cancelled";
  }
  return update;
}
