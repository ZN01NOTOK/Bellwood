import { useMemo } from "react";
import { attachmentsOf, isRewoundMessage } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import type { PendingMessage } from "../../../state.ts";
import { TargetOwnMessage } from "../../../ui/prose.tsx";
import { useMessageMark } from "../../../useMessageLog.ts";
import { CopyText } from "./CopyText.tsx";
import { MessageFiles } from "./Files.tsx";
import { attachedFiles } from "./files.ts";
import { StoppedLine } from "./Process.tsx";

/** What the reader wrote. It has only an outline while it has not arrived. */
export function OwnMessage({ message, isUnanswered = false }: { message: Message; isUnanswered?: boolean }) {
  const mark = useMessageMark(message.id);
  const client = useClient();
  const files = useMemo(() => attachedFiles(attachmentsOf(message), client.url), [message, client]);
  const isTakenBack = isRewoundMessage(message);
  const isFailed = message.status === "failed";
  const hasArrived = message.meta?.["deliveryConfirmed"] === true;
  const reason = isFailed && hasArrived && isUnanswered ? message.failureReason ?? "" : null;
  return (
    <div ref={mark} className="nc-parts">
      <div className="flex flex-col gap-2">
        <MessageFiles source={message.id} files={files} end disabled={isTakenBack} />
        {!isTakenBack && (message.text !== "" || files.length === 0) && (
          <TargetOwnMessage waiting={message.status === "cancelled" || (isFailed && !hasArrived)} actions={message.text === "" ? undefined : <CopyText text={message.text} />}>{message.text}</TargetOwnMessage>
        )}
      </div>
      {reason !== null && <StoppedLine id={`message:${message.id}`} reason={reason} />}
    </div>
  );
}

/** What the reader wrote and this window still holds. */
export function OutgoingMessage({ pending }: { pending: PendingMessage }) {
  const client = useClient();
  const files = useMemo(() => attachedFiles(pending.attachments, client.url).map((file) =>
    pending.failure === "attachments_missing" && file.isImage ? { ...file, url: null } : file,
  ), [pending.attachments, pending.failure, client]);
  return (
    <div className="flex flex-col gap-2">
      <MessageFiles source={pending.clientId} files={files} end />
      {(pending.text !== "" || files.length === 0) && <TargetOwnMessage waiting actions={pending.text === "" ? undefined : <CopyText text={pending.text} />}>{pending.text}</TargetOwnMessage>}
    </div>
  );
}
