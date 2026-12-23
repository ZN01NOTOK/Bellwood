import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { samePair, useWorkPage } from "../../../data-view.ts";
import type { WorkResult } from "../../../data-view.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle } from "../../../ui/row.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { History } from "../../../ui/target-icons.ts";
import { useNow } from "../../../useNow.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import type { WorkAccess } from "../../../work-visit.ts";
import { localMidnight } from "../../../work-panel-model.ts";
import { activeLines, historyLines } from "./group-order.ts";
import { MemberRow } from "./MemberRow.tsx";
import { useRefreshNotice } from "./refresh-notice.ts";
import { MoreFailed, WorkUnread } from "./WorkState.tsx";

const NONE: WorkResult["pages"] = [];

/** Reads the half again that is behind the other. One that failed waits for the next change or for Try again. */
function useLevelHalves(active: WorkResult, history: WorkResult) {
  const behind = !active.first || !history.first || active.first.revision === history.first.revision ? null
    : active.first.revision < history.first.revision ? active : history;
  useEffect(() => {
    if (behind && !behind.checking && !behind.failed) behind.restart();
  }, [behind]);
}

/** The way back from the activity of a group leads to the button that opened it. */
function useActivityButton(access: WorkAccess) {
  const button = useRef<HTMLButtonElement>(null);
  const { visit, visible } = access;
  useLayoutEffect(() => {
    if (!visible || visit.focusAction !== "activity" || !button.current) return;
    visit.focus();
    button.current.focus({ preventScroll: true });
  }, [visit, visible]);
  return button;
}

/** Everybody in a group: who is still at work, in one order, and who has finished. */
export function GroupMembers({ access, groupId, workers, deviceName, onBack, onClose, onOpenWorker }: {
  access: WorkAccess;
  groupId: number;
  workers: readonly WorkerEntry[];
  deviceName: string;
  onBack: (() => void) | undefined;
  onClose: () => void;
  onOpenWorker: (conversationId: number) => void;
}) {
  const active = useWorkPage(access, { window: "members", groupId, section: "active" }, { whole: true });
  const history = useWorkPage(access, { window: "members", groupId, section: "history" });
  useLevelHalves(active, history);
  const shown = samePair(active, history);
  const today = localMidnight(useNow(MINUTE_TICK_MS));
  const activePages = shown?.active.pages ?? NONE;
  const historyPages = shown?.history.pages ?? NONE;
  const working = useMemo(() => activeLines(activePages, historyPages, workers, groupId), [activePages, historyPages, workers, groupId]);
  const ended = useMemo(() => historyLines(historyPages, today), [historyPages, today]);

  const isDrawn = (key: string | undefined) => [...working, ...ended].some((line) => line.key === key);
  const list = {
    ...(shown?.history ?? history),
    version: `${active.version}/${history.version}`,
    // The two halves share one place, so a row in either of them will do.
    placed: (active.placed && history.placed) || isDrawn(access.visit.anchor?.key),
  };
  const { bodyRef, rowRef } = useWorkPlace(access, shown !== null, list, { start: ended[0]?.key, order: working.map((line) => line.workerId).join() });
  const activityButton = useActivityButton(access);
  const { notice, stripRef } = useRefreshNotice([active, history], shown !== null && access.online, bodyRef);

  const known = active.first ?? history.first;
  const title = `${known?.kind === "members" ? known.group.name : "Group"} G${groupId}`;
  const openActivity = () => {
    access.visit.focus("activity");
    access.open({ view: "activity", groupId });
  };
  const retry = () => {
    active.retry();
    history.retry();
  };
  return (
    <TargetPanel
      title={title}
      bodyRef={bodyRef}
      onBack={onBack}
      onClose={onClose}
      actions={<TargetIconButton ref={activityButton} aria-label="Group activity" onClick={openActivity}><History /></TargetIconButton>}
      strip={notice && (
        <div ref={stripRef}>
          <Strip id={notice.id} action={{ label: "Try again", onClick: notice.retry, busy: notice.busy }} onDismiss={notice.dismiss}>Couldn’t refresh this group</Strip>
        </div>
      )}
    >
      {!shown && <WorkUnread online={access.online} deviceName={deviceName} failed={active.failed || history.failed ? "Can’t load this group" : null} onRetry={retry} />}
      {shown && working.length === 0 && ended.length === 0 && <Empty>No members</Empty>}
      {working.length > 0 && (
        <section aria-label="Active">
          <GroupTitle flush name="Active" end={String(working.length)} />
          <ul>
            {working.map(({ key, name, conversationId, fact }) => (
              <MemberRow key={key} name={name} state={fact.state} end={fact.end} timed={fact.timed} conversationId={conversationId} markRow={rowRef(key)} onOpenWorker={onOpenWorker} />
            ))}
          </ul>
        </section>
      )}
      {shown && ended.length > 0 && (
        <section aria-label="History">
          <GroupTitle flush={working.length === 0} name="History" end={shown.history.first?.total?.toString()} />
          {shown.history.failure === "previous" && <MoreFailed onRetry={shown.history.retry} />}
          <ul>
            {ended.map(({ key, name, conversationId, fact }) => (
              <MemberRow key={key} name={name} state={fact.state} end={fact.end} conversationId={conversationId} markRow={rowRef(key)} onOpenWorker={onOpenWorker} />
            ))}
          </ul>
          {shown.history.failure === "next" && <MoreFailed onRetry={shown.history.retry} />}
        </section>
      )}
    </TargetPanel>
  );
}
