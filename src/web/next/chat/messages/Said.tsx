import { messageReferenceVersion } from "../../../../shared/work-references.ts";
import type { WorkReferenceSource } from "../../../../shared/work-references.ts";
import { useProjectText } from "../../../reference-text.ts";
import { memo, useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { APP_APPROVAL_SETTLED_LABELS, askOf, isBlankAgentTextMessage } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import { formatTime } from "../../../format.ts";
import { useWorkMark } from "../../../reply-play/glide.ts";
import type { ReplyKey } from "../../../reply-play/run.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import type { ProseTarget } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { answerIn } from "../own-answers.ts";
import { useChatActs } from "./chat-acts.ts";
import { MessageFiles } from "./Files.tsx";
import { attachedFiles, chatFilesOf, filesOfReply } from "./files.ts";
import { useRun } from "./playing.ts";
import { ReplyText } from "./Reply.tsx";
import { replyPartsOf } from "./reply-parts.ts";
import { Revealed } from "./Revealed.tsx";

/** What nobody chose: the permission ran out, or went with the Worker that asked. */
const ENDED_PERMISSIONS: readonly (string | undefined)[] = [APP_APPROVAL_SETTLED_LABELS.expired, APP_APPROVAL_SETTLED_LABELS.revoked];

/** What the reader chose for a question in this message, or how else it ended. While it waits, only how long it can. */
export function AskOutcome({ message }: { message: Message }) {
  const client = useClient();
  const ask = askOf(message);
  if (ask === null) return null;
  const { appApprovalRef: app, sandboxApprovalRef: sandbox } = ask;
  if (app && !ask.answered && !ask.closed && app.expiresAt !== undefined) return <QuietLine>{`Waits until ${formatTime(app.expiresAt)}`}</QuietLine>;
  if ((app || sandbox) && (ask.closed || ENDED_PERMISSIONS.includes(ask.chosenOption))) return <QuietLine>{ask.chosenOption ?? "Request closed"}</QuietLine>;
  if (ask.closed) return <QuietLine>Question closed</QuietLine>;
  const { text, attachments } = answerIn(ask);
  if (!ask.answered || (text === "" && attachments.length === 0)) return null;
  return (
    <div className="flex flex-col gap-2">
      <MessageFiles source={message.id} files={attachedFiles(attachments, client.url)} end />
      {text !== "" && <TargetOwnMessage>{text}</TargetOwnMessage>}
    </div>
  );
}

/** One message of the agent. `foot` is the Copy of the whole reply, given to its last message. */
export const Said = memo(function Said({ message, referenceSource, playKey = message.id, hasReports = false, foot }: {
  message: Message;
  referenceSource?: WorkReferenceSource | null;
  /** What the player calls this message, where messages of several computers stand together. */
  playKey?: ReplyKey;
  hasReports?: boolean;
  foot?: ReactNode;
}) {
  const mark = useMessageMark(message.id);
  const late = useWorkMark("late");
  const client = useClient();
  const files = useMemo(() => filesOfReply(message), [message]);
  const parts = useMemo(() => replyPartsOf(message, hasReports), [message, hasReports]);
  const run = useRun(playKey, parts);
  const context = useProjectText(messageReferenceVersion(message), message.createdAt, referenceSource);
  const { onPicture } = useChatActs();
  const attached = useMemo(() => chatFilesOf(files, message.id, client.url), [files, message.id, client]);
  const cards = useMemo(() => attached.filter((file, i) => !file.isImage || !message.text.includes(files[i]!.href)), [attached, files, message.text]);
  const opens = useCallback(({ kind, url, sentIndex }: ProseTarget) => {
    if (!onPicture || kind !== "image" || sentIndex === undefined) return;
    const file = attached[sentIndex];
    if (file?.isImage && file.url === url) return () => onPicture(message.id, file);
  }, [attached, message.id, onPicture]);
  const draw = useCallback((text: string) => <ReplyText context={context} text={text} files={files} opens={opens} />, [files, opens, context]);
  if (isBlankAgentTextMessage(message)) return null;
  const isPlaying = run !== null && !run.finished;
  return (
    <div ref={mark} className="nc-parts">
      {run ? <Revealed run={run} isMessage draw={draw} /> : parts.map((part, i) => <ReplyText context={context} key={i} text={part} files={files} opens={opens} />)}
      {!isPlaying && cards.length > 0 && <div ref={late}><MessageFiles source={message.id} files={cards} /></div>}
      {!isPlaying && foot !== undefined && <div ref={late} className="nc-near">{foot}</div>}
      {!isPlaying && <AskOutcome message={message} />}
    </div>
  );
});
