import { BACKGROUND_TASK_ID_MAX_CHARS } from "../../../shared/limits.ts";
import type { ToolCall, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { actionFact, toolIdentifier, toolPhase, type ToolFact } from "../../../shared/tool-activity.ts";
import { vendorSpec, type AgentVendor } from "../../../shared/vendors.ts";
import type { AcpTrackedToolCall } from "./types.ts";

function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function childSession(call: ToolCall | ToolCallUpdate, parent: string | null) {
  const child = object(call._meta?.["opencode/child-session"]);
  const id = child?.id;
  if (!parent || child?.parentID !== parent) return;
  return typeof id === "string" && id.length > 0 && id.length <= BACKGROUND_TASK_ID_MAX_CHARS && call.toolCallId.startsWith(id + ":") ? id : undefined;
}

function titleAction(title: string | null | undefined) {
  switch (title) {
    case "Reading file": return "read";
    case "Editing file": return "edit";
    case "Writing file": return "write";
    case "Running command": return "command";
    case "Searching files": return "search";
    case "Searching the web": return "web_search";
    case "Opening web page": return "web_fetch";
  }
}

export function acpActivity(vendor: AgentVendor, call: ToolCall | ToolCallUpdate, tracked: AcpTrackedToolCall) {
  const meta = call._meta;
  const mcp = object(meta?.mcp) ?? (meta?.mcpServer ? meta : undefined);
  const args = object(tracked.input);
  const name = vendor === "agy" ? tracked.name.replace(/^(?:default_api|antigravity):/, "") : tracked.name;
  const actions = vendorSpec(vendor).tools?.actions;
  const known = actions && Object.hasOwn(actions, name) ? actions[name] : undefined;
  const explicit = call.name || meta?.toolName || meta?.name;
  const phase = toolPhase(call.title) ?? (vendor === "agy" ? toolPhase(args?.toolSummary) : undefined);
  const kind = tracked.kind;
  let fact: ToolFact;
  if (mcp) {
    fact = actionFact("connector", undefined, mcp);
  } else if (!explicit && tracked.fact?.name === "mcpToolCall" && known !== "connector") {
    fact = tracked.fact;
  } else {
    const action = known ?? titleAction(tracked.title) ??
      (kind === "execute" ? "command" : kind === "fetch" ? "web_fetch" : kind ?? undefined);
    const identity = explicit ? toolIdentifier(explicit) : known ? name : tracked.fact?.name;
    fact = actionFact(action, identity, args);
  }
  const changed = JSON.stringify(fact) !== JSON.stringify(tracked.fact);
  tracked.fact = fact;
  return { fact, changed, phase };
}
