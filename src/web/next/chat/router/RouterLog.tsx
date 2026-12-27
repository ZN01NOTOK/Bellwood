import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { useAllWaiting } from "../../../data-view.ts";
import { onPlaybackRecovery } from "../../../playback-recovery.ts";
import { ReplyPlayer } from "../../../reply-play/player.ts";
import { useReceiptLabels } from "../../../router-labels.ts";
import { useListHold, useSettledPress, useWhileFree } from "../../../use-list-hold.ts";
import { useRouterEntries } from "../../../use-router-entries.ts";
import type { RouterEntriesInput } from "../../../use-router-entries.ts";
import { useRouterLog, useShownCards } from "../../../use-router-log.ts";
import { useRouterPlace } from "../../../use-router-place.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { ChevronDown } from "../../../ui/target-icons.ts";
import { LogHead } from "../ChatLog.tsx";
import { ChatActsContext, createOpened } from "../messages/chat-acts.ts";
import { replyReader } from "../messages/reply-parts.ts";
import type { RouterActs } from "./router-acts.ts";
import { RouterBriefing } from "./RouterBriefing.tsx";
import { RouterTurn } from "./RouterTurn.tsx";
import { SLOT_ID } from "./card-view.ts";
import { useWaitingList } from "./use-waiting-list.ts";
import { WaitingCards } from "./WaitingCards.tsx";

/** The conversation with Router, what the projects reported to it, and at the end what waits for an answer. Showing a report counts as reading it. */
export const RouterLog = memo(function RouterLog({ pageId, computerPms, wanted, acts, ...source }: Omit<RouterEntriesInput, "clientForDevice"> & {
  pageId?: string;
  computerPms: ShellContent["computerPms"];
  /** The card that a notification was about. */
  wanted: ShellContent["routerCard"];
  acts: RouterActs;
}) {
  const { hostKey, pendingTurns } = source;
  const { entries: all, hasMore, anyError, anyFetching, loadEarlier, newDividerKey } = useRouterEntries({
    ...source,
    clientForDevice: acts.clientForDevice,
  });
  const list = useRef<HTMLDivElement>(null);
  const hold = useListHold(list, SLOT_ID);
  const { cards, complete, devices } = useAllWaiting();
  const { slots, turn } = useWaitingList(cards, hold);
  // What is said meanwhile would push the cards, so it waits until the reader is done with them.
  const entries = useWhileFree(all, hold.isStill);
  const destination = useReceiptLabels(entries, acts.destination);
  const turnActs = useMemo(() => ({ ...acts, destination }), [acts, destination]);
  const [player] = useState(() => new ReplyPlayer(replyReader(false)));
  useLayoutEffect(() => {
    const unsubscribe = onPlaybackRecovery(null, player.recover);
    return () => {
      unsubscribe();
      player.dispose();
    };
  }, [player]);
  // A reply that grows would push the cards under it away from the one who is about to press there.
  const pace = hold.isStill ? "still" : hold.isFree || slots.length === 0 ? "even" : "whole";
  useLayoutEffect(() => player.setPace(pace), [player, pace]);
  const waiting = pendingTurns.length;
  useEffect(() => {
    if (waiting > 0) player.hurry();
  }, [player, waiting]);
  const log = useRouterLog({
    entries,
    ownCount: waiting,
    hasMore,
    isLoading: anyFetching || hold.isStill,
    hasFailed: anyError,
    onLoadEarlier: loadEarlier,
  });
  useSettledPress(list, log.logRef, log.contentRef);
  useShownCards(log, list, {
    hasCards: slots.length > 0,
    wanted: wanted.key,
    partOf: (key) => {
      const slot = slots.find(({ cards }) => cards.some((card) => card.key === key));
      return slot ? SLOT_ID + slot.key : null;
    },
    onShown: () => {
      if (wanted.key !== null) turn(wanted.key);
      wanted.shown();
    },
  });
  useRouterPlace(pageId, log, entries, hasMore && !anyFetching && !anyError ? loadEarlier : null, wanted.key);
  const scroll = useScrollArea(log.logRef);
  const [opened] = useState(createOpened);
  const shared = useMemo(() => ({ device: hostKey, opened, player }), [hostKey, opened, player]);
  const { loadEarlier: retry } = log;
  const onRetry = useCallback(() => retry(), [retry]);
  return (
    <ChatActsContext.Provider value={shared}>
      <div className="nc-log">
        <div ref={scroll} role="log" aria-label="Messages" className="nc-scroll">
          <div ref={log.contentRef} className="nc-column nc-main nc-still">
            {hasMore && <LogHead older={anyFetching ? "loading" : anyError ? "error" : undefined} onRetry={onRetry} />}
            <div className="nc-parts">
              {entries.map((entry, i) => {
                if (entry.kind === "turn") return <RouterTurn key={entry.key} held={hold.isStill && entry.destinations.length > 0} entry={entry} host={hostKey} acts={turnActs} />;
                const last = entries[i - 1];
                const isFirst = last?.kind !== "briefing" || last.deviceKey !== entry.deviceKey || last.pmId !== entry.pmId;
                return <RouterBriefing key={entry.key} entry={entry} isFirst={isFirst} isNew={entry.key === newDividerKey} acts={acts} />;
              })}
              {slots.length > 0 && <WaitingCards slots={slots} hold={hold} listRef={list} devices={devices} computerPms={computerPms} onTurn={turn} acts={acts} />}
            </div>
            {entries.length === 0 && slots.length === 0 && !hasMore && <div className="nc-middle"><Empty>{complete ? "All clear" : "No messages yet"}</Empty></div>}
            <div className="nc-end" />
          </div>
        </div>
        {log.away && <div className="nc-latest"><TargetIconButton floating aria-label="Scroll to bottom" onClick={log.toEnd}><ChevronDown /></TargetIconButton></div>}
      </div>
    </ChatActsContext.Provider>
  );
});
