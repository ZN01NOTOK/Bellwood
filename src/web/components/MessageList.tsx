import type { StreamSource } from "./StreamingReply.tsx";
import { ChevronDown } from "../ui/icons.ts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachmentsOf, isHandoverTraffic, isRewoundMessage, isSilentTriggerMessage, userMessageDedupeKey, type Message, type MessageId, type PersonaChangeId } from "../../shared/index.ts";
import type { TurnId, TurnSummary } from "../../shared/turn.ts";
import { groupMessages, liveTurnKeyOf } from "../selectors.ts";
import type { OlderState, PendingMessage } from "../state.ts";
import { groupMessageRows, isWorkerCard, type DisplayRow } from "../system-events.ts";
import { Button } from "../ui/button.tsx";
import { useMessageEnter, type EnterItem } from "../useMessageEnter.ts";
import { useStickToBottom } from "../useStickToBottom.ts";
import { useFocusMessage, useVirtualRows } from "../useVirtualRows.ts";
import { continuableTurn } from "../retry-rules.ts";
import { EmptyConversation, EventGroupView, MessageBubble, PendingBubble, TurnView, revertedChangeIds, type AgentIdentity, type MessageActions } from "./Messages.tsx";

const EMPTY_TURN = { work: [], checklists: [], parts: [], startedAt: 0, endedAt: 0 };

interface RowContext {
  items: readonly DisplayRow[];
  pending: PendingMessage[];
  agentOf: (message: Message) => AgentIdentity;
  onRetry: (clientId: string) => void;
  actions: MessageActions;
  highlightId: MessageId | null;
  revertedChanges: ReadonlySet<PersonaChangeId>;
  liveTurn: { streamSource?: StreamSource; key: string; status: React.ReactNode; stepStartedAt: number | null; streamingText: string | null | undefined } | null;
  leanReports: boolean;
  failedTurn: TurnSummary | null;
  failedNotice: Message | null;
}

function rowContent(index: number, { items, pending, agentOf, onRetry, actions, highlightId, revertedChanges, liveTurn, leanReports, failedTurn, failedNotice }: RowContext): React.ReactNode {
  const item = items[index];
  if (item === undefined) return <PendingBubble pending={pending[index - items.length]!} onRetry={onRetry} />;
  if (item.kind === "event_group") {
    return <EventGroupView messages={item.messages} actions={actions} revertedChanges={revertedChanges} />;
  }
  if (item.kind === "turn") {
    const first = item.work[0] ?? item.checklists[0] ?? item.parts[0]!;
    const live = item.key === liveTurn?.key ? liveTurn : null;
    return (
      <TurnView
        turn={item}
        identity={agentOf(first)}
        status={live?.status}
        stepStartedAt={live?.stepStartedAt ?? null}
        streamSource={live?.streamSource}
        streamingText={live?.streamingText}
        actions={actions}
        highlightId={highlightId}
        revertedChanges={revertedChanges}
        leanReports={leanReports}
        failedTurn={item.turnId != null && item.turnId === failedTurn?.id ? failedTurn : null}
        failedNotice={item.turnId != null && item.turnId === failedTurn?.id ? failedNotice : null}
      />
    );
  }
  const { message } = item;
  const previous = items[index - 1];
  const previousMessage = previous?.kind === "message" ? previous.message : null;
  const head = isWorkerCard(message)
    ? previousMessage === null || !isWorkerCard(previousMessage)
    : previousMessage?.sender !== message.sender;
  return (
    <MessageBubble
      message={message}
      identity={agentOf(message)}
      head={head}
      actions={actions}
      highlighted={message.id === highlightId}
      revertedChanges={revertedChanges}
    />
  );
}

