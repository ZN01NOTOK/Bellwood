import { useEffect } from "react";
import { useWorkPage } from "../../../data-view.ts";
import { COMPLETED_WORK_MAX_PAGES, MINUTE_TICK_MS, RECENT_WORK_ROWS } from "../../../limits.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { doneKey, DoneRow } from "./DoneRows.tsx";
import { homeLines } from "./group-order.ts";
import { MemberRow } from "./MemberRow.tsx";
import { useNeedsYou } from "./needs-you.ts";
import type { QuestionLinks } from "./needs-you.ts";
import { useRefreshNotice } from "./refresh-notice.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

interface HomeProps {
  access: WorkAccess | null;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
}

export function ProjectWorkHome({ access, workers, deviceName, onClose, onOpenWorker, pmId, questionLinks }: HomeProps & {
  pmId: number;
  questionLinks?: QuestionLinks | undefined;
}) {
  const needs = useNeedsYou(pmId, access?.online === false ? undefined : questionLinks);
  if (needs.denied) return <TargetPanel title="Work" onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;
  return <WorkHome access={access} workers={workers} deviceName={deviceName} onClose={onClose} onOpenWorker={onOpenWorker} needs={needs} />;
}

export function WorkHome({ access, workers, deviceName, onClose, onOpenWorker, needs }: HomeProps & {
  needs?: ReturnType<typeof useNeedsYou>;
}) {
  const recent = useWorkPage(access, access ? { window: "recent", limit: RECENT_WORK_ROWS } : null);
  const done = recent.pages.flatMap((page) => page.kind === "completed" ? page.items : []).slice(0, RECENT_WORK_ROWS);
  useEffect(() => {
    if (done.length < RECENT_WORK_ROWS && recent.more && recent.canPage && !recent.failed && recent.pages.length < COMPLETED_WORK_MAX_PAGES) recent.next();
  }, [done.length, recent]);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const lines = homeLines(workers);
  const waiting = needs?.lines ?? [];
  const keys = [...waiting, ...lines].map((line) => line.key).concat(done.map(doneKey));
  const anchor = access?.visit.anchor;
  const ready = !anchor || keys.includes(anchor.key) || (!recent.loading && !needs?.loading);
  const { bodyRef, rowRef } = useWorkPlace(access, ready, undefined, { order: JSON.stringify(keys) });
  const online = access?.online ?? needs?.online ?? false;
  const { notice, stripRef } = useRefreshNotice([recent, ...(needs?.refresh ?? [])], online, bodyRef);
  const unread = access ? !recent.first : needs?.unread;
  const empty = !waiting.length && !lines.length && !done.length;
  const idle = empty && !unread && !needs?.loading && (!needs || needs.count === 0);
  return (
    <TargetPanel title="Work" bodyRef={bodyRef} onClose={onClose} strip={notice && (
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
      {lines.length > 0 && (
        <section aria-label="In progress">
          <GroupTitle flush={!waiting.length} name="In progress" />
          <ul>
            {lines.map((line) => line.kind === "group" ? (
              <li key={line.key} ref={rowRef(line.key)}>
                <Row name={line.name} state={line.fact.state} end={line.fact.end || undefined} onClick={access ? () => access.open({ view: "group", groupId: line.groupId }) : undefined} />
              </li>
            ) : (
              <MemberRow key={line.key} name={line.name} state={line.fact.state} end={line.fact.end} timed={line.fact.timed} conversationId={line.conversationId} markRow={rowRef(line.key)} onOpenWorker={onOpenWorker} />
            ))}
          </ul>
        </section>
      )}
      {idle && <Empty>Nothing running</Empty>}
      {access && !idle && (
        <section aria-label="Done">
          <div ref={rowRef("history")}>
            <GroupTitle flush={!waiting.length && !lines.length} name="Done" onOpen={() => access.open({ view: "history" })} />
          </div>
          {recent.first && !done.length && <Empty>Nothing finished yet</Empty>}
          <ul>
            {done.map((item) => <DoneRow key={doneKey(item)} item={item} today={today} markRow={rowRef(doneKey(item))} open={access.open} onOpenWorker={onOpenWorker} />)}
          </ul>
          {recent.failure === "next" && <MoreFailed onRetry={recent.retry} />}
        </section>
      )}
      {unread && <WorkUnread online={online} deviceName={deviceName} failed={recent.failed ? "Can’t load work" : null} onRetry={access ? recent.retry : undefined} />}
    </TargetPanel>
  );
}
