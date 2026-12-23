import { useMemo } from "react";
import { attachmentsOf, isRewoundMessage } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import type { PendingMessage } from "../../../state.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { useOpened } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { MessageFiles } from "./Files.tsx";
import { attachedFiles } from "./files.ts";
import { RawFailure } from "./Process.tsx";

/** What the reader wrote. It has only an outline while it has not arrived. */
export function OwnMessage({ message, isUnanswered = false }: { message: Message; isUnanswered?: boolean }) {
  const mark = useMessageMark(message.id);
  const client = useClient();
  const files = useMemo(() => attachedFiles(attachmentsOf(message), client.url), [message, client]);
  const [isOpen, toggle] = useOpened(`message:${message.id}`);
  const isTakenBack = isRewoundMessage(message);
  const isFailed = message.status === "failed";
  const hasArrived = message.meta?.["deliveryConfirmed"] === true;
  const reason = isFailed && hasArrived && isUnanswered ? message.failureReason ?? "" : null;
  return (
    <div ref={mark} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <MessageFiles files={files} end disabled={isTakenBack} />
        {!isTakenBack && (message.text !== "" || files.length === 0) && (
          <TargetOwnMessage waiting={message.status === "cancelled" || (isFailed && !hasArrived)} actions={message.text === "" ? undefined : <CopyText text={message.text} />}>{message.text}</TargetOwnMessage>
        )}
      </div>
      {reason !== null && <QuietLine {...(reason === "" ? {} : { onOpen: toggle, expanded: isOpen })}>It stopped</QuietLine>}
      {reason && isOpen && <RawFailure text={reason} />}
    </div>
  );
}

/** What the reader wrote and this window still holds. */
export function OutgoingMessage({ pending }: { pending: PendingMessage }) {
  const client = useClient();
  const files = useMemo(() => attachedFiles(pending.attachments, client.url), [pending.attachments, client]);
  return (
    <div className="flex flex-col gap-2">
      <MessageFiles files={files} end />
      {(pending.text !== "" || files.length === 0) && <TargetOwnMessage waiting>{pending.text}</TargetOwnMessage>}
    </div>
  );
}
