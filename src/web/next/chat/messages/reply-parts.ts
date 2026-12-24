import { askOf, REPORT_START, sanitizeAgentText } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { displayText } from "../../../markdown-files.ts";
import type { ReplyReader } from "../../../reply-play/player.ts";
import { fullReportOf, pullRequestName } from "../../../worker-report-view.ts";

/** What a Worker says at the end of its work, with where it left the plan and its pull request. Text that is no report is one part. */
export function reportPartsOf(text: string): readonly string[] {
  const report = fullReportOf(text);
  if (report === null) return [displayText(text)];
  const { summary, body, deviation, question, pr } = report;
  return [
    summary,
    body,
    deviation && `Changed from the plan: ${deviation}`,
    question && `Question: ${question}`,
    pr && `[${pullRequestName(pr)}](<${pr}>)`,
  ].filter((part) => part !== null);
}

/** What the page shows of a message of the agent. Only in a Worker's own conversation a report shows its parts. */
export function replyPartsOf(message: Message, hasReports: boolean): readonly string[] {
  const text = sanitizeAgentText(message.text);
  return hasReports && askOf(message) === null ? reportPartsOf(text) : [displayText(text)];
}

/** The text of a reply as it arrives. The block of a report reads differently once it is whole, so it waits. */
function streamedText(text: string): string {
  const clean = sanitizeAgentText(text);
  const at = clean.lastIndexOf(REPORT_START);
  if (at >= 0) return clean.slice(0, at);
  const lineStart = clean.lastIndexOf("\n") + 1;
  return lineStart < clean.length && REPORT_START.startsWith(clean.slice(lineStart)) ? clean.slice(0, lineStart) : clean;
}

export const replyReader = (hasReports: boolean): ReplyReader => ({ stream: streamedText, message: (message) => replyPartsOf(message, hasReports) });
