import { useRef } from "react";
import { AreaRoot } from "../../ui/area.tsx";
import type { ChatTarget } from "../chat-place.ts";
import { ChatBox } from "./ChatBox.tsx";
import { ChatMessages } from "./ChatMessages.tsx";

/** One project's conversation. Files can be dropped anywhere on it. */
export function ProjectChat({ target }: { target: ChatTarget }) {
  const zone = useRef<HTMLDivElement>(null);
  return (
    <AreaRoot area="chat">
      <div ref={zone} className="nc-chat">
        <ChatMessages target={target} />
        <div className="nc-box"><div className="nc-box-column"><ChatBox target={target} place="main" autoFocus dropZone={zone} /></div></div>
      </div>
    </AreaRoot>
  );
}
