import { useRef } from "react";
import { useLiveRead } from "../../data-view.ts";
import { workerPhaseOf } from "../../selectors.ts";
import { AreaRoot } from "../../ui/area.tsx";
import { Empty } from "../../ui/empty.tsx";
import type { SideChatStart } from "../../use-side-chat.ts";
import type { ChatTarget } from "../chat-place.ts";
import type { ChatInputProps } from "./box/ChatInput.tsx";
import { NewChatInput } from "./box/NewChatInput.tsx";
import { ChatBox } from "./ChatBox.tsx";
import type { ChatLogProps } from "./ChatLog.tsx";
import { ChatMessages } from "./ChatMessages.tsx";
import { PanelChat } from "./PanelChat.tsx";

export interface SideChatProps extends Pick<ChatLogProps, "focus" | "onFocusDone" | "onOpenWorker" | "onOpenFile">, Pick<ChatInputProps, "notice"> {
  readonly target: ChatTarget;
}

/** A side chat that has begun. Its end, and what is handed back to the project, have no approved screen yet. */
export function SideChat({ target, notice, focus, onFocusDone, onOpenWorker, onOpenFile }: SideChatProps) {
  const { device, conversationId: id } = target;
  const zone = useRef<HTMLDivElement>(null);
  const hasEnded = useLiveRead(device, (state) => state?.conversations[id] !== undefined && workerPhaseOf(state, id) === "ended");
  if (hasEnded) return <AreaRoot area="chat"><Empty>Not ready yet</Empty></AreaRoot>;
  return (
    <PanelChat zone={zone} box={<ChatBox target={target} place="panel" autoFocus dropZone={zone} notice={notice} />}>
      <ChatMessages target={target} place="panel" focus={focus} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={onOpenFile} />
    </PanelChat>
  );
}

export interface NewSideChatProps {
  /** From `useSideChatNavigation`, which keeps what is typed while a file covers this. */
  readonly start: SideChatStart;
}

/** A side chat before its first message, which creates it. */
export function NewSideChat({ start }: NewSideChatProps) {
  const zone = useRef<HTMLDivElement>(null);
  const { deviceKey, pmId } = start.draft;
  return (
    <PanelChat zone={zone} box={<NewChatInput key={`${deviceKey}:${pmId}`} start={start} dropZone={zone} />}>
      <div className="nc-log" />
    </PanelChat>
  );
}
