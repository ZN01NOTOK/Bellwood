import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAX_WORKER_TITLE_CHARS, TASK_GROUP_PAGE_SIZE } from "../../../../shared/limits.ts";
import { useWorkPage } from "../../../data-view.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { MINUTE_TICK_MS, WORK_SEARCH_DELAY_MS } from "../../../limits.ts";
import { TargetButton, TargetIconButton } from "../../../ui/button.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { TargetField } from "../../../ui/input.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle } from "../../../ui/row.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { Search, X } from "../../../ui/target-icons.ts";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { completedDaysOf, localMidnight } from "../../../work-panel-model.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { doneKey, DoneRow, GroupMatch, WorkerResult } from "./DoneRows.tsx";
import { useRefreshNotice } from "./refresh-notice.ts";
import { dayOf } from "./times.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

function useSearch({ visit, visible }: WorkAccess) {
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(visit.target.view === "history" ? visit.target.search ?? "" : "");
  const [search, setSearch] = useState(text.trim());
  const [composing, setComposing] = useState(false);
  const commit = useCallback((value: string) => {
    if (value.trim() === search) return;
    visit.search(value);
    setSearch(value.trim());
  }, [search, visit]);
  useEffect(() => {
    if (composing || text.trim() === search) return;
    const timer = setTimeout(() => commit(text), WORK_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, search, composing, commit]);
  useLayoutEffect(() => {
    if (visible && !visit.anchor) field.current?.focus();
  }, [visible, visit]);
  const clear = () => {
    setText("");
    commit("");
    field.current?.focus();
  };
  return { text, setText, field, clear, search, composing, setComposing, commit };
}


export function DonePage({ access, liveWorkers, deviceName, onOpenWorker, onBack, onClose }: {
  access: WorkAccess;
  liveWorkers: readonly WorkerEntry[];
  deviceName: string;
  onOpenWorker: (id: number) => void;
  onBack: (() => void) | undefined;
  onClose: () => void;
}) {
  const { text, setText, field, clear, search: query, composing, setComposing, commit } = useSearch(access);
  const search = access.completedOnly ? "" : query;
  const groups = useWorkPage(access, search ? { window: "groups", search, limit: TASK_GROUP_PAGE_SIZE } : null);
  const list = useWorkPage(access, search ? { window: "workers", search } : { window: "completed" });
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const days = useMemo(() => completedDaysOf(list.pages.flatMap((page) =>
    page.kind === "completed" ? [{ items: page.items, total: page.total ?? page.items.length, next: null }] : [])), [list.pages]);
  const matches = groups.pages.flatMap((page) => page.kind === "groups" ? page.items : []);
  const workers = list.pages.flatMap((page) => page.kind === "workers" ? page.items : []);
  const searching = search !== "";
  const live = useMemo(() => searching ? new Map(liveWorkers.map(worker => [worker.conversationId, worker])) : null, [searching, liveWorkers]);
  const lists = search ? [groups, list] : [list];
  const unread = lists.filter((one) => !one.first);
  const ready = unread.length === 0;
  const { bodyRef, rowRef } = useWorkPlace(access, ready || unread.every((one) => one.failed || !access.online), list, {
    order: JSON.stringify([search, groups.version]), start: workers.length ? `worker:${workers[0]!.workerId}` : undefined,
  });
  const { notice, stripRef } = useRefreshNotice(lists, access.online, bodyRef);
  useLayoutEffect(() => {
    if (!access.visit.anchor && bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [search, access.visit, bodyRef]);
  return (
    <TargetPanel title="Done" bodyRef={bodyRef} onBack={onBack} onClose={onClose} hasNotice={!!notice} strip={(
      <div>
        {notice && (
          <div ref={stripRef}>
            <Strip id={notice.id} action={{ label: "Try again", onClick: notice.retry, busy: notice.busy }} onDismiss={notice.dismiss}>Couldn’t refresh Work</Strip>
          </div>
        )}
        {!access.completedOnly && <div className="px-3 pb-2">
          <TargetField ref={field} icon={<Search />} aria-label="Search work history" placeholder="Search" value={text}
            maxLength={MAX_WORKER_TITLE_CHARS * 2} onChange={(event) => {
              setText(event.target.value);
              if (!event.target.value && !composing) commit("");
            }}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (composing || event.nativeEvent.isComposing) return;
              if (event.key === "Enter") commit(text);
              if (event.key !== "Escape") return;
              event.stopPropagation();
              event.preventDefault();
              clear();
            }}
            end={text !== "" && <TargetIconButton size="tiny" quiet aria-label="Clear" onClick={clear}><X /></TargetIconButton>} />
        </div>}
      </div>
    )}>
      {!ready && <WorkUnread online={access.online} deviceName={deviceName} failed={unread.some((one) => one.failed) ? "Can’t load work" : null} onRetry={() => unread.forEach((one) => one.retry())} />}
      {ready && !days.length && !matches.length && !workers.length && <Empty>{search ? "No matches" : "Nothing finished yet"}</Empty>}
      {matches.length > 0 && (
        <section aria-label="Groups">
          <GroupTitle flush name="Groups" />
          <MoreFailed list={groups} side="previous">{groups.newer && <TargetButton size="small" off={!groups.canPage} onClick={groups.previous}>Show newer groups</TargetButton>}</MoreFailed>
          <ul>
            {matches.map((group) => <GroupMatch key={group.id} group={group} markRow={rowRef(`group:${group.id}`)} open={access.open} />)}
          </ul>
          <MoreFailed list={groups} side="next">{groups.more && <TargetButton size="small" off={!groups.canPage} onClick={groups.next}>Show more groups</TargetButton>}</MoreFailed>
        </section>
      )}
      <MoreFailed list={list} side="previous" />
      {workers.length > 0 && (
        <section aria-label="Workers">
          <GroupTitle flush={!matches.length} name="Workers" />
          <ul>
            {workers.map((worker) => <WorkerResult key={worker.workerId} worker={worker} live={live?.get(worker.conversationId)} today={today} markRow={rowRef(`worker:${worker.workerId}`)} onOpenWorker={onOpenWorker} />)}
          </ul>
        </section>
      )}
      {days.map(({ dayStart: day, items }, index) => (
        <section key={day} aria-label={dayOf(day, today)}>
          <GroupTitle flush={!index} name={dayOf(day, today)} />
          <ul>
            {items.map((item) => <DoneRow key={doneKey(item)} item={item} markRow={rowRef(doneKey(item))} open={access.open} onOpenWorker={onOpenWorker} />)}
          </ul>
        </section>
      ))}
      <MoreFailed list={list} side="next" />
    </TargetPanel>
  );
}
