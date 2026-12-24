import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { RouterChat } from "../../../use-router-chat.ts";
import { useRouterEntries } from "../../../use-router-entries.ts";
import { useRouterLog } from "../../../use-router-log.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { ChevronDown } from "../../../ui/target-icons.ts";
import { LogHead } from "../ChatLog.tsx";
import { ChatActsContext, createOpened } from "../messages/chat-acts.ts";
import type { RouterActs } from "./router-acts.ts";
import { RouterBriefing } from "./RouterBriefing.tsx";
import { RouterTurn } from "./RouterTurn.tsx";

/** The conversation with Router and what the projects reported to it. Showing it counts as reading it. */
export function RouterLog({ chat, selfId, acts, empty }: {
  chat: RouterChat;
  selfId: string | null;
  acts: RouterActs;
  /** What stands in the middle while there is nothing to read. */
  empty: ReactNode;
}) {
  const { host, stream, commands, markForbiddenPeer } = chat;
  const { entries, hasMore, anyError, anyFetching, loadEarlier, newDividerKey } = useRouterEntries({
    stream,
    hostKey: host.key,
    selfId: selfId ?? undefined,
    pendingTurns: commands.pendingTurns,
    clientForDevice: acts.clientForDevice,
    onForbiddenPeer: markForbiddenPeer,
  });
  const log = useRouterLog({
    entries,
    ownCount: stream.turns.length + commands.pendingTurns.length,
    hasMore,
    isLoading: anyFetching,
    hasFailed: anyError,
    onLoadEarlier: loadEarlier,
  });
  const scroll = useScrollArea(log.logRef);
  const [opened] = useState(createOpened);
  const shared = useMemo(() => ({ device: host.key, opened }), [host.key, opened]);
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
                if (entry.kind === "turn") return <RouterTurn key={entry.key} entry={entry} host={host.key} acts={acts} />;
                const last = entries[i - 1];
                const isFirst = last?.kind !== "briefing" || last.deviceKey !== entry.deviceKey || last.pmId !== entry.pmId;
                return <RouterBriefing key={entry.key} entry={entry} isFirst={isFirst} isNew={entry.key === newDividerKey} acts={acts} />;
              })}
            </div>
            {entries.length === 0 && !hasMore && <div className="nc-middle">{empty}</div>}
            <div className="nc-end" />
          </div>
        </div>
        {log.away && <div className="nc-latest"><TargetIconButton floating aria-label="Scroll to bottom" onClick={log.toEnd}><ChevronDown /></TargetIconButton></div>}
      </div>
    </ChatActsContext.Provider>
  );
}
