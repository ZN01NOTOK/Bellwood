import { useProjectText } from "../../../reference-text.ts";
import { useMemo, useState } from "react";
import type { DeviceKey } from "../../../devices.ts";
import type { WorkerOutcome } from "../../../selectors.ts";
import { TargetReply, TargetReplyFoot } from "../../../ui/prose.tsx";
import { QuietLine } from "../../../ui/row.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { ChatActsContext, createOpened, idlePlayer } from "./chat-acts.ts";
import type { ChatActs } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { StoppedLine } from "./Process.tsx";
import { ReplyText } from "./Reply.tsx";
import { reportPartsOf } from "./reply-parts.ts";

/** How one piece of a Worker's work ended, from what its project kept. */
export function KeptOutcome({ outcome: { id, line, reportBody, at } }: { outcome: WorkerOutcome }) {
  const context = useProjectText(line.referenceVersion, at);
  const summary = line.summary?.trim() ?? "";
  if (line.event !== "report") return <StoppedLine id={`outcome:${id}`} reason={summary} />;
  const parts = (reportBody === null ? [summary] : reportPartsOf(reportBody)).filter((part) => part !== "");
  if (parts.length === 0) return null;
  return (
    <TargetReply><div className="nc-parts">
      {parts.map((part, i) => <ReplyText context={context} key={i} text={part} />)}
      <div className="nc-near"><TargetReplyFoot><CopyText text={reportBody ?? summary} /></TargetReplyFoot></div>
    </div></TargetReply>
  );
}

/** What is left of a Worker whose messages were cleared: its reports, and why it stopped. */
export function ClearedChat({ device, outcomes }: { device: DeviceKey; outcomes: readonly WorkerOutcome[] }) {
  const [opened] = useState(createOpened);
  const scroll = useScrollArea<HTMLDivElement>();
  const acts = useMemo<ChatActs>(() => ({ device, opened, player: idlePlayer }), [device, opened]);
  return (
    <ChatActsContext.Provider value={acts}>
      <div className="nc-log">
        <div ref={scroll} role="log" aria-label="Messages" className="nc-scroll">
          <div className="nc-column nc-panel nc-parts">
            <QuietLine>Older messages were cleared</QuietLine>
            {outcomes.map((outcome) => <KeptOutcome key={outcome.id} outcome={outcome} />)}
          </div>
        </div>
      </div>
    </ChatActsContext.Provider>
  );
}
