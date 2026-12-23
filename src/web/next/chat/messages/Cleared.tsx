import { useMemo, useState } from "react";
import type { DeviceKey } from "../../../devices.ts";
import { displayText } from "../../../markdown-files.ts";
import type { WorkerOutcome } from "../../../selectors.ts";
import { QuietLine } from "../../../ui/row.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { fullReportOf } from "../../../worker-report-view.ts";
import { ChatActsContext, createOpened } from "./chat-acts.ts";
import type { ChatActs } from "./chat-acts.ts";
import { ReplyFoot, StoppedLine } from "./Process.tsx";
import { ReplyText } from "./Reply.tsx";
import { WorkerReport } from "./Said.tsx";

/** How one piece of a Worker's work ended, from what its project kept. */
export function KeptOutcome({ outcome: { id, line, reportBody } }: { outcome: WorkerOutcome }) {
  const summary = line.summary?.trim() ?? "";
  if (line.event !== "report") return <StoppedLine id={`outcome:${id}`} reason={summary} />;
  const report = reportBody === null ? null : fullReportOf(reportBody);
  const text = reportBody === null ? summary : displayText(reportBody);
  if (!report && text === "") return null;
  return (
    <>
      <div className="nc-parts">{report ? <WorkerReport report={report} /> : <ReplyText text={text} />}</div>
      <div className="nc-near"><ReplyFoot copy={reportBody ?? summary} /></div>
    </>
  );
}

/** What is left of a Worker whose messages were cleared: its reports, and why it stopped. */
export function ClearedChat({ device, outcomes }: { device: DeviceKey; outcomes: readonly WorkerOutcome[] }) {
  const [opened] = useState(createOpened);
  const scroll = useScrollArea<HTMLDivElement>();
  const acts = useMemo<ChatActs>(() => ({ device, opened }), [device, opened]);
  return (
    <ChatActsContext.Provider value={acts}>
      <div className="nc-log">
        <div ref={scroll} role="log" aria-label="Messages" className="nc-scroll nc-low">
          <div className="nc-column nc-panel nc-parts">
            <QuietLine>Older messages were cleared</QuietLine>
            {outcomes.map((outcome) => <KeptOutcome key={outcome.id} outcome={outcome} />)}
          </div>
        </div>
      </div>
    </ChatActsContext.Provider>
  );
}
