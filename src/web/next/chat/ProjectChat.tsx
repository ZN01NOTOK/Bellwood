import { useRef } from "react";
import { AreaRoot } from "../../ui/area.tsx";
import type { ChatTarget } from "../chat-place.ts";
import { ChatBox } from "./ChatBox.tsx";
import type { ChatLogProps } from "./ChatLog.tsx";
import { ChatMessages } from "./ChatMessages.tsx";

/** One project's conversation. Files can be dropped anywhere on it. */
export function ProjectChat({ target, focus, onFocusDone, onOpenWorker, onOpenFile }: { target: ChatTarget } & Pick<ChatLogProps, "focus" | "onFocusDone" | "onOpenWorker" | "onOpenFile">) {
  const zone = useRef<HTMLDivElement>(null);
  return (
    <AreaRoot area="chat">
      <div ref={zone} className="nc-chat">
        <ChatMessages target={target} focus={focus} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={onOpenFile} />
        <div className="nc-box"><div className="nc-box-column"><ChatBox target={target} place="main" autoFocus dropZone={zone} /></div></div>
      </div>
    </AreaRoot>
  );
}
