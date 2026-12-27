import { useProjectText, useReferenceText } from "../../../reference-text.ts";
import { useEffect } from "react";
import type { GroupReport } from "../../../../shared/task-groups.ts";
import { unwrapWorkerReportText } from "../../../../shared/worker.ts";
import { TargetSettingsRow } from "../../../components/SettingsList.tsx";
import { useWorkPage } from "../../../data-view.ts";
import type { WorkResult } from "../../../data-view.ts";
import { COMPLETED_WORK_MAX_PAGES, MINUTE_TICK_MS } from "../../../limits.ts";
import { REPORT_PLUGINS } from "../../../report-prose.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { TargetPanel } from "../../../ui/panel.tsx";
import { TargetProse } from "../../../ui/prose.tsx";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import { dayAndTime } from "./times.ts";
import { workerName } from "./work-rows.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

const COMMIT_CHARS = 7;

/** Reads on towards the beginning of a report that was entered in its middle, where a line may start halfway. True while it does. */
function useFromBeginning(list: WorkResult, online: boolean): boolean {
  const missing = online && list.newer && !list.failed && list.pages.length < COMPLETED_WORK_MAX_PAGES;
  useEffect(() => {
    if (missing && list.canPage) list.previous();
  }, [missing, list]);
  return missing;
}

/** What the Worker is called. The live list knows most of them, and the computer is asked for the others. */
function useWorkerTitle(access: WorkAccess, workerId: number, workers: readonly WorkerEntry[]): string | undefined {
  const live = workers.find((worker) => worker.workerId === workerId)?.title;
  const search = useWorkPage(access, live === undefined ? { window: "workers", search: `#${workerId}` } : null);
  if (live !== undefined) return live;
  return search.pages.flatMap((page) => (page.kind === "workers" ? page.items : [])).find((worker) => worker.workerId === workerId)?.title;
}

const commitOf = ({ reportedCommit, reviewFact }: GroupReport): string | null =>
  reportedCommit ? `${reportedCommit.slice(0, COMMIT_CHARS)}, ${reviewFact?.verification === "verified" ? "verified" : "not verified"}` : null;

/** One report as the Worker wrote it, with where it comes from. */
export function ReportOriginal({ access, groupId, messageId, workerId, workers, deviceName, onBack, onClose, onOpenWorker, onOpenMessage }: {
  access: WorkAccess;
  groupId: number;
  messageId: number;
  workerId: number;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onBack: (() => void) | undefined;
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
  onOpenMessage: (messageId: number) => void;
}) {
  const list = useWorkPage(access, { groupId, messageId });
  const isFilling = useFromBeginning(list, access.online);
  const title = useWorkerTitle(access, workerId, workers);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const parts = list.pages.flatMap((page) => (page.kind === "original" ? page.items : []));
  const report = isFilling ? undefined : parts[0];
  const references = useReferenceText(useProjectText(list.newer ? undefined : report?.referenceVersion, report?.createdAt ?? 0));
  const { bodyRef, rowRef, textRef } = useWorkPlace(access, report !== undefined, list);
  // The parts are cut anywhere, so they are one text again before anything reads them as Markdown.
  const written = parts.map((part) => part.text).join("");
  const text = title === undefined || list.newer ? written : unwrapWorkerReportText({ id: workerId, title }, written);
  const conversationId = report?.workerConversationId;
  const commit = report && commitOf(report);
  const isGone = list.status === 404;
  return (
    <TargetPanel title={`Report G${groupId}`} bodyRef={bodyRef} onBack={onBack} onClose={onClose}>
      {!report && (
        <WorkUnread online={access.online} deviceName={deviceName} failed={isGone ? "This report is gone" : list.failed ? "Can’t load this report" : null} onRetry={isGone ? undefined : list.retry} />
      )}
      {report && (
        <div ref={rowRef(`report:${messageId}`)}>
          <TargetSettingsRow label="Worker" value={workerName(workerId, title)} onOpen={conversationId === undefined ? undefined : () => onOpenWorker(conversationId)} />
          <TargetSettingsRow label="Reported" value={dayAndTime(report.createdAt, today)} />
          {commit && <TargetSettingsRow label="Commit" value={commit} />}
          <TargetSettingsRow label="Original message" value={`M${messageId}`} onOpen={() => onOpenMessage(messageId)} />
        </div>
      )}
      {report && <MoreFailed list={list} side="previous" />}
      {report && <div ref={textRef} className="px-3 pt-3"><TargetProse references={references} text={text} remarkPlugins={REPORT_PLUGINS} /></div>}
      {report && <MoreFailed list={list} side="next" />}
    </TargetPanel>
  );
}
