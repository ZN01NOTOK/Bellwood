import { memo, useMemo } from "react";
import { askOf, isBlankAgentTextMessage, sanitizeAgentText } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import { displayText } from "../../../markdown-files.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { fullReportOf, pullRequestName } from "../../../worker-report-view.ts";
import type { FullReport } from "../../../worker-report-view.ts";
import { CopyText } from "./CopyText.tsx";
import { MessageFiles } from "./Files.tsx";
import { chatFilesOf, filesOfReply } from "./files.ts";
import { ReplyText } from "./Reply.tsx";

/** What a Worker says at the end of its work, with where it left the plan and its pull request. */
export function WorkerReport({ report, copy }: { report: FullReport; copy?: string | undefined }) {
  const { summary, body, deviation, question, pr } = report;
  const parts = [
    summary,
    body,
    deviation && `Changed from the plan: ${deviation}`,
    question && `Question: ${question}`,
    pr && `[${pullRequestName(pr)}](<${pr}>)`,
  ].filter((part) => part !== null);
  return <>{parts.map((part, i) => <ReplyText key={i} text={part} copy={i === parts.length - 1 ? copy : undefined} />)}</>;
}

/** What the reader chose for a question in this message, or that it was closed. Nothing while it waits. */
export function AskOutcome({ message }: { message: Message }) {
  const ask = askOf(message);
  if (ask === null) return null;
  if (ask.closed) return <QuietLine>Question closed</QuietLine>;
  const answer = [ask.chosenOption, ask.answerNote].filter(Boolean).join("\n");
  return ask.answered && answer !== "" ? <TargetOwnMessage actions={<CopyText text={answer} />}>{answer}</TargetOwnMessage> : null;
}

/** One message of the agent. In a Worker's own conversation a report shows its parts. `copy` is the whole reply, given to its last message. */
export const Said = memo(function Said({ message, hasReports = false, copy }: { message: Message; hasReports?: boolean; copy?: string | undefined }) {
  const mark = useMessageMark(message.id);
  const client = useClient();
  const files = useMemo(() => filesOfReply(message), [message]);
  const text = useMemo(() => sanitizeAgentText(message.text), [message.text]);
  const cards = useMemo(() => chatFilesOf(files, message.id, client.url).filter((file, i) => !file.isImage || !text.includes(files[i]!.href)), [files, message.id, client, text]);
  const report = hasReports && askOf(message) === null ? fullReportOf(text) : null;
  if (isBlankAgentTextMessage(message)) return null;
  return (
    <div ref={mark} className="flex flex-col gap-5">
      {report ? <WorkerReport report={report} copy={copy} /> : <ReplyText text={displayText(text)} files={files} copy={copy} />}
      <MessageFiles files={cards} />
      <AskOutcome message={message} />
    </div>
  );
});
