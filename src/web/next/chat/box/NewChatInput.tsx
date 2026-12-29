import { webErrorText } from "../../../format.ts";
import { useRef } from "react";
import type { RefObject } from "react";
import { useChatHost } from "../../../chat-host.tsx";
import { useDeviceRead } from "../../../data-view.ts";
import { noticeOf } from "./edge.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { PendingMessage } from "../../../state.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import type { SideChatStart } from "../../../use-side-chat.ts";
import { useNow } from "../../../useNow.ts";
import { useStop } from "../../../useStop.ts";
import { ClosedInput } from "./ClosedInput.tsx";
import { closedOf } from "./closed.ts";
import { InputEditor } from "./InputEditor.tsx";

const NO_PENDING: readonly PendingMessage[] = [];

/** The message box of a side chat that its first message creates. What was not sent stays in it. */
export function NewChatInput({ start, dropZone }: { start: SideChatStart; dropZone: RefObject<HTMLElement | null> }) {
  const { draft: { deviceKey: device, pmId }, text, staging, submit, uncertain } = start;
  const { computer } = useChatHost();
  const { guard } = useUnsavedGuard();
  const read = useDeviceRead(device);
  const now = useNow(MINUTE_TICK_MS);
  const stop = useStop(null, null);
  const hadFocus = useRef(true);
  const id = `new:${device}:${pmId}`;
  const closed = closedOf({ computer, device: read, project: "", archivedAt: start.archivedAt ?? null, worker: null, now });
  if (closed) return <ClosedInput id={id} closed={closed} pmId={read.writable ? pmId : null} uncertain={!!text.attempt?.getState()} draft={text} staging={staging} />;

  // It opens the new chat, so it may leave something else that is not saved.
  const send = (words: string, files: File[]) => guard(() => staging.track(submit(words, files).then(() => undefined)));
  return (
    <InputEditor
      source={{ view: null, draftPmId: pmId, pending: NO_PENDING, pm: null, personaRev: 0, project: "", computer }}
      commands={null}
      onSend={send}
      sendError={start.failure ? webErrorText(start.failure.cause).text : start.error}
      outside={uncertain ? noticeOf({ id, text: uncertain.missing ? "Couldn’t confirm this was sent. Its files weren’t kept. Check your chats before sending again." : "Couldn’t confirm this was sent.",
        ...(!uncertain.missing ? { action: { label: "Try again", run: () => send(text.get().trim(), staging.files.map(item => item.file)) } } : {}), onDismiss: uncertain.dismiss }) : null}
      draft={text}
      staging={uncertain ? { ...staging, busy: true } : staging}
      stop={stop}
      canWrite={read.writable && !start.busy && !uncertain}
      showModel={false}
      dropZone={dropZone}
      hadFocus={hadFocus}
    />
  );
}
