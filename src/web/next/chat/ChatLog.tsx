import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";
import { attachmentsOf, isHandoverTraffic, isRewoundMessage, isSilentTriggerMessage } from "../../../shared/index.ts";
import type { ConversationId, Message, MessageId, SessionState } from "../../../shared/index.ts";
import type { TurnSummary } from "../../../shared/turn.ts";
import { useLastAnswer } from "../../data-view.ts";
import type { DeviceKey } from "../../devices.ts";
import { groupMessages, liveTurnKeyOf, visibleMessages } from "../../selectors.ts";
import type { ConversationView, OlderState, PendingMessage } from "../../state.ts";
import { useGlide } from "../../reply-play/glide.ts";
import { ReplyPlayer } from "../../reply-play/player.ts";
import type { LiveStreamStore } from "../../stream-store.ts";
import { groupMessageRows, isWorkerCard } from "../../system-events.ts";
import type { DisplayRow } from "../../system-events.ts";
import { TargetIconButton } from "../../ui/button.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetLightbox } from "../../ui/lightbox.tsx";
import { Loader } from "../../ui/loader.tsx";
import { FailedRow } from "../../ui/row.tsx";
import { useScrollArea } from "../../ui/scroll-area.ts";
import { ChevronDown } from "../../ui/target-icons.ts";
import { useAskHistory } from "../../useAskHistory.ts";
import { useMessageLog } from "../../useMessageLog.ts";
import type { LogPlace } from "../../useMessageLog.ts";
import type { FocusTarget } from "../../useVirtualRows.ts";
import { chatPlaceOf, visitChat } from "./chat-places.ts";
import { arrangeRows } from "./log-rows.ts";
import { ChatActsContext, createOpened, useChatActs } from "./messages/chat-acts.ts";
import type { ChatActs } from "./messages/chat-acts.ts";
import { LogRow } from "./messages/LogRow.tsx";
import { OutgoingMessage } from "./messages/Own.tsx";
import { ProcessLog } from "./messages/process-reader.ts";
import { replyReader } from "./messages/reply-parts.ts";
import { lineAfterWork, useRunningLine } from "./messages/running-line.ts";
import type { RunningLine } from "./messages/running-line.ts";
import { Turn } from "./messages/Turn.tsx";
import { useChatPicture } from "./messages/use-chat-picture.ts";
import { placeAnswers, showsAnswer } from "./own-answers.ts";

/** Everything that one conversation shows. */
export interface ChatSource {
  readonly view: ConversationView;
  readonly session: SessionState | null;
  readonly pending: readonly PendingMessage[];
  readonly older: OlderState | undefined;
  readonly snapshotRev: number;
  readonly streams: LiveStreamStore | undefined;
  readonly loadOlder: (id: ConversationId) => void;
}

export interface ChatLogProps extends Pick<ChatActs, "onOpenWorker" | "onOpenFile"> {
  readonly device: DeviceKey;
  readonly source: ChatSource;
  /** The side panel is narrower than the main column. */
  readonly place?: "main" | "panel" | undefined;
  /** What stands after the last message. */
  readonly end?: ReactNode;
  readonly focus?: { readonly messageId: MessageId; readonly n: number } | null | undefined;
  readonly onFocusDone?: (() => void) | undefined;
}

/** Reads where the reader is now. The rows put it there, since only they know. */
type PlaceReader = RefObject<() => LogPlace | null>;

const NO_PENDING: readonly PendingMessage[] = [];
const EMPTY_TURN = { key: "next", work: [], checklists: [], parts: [], startedAt: 0, endedAt: 0, turnId: null, durationMs: null };
const RETURN_VISIT = -1;
const SETTLE = { time: "--t-motion-settle", ease: "--t-ease-settle" } as const;

const addsRow = (m: Message): boolean => !isHandoverTraffic(m) && !isSilentTriggerMessage(m) && !(isRewoundMessage(m) && attachmentsOf(m).length === 0);
const isCard = (row: DisplayRow | undefined): boolean => row?.kind === "message" && isWorkerCard(row.message);

