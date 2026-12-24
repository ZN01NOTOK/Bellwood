import { ChevronDown } from "../ui/icons.ts";
import { memo, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { ConversationId, RouterCommandRecord, RouterReportLink } from "../../shared/index.ts";
import type { HubClient } from "../client.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../devices.ts";
import { formatTime } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { retryStateOf, type RouterRetries } from "../router-commands.ts";
import { parseBriefingLink, type FleetRouterStream, type RouterBriefingEntry, type RouterTurnEntry } from "../router-stream.ts";
import { useRouterEntries } from "../use-router-entries.ts";
import { Button } from "../ui/button.tsx";
import { childRows, useMessageEnter, type EnterItem } from "../useMessageEnter.ts";
import { useStickToBottom } from "../useStickToBottom.ts";
import type { DeviceStoreLookup } from "../forward-reply.ts";
import { ContentOwner, DeviceScopeOf, useFleetLookOf } from "../device-scope.tsx";
import { CardBody, INLINE_LINK_CLASS } from "./Deliverables.tsx";
import { AgentHead } from "./Messages.tsx";
import { RouterTurnRow } from "./RouterTurnRow.tsx";

function BriefingLinks({
  links,
  deviceKey,
  onOpenConversation,
  onOpenWorker,
}: {
  links: readonly RouterReportLink[];
  deviceKey: string;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
  onOpenWorker: (deviceKey: string, conversationId: ConversationId) => void;
}) {
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-minor text-muted-foreground">
      {links.map((link, idx) => {
        const parsed = parseBriefingLink(link.target);
        const label = link.label || link.target;
        if (parsed.kind === "external") {
          return (
            <a key={idx} href={parsed.url} target="_blank" rel="noreferrer" className={INLINE_LINK_CLASS}>
              {label}
            </a>
          );
        }
        if (parsed.kind === "worker") {
          return (
            <button
              key={idx}
              type="button"
              className={INLINE_LINK_CLASS}
              onClick={() => onOpenWorker(parsed.deviceKey ?? deviceKey, parsed.id)}
            >
              {label}
            </button>
          );
        }
        if (parsed.kind === "conversation") {
          return (
            <button
              key={idx}
              type="button"
              className={INLINE_LINK_CLASS}
              onClick={() => onOpenConversation(parsed.deviceKey ?? deviceKey, parsed.id)}
            >
              {label}
            </button>
          );
        }
        return (
          <span key={idx} className="text-muted-foreground">
            {label}
          </span>
        );
      })}
    </div>
  );
}

const BriefingRow = memo(function BriefingRow({
  entry,
  head,
  showNewDivider,
  multiDevice,
  onOpenConversation,
  onOpenWorker,
}: {
  entry: RouterBriefingEntry;
  head: boolean;
  showNewDivider: boolean;
  multiDevice: boolean;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
  onOpenWorker: (deviceKey: string, conversationId: ConversationId) => void;
}) {
  const showProject = entry.projectName !== null && entry.projectName !== entry.pmName;
  const showDevice = (multiDevice || !entry.self) && entry.deviceName !== "";
  const look = useFleetLookOf()(entry.deviceKey, entry.pmId);
  return (
    <div data-stream-entry className="w-full">
      {showNewDivider && (
        <div data-new-divider className="mt-6 mb-2 flex items-center gap-2.5 text-xs text-muted-foreground">
          <span>New</span>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </div>
      )}
      <div
        data-router-briefing
        data-side="left"
        className={cn("flex flex-col", showNewDivider ? "mt-2" : head ? "mt-6 first:mt-2" : "mt-2.5")}
      >
        {head && (
          <AgentHead
            identity={{ name: entry.pmName, look }}
            onClick={() => onOpenConversation(entry.deviceKey, entry.report.conversationId)}
            trailing={
              (showProject || showDevice) && (
                <>
                  {showProject && <span className="truncate text-xs text-muted-foreground">{entry.projectName}</span>}
                  {showDevice && <span className="shrink-0 text-xs text-muted-foreground">{entry.deviceName}</span>}
                </>
              )
            }
          />
        )}
        <div className="flex flex-col gap-1.5">
          <DeviceScopeOf deviceKey={entry.deviceKey}><ContentOwner pmId={entry.pmId} conversationId={entry.report.conversationId}>
            <CardBody
              text={entry.report.summary}
              deliverables={entry.report.deliverables}
              extra={
                entry.report.links.length > 0 && (
                  <BriefingLinks
                    links={entry.report.links}
                    deviceKey={entry.deviceKey}
                    onOpenConversation={onOpenConversation}
                    onOpenWorker={onOpenWorker}
                  />
                )
              }
              textClassName="leading-relaxed"
            />
          </ContentOwner></DeviceScopeOf>
          <div className="text-xs text-muted-foreground tabular-nums">{formatTime(entry.report.createdAt)}</div>
        </div>
      </div>
    </div>
  );
});

