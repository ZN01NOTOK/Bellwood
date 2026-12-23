import { useRef } from "react";
import type { RefObject } from "react";
import { useChatHost } from "../../../chat-host.tsx";
import { useDeviceRead } from "../../../data-view.ts";
import { webErrorText } from "../../../format.ts";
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
  const { draft: { deviceKey: device, pmId }, text, staging, submit, failure } = start;
  const { computer } = useChatHost();
  const { guard } = useUnsavedGuard();
  const read = useDeviceRead(device);
  const now = useNow(MINUTE_TICK_MS);
  const stop = useStop(null, null);
  const hadFocus = useRef(true);
  const id = `new:${device}:${pmId}`;
  const closed = closedOf({ computer, device: read, project: "", archivedAt: null, worker: null, now });
  if (closed) return <ClosedInput id={id} closed={closed} pmId={null} draft={text} staging={staging} />;

  // It opens the new chat, so it may leave something else that is not saved.
  const send = (words: string, files: File[]) => guard(() => staging.track(submit(words, files).then(() => undefined)));
  return (
    <InputEditor
      source={{ view: null, draftPmId: pmId, pending: NO_PENDING, pm: null, personaRev: 0, project: "", computer }}
      commands={null}
      onSend={send}
      sendError={failure === null ? "" : webErrorText(failure.cause).text}
      draft={text}
      staging={staging}
      stop={stop}
      canWrite={read.writable && !start.busy}
      showModel={false}
      dropZone={dropZone}
      hadFocus={hadFocus}
    />
  );
}