/** Rows of Workers stand together, and everything else keeps the gap of a conversation. A row has the gap over it, so that one more row changes no other. */
const gapBefore = (rows: readonly DisplayRow[], index: number): "none" | "near" | "full" => {
  const cards = [rows[index - 1], rows[index]].filter(isCard).length;
  return index === 0 || cards === 2 ? "none" : cards === 1 ? "near" : "full";
};

/** The line of what runs now. When the work is over, it stays until the last text has appeared. */
function useHeldLine(line: RunningLine | null, isPlaying: boolean): RunningLine | null {
  const [held, setHeld] = useState(line);
  const next = line ?? (isPlaying ? held && lineAfterWork(held) : null);
  if (next !== held) setHeld(next);
  return next;
}

const unansweredIn = (turns: readonly TurnSummary[] | undefined, message: Message): boolean =>
  !turns?.some((turn) => turn.firstOutputId !== null && turn.inputs.some((input) => input.messageId === message.id));

/** What stands over the first message while there are earlier ones. It keeps its height, so that nothing under it moves. */
export function LogHead({ older, onRetry }: { older: OlderState | undefined; onRetry: () => void }) {
  const [hasFailed, setHasFailed] = useState(older === "error");
  if (older !== "loading" && hasFailed !== (older === "error")) setHasFailed(older === "error");
  return (
    <div className="nc-head">
      {older === "error" || (older === "loading" && hasFailed) ? <FailedRow flush name="Couldn’t load earlier messages" busy={older === "loading"} onRetry={onRetry} />
      : older === "loading" && <Loader />}
    </div>
  );
}

