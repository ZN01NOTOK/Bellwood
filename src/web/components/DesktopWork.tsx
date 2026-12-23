import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAX_WORKER_TITLE_CHARS } from "../../shared/limits.ts";
import type { GroupEvent, GroupReport } from "../../shared/task-groups.ts";
import { WORK_GROUP_PREVIEW, WORK_SEARCH_DELAY_MS } from "../limits.ts";
import { Button } from "../ui/button.tsx";
import { Clock, WorkGroupIcon } from "../ui/icons.ts";
import { PanelBody, PanelHeader, PanelSection, PanelSectionHeader, PanelState } from "../ui/panel.tsx";
import { useWorkAnchor } from "../useWorkAnchor.ts";
import { useWorkPage, type WorkResult } from "../useWorkPage.ts";
import { reportLabel, reportStatus, sourceLabel } from "../worker-facts.ts";
import { FinishedLabel } from "./CompletedTab.tsx";
import { SearchField } from "./SearchField.tsx";
import { WorkPanel } from "./WorkPanel.tsx";
import { CompletedRecords, Members, RecordRow, WorkPaging, type DesktopProps } from "./WorkRecords.tsx";

const UNAVAILABLE = <PanelState variant="empty" message="Work history unavailable" />;

export function DesktopWork(props: DesktopProps & { children: React.ReactNode }) {
  const { access } = props;
  const target = access.visit.target;
  const groupId = "groupId" in target ? target.groupId : undefined;
  const active = useWorkPage(access, target.view === "group" ? { window: "members", groupId, section: "active" } : null);
  const heading = useRef<HTMLHeadingElement>(null);
  const activity = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!access.visible) return;
    if (activity.current && access.visit.focusAction === "activity") {
      access.visit.focus();
      activity.current.focus({ preventScroll: true });
    } else if (target.view !== "overview" && target.view !== "history" && !access.visit.anchor) heading.current?.focus();
  }, [access.visit, target.view, access.visible]);
  const title = target.view === "overview" ? "Work" : target.view === "history" ? "History"
    : target.view === "group" ? (active.first?.kind === "members" ? active.first.group.name : "Group")
    : target.view === "activity" ? "Group activity" : target.view === "reports" ? "#" + target.workerId + " reports" : "Report";
  const close = () => {
    access.reset();
    props.onClose();
    requestAnimationFrame(() => document.querySelector<HTMLElement>('button[aria-label^="Show work panel"]')?.focus({ preventScroll: true }));
  };
  const header = <PanelHeader onClose={close} onBack={target.view === "overview" ? undefined : access.back}
    backLabel={target.view === "history" ? "Back to work" : "Back"}
    title={<h2 ref={heading} tabIndex={-1} className="type-panel-title flex min-w-0 items-baseline gap-2 text-foreground outline-none">
      <span className="truncate" title={title}>{title}</span>
      {groupId && <span className="shrink-0 tabular-nums">G{groupId}</span>}
    </h2>}
    actions={target.view === "group" && !access.denied ?
      <Button ref={activity} variant="ghost" size="icon" aria-label="Group activity" title="Group activity"
        onClick={() => {
          access.visit.focus("activity");
          access.open({ view: "activity", groupId: target.groupId });
        }}><Clock /></Button> : undefined} />;
  return <WorkPanel layout={props.layout} label="Work panel" header={header}>
    {access.denied ? UNAVAILABLE
      : target.view === "overview" ? props.children
      : target.view === "history" ? <History {...props} />
      : target.view === "group" ? <Roster key={target.groupId} props={props} active={active} groupId={target.groupId} />
      : <Activity {...props} />}
  </WorkPanel>;
}

function History(props: DesktopProps) {
  const { visit } = props.access;
  const target = visit.target;
  const [input, setInput] = useState(target.view === "history" ? target.search ?? "" : "");
  const [search, setSearch] = useState(input.trim());
  const [composing, setComposing] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const commit = useCallback((text: string) => {
    if (target.view !== "history" || search === text.trim()) return;
    visit.search(text);
    setSearch(text.trim());
  }, [visit, target, search]);
  useEffect(() => {
    if (composing || search === input.trim()) return;
    const timer = setTimeout(() => commit(input), WORK_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [commit, input, composing, search]);
  useLayoutEffect(() => {
    if (!visit.anchor && props.access.visible) field.current?.focus();
  }, [visit, props.access.visible]);
  return <>
    <div className="panel-col-pad my-2 flex shrink-0">
      <SearchField label="Search work history" value={input} onChange={value => {
        setInput(value);
        if (!value && !composing) { commit(""); field.current?.focus(); }
      }} inputProps={{ ref: field, maxLength: MAX_WORKER_TITLE_CHARS * 2,
        onCompositionStart: () => setComposing(true), onCompositionEnd: () => setComposing(false),
        onKeyDown: e => {
          if (e.nativeEvent.isComposing || composing) return;
          if (e.key === "Enter") commit(input);
          if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); setInput(""); commit(""); }
        } }} />
    </div>
    <Results key={search} props={props} search={search} />
  </>;
}

