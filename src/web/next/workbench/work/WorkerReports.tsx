import { useMemo } from "react";
import type { GroupReport } from "../../../../shared/task-groups.ts";
import { useWorkPage } from "../../../data-view.ts";
import type { WorkResult } from "../../../data-view.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { FileText } from "../../../ui/target-icons.ts";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import { reportLabel, reportStatus, sourceLabel } from "../../../worker-facts.ts";
import { dayAndTime } from "./times.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

interface Section {
  readonly name: string;
  readonly from?: string;
  readonly reports: GroupReport[];
}

/** What a Worker reported in this group, and then what it had reported elsewhere, by where it was. */
function sectionsOf(pages: WorkResult["pages"], groupId: number): Section[] {
  const sections = new Map<string, Section>();
  for (const page of pages) {
    if (page.kind !== "reports") continue;
    for (const report of page.items) {
      const from = report.beforeJoin ? sourceLabel(report) : undefined;
      const key = from ?? "";
      const name = from === undefined ? `${page.group.name} G${groupId}` : `Before joining G${groupId}`;
      if (!sections.has(key)) sections.set(key, { name, from, reports: [] });
      sections.get(key)!.reports.push(report);
    }
  }
  return [...sections.values()];
}

/** Every report of one Worker that its group may read. */
export function WorkerReports({ access, groupId, workerId, deviceName, onBack, onClose }: {
  access: WorkAccess;
  groupId: number;
  workerId: number;
  deviceName: string;
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const list = useWorkPage(access, { window: "reports", groupId, workerId });
  const { bodyRef, rowRef } = useWorkPlace(access, list.first !== undefined, list);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const sections = useMemo(() => sectionsOf(list.pages, groupId), [list.pages, groupId]);
  const hasLeft = list.status === 404;
  return (
    <TargetPanel title={`#${workerId} reports G${groupId}`} bodyRef={bodyRef} onBack={onBack} onClose={onClose}>
      {!list.first && (hasLeft
        ? <Empty>This Worker left the group</Empty>
        : <WorkUnread online={access.online} deviceName={deviceName} failed={list.failed ? "Can’t load these reports" : null} onRetry={list.retry} />)}
      {list.first && sections.length === 0 && <Empty>No reports</Empty>}
      {list.failure === "previous" && <MoreFailed onRetry={list.retry} />}
      {sections.map(({ name, from, reports }, at) => (
        <section key={from ?? ""} aria-label={from ? `${name}, ${from}` : name}>
          <GroupTitle flush={at === 0} name={name} end={from} />
          <ul>
            {reports.map((report) => (
              <li key={report.messageId} ref={rowRef(`report:${report.messageId}`)}>
                <Row
                  name={`#${report.workerId} ${reportLabel(report)}`}
                  state={reportStatus(report) === "failed" ? "error" : undefined}
                  icon={FileText}
                  end={dayAndTime(report.createdAt, today)}
                  onClick={() => access.open({ view: "original", groupId, messageId: report.messageId, workerId: report.workerId })}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {list.failure === "next" && <MoreFailed onRetry={list.retry} />}
    </TargetPanel>
  );
}
