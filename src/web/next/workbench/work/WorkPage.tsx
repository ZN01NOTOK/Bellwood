import { memo } from "react";
import type { TaskGraph } from "../../../../shared/index.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import type { NeedWorkersFn } from "../../../usePendingWorkerNavigation.ts";
import { useWorkAccess } from "../../../work-visit.ts";
import { DonePage } from "./DonePage.tsx";
import { GraphHistory } from "./GraphHistory.tsx";
import { GroupActivity } from "./GroupActivity.tsx";
import { GroupMembers } from "./GroupMembers.tsx";
import type { OpenCard } from "./needs-you.ts";
import { ReportOriginal } from "./ReportOriginal.tsx";
import { RunningGraph } from "./RunningGraph.tsx";
import { WorkerReports } from "./WorkerReports.tsx";
import { ProjectWorkHome, WorkHome } from "./WorkHome.tsx";

/** The right column while it shows Work. Which page of it is up to the visit, and every visit starts its page anew. */
export const WorkPage = memo(function WorkPage({ workers, graphs, pmId, onOpenCard, onNeedWorkers, deviceName, onBack, onClose, onOpenWorker, onOpenMessage }: {
  graphs?: readonly TaskGraph[];
  /** Every Worker of the project at hand, finished or not. */
  workers: readonly WorkerEntry[];
  deviceName: string;
  pmId?: number | undefined;
  onOpenCard?: OpenCard;
  onNeedWorkers?: NeedWorkersFn;
  /** Needed on every page behind the first one, which never shows it. */
  onBack: (() => void) | undefined;
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
  /** Shows a message in the conversation and marks it. */
  onOpenMessage: (messageId: number) => void;
}) {
  const access = useWorkAccess();
  if (access === null) {
    if (pmId === undefined) return <WorkHome deviceName={deviceName} access={null} workers={workers} onClose={onClose} onOpenWorker={onOpenWorker} />;
    return <ProjectWorkHome deviceName={deviceName} pmId={pmId} onOpenCard={onOpenCard} access={null} workers={workers} onClose={onClose} onOpenWorker={onOpenWorker} />;
  }
  if (access.denied) return <TargetPanel title="Work" hideHeading onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  const { pageId, visit: { target } } = access;
  switch (target.view) {
    case "overview":
      return <ProjectWorkHome key={pageId} graphs={graphs} onOpenCard={onOpenCard} pmId={access.pmId} deviceName={deviceName} access={access} workers={workers} onClose={onClose} onOpenWorker={onOpenWorker} />;
    case "history":
      return <DonePage key={pageId} liveWorkers={workers} access={access} deviceName={deviceName} onOpenWorker={onOpenWorker} onBack={onBack} onClose={onClose} />;
    case "graph":
      return <GraphHistory key={pageId} access={access} item={target.item} workers={workers} onNeedWorkers={onNeedWorkers} onOpenWorker={onOpenWorker} onBack={onBack} onClose={onClose} />;
    case "running":
    case "step":
      return <RunningGraph key={pageId} target={target} graphs={graphs ?? []} access={access} workers={workers} deviceName={deviceName} onOpenCard={onOpenCard} onNeedWorkers={onNeedWorkers} onOpenWorker={onOpenWorker} onBack={onBack} onClose={onClose} />;
    case "group":
      return <GroupMembers key={pageId} access={access} workers={workers} deviceName={deviceName} onBack={onBack} onClose={onClose} groupId={target.groupId} onOpenWorker={onOpenWorker} />;
    case "activity":
      return <GroupActivity key={pageId} access={access} workers={workers} deviceName={deviceName} onBack={onBack} onClose={onClose} groupId={target.groupId} />;
    case "reports":
      return <WorkerReports key={pageId} access={access} deviceName={deviceName} onBack={onBack} onClose={onClose} groupId={target.groupId} workerId={target.workerId} />;
    case "original":
      return <ReportOriginal key={pageId} access={access} workers={workers} deviceName={deviceName} onBack={onBack} onClose={onClose} groupId={target.groupId} messageId={target.messageId} workerId={target.workerId} onOpenWorker={onOpenWorker} onOpenMessage={onOpenMessage} />;
  }
});
