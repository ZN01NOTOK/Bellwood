import { AreaRoot } from "../../ui/area.tsx";
import { EndBar } from "../../ui/empty.tsx";
import type { ChatTarget } from "../chat-place.ts";
import { ChatMessages } from "./ChatMessages.tsx";

/** One project's conversation. */
export function ProjectChat({ target }: { target: ChatTarget }) {
  return (
    <AreaRoot area="chat">
      <div className="nc-chat">
        <ChatMessages target={target} />
        <div className="nc-box"><div className="nc-box-column"><EndBar id="not-ready">Not ready yet</EndBar></div></div>
      </div>
    </AreaRoot>
  );
}
