import { systemNoticeText, workerEventOf } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { workerLineParts } from "../../../format.ts";
import { toolAction } from "../../../step-labels.ts";

export interface StepLine {
  readonly text: string;
  readonly code?: boolean;
}

const FILE_VERBS: Partial<Record<NonNullable<ReturnType<typeof toolAction>>, string>> = { read: "Read", edit: "Edited", write: "Wrote" };

/** What one step of the work did: a file by its name, a command as it was typed, and anything else as it was recorded. */
export function stepLineOf(message: Message): StepLine {
  const line = workerEventOf(message);
  if (line) {
    const { title, state, detail } = workerLineParts(line);
    return { text: [title, state, detail].filter(Boolean).join(" ") };
  }
  if (message.sender === "system") return { text: systemNoticeText(message) };
  const name = message.meta?.["name"];
  if (message.kind === "tool" && message.meta?.["fromCode"] === true) {
    const command = typeof name === "string" && toolAction(name) === "command";
    return { text: `Call from code: ${message.text}`, ...(command ? { code: true } : {}) };
  }
  if (typeof name !== "string" || !message.text.startsWith(`${name}: `)) return { text: message.text };
  const input = message.text.slice(name.length + 2);
  const action = toolAction(name);
  if (action === "command") return { text: input, code: true };
  const verb = action && FILE_VERBS[action];
  const file = input.split(/[\\/]/).at(-1);
  return { text: verb && file ? `${verb} ${file}` : message.text };
}
