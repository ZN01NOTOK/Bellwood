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
import { MessageFiles } from "./Files.tsx";
import { chatFilesOf, filesOfReply } from "./files.ts";
import { ReplyText } from "./Reply.tsx";

/** What a Worker says at the end of its work, with where it left the plan and its pull request. */
export function WorkerReport({ report }: { report: FullReport }) {
  return (
    <>
      <ReplyText text={report.summary} />
      {report.body !== null && <ReplyText text={report.body} />}
      {report.deviation !== null && <ReplyText text={`Changed from the plan: ${report.deviation}`} />}
      {report.question !== null && <ReplyText text={`Question: ${report.question}`} />}
      {report.pr !== null && <ReplyText text={`[${pullRequestName(report.pr)}](<${report.pr}>)`} />}
    </>
  );
}

/** What the reader chose for a question in this message, or that it was closed. Nothing while it waits. */
export function AskOutcome({ message }: { message: Message }) {
  const ask = askOf(message);
  if (ask === null) return null;
  if (ask.closed) return <QuietLine>Question closed</QuietLine>;
  const answer = [ask.chosenOption, ask.answerNote].filter(Boolean).join("\n");
  return ask.answered && answer !== "" ? <TargetOwnMessage>{answer}</TargetOwnMessage> : null;
}

/** One message of the agent. In a Worker's own conversation a report shows its parts. */
export const Said = memo(function Said({ message, hasReports = false }: { message: Message; hasReports?: boolean }) {
  const mark = useMessageMark(message.id);
  const client = useClient();
  const files = useMemo(() => filesOfReply(message), [message]);
  const text = useMemo(() => sanitizeAgentText(message.text), [message.text]);
  const cards = useMemo(() => chatFilesOf(files, message.id, client.url).filter((file, i) => !file.isImage || !text.includes(files[i]!.href)), [files, message.id, client, text]);
  const report = hasReports && askOf(message) === null ? fullReportOf(text) : null;
  if (isBlankAgentTextMessage(message)) return null;
  return (
    <div ref={mark} className="flex flex-col gap-5">
      {report ? <WorkerReport report={report} /> : <ReplyText text={displayText(text)} files={files} />}
      <MessageFiles files={cards} />
      <AskOutcome message={message} />
    </div>
  );
});
