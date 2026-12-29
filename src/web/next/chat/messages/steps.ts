import type { LiveActivity, ToolFact, ToolRecord } from "../../../../shared/tool-activity.ts";
import { activityFile, publicFact, toolPercent, toolPhase, toolIdentifier, toolUseCount } from "../../../../shared/tool-activity.ts";
import { systemNoticeText, workerEventOf } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { workerLineParts } from "../../../format.ts";
import { describeStep, toolAction } from "../../../step-labels.ts";

export interface StepLine {
  readonly text: string;
  readonly code?: boolean;
}

const outcomes = { completed: "Completed", failed: "Failed", cancelled: "Cancelled" };

function actionText(fact: ToolFact, history: boolean) {
  const { action, target, name, server, tool } = publicFact(fact);
  switch (action) {
    case "read": return (history ? "Read " : "Reading ") + (target ?? "file");
    case "edit": return (history ? "Edit " : "Editing ") + (target ?? "file");
    case "write": return (history ? "Write " : "Writing ") + (target ?? "file");
    case "list": return history ? "List files" : "Listing files";
    case "search": return history ? "Search files" : "Searching files";
    case "web": return history ? "Web activity" : "Working with the web";
    case "query": return history ? "Web search" : "Searching the web";
    case "open": return (history ? "Open " : "Opening ") + (target ?? "web page");
    case "find": return (history ? "Find text on " : "Finding text on ") + (target ?? "page");
    case "command": return history ? "Command" : "Running command";
    case "tool": {
      if (!name) return history ? "Tool call" : "Using tool";
      const text = describeStep({ type: "tool_use", name, input: { server, tool } });
      if (!history) return text;
      if (text.startsWith("Calling ")) return "Call " + text.slice(8);
      return name;
    }
  }
}

export function liveText(item: LiveActivity) {
  if (item.startedAt === null) {
    const fact = publicFact(item.fact);
    if (fact.action === "read" || fact.action === "write" || fact.action === "edit") {
      return "Preparing to " + fact.action + " " + (fact.target ?? "file");
    }
    if (fact.action === "open" || fact.action === "find") return "Web access requested";
    if (fact.action === "tool" && fact.name && toolAction(fact.name) === "subagent") return "Subagent requested";
    return actionText(fact, true) + " requested";
  }
  const count = toolUseCount(item.toolUses);
  const phase = toolPhase(item.phase);
  const percent = toolPercent(item.percent);
  const action = actionText(item.fact, false);
  const label = phase ? action + " (" + phase + ")" : action;
  if (percent !== undefined) return label + " " + percent + "%";
  return count === null ? label : label + " (" + count + (count === 1 ? " tool call)" : " tool calls)");
}

export function stepLineOf(message: Message): StepLine {
  const line = workerEventOf(message);
  if (line) {
    const { title, state, detail } = workerLineParts(line);
    return { text: [title, state, detail].filter(Boolean).join(" ") };
  }
  if (message.sender === "system") return { text: systemNoticeText(message) };
  if (message.kind !== "tool") return { text: message.text };
  const record = message.meta?.["activity"] as ToolRecord | undefined;
  if (record) {
    const text = actionText(record.fact, true);
    if (record.outcome === "received") return { text };
    const status = record.outcome && Object.hasOwn(outcomes, record.outcome) ? outcomes[record.outcome] : "Unconfirmed";
    return { text: text + " (" + status + ")" };
  }
  const name = toolIdentifier(message.meta?.["name"]);
  if (!name) return { text: "Tool call" };
  const action = toolAction(name);
  if (action === "command") return { text: "Command" };
  if (action === "read" || action === "write" || action === "edit") {
    const file = message.text.startsWith(name + ": ") && activityFile(message.text.slice(name.length + 2));
    return { text: action[0]!.toUpperCase() + action.slice(1) + " " + (file || "file") };
  }
  return { text: name };
}