/** The messages of one conversation, or of the older part of it that a jump opened. */
export function LogRows({ source, place = "main", end = null, answers, readerRef, jump, focus, onFocusDone }: Pick<ChatLogProps, "source" | "place" | "end"> & {
  /** Grows with each answer from this window that arrived here. */
  answers: number;
  readerRef: PlaceReader;
  jump: ReturnType<typeof useAskHistory>;
  focus: FocusTarget | null;
  onFocusDone: () => void;
}) {
  const { view, session, streams, loadOlder } = source;
  const { id, kind } = view.conversation;
  const { messages: loaded, turns, hasMore } = jump.history ?? view;
  const isDetached = jump.history?.joined === false;
  const pending = isDetached ? NO_PENDING : source.pending;
  const after = isDetached ? null : end;
  const older = jump.history ? jump.older : source.older;
  const messages = useMemo(() => placeAnswers(visibleMessages(loaded)), [loaded]);
  const grouped = groupMessages(messages, turns);

  const { player } = useChatActs();
  const play = useSyncExternalStore(player.subscribe, player.snapshot);
  // The end of a turn arrives just before the session says that nothing runs.
  const isOver = turns?.some(({ id: turn, status }) => turn === session?.activeTurnId && status === "ended") === true;
  const heldLine = useHeldLine(useRunningLine(isOver ? null : session), play.isBusy);
  const line = isDetached ? null : heldLine;
  const legacy = isDetached ? null : session?.streamingText || null;
  const live = useMemo(() => ({ line }), [line]);
  const isBusy = line !== null || legacy !== null;
  const activeTurnId = isDetached ? null : session?.activeTurnId;
  const activeKey = activeTurnId === undefined && (!isBusy || pending.length > 0) ? null : liveTurnKeyOf(grouped, activeTurnId);
  const { rows, liveKey, playingKey, news } = arrangeRows(groupMessageRows(grouped.items), activeKey, isDetached ? null : play.message);

  const isStreaming = isBusy && streams !== undefined;
  const loadEarlier = useCallback(() => loadOlder(id), [loadOlder, id]);
  const log = useMessageLog({
    items: rows,
    firstId: messages[0]?.id,
    pending,
    ownCount: answers,
    lastKey: `${messages.findLast(addsRow)?.id ?? 0}:${pending.length}:${isBusy}:${after !== null}`,
    streaming: isStreaming,
    hasMore,
    older,
    onLoadOlder: jump.history ? jump.loadOlder : loadEarlier,
    onLoadNewer: isDetached ? jump.loadNewer : undefined,
    onFollowingChange: jump.history ? jump.setFollowing : undefined,
    onReturnToLive: jump.history ? jump.reset : undefined,
    onCancelJump: jump.waiting ? jump.reset : undefined,
    focus,
    onFocusDone,
  });
  useLayoutEffect(() => {
    readerRef.current = () => log.place.current();
  });
  const { fit } = log;
  useLayoutEffect(() => player.onGrow(fit), [player, fit]);
  useGlide(log, { line: line && (liveKey ?? "next"), message: play.message, isPlaying: play.isBusy, news, rev: source.snapshotRev, wasAway: play.wasAway }, SETTLE);

  const scroll = useScrollArea(log.logRef);
  const { following, disengage, navigation, scrollToBottom, setReadingActivity, loadOlder: load } = log;
  const first = messages[0]?.id;
  const partial = hasMore && first !== undefined && turns?.find((turn) => turn.firstOutputId != null && turn.firstOutputId < first && (turn.lastOutputId ?? 0) >= first);
  const partialKey = partial && rows.find((row) => row.kind === "turn" && row.turnId === partial.id);
  const earlier = useMemo(() => partialKey && partialKey.kind === "turn" && older === undefined ? { key: partialKey.key, load } : null, [partialKey, older, load]);
  const processLog = useMemo(() => ({ following, disengage, navigation, scrollToBottom, setReadingActivity, fit, earlier }), [following, disengage, navigation, scrollToBottom, setReadingActivity, fit, earlier]);
  const count = rows.length + pending.length;
  return (
    <div className="nc-log">
      <div ref={scroll} role="log" aria-label="Messages" className="nc-scroll">
        <div ref={log.contentRef} className={`nc-column ${place === "panel" ? "nc-panel" : "nc-main"} ${isStreaming ? (log.following ? "nc-follow" : "nc-still") : ""}`}>
          {hasMore && <LogHead older={older} onRetry={log.loadOlder} />}
          <ProcessLog.Provider value={processLog}><div ref={log.listRef} className="nc-rows">
            {log.rows.map(({ key, index }) => {
              const row = rows[index];
              const gap = gapBefore(rows, index);
              return (
                <div key={key} ref={log.rowRef(index)} className={gap === "full" ? "nc-row nc-row-gap" : gap === "near" ? "nc-row nc-row-near" : "nc-row"}>
                  {row === undefined ? <OutgoingMessage pending={pending[index - rows.length]!} /> : (
                    <LogRow
                      row={row}
                      summary={row.kind === "turn" ? turns?.find((turn) => turn.id === row.turnId) : undefined}
                      live={row.kind === "turn" && row.key === liveKey ? live : null}
                      playing={row.kind === "turn" && row.key === playingKey ? play.message : null}
                      hasReports={kind === "worker"}
                      isUnanswered={row.kind === "message" && row.message.status === "failed" && unansweredIn(turns, row.message)}
                    />
                  )}
                </div>
              );
            })}
          </div></ProcessLog.Provider>
          {place === "main" && count === 0 && !isBusy && !hasMore && <Empty>No messages yet</Empty>}
          {isBusy && liveKey === null && <div className={count === 0 ? "nc-next" : "nc-next nc-after"}><Turn turn={EMPTY_TURN} summary={undefined} live={live} playing={null} hasReports={false} /></div>}
          {after !== null && <div className={count === 0 ? "nc-next" : "nc-next nc-after"}>{after}</div>}
          <div className="nc-end" />
        </div>
      </div>
      {log.away && <div className={place === "panel" ? "nc-latest nc-latest-low" : "nc-latest"}><TargetIconButton floating aria-label="Scroll to bottom" onClick={log.toEnd}><ChevronDown /></TargetIconButton></div>}
    </div>
  );
}

