import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { askOf, isBlankAgentTextMessage } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import { useWorkMark } from "../../../reply-play/glide.ts";
import type { Run } from "../../../reply-play/run.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import type { ProseTarget } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { useChatActs } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { MessageFiles } from "./Files.tsx";
import { chatFilesOf, filesOfReply } from "./files.ts";
import { ReplyText } from "./Reply.tsx";
import { replyPartsOf } from "./reply-parts.ts";
import { Revealed } from "./Revealed.tsx";

/** What the reader chose for a question in this message, or that it was closed. Nothing while it waits. */
export function AskOutcome({ message }: { message: Message }) {
  const ask = askOf(message);
  if (ask === null) return null;
  if (ask.closed) return <QuietLine>Question closed</QuietLine>;
  const answer = [ask.chosenOption, ask.answerNote].filter(Boolean).join("\n");
  return ask.answered && answer !== "" ? <TargetOwnMessage actions={<CopyText text={answer} />}>{answer}</TargetOwnMessage> : null;
}

const isSame = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((text, i) => text === b[i]);

/** The run that brought a message onto the page. A message that has played keeps it, so that nothing is drawn again at the end. */
function useRun(message: Message, parts: readonly string[]): Run | null {
  const { player } = useChatActs();
  useSyncExternalStore(player.subscribe, player.snapshot);
  const kept = useRef<Run | null>(null);
  const run = (kept.current ??= player.runOf(message.id));
  useSyncExternalStore(run?.subscribe ?? player.subscribe, () => run?.finished ?? true);
  return run && (!run.finished || isSame(run.parts, parts)) ? run : null;
}

/** One message of the agent. `foot` is the Copy of the whole reply, given to its last message. */
export const Said = memo(function Said({ message, hasReports = false, foot }: { message: Message; hasReports?: boolean; foot?: ReactNode }) {
  const mark = useMessageMark(message.id);
  const late = useWorkMark("late");
  const client = useClient();
  const files = useMemo(() => filesOfReply(message), [message]);
  const parts = useMemo(() => replyPartsOf(message, hasReports), [message, hasReports]);
  const run = useRun(message, parts);
  const { onPicture } = useChatActs();
  const attached = useMemo(() => chatFilesOf(files, message.id, client.url), [files, message.id, client]);
  const cards = useMemo(() => attached.filter((file, i) => !file.isImage || !message.text.includes(files[i]!.href)), [attached, files, message.text]);
  const opens = useCallback(({ kind, url, sentIndex }: ProseTarget) => {
    if (!onPicture || kind !== "image" || sentIndex === undefined) return;
    const file = attached[sentIndex];
    if (file?.isImage && file.url === url) return () => onPicture(message.id, file);
  }, [attached, message.id, onPicture]);
  const draw = useCallback((text: string) => <ReplyText text={text} files={files} opens={opens} />, [files, opens]);
  if (isBlankAgentTextMessage(message)) return null;
  const isPlaying = run !== null && !run.finished;
  return (
    <div ref={mark} className="nc-parts">
      {run ? <Revealed run={run} isMessage draw={draw} /> : parts.map((part, i) => <ReplyText key={i} text={part} files={files} opens={opens} />)}
      {!isPlaying && cards.length > 0 && <div ref={late}><MessageFiles source={message.id} files={cards} /></div>}
      {!isPlaying && foot !== undefined && <div ref={late} className="nc-near">{foot}</div>}
      {!isPlaying && <AskOutcome message={message} />}
    </div>
  );
});