export const MessageList = memo(function MessageList({
  messages,
  turns,
  activeTurnId,
  pending,
  agentOf,
  hasMore,
  older,
  onLoadOlder,
  onLoadNewer,
  onFollowingChange,
  onReturnToLive,
  onCancelJump,
  onRetry,
  actions,
  focus,
  onFocusDone,
  status,
  stepStartedAt = null,
  statusAgent,
  streamingText,
  streamSource,
  intro,
  footer,
  leanReports = false,
}: {
  messages: Message[];
  turns?: readonly TurnSummary[];
  activeTurnId?: TurnId | null;
  pending: PendingMessage[];
  agentOf: (message: Message) => AgentIdentity;
  hasMore: boolean;
  older: OlderState | undefined;
  onLoadOlder: () => void;
  onLoadNewer?: (() => void) | undefined;
  onFollowingChange?: ((following: boolean) => void) | undefined;
  onReturnToLive?: (() => void) | undefined;
  onCancelJump?: (() => void) | undefined;
  onRetry: (clientId: string) => void;
  actions: MessageActions;
  focus?: { id: MessageId; n: number } | null;
  onFocusDone?: () => void;
  status?: React.ReactNode;
  stepStartedAt?: number | null;
  statusAgent?: AgentIdentity;
  streamingText?: string | null;
  streamSource?: StreamSource;
  intro?: React.ReactNode;
  footer?: React.ReactNode;
  leanReports?: boolean;
}) {
  const grouped = groupMessages(messages, turns);
  const items = groupMessageRows(grouped.items);
  const revertedChanges = useMemo(() => revertedChangeIds(messages), [messages]);
  const continuable = useMemo(() => continuableTurn(messages, turns), [messages, turns]);
  const failedTurn = continuable?.turn ?? null;
  const failedNotice = continuable?.notice ?? null;
  const busy = status != null || Boolean(streamingText);
  const streaming = busy && streamSource !== undefined;
  const lastKey = `${messages.findLast((m) => !isHandoverTraffic(m) && !isSilentTriggerMessage(m) && !(isRewoundMessage(m) && attachmentsOf(m).length === 0))?.id ?? 0}:${pending.length}:${busy}:${footer != null}`;

  const [seeking, setSeeking] = useState<MessageId | null>(null);
  const cancelSeek = useCallback(() => {
    setSeeking(null);
    onCancelJump?.();
  }, [onCancelJump]);
  const { ref, contentRef, following, away, disengage, scrollToBottom, loadOlder, onScroll } = useStickToBottom({
    lastKey,
    streaming,
    onNavigate: cancelSeek,
    ownCount: pending.length,
    canLoadOlder: hasMore,
    onLoadOlder,
    onLoadNewer,
    resumeOnClamp: !!onReturnToLive,
  });

  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    onFollowingChange?.(following && !onLoadNewer && !focus && seeking === null);
  }, [onFollowingChange, following, onLoadNewer, focus, seeking]);
  const typingRef = useRef<HTMLDivElement>(null);
  const count = items.length + pending.length;
  const getItemKey = useCallback(
    (index: number) => {
      const item = items[index];
      if (item) return item.kind === "message" ? `message:${item.message.dedupeKey}` : item.key;
      const outgoing = pending[index - items.length]!;
      return `message:${userMessageDedupeKey(outgoing.conversationId, outgoing.clientId)}`;
    },
    [items, pending],
  );
  const seekIndex = useMemo(
    () => seeking === null ? -1 : items.findLastIndex((item) =>
      item.kind === "turn"
        ? [...item.work, ...item.checklists, ...item.parts].some((m) => m.id === seeking)
        : item.kind === "event_group"
          ? item.messages.some((m) => m.id === seeking)
          : item.message.id === seeking,
    ),
    [items, seeking],
  );
  const { virtualizer, onFocus, onBlur } = useVirtualRows({
    scrollRef: ref, listRef, count, getItemKey, following, seekIndex, headLayoutKey: `${hasMore}:${older}:${items.length === 0}`,
    prepending: !!onReturnToLive && older === "loading" && seeking === null,
  });
  const highlightId = useFocusMessage({ scrollRef: ref, virtualizer, virtualFocus: !!onReturnToLive, focus, disengage, onFocusDone, seeking, setSeeking, seekIndex, hasMore, older, loadOlder });

  useEffect(() => {
    if (messages.length === 0 && hasMore && older === undefined) {
      onLoadOlder();
    }
  }, [messages.length, hasMore, older, onLoadOlder]);

  const liveKey = activeTurnId === undefined && (!busy || pending.length > 0)
    ? null
    : liveTurnKeyOf(grouped, activeTurnId);
  const liveTurn = liveKey === null
    ? null
    : { streamSource, key: liveKey, status, stepStartedAt, streamingText };
  const typing = busy && liveTurn === null && statusAgent !== undefined;
  const empty = items.length === 0 && pending.length === 0 && !busy && !hasMore && intro == null && footer == null;

  const enterItemAt = (index: number): EnterItem => ({ key: getItemKey(index), turn: items[index]?.kind === "turn" });
  const enterRows = () => ({
    row: (index: number) => listRef.current?.querySelector(`:scope > [data-index="${index}"]`)?.firstElementChild,
    typingRow: typingRef.current?.firstElementChild,
  });
  useMessageEnter(enterRows, count, enterItemAt, typing, empty);

  const rowContext: RowContext = { items, pending, agentOf, onRetry, actions, highlightId, revertedChanges, liveTurn, leanReports, failedTurn, failedNotice };
  const scrollMargin = virtualizer.options.scrollMargin;

  return (
    <div className="relative flex h-full flex-col">
      <div className="messages messages-fade min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain" ref={ref} role="log" tabIndex={0} aria-label="Messages" onScroll={onScroll}>
        <div className="relative flex min-h-full flex-col pt-8 pb-12" ref={contentRef} style={{ overflowAnchor: streaming && !following ? "none" : undefined }} data-stream-follow={(streaming && following) || undefined}>
          {hasMore && (
            <button
              type="button"
              className="touch-target mb-2 cursor-pointer self-center px-3 py-1 text-minor text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:text-disabled-foreground disabled:hover:text-disabled-foreground"
              disabled={older === "loading"}
              onClick={loadOlder}
            >
              {older === "error" ? "Couldn't load. Click to retry" : older === "loading" ? "Loading…" : "Load earlier messages"}
            </button>
          )}
          {!hasMore && intro}
          {empty && <EmptyConversation identity={statusAgent} />}
          <div ref={listRef} className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }} onFocus={onFocus} onBlur={onBlur}>
            {virtualizer.getVirtualItems().map((row) => (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                data-list-head={row.index === 0 && !hasMore ? "" : undefined}
                className="absolute top-0 left-0 flex w-full flex-col [contain:layout_style]"
                style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
              >
                {rowContent(row.index, rowContext)}
              </div>
            ))}
          </div>
          {typing && statusAgent && (
            <div ref={typingRef} className="flex flex-col" data-list-head={count === 0 && !hasMore ? "" : undefined}>
              <TurnView turn={EMPTY_TURN} identity={statusAgent} status={status} stepStartedAt={stepStartedAt} streamSource={streamSource} streamingText={streamingText} actions={actions} />
            </div>
          )}
          {footer}
          {streaming && <div data-stream-anchor aria-hidden="true" />}
        </div>
      </div>
      {(away || onLoadNewer) && (
        <div className="messages pointer-events-none absolute inset-x-0 bottom-9 flex justify-center" data-back-to-bottom>
          <Button variant="outline" size="icon" className="pointer-events-auto" aria-label="Scroll to bottom" title="Scroll to bottom" onClick={onReturnToLive ?? scrollToBottom}>
            <ChevronDown aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  );
});
