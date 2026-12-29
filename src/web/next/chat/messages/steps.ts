import type { ToolRecord } from "../../../../shared/tool-activity.ts";
import { activityFile, toolIdentifier } from "../../../../shared/tool-activity.ts";
import { systemNoticeText, workerEventOf } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { workerLineParts } from "../../../format.ts";
import { toolAction } from "../../../step-labels.ts";

export interface StepLine {
  readonly text: string;
  readonly code?: boolean;
}

const outcomes = { completed: "Completed", failed: "Failed", cancelled: "Cancelled", received: "Result received" };

export function stepLineOf(message: Message): StepLine {
  const line = workerEventOf(message);
  if (line) {
    const { title, state, detail } = workerLineParts(line);
    return { text: [title, state, detail].filter(Boolean).join(" ") };
  }
  if (message.sender === "system") return { text: systemNoticeText(message) };
  if (message.kind !== "tool") return { text: message.text };
  const record = message.meta?.["activity"] as ToolRecord | undefined;
  if (typeof record?.label === "string") {
    const status = record.outcome ? outcomes[record.outcome] : "Unconfirmed";
    return { text: record.label + " (" + status + ")" };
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
