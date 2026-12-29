import { activityFile, activitySite, toolIdentifier, type Outcome, type ToolFact } from "../../shared/tool-activity.ts";
import { asObject } from "./driver-state.ts";

export function codexFact(item: Record<string, unknown>): ToolFact | undefined {
  if (item.type === "mcpToolCall" && ("server" in item || "tool" in item)) {
    return { action: "tool", name: "mcpToolCall", server: toolIdentifier(item.server), tool: toolIdentifier(item.tool) };
  }
  if (item.type === "commandExecution" && Array.isArray(item.commandActions)) {
    const action = item.commandActions.length === 1 ? asObject(item.commandActions[0]) : null;
    if (action?.type === "read") return { action: "read", target: activityFile(action.path) };
    if (action?.type === "listFiles") return { action: "list" };
    if (action?.type === "search") return { action: "search" };
    return { action: "command" };
  }
  if (item.type === "fileChange" && Array.isArray(item.changes)) {
    return { action: "edit", target: activityFile(asObject(item.changes[0])?.path) };
  }
  if (item.type !== "webSearch") return;
  const action = asObject(item.action);
  if (action?.type === "search") return { action: "query" };
  if (action?.type === "openPage") return { action: "open", target: activitySite(action.url) };
  if (action?.type === "findInPage") return { action: "find", target: activitySite(action.url) };
  if ("action" in item) return { action: "web" };
}

export function codexOutcome(item: Record<string, unknown>): Outcome {
  if (item.status === "failed" || item.status === "declined" || item.error != null || asObject(item.result)?.isError === true ||
      (typeof item.exitCode === "number" && item.exitCode !== 0)) return "failed";
  if (item.status === "cancelled" || item.status === "interrupted") return "cancelled";
  return item.status === "completed" ? "completed" : "received";
}
