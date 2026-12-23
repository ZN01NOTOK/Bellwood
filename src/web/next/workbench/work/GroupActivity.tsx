import { memo, useMemo } from "react";
import type { GroupEvent, GroupReport } from "../../../../shared/task-groups.ts";
import { useWorkPage, type WorkResult } from "../../../data-view.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { FileText, Pencil } from "../../../ui/target-icons.ts";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import { dayOf } from "./times.ts";
import { eventFact } from "./work-rows.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

const ICONS = { report: FileText, renamed: Pencil };

function daysOf(pages: WorkResult["pages"]): { day: number; events: GroupEvent[] }[] {
  const days: { day: number; events: GroupEvent[] }[] = [];
  for (const event of pages.flatMap((page) => (page.kind === "history" ? page.items : []))) {
    const day = localMidnight(event.at);
    const last = days.at(-1);
    if (last?.day === day) last.events.push(event);
    else days.push({ day, events: [event] });
  }
  return days;
}

/** One thing that happened. `title` is what the Worker is called in the sessions at hand, which may not know it. */
export const EventRow = memo(function EventRow({ event, title, markRow, onOpenReport }: {
  event: GroupEvent;
  title: string | undefined;
  markRow: (node: HTMLElement | null) => void;
  onOpenReport: (report: GroupReport) => void;
}) {
  const { name, state, icon, end, report } = eventFact(event, () => title);
  return (
    <li ref={markRow}>
      <Row name={name} state={state} icon={icon && ICONS[icon]} end={end} onClick={report && (() => onOpenReport(report))} />
    </li>
  );
});

/** What happened in a group, the newest first. */
export function GroupActivity({ access, groupId, workers, deviceName, onBack, onClose }: {
  access: WorkAccess;
  groupId: number;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const list = useWorkPage(access, { window: "activity", groupId });
  const { bodyRef, rowRef } = useWorkPlace(access, list.first !== undefined, list);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const days = useMemo(() => daysOf(list.pages), [list.pages]);
  const titles = useMemo(() => new Map(workers.map((worker) => [worker.workerId, worker.title])), [workers]);
  const { open } = access;
  const openReport = useMemo(() => ({ messageId, workerId }: GroupReport) => open({ view: "original", groupId, messageId, workerId }), [open, groupId]);
  return (
    <TargetPanel title={`Group activity G${groupId}`} bodyRef={bodyRef} onBack={onBack} onClose={onClose}>
      {!list.first && <WorkUnread online={access.online} deviceName={deviceName} failed={list.failed ? "Can’t load this group" : null} onRetry={list.retry} />}
      {list.first && days.length === 0 && <Empty>No activity</Empty>}
      {list.failure === "previous" && <MoreFailed onRetry={list.retry} />}
      {days.map(({ day, events }, at) => (
        <section key={day} aria-label={dayOf(day, today)}>
          <GroupTitle flush={at === 0} name={dayOf(day, today)} />
          <ul>
            {events.map((event) => (
              <EventRow key={event.eventId} event={event} title={event.workerId === null ? undefined : titles.get(event.workerId)} markRow={rowRef(`event:${event.eventId}`)} onOpenReport={openReport} />
            ))}
          </ul>
        </section>
      ))}
      {list.failure === "next" && <MoreFailed onRetry={list.retry} />}
    </TargetPanel>
  );
}
