import { useEffect } from "react";
import type { TaskGraph } from "../../../../shared/index.ts";
import { useWorkPage } from "../../../data-view.ts";
import { COMPLETED_WORK_MAX_PAGES, MINUTE_TICK_MS, RECENT_WORK_ROWS } from "../../../limits.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { WorkGroupIcon } from "../../../ui/target-icons.ts";
import { useNow } from "../../../useNow.ts";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { heldGroupAt } from "../../../work-visit.ts";
import { ActiveGraph } from "./ActiveGraph.tsx";
import { doneKey, DoneRow } from "./DoneRows.tsx";
import { homeLines } from "./group-order.ts";
import { MemberRow } from "./MemberRow.tsx";
import { useNeedsYou } from "./needs-you.ts";
import type { OpenCard } from "./needs-you.ts";
import { useRefreshNotice } from "./refresh-notice.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

interface HomeProps {
  graphs?: readonly TaskGraph[] | undefined;
  access: WorkAccess | null;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
}

export function ProjectWorkHome({ access, workers, graphs, deviceName, onClose, onOpenWorker, pmId, onOpenCard }: HomeProps & {
  pmId: number;
  onOpenCard?: OpenCard | undefined;
}) {
  const needs = useNeedsYou(pmId, access?.online === false ? undefined : onOpenCard);
  if (needs.denied) return <TargetPanel title="Work" hideHeading onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  return <WorkHome access={access} workers={workers} graphs={graphs} deviceName={deviceName} onClose={onClose} onOpenWorker={onOpenWorker} needs={needs} />;
}

export function WorkHome({ access, workers, graphs = [], deviceName, onClose, onOpenWorker, needs }: HomeProps & {
  needs?: ReturnType<typeof useNeedsYou>;
}) {
  const { guard } = useUnsavedGuard();
  const recent = useWorkPage(access, access ? { window: "recent", limit: RECENT_WORK_ROWS } : null);
  const groups = useWorkPage(access, access?.hasOpenGroups ? { window: "idle" } : null);
  const list = access?.hasOpenGroups ? groups : undefined;
  const done = recent.pages.flatMap((page) => page.kind === "completed" ? page.items : [])
    .filter(item => item.kind !== "worker" || item.workerKind !== "side_chat").slice(0, RECENT_WORK_ROWS);
  useEffect(() => {
    if (done.length < RECENT_WORK_ROWS && recent.more && recent.canPage && !recent.failed && recent.pages.length < COMPLETED_WORK_MAX_PAGES) recent.next();
  }, [done.length, recent]);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const active = graphs.filter(graph => graph.pmId === access?.pmId && graph.status === "active");
  const waiting = needs?.lines ?? [];
  const held = list && heldGroupAt(access?.visit.anchor, access?.idleRevision, list.first?.revision);
  const lines = homeLines(workers, access?.completedOnly, list?.pages, held
    ? { ...held, index: Math.max(0, held.index - waiting.length - active.length) } : undefined);
  const running = lines.length + active.length > 0;
  const keys = waiting.map(line => line.key).concat(active.map(graph => `active:${graph.id}`), lines.map(line => line.key), "history", done.map(doneKey));
  const anchor = access?.visit.anchor;
  const present = !!anchor && keys.includes(anchor.key);
  const ready = !anchor || present || (!recent.loading && !needs?.loading && !list?.loading);
  const first = list?.first?.kind === "groups" ? list.first.items[0] : undefined;
  const { bodyRef, rowRef, stripRef } = useWorkPlace(access, ready, list && present ? { ...list, placed: true } : list, {
    order: JSON.stringify(keys), start: first ? `group:${first.id}` : undefined,
  });
  const online = access?.online ?? needs?.online ?? false;
  const notice = useRefreshNotice([recent, ...(list ? [list] : []), ...(needs?.refresh ?? [])], online);
  const unread = access ? !recent.first || (list && !list.first) : needs?.unread;
  const missing = list && !list.first && (list.failed || recent.first) ? list : recent;
  const empty = !waiting.length && !running && !done.length;
  const idle = empty && !list && !unread && !needs?.loading && (!needs || needs.count === 0);
  return (
    <TargetPanel title="Work" hideHeading bodyRef={bodyRef} onClose={onClose} strip={notice && (
      <div ref={stripRef}>
        <Strip id={notice.id} action={{ label: "Try again", onClick: notice.retry, busy: notice.busy }} onDismiss={notice.dismiss}>Couldn’t refresh Work</Strip>
      </div>
    )}>
      {waiting.length > 0 && (
        <section aria-label="Needs you">
          <GroupTitle flush name="Needs you" end={needs?.count?.toString()} />
          <ul>
            {waiting.map((need) => (
              <li key={need.key} ref={rowRef(need.key)}>
                <Row name={need.name} state="needsYou" onClick={need.open} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {running && (
        <section aria-label="In progress">
          <GroupTitle flush={!waiting.length} name="In progress" />
          {list && <MoreFailed list={list} side="previous" />}
          <ul>
            {active.map(graph => (
              <li key={graph.id} ref={rowRef(`active:${graph.id}`)}>
                <ActiveGraph graph={graph} online={online} deviceName={deviceName}
                  onOpen={access ? () => access.open({ view: "running", graphId: graph.id, title: graph.title }) : undefined} />
              </li>
            ))}
            {lines.map((line) => line.kind === "group" ? (
              <li key={line.key} ref={rowRef(line.key)}>
                <Row groupId={line.groupId} name={line.name} state={line.fact.state} icon={WorkGroupIcon} end={line.fact.end || undefined} onClick={access ? () => guard(() => access.open({ view: "group", groupId: line.groupId })) : undefined} />
              </li>
            ) : (
              <MemberRow key={line.key} name={line.name} state={line.fact.state} end={line.fact.end} timed={line.fact.timed} conversationId={line.conversationId} markRow={rowRef(line.key)} onOpenWorker={onOpenWorker} />
            ))}
          </ul>
          {list && <MoreFailed list={list} side="next" />}
        </section>
      )}
      {access && (
        <section aria-label="Done">
          <div ref={rowRef("history")}>
            <GroupTitle flush={!waiting.length && !running} name="Done" onOpen={() => access.open({ view: "history" })} />
          </div>
          {!idle && recent.first && !done.length && <Row name="Nothing finished yet" />}
          <ul>
            {done.map((item) => <DoneRow key={doneKey(item)} item={item} today={today} markRow={rowRef(doneKey(item))} open={access.open} onOpenWorker={onOpenWorker} />)}
          </ul>
          <MoreFailed list={recent} side="next" />
        </section>
      )}
      {idle && <Empty>Nothing running</Empty>}
      {unread && <WorkUnread online={online} deviceName={deviceName} failed={missing.failed ? "Can’t load work" : null} onRetry={access ? missing.retry : undefined} />}
    </TargetPanel>
  );
}
