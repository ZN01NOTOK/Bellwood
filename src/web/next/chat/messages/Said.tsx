import { memo, useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { APP_APPROVAL_SETTLED_LABELS, askOf, isBlankAgentTextMessage, sanitizeAgentText } from "../../../../shared/index.ts";
import type { Message, SentFile } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import { formatTime } from "../../../format.ts";
import { displayText } from "../../../markdown-files.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import type { ProseTarget } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { fullReportOf, pullRequestName } from "../../../worker-report-view.ts";
import type { FullReport } from "../../../worker-report-view.ts";
import { useChatActs } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { MessageFiles } from "./Files.tsx";
import { chatFilesOf, filesOfReply } from "./files.ts";
import { ReplyText } from "./Reply.tsx";

/** What a Worker says at the end of its work, with where it left the plan and its pull request. */
export function WorkerReport({ report, files, opens }: {
  report: FullReport;
  files?: SentFile[];
  opens?: (target: ProseTarget) => (() => void) | undefined;
}) {
  const { summary, body, deviation, question, pr } = report;
  const parts = [
    summary,
    body,
    deviation && `Changed from the plan: ${deviation}`,
    question && `Question: ${question}`,
    pr && `[${pullRequestName(pr)}](<${pr}>)`,
  ].filter((part) => part !== null);
  return <>{parts.map((part, i) => <ReplyText key={i} text={part} files={files} opens={opens} />)}</>;
}

/** What nobody chose: the permission ran out, or went with the Worker that asked. */
const ENDED_PERMISSIONS: readonly (string | undefined)[] = [APP_APPROVAL_SETTLED_LABELS.expired, APP_APPROVAL_SETTLED_LABELS.revoked];

/** What the reader chose for a question in this message, or how else it ended. While it waits, only how long it can. */
export function AskOutcome({ message }: { message: Message }) {
  const ask = askOf(message);
  if (ask === null) return null;
  const { appApprovalRef: app, sandboxApprovalRef: sandbox } = ask;
  if (app && !ask.answered && !ask.closed && app.expiresAt !== undefined) return <QuietLine>{`Waits until ${formatTime(app.expiresAt)}`}</QuietLine>;
  if ((app || sandbox) && (ask.closed || ENDED_PERMISSIONS.includes(ask.chosenOption))) return <QuietLine>{ask.chosenOption ?? "Request closed"}</QuietLine>;
  if (ask.closed) return <QuietLine>Question closed</QuietLine>;
  const answer = [ask.chosenOption, ask.answerNote].filter(Boolean).join("\n");
  return ask.answered && answer !== "" ? <TargetOwnMessage actions={<CopyText text={answer} />}>{answer}</TargetOwnMessage> : null;
}

/** One message of the agent. In a Worker's own conversation a report shows its parts. `foot` is the line of the whole reply, given to its last message. */
export const Said = memo(function Said({ message, hasReports = false, foot }: { message: Message; hasReports?: boolean; foot?: ReactNode }) {
  const mark = useMessageMark(message.id);
  const client = useClient();
  const files = useMemo(() => filesOfReply(message), [message]);
  const text = useMemo(() => sanitizeAgentText(message.text), [message.text]);
  const { onPicture } = useChatActs();
  const attached = useMemo(() => chatFilesOf(files, message.id, client.url), [files, message.id, client]);
  const cards = useMemo(() => attached.filter((file, i) => !file.isImage || !text.includes(files[i]!.href)), [attached, files, text]);
  const opens = useCallback(({ kind, url, sentIndex }: ProseTarget) => {
    if (!onPicture || kind !== "image" || sentIndex === undefined) return;
    const file = attached[sentIndex];
    if (file?.isImage && file.url === url) return () => onPicture(message.id, file);
  }, [attached, message.id, onPicture]);
  const report = hasReports && askOf(message) === null ? fullReportOf(text) : null;
  if (isBlankAgentTextMessage(message)) return null;
  return (
    <div ref={mark} className="nc-parts">
      {report ? <WorkerReport report={report} files={files} opens={opens} /> : <ReplyText text={displayText(text)} files={files} opens={opens} />}
      <MessageFiles source={message.id} files={cards} />
      {foot !== undefined && <div className="nc-near">{foot}</div>}
      <AskOutcome message={message} />
    </div>
  );
});