/** One visit to a conversation. It starts where the reader left it, and notes the place at its end while the rows are still on the page. */
export function ChatVisit({ device, source, place = "main", end, focus: asked = null, onFocusDone: onAskedDone, onOpenWorker, onOpenFile }: ChatLogProps) {
  const { conversation } = source.view;
  const [owner] = useState(() => ({ device, pmId: conversation.pmId, conversationId: conversation.id }));
  const [kept] = useState(() => chatPlaceOf(owner));
  const readerRef = useRef<() => LogPlace | null>(() => kept);
  const readPlace = useCallback(() => readerRef.current(), []);
  useLayoutEffect(() => {
    const leave = visitChat(owner);
    return () => leave(readPlace());
  }, [owner, readPlace]);

  const [start, setStart] = useState(() => (asked || !kept ? null : { id: kept.id, n: RETURN_VISIT }));
  const wanted = useMemo(() => (asked ? { id: asked.messageId, n: asked.n } : start), [asked, start]);
  const onFocusDone = useCallback(() => {
    setStart(null);
    onAskedDone?.();
  }, [onAskedDone]);
  const jump = useAskHistory(source.view, wanted, conversation.kind === "pm", onFocusDone, source.snapshotRev);
  const target = jump.focus;
  const focus = useMemo<FocusTarget | null>(() => target && { id: target.id, n: target.n, ...(target.n === RETURN_VISIT && kept ? { top: kept.top } : {}) }, [target, kept]);

  const [opened] = useState(createOpened);
  const [player] = useState(() => new ReplyPlayer(replyReader(conversation.kind === "worker")));
  const { streams, session, pending } = source;
  useLayoutEffect(() => streams && player.follow(streams, conversation.id), [player, streams, conversation.id]);
  const isStopping = session?.activity === "stopping";
  useEffect(() => {
    player.setStopping(isStopping);
  }, [player, isStopping]);
  const last = useLastAnswer();
  const { messages } = source.view;
  const answers = useMemo(() => (last.clientId !== null && showsAnswer(messages, last.clientId) ? last.count : 0), [messages, last]);
  const waiting = pending.length;
  useEffect(() => {
    if (waiting > 0) player.hurry();
  }, [player, waiting]);
  useEffect(() => {
    if (answers > 0) player.hurry();
  }, [player, answers]);
  // Old history ends before what the reader says from here, so that takes them back to the end.
  const own = waiting + answers;
  const ownSeen = useRef(own);
  const isDetached = jump.history?.joined === false;
  const { reset } = jump;
  useLayoutEffect(() => {
    if (own > ownSeen.current && isDetached) reset();
    ownSeen.current = own;
  }, [own, isDetached, reset]);
  const { picture, onPicture, close } = useChatPicture(owner, jump.history?.messages ?? source.view.messages, isDetached ? NO_PENDING : source.pending);
  const acts = useMemo<ChatActs>(() => ({ device, opened, player, onOpenWorker, onOpenFile, onPicture }), [device, opened, player, onOpenWorker, onOpenFile, onPicture]);
  return (
    <ChatActsContext.Provider value={acts}>
      <LogRows key={jump.anchor} source={source} place={place} end={end} answers={answers} readerRef={readerRef} jump={jump} focus={focus} onFocusDone={onFocusDone} />
      {picture && <TargetLightbox file={picture} src={picture.url} owner={owner} onClose={close} />}
    </ChatActsContext.Provider>
  );
}

/** The messages of a conversation. It keeps where the reader was until the window closes. */
export function ChatLog({ device, source, place, end, focus, onFocusDone, onOpenWorker, onOpenFile }: ChatLogProps) {
  return <ChatVisit key={`${device}:${source.view.conversation.id}`} device={device} source={source} place={place} end={end} focus={focus} onFocusDone={onFocusDone} onOpenWorker={onOpenWorker} onOpenFile={onOpenFile} />;
}
