import { useMemo, useRef } from "react";
import { AreaRoot } from "../../ui/area.tsx";
import type { ChatTarget } from "../chat-place.ts";
import { ChatBox } from "./ChatBox.tsx";
import type { ChatLogProps } from "./ChatLog.tsx";
import { ChatMessages } from "./ChatMessages.tsx";

/** One project's conversation. Files can be dropped anywhere on it. */
export function ProjectChat({ target, autoFocus, focus, onFocusDone, onOpenWorker, onOpenFile }: { target: ChatTarget; autoFocus?: boolean } & Pick<ChatLogProps, "focus" | "onFocusDone" | "onOpenWorker" | "onOpenFile">) {
  const zone = useRef<HTMLDivElement>(null);
  const { device, conversationId } = target;
  const messages = useMemo(() => (
    <ChatMessages target={{ device, conversationId }} focus={focus} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={onOpenFile} />
  ), [device, conversationId, focus, onFocusDone, onOpenWorker, onOpenFile]);
  return (
    <AreaRoot area="chat">
      <div ref={zone} className="nc-chat">
        {messages}
        <div className="nc-box"><div className="nc-box-column"><ChatBox target={target} place="main" autoFocus={autoFocus} dropZone={zone} /></div></div>
      </div>
    </AreaRoot>
  );
}