export const RouterStream = memo(function RouterStream({
  stream,
  hostKey = LOCAL_DEVICE,
  selfId,
  pendingTurns,
  hasDecisions,
  top,
  resetScrollToken,
  clientForDevice,
  storeForDevice,
  retries,
  onRetryCommand,
  onRetryUnsent,
  onOpenConversation,
  onOpenWorker,
  onForbiddenPeer,
}: {
  stream: FleetRouterStream;
  hostKey?: DeviceKey;
  selfId: string | undefined;
  pendingTurns: readonly RouterTurnEntry[];
  hasDecisions: boolean;
  top?: ReactNode;
  resetScrollToken?: number;
  clientForDevice: (deviceKey: string) => HubClient;
  storeForDevice: DeviceStoreLookup;
  retries: RouterRetries;
  onRetryCommand: (command: RouterCommandRecord) => void;
  onRetryUnsent: (clientId: string) => void;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
  onOpenWorker: (deviceKey: string, conversationId: ConversationId) => void;
  onForbiddenPeer?: () => void;
}) {
  const { entries, hasMore, anyError, anyFetching, loadEarlier, newDividerKey } = useRouterEntries({
    stream,
    hostKey,
    selfId,
    pendingTurns,
    clientForDevice,
    onForbiddenPeer,
  });
  const ownCount = useMemo(
    () => stream.turns.length + pendingTurns.length,
    [stream.turns.length, pendingTurns.length],
  );
  const lastEntry = entries.at(-1);
  const lastKey = lastEntry
    ? lastEntry.kind === "turn"
      ? `${lastEntry.key}:${lastEntry.status}:${lastEntry.command?.updatedAt ?? 0}`
      : `${lastEntry.key}:${lastEntry.report.updatedAt}`
    : "empty";
  const headKey = entries[0]?.key ?? "empty";

  const topRef = useRef<HTMLDivElement>(null);
  const { ref, contentRef, away, disengage, scrollToBottom, loadOlder, onScroll } = useStickToBottom({
    lastKey,
    ownCount,
    headKey,
    startAtTop: hasDecisions,
    topRegionRef: hasDecisions ? topRef : undefined,
    canLoadOlder: !hasDecisions && hasMore && !anyFetching && !anyError,
    onLoadOlder: loadEarlier,
  });

  const prevResetScrollTokenRef = useRef(resetScrollToken ?? 0);
  useEffect(() => {
    const token = resetScrollToken ?? 0;
    if (token === prevResetScrollTokenRef.current) return;
    prevResetScrollTokenRef.current = token;
    const el = ref.current;
    if (el !== null) el.scrollTop = 0;
    disengage();
  }, [resetScrollToken, disengage, ref]);

  const empty = !hasDecisions && entries.length === 0 && !hasMore;
  const enterItemAt = (index: number): EnterItem => ({ key: entries[index]!.key, turn: false });
  useMessageEnter(() => childRows(contentRef.current, Number(hasMore) + Number(empty), entries.length, false), entries.length, enterItemAt, false, empty);

  const body = (
    <>
      {hasMore && (
        <button
          type="button"
          className="touch-target mb-2 cursor-pointer self-center px-3 py-1 text-minor text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:text-disabled-foreground disabled:hover:text-disabled-foreground"
          disabled={anyFetching}
          onClick={loadOlder}
        >
          {anyError ? "Couldn't load. Click to retry" : anyFetching ? "Loading…" : "Load earlier"}
        </button>
      )}

      {empty && (
        <div className="m-auto flex flex-col items-center gap-3 py-10 text-center" data-empty>
          <p className="text-minor text-muted-foreground">All clear</p>
        </div>
      )}

      {entries.map((entry, index) => {
        if (entry.kind === "turn") {
          const { retryPending, retryError } = retryStateOf(entry, retries);
          return (
            <RouterTurnRow
              key={entry.key}
              entry={entry}
              hostKey={hostKey}
              multiDevice={stream.multiDevice}
              clientForDevice={clientForDevice}
              storeForDevice={storeForDevice}
              retryPending={retryPending}
              retryError={retryError}
              onRetryCommand={onRetryCommand}
              onRetryUnsent={onRetryUnsent}
              onOpenConversation={onOpenConversation}
              onOpenWorker={onOpenWorker}
            />
          );
        }
        const prev = entries[index - 1];
        const showNewDivider = newDividerKey !== null && entry.key === newDividerKey;
        const head = !(
          prev?.kind === "briefing" &&
          prev.deviceKey === entry.deviceKey &&
          prev.report.pmId === entry.report.pmId
        );
        return (
          <BriefingRow
            key={entry.key}
            entry={entry}
            head={head}
            showNewDivider={showNewDivider}
            multiDevice={stream.multiDevice}
            onOpenConversation={onOpenConversation}
            onOpenWorker={onOpenWorker}
          />
        );
      })}
    </>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={ref}
        data-router-scroll=""
        onScroll={onScroll}
        className="right-rail-scroll flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain"
      >
        {top != null && (
          <div ref={topRef} className="w-full shrink-0">
            {top}
          </div>
        )}
        <div
          role="log"
          aria-label="Router timeline"
          className="chat-column router-timeline flex w-full flex-1 flex-col"
        >
          <div ref={contentRef} className={cn("flex min-h-full flex-1 flex-col pb-6", hasDecisions ? "pt-4" : "pt-6")}>
            {body}
          </div>
        </div>
      </div>

      {away && (
        <div className="messages pointer-events-none absolute inset-x-0 bottom-3 flex justify-center" data-back-to-bottom>
          <Button
            variant="outline"
            size="icon"
            className="pointer-events-auto"
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
            onClick={scrollToBottom}
          >
            <ChevronDown aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  );
});