function Results({ props, search }: { props: DesktopProps; search: string }) {
  const { access } = props;
  const groups = useWorkPage(access, search ? { window: "groups", search, limit: WORK_GROUP_PREVIEW } : null);
  const list = useWorkPage(access, search ? { window: "workers", search } : { window: "completed" });
  const ready = !!list.first && (!search || !!groups.first);
  const anchor = useWorkAnchor(access, ready, list);
  const empty = ready && !list.first?.total && !groups.first?.total;
  return <PanelBody mode="virtual" className="work-list" {...anchor}>
    <div className="px-[var(--row-bleed-x)]">
      {!ready && !access.online ? UNAVAILABLE :
        empty ? <PanelState variant="empty" message={search ? "No matches" : "No work history"} /> :
        !search ? <CompletedRecords props={props} list={list} /> : <>
          {groups.first?.total !== 0 && <PanelSection density="lg" aria-label="Groups">
            <PanelSectionHeader label="Groups" count={groups.first?.total} />
            <WorkPaging list={groups} before />
            <div className="work-item-list">
              {groups.pages.map(page => page.kind === "groups" && page.items.map(group => {
                const recent = group.recentMember;
                return <div key={group.id} data-work-row={"group:" + group.id}>
                  <RecordRow title={group.name} icon={<WorkGroupIcon />} time={"G" + group.id}
                    sub={group.matchedName ? "Previously " + group.matchedName : recent ? "#" + recent.workerId + " " + recent.title : undefined}
                    action={() => access.open({ view: "group", groupId: group.id })} />
                </div>;
              }))}
            </div>
            <WorkPaging list={groups} label="Show more groups" />
          </PanelSection>}
          <Members props={props} list={list} label="Workers" />
        </>}
    </div>
  </PanelBody>;
}

/** Members move between the two halves, so they are only ever shown as they were at one moment. */
function sameRevision(active: WorkResult, history: WorkResult) {
  for (const revision of [active.first?.revision, history.first?.revision]) {
    if (revision === undefined) continue;
    const pair = { active: active.at(revision), history: history.at(revision) };
    if (pair.active && pair.history) return { active: pair.active, history: pair.history };
  }
  return null;
}

function Roster({ props, active, groupId }: { props: DesktopProps; active: WorkResult; groupId: number }) {
  const history = useWorkPage(props.access, { window: "members", groupId, section: "history" });
  const shown = sameRevision(active, history);
  const anchor = useWorkAnchor(props.access, shown !== null, { ...history, version: active.version + "/" + history.version });
  const behind = !active.first || !history.first || active.first.revision === history.first.revision ? null
    : active.first.revision < history.first.revision ? active : history;
  useEffect(() => {
    if (behind && !behind.checking && !behind.failed) behind.restart();
  }, [behind]);
  if (!shown) return !props.access.online ? UNAVAILABLE : active.failed || history.failed ?
    <PanelState variant="error" message="Couldn’t load members" onRetry={() => { active.retry(); history.retry(); }} /> : <PanelState variant="loading" />;
  if (!shown.active.first?.total && !shown.history.first?.total) return <PanelBody mode="edge" {...anchor}>
    <PanelState variant="empty" message="No current members" />
  </PanelBody>;
  return <PanelBody mode="scroll" className="work-list" {...anchor}>
    <Members props={props} list={shown.active} label="Active" />
    <Members props={props} list={shown.history} label="History" />
  </PanelBody>;
}

function eventLabel(event: GroupEvent) {
  const who = "#" + event.workerId;
  const other = event.otherGroupId ? " G" + event.otherGroupId : "";
  switch (event.kind) {
    case "renamed": return "Renamed to " + event.name;
    case "joined": return who + (other ? " moved from" + other : " joined");
    case "left": return who + (other ? " moved to" + other : " left");
    case "ended": return who + " ended";
    case "report": return who + " reported";
  }
}

