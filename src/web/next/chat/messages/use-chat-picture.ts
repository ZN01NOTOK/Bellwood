import { useCallback, useMemo, useState } from "react";
import { askOf, attachmentsOf, deliverableOriginOfFile, isRewoundMessage } from "../../../../shared/index.ts";
import type { Message, MessageId, SentFile } from "../../../../shared/index.ts";
import { useClient } from "../../../device-scope.tsx";
import { holdRead, readDevice } from "../../../read-scope.ts";
import type { PendingMessage } from "../../../state.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import type { PlaceOwner } from "../chat-places.ts";
import { answerIn, placeAnswers } from "../own-answers.ts";
import { attachedFiles, chatFilesOf, filesOfReply } from "./files.ts";
import type { ChatFile } from "./files.ts";

interface Selection {
  source: MessageId | string;
  file: ChatFile;
}

function pictureOf({ source, file }: Selection, messages: readonly Message[], pending: readonly PendingMessage[], url: (path: string) => string) {
  let files: ChatFile[];
  let reply: SentFile[] | undefined;
  if (typeof source === "string") {
    const outgoing = pending.find((item) => item.clientId === source);
    if (!outgoing || outgoing.failure === "attachments_missing") return null;
    files = attachedFiles(outgoing.attachments, url);
  } else {
    const message = placeAnswers([...messages]).find((item) => item.id === source);
    if (!message || isRewoundMessage(message)) return null;
    if (message.sender === "user") files = attachedFiles(attachmentsOf(message), url);
    else {
      reply = filesOfReply(message);
      const ask = askOf(message);
      files = [...chatFilesOf(reply, source, url), ...(ask ? attachedFiles(answerIn(ask).attachments, url) : [])];
    }
  }
  const match = files.find((item) => item.key === file.key && item.url === file.url && item.sent?.messageId === file.sent?.messageId && item.sent?.index === file.sent?.index);
  if (!match?.isImage || !match.url) return null;
  const { name, mime, size, sent } = match;
  // A handed-over copy can have no original on this computer.
  const handed = reply?.[files.indexOf(match)];
  const copyOnly = handed && deliverableOriginOfFile(handed) === null;
  const target = copyOnly ? null : sent ? { kind: "sent" as const, ...sent } : { kind: "upload" as const, id: match.key };
  return { name, mime, size, url: match.url, target };
}

/** Keep one selection with the visit, independent of which rows the virtual list mounts. */
export function useChatPicture(owner: PlaceOwner, messages: readonly Message[], pending: readonly PendingMessage[]) {
  const client = useClient();
  const { guard } = useUnsavedGuard();
  const [held] = useState(() => holdRead(owner));
  const [selection, select] = useState<Selection | null>(null);
  const close = useCallback(() => select(null), []);
  const onPicture = useCallback((source: MessageId | string, file: ChatFile) => {
    if (!held()) return;
    guard(() => {
      if (held()) select({ source, file });
    });
  }, [guard, held]);
  const picture = useMemo(() => selection && readDevice(client.device) === owner.device
    ? pictureOf(selection, messages, pending, client.url)
    : null, [selection, messages, pending, client, owner]);
  if (selection && !picture) select(null);
  return { picture, onPicture, close };
}
