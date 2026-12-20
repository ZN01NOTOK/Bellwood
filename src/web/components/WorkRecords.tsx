import { useEffect, useMemo, useState } from "react";
import type { GroupMember, GroupReport, WorkerFailure, HistoryItem, TaskGroup } from "../../shared/task-groups.ts";
import { cleanWorkerTitle } from "../format.ts";
import { COMPLETED_WORK_MAX_PAGES, RECENT_WORK_ROWS } from "../limits.ts";
import { workersByWorkerId } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronRight, Circle } from "../ui/icons.ts";
import { PanelRow, PanelSection, PanelSectionHeader } from "../ui/panel.tsx";
import { usePendingWorkerNavigation } from "../usePendingWorkerNavigation.ts";
import type { WorkResult } from "../useWorkPage.ts";
import { completedDaysOf, prLabelOf } from "../work-panel-model.ts";
import { completedEntriesOf, recentEntriesOf } from "../work-overview-model.ts";
import type { WorkAccess } from "../work-visit.ts";
import type { WorkStatus } from "../work-status.ts";
import { activityFact, reportLabel, reportStatus } from "../worker-facts.ts";
import { CompletedGroupRow, CompletedItemRow, DayLabel, FinishedLabel, formatClockTime } from "./CompletedTab.tsx";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { StatusShimmer } from "./StatusShimmer.tsx";
import type { WorkOverviewProps } from "./WorkOverview.tsx";
import { listStatusInText, workStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";

export type DesktopProps = WorkOverviewProps & { access: WorkAccess };

export function WorkPaging({ list, before = false, label = "Show more" }: { list: WorkResult; before?: boolean; label?: string }) {
  if (before && !list.newer) return null;
  if (list.failed && !before) return <div role="alert" className="flex items-center justify-between gap-2 py-2 type-row">
    {list.status === 404 ? "Record unavailable" : "Couldn’t load records"}
    <Button variant="ghost" size="sm" onClick={list.retry}>Retry</Button>
  </div>;
  if (list.loading && !before) return <div role="status" className="type-row py-2"><StatusShimmer text="Loading…" /></div>;
  return before || list.more ? <Button size="sm" variant="ghost" className="work-history-link" disabled={list.loading}
    onClick={before ? list.previous : list.next}>{before ? "Show newer" : label}</Button> : null;
}

export function FactIcon({ report, failure }: { report?: GroupReport | null; failure?: WorkerFailure }) {
  const status = reportStatus(report, failure);
  return status ? <WorkStatusIcon status={status} /> : <Circle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

export function RecordRow({ title, sub, action, icon, status, statusInTitle, time, extra }: {
  title: string; sub?: string; action?: () => void; icon?: React.ReactNode; time?: React.ReactNode; extra?: React.ReactNode;
  status?: WorkStatus | null; statusInTitle?: boolean;
}) {
  const data = listStatusInText(status) ? workStatusData(status) : undefined;
  const lead = status === undefined ? icon : status === null ? <FactIcon /> : <WorkStatusIcon tone="list" status={status} />;
  const text = <span className="work-record-text flex min-w-0 flex-1 flex-col text-left">
    <span className="type-work-title truncate" title={title} {...(statusInTitle && data)}>{title}</span>
    {sub && <span className="type-work-meta truncate text-muted-foreground" title={sub} {...(!statusInTitle && data)}>{sub}</span>}
  </span>;
  const content = <>{lead && <span className={sub ? "work-item-lead self-start" : "work-item-lead"}>{!data && lead}</span>}{text}
    {time != null && <span className="type-work-meta shrink-0 text-muted-foreground">{time}</span>}</>;
  return <div className="work-record flex min-w-0 items-center gap-1">
    {action ? <PanelRow density="comfortable" bleed="none" className="min-w-0 flex-1 gap-2 py-1" onClick={action}>
      {content}{!extra && !time && <ChevronRight aria-hidden="true" className="work-row-chevron size-4 shrink-0" />}
    </PanelRow> : <div className="flex min-h-10 min-w-0 flex-1 items-center gap-2 px-[var(--row-bleed-x)] py-1">{content}</div>}
    {extra}
  </div>;
}

function outcomeLabel(status: WorkStatus | null, report?: GroupReport | null, failure?: WorkerFailure) {
  if (status === "done") return "Reported done";
  if (status === "cancelled") return "Cancelled";
  if (!status && report?.reportedCommit && !report.reportedVerdict) return "Commit not verified";
  return reportLabel(report, failure);
}

function WorkerRecord({ worker, props, time, group, prUrl, nested }: {
  worker: GroupMember | Extract<HistoryItem, { kind: "worker" }>; props: DesktopProps; time?: React.ReactNode;
  group?: TaskGroup; prUrl?: string | null; nested?: boolean;
}) {
  const report = worker.latestReport;
  const ended = !("status" in worker) || worker.status === "ended";
  const live = props.workers.find(w => w.workerId === worker.workerId);
  const current = live?.taskGroup ? live : "status" in worker ? worker : undefined;
  const active = !ended && current ? activityFact(current, report, worker.failure) : null;
  const status = active?.status ?? reportStatus(report, worker.failure, "outcome" in worker ? worker.outcome : "ended");
  const sub = active?.label ?? outcomeLabel(status, report, worker.failure);
  const label = prLabelOf(prUrl ?? null);
  return <div data-work-row={"worker:" + worker.workerId} className={nested ? "pl-6" : undefined}>
    <RecordRow title={"#" + worker.workerId + " " + cleanWorkerTitle(worker.title)} time={time} sub={sub}
      status={active?.activityUnknown ? null : status}
      action={() => props.onOpenWorker(worker.conversationId)}
      extra={group || label ? <>
        {group && <Button data-control="group" title={group.name} size="sm" variant="ghost" className="shrink-0 tabular-nums"
          onClick={() => props.access.open({ view: "group", groupId: group.id })}>G{group.id}</Button>}
        {label && prUrl && <a className="work-completed-pr type-meta shrink-0" href={prUrl} target="_blank" rel="noopener noreferrer">{label}</a>}
      </> : null} />
  </div>;
}

export function Members({ props, list, label }: { props: DesktopProps; list: WorkResult; label: string }) {
  if (list.first?.total === 0) return null;
  return <PanelSection density="lg" aria-label={label}>
    <PanelSectionHeader label={label} count={list.first?.total} />
    <WorkPaging list={list} before />
    <div className="work-item-list">
      {list.pages.map(page => page.kind === "workers" || page.kind === "members" ? page.items.map(worker =>
        <WorkerRecord key={worker.workerId} worker={worker} props={props} group={"taskGroup" in worker ? worker.taskGroup : undefined}
          time={worker.endedAt != null ? <FinishedLabel finishedAt={worker.endedAt} /> : undefined} />) : null)}
    </div>
    <WorkPaging list={list} />
  </PanelSection>;
}

export function CompletedRecords({ props, list, recent }: { props: DesktopProps; list: WorkResult; recent?: boolean }) {
  const { visit } = props.access;
  const [expanded, setExpanded] = useState(visit.expanded);
  const workerByKey = useMemo(() => workersByWorkerId(props.workers), [props.workers]);
  const { requestWorker } = usePendingWorkerNavigation({ workerByKey, onNeedWorkers: props.onNeedWorkers,
    onOpenWorker: props.onOpenGraphWorker ?? props.onOpenWorker, scopeKey: props.routeKey });
  const days = completedDaysOf(list.pages.flatMap(p => p.kind === "completed" ? [{ items: p.items, total: p.total ?? 0, next: null }] : []));
  const sections = recent ? [{ dayStart: 0, entries: recentEntriesOf(days, RECENT_WORK_ROWS) }]
    : days.map(day => ({ dayStart: day.dayStart, entries: completedEntriesOf(day.items) }));
  const needsMore = recent && (sections[0]?.entries.length ?? 0) < RECENT_WORK_ROWS;
  useEffect(() => {
    if (needsMore && list.more && !list.failed && !list.loading && list.pages.length < COMPLETED_WORK_MAX_PAGES) list.next();
  }, [needsMore, list]);
  const toggle = (key: string) => {
    visit.expand(expanded === key ? undefined : key);
    setExpanded(visit.expanded);
  };
  function record(item: HistoryItem, nested = false) {
    const key = item.kind === "graph" ? "graph:" + item.graphId : "worker:" + item.workerId;
    if (item.kind === "worker" && item.workerKind !== "side_chat") {
      return <WorkerRecord key={key} worker={item} group={item.taskGroup} props={props} prUrl={item.prUrl} nested={nested}
        time={recent ? <FinishedLabel finishedAt={item.finishedAt} /> : formatClockTime(item.finishedAt)} />;
    }
    return <div key={key} data-work-row={key}>
      <CompletedItemRow desktop nested={nested} dayTime={!!recent} item={item} isExpanded={expanded === key} workerByKey={workerByKey}
        onOpenWorker={props.onOpenWorker} onToggleGraph={() => {
          toggle(key);
          if (item.kind === "graph" && visit.expanded) void props.onNeedWorkers(item.steps.flatMap(s => s.workerIds ?? []));
        }}
        onActivateStep={(graph, step) => {
          const node = graph.nodes.find(n => n.key === step);
          const id = node && resolveBoundWorker(node, workerByKey).workerId;
          if (id) requestWorker(id);
        }} />
    </div>;
  }
  return <>
    {!recent && <WorkPaging list={list} before />}
    {sections.map(({ dayStart, entries }) => <div key={dayStart}>
      {!recent && <PanelSectionHeader className="mt-4" label={<DayLabel dayStart={dayStart} />} />}
      <div className="work-recent-list">
        {entries.map(entry => {
          if (entry.kind === "item") return record(entry.item);
          const key = dayStart + ":" + entry.key;
          return <div key={key}>
            <CompletedGroupRow {...entry} desktop partial={list.first?.total == null || list.more || list.newer}
              groupKey={key} dayTime={!!recent} isExpanded={expanded === key} onToggle={toggle} />
            {expanded === key && entry.items.map(item => record(item, true))}
          </div>;
        })}
      </div>
    </div>)}
    {(!recent || list.failed || list.loading) && <WorkPaging list={list} />}
  </>;
}