function EvidenceRow({ props, report }: { props: DesktopProps; report: GroupReport }) {
  const target = props.access.visit.target;
  if (!("groupId" in target)) return null;
  const { groupId } = target;
  return <RecordRow title={"#" + report.workerId + "  " + reportLabel(report)}
    sub={(report.beforeJoin ? "Before joining G" + groupId + "   " : "") + sourceLabel(report)}
    status={reportStatus(report)} statusInTitle time={<FinishedLabel finishedAt={report.createdAt} />}
    action={() => props.access.open({ view: "original", groupId, messageId: report.messageId, workerId: report.workerId })} />;
}

function Activity(props: DesktopProps) {
  const { access } = props;
  const target = access.visit.target;
  const list = useWorkPage(access, target.view === "activity" ? { window: "activity", groupId: target.groupId }
    : target.view === "reports" ? { window: "reports", groupId: target.groupId, workerId: target.workerId }
    : target.view === "original" ? { groupId: target.groupId, messageId: target.messageId } : null);
  const anchor = useWorkAnchor(access, !!list.first, target.view !== "original" ? list : undefined);
  if (!list.first && !access.online) return UNAVAILABLE;
  if (target.view === "original") return <Original list={list} props={props} anchor={anchor} />;
  return <PanelBody mode="scroll" className="work-list" {...anchor} paddedTop>
    {list.first?.kind === "history" && <p className="type-work-title wrap-anywhere">{list.first.group.name}</p>}
    <WorkPaging list={list} before />
    <div className="work-item-list">
      {list.pages.map(page => page.kind === "history" ? page.items.map(event =>
        <div key={event.eventId} data-work-row={"event:" + event.eventId}>
          {event.report ? <EvidenceRow props={props} report={event.report} /> :
            <RecordRow title={eventLabel(event)} time={<FinishedLabel finishedAt={event.at} />}
              sub={event.kind === "report" ? "Original message unavailable" :
                event.previousName || event.legacyLabel ? "Previously " + (event.previousName ?? event.legacyLabel) : undefined} />}
        </div>) : page.kind === "reports" ? page.items.map(r =>
        <div key={r.messageId} data-work-row={"report:" + r.messageId}><EvidenceRow props={props} report={r} /></div>) : null)}
    </div>
    <WorkPaging list={list} />
    {list.first?.total === 0 && <PanelState variant="empty" message="No records" />}
  </PanelBody>;
}

function Original({ props, list, anchor }: { props: DesktopProps; list: WorkResult; anchor: ReturnType<typeof useWorkAnchor> }) {
  const report = list.first?.kind === "original" && list.first.items[0];
  const target = props.access.visit.target;
  if (target.view !== "original" || !report) {
    return list.loading ? <PanelState variant="loading" /> : <PanelState variant="error" message="Original message unavailable" onRetry={list.retry} />;
  }
  return <PanelBody mode="scroll" paddedTop {...anchor}>
    <div data-work-row={"report:" + report.messageId} className="flex flex-col gap-2 wrap-anywhere">
      <p className="type-row">#{report.workerId} {reportLabel(report)}</p>
      <p className="type-meta flex flex-wrap gap-3 tabular-nums text-muted-foreground"><span>M{report.messageId}</span><time>{new Date(report.createdAt).toLocaleString()}</time></p>
      <p className="type-row flex flex-wrap gap-3">{report.beforeJoin && <span>Before joining G{target.groupId}</span>}<span>{sourceLabel(report)}</span></p>
      {report.reportedCommit && <p className="type-row">{report.reviewFact?.verification === "verified" ? "Verified commit" : "Reported commit (unverified)"} {report.reportedCommit}</p>}
      {report.workerConversationId && <Button data-control="worker" variant="ghost" className="self-start" onClick={() => props.onOpenWorker(report.workerConversationId!)}>Open Worker</Button>}
      <Button data-control="message" variant="ghost" className="self-start" onClick={() => props.onOpenAsk(report.messageId)}>View original message</Button>
      <WorkPaging list={list} before />
      <div className="whitespace-pre-wrap">{list.pages.map(p => p.kind === "original" ? p.items[0]?.text : "").join("")}</div>
      <WorkPaging list={list} />
    </div>
  </PanelBody>;
}
