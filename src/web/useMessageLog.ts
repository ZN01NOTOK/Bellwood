import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { userMessageDedupeKey, type MessageId } from "../shared/index.ts";
import { createActivityNavigation } from "./activity-scroll.ts";
import { isBouncing } from "./scroll-ends.ts";
import type { OlderState, PendingMessage } from "./state.ts";
import type { DisplayRow } from "./system-events.ts";
import { subscribeUiScale } from "./ui-scale.ts";
import { useStickToBottom } from "./useStickToBottom.ts";
import { useFocusMessage, useVirtualRows, type FocusTarget, type VirtualRows } from "./useVirtualRows.ts";

export interface MessageLogOptions {
  readonly items: readonly DisplayRow[];
  /** The oldest message at hand. Older ones may still come. */
  readonly firstId: MessageId | undefined;
  readonly pending: readonly PendingMessage[];
  /** Grows with each message of the reader that was never pending, so that the log goes to it as well. */
  readonly ownCount?: number;
  /** Changes with everything that is added at the end. */
  readonly lastKey: string;
  readonly streaming: boolean;
  readonly hasMore: boolean;
  readonly older: OlderState | undefined;
  readonly onLoadOlder: () => void;
  readonly onLoadNewer?: (() => void) | undefined;
  readonly onFollowingChange?: ((following: boolean) => void) | undefined;
  readonly onReturnToLive?: (() => void) | undefined;
  readonly onCancelJump?: (() => void) | undefined;
  readonly focus: FocusTarget | null;
  readonly onFocusDone: () => void;
}

/** Where the reader is: a message and how far its top is below the top of the view. */
export interface LogPlace {
  readonly id: MessageId;
  readonly top: number;
}

const rowIndexOf = (items: readonly DisplayRow[], id: MessageId): number =>
  items.findLastIndex((item) =>
    item.kind === "turn"
      ? [...item.work, ...item.checklists, ...item.parts].some((m) => m.id === id)
      : item.kind === "event_group"
        ? item.messages.some((m) => m.id === id)
        : item.message.id === id,
  );

/** The message being read, or null when the log shows none. */
function placeIn(log: HTMLElement): LogPlace | null {
  const view = log.getBoundingClientRect();
  let place: LogPlace | null = null;
  for (const el of log.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = el.getBoundingClientRect();
    if (place !== null && box.top >= view.bottom) break;
    place = { id: Number(el.dataset.messageId), top: box.top - view.top };
    if (box.bottom > view.top + 1) break;
  }
  return place;
}

/** Returns whether the log went back to that place. It may show the message no longer, and a bounce ends where it should by itself. */
function scrollBackTo(place: LogPlace, log: HTMLElement, virtualizer: { scrollOffset: number | null }): boolean {
  const el = log.querySelector(`[data-message-id="${place.id}"]`);
  if (!el || isBouncing(log)) return false;
  log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - place.top;
  virtualizer.scrollOffset = log.scrollTop;
  return true;
}

/** Marks the element of one message, so that a jump and a kept place can find it. */
export function useMessageMark(id: MessageId): (node: HTMLElement | null) => void {
  return useCallback((node) => {
    if (node) node.dataset.messageId = String(id);
  }, [id]);
}

/** Rows, scrolling and keyboard focus of a conversation, for a view that writes no styles and no attributes of its own. */
export function useMessageLog({ items, firstId, pending, ownCount = 0, lastKey, streaming, hasMore, older, onLoadOlder, onLoadNewer, onFollowingChange, onReturnToLive, onCancelJump, focus, onFocusDone }: MessageLogOptions) {
  const [opening] = useState(() => (focus?.top === undefined ? -1 : rowIndexOf(items, focus.id)));
  const [seeking, setSeeking] = useState<MessageId | null>(() => (opening < 0 ? null : focus!.id));
  const mayCome = hasMore && older !== "error" && firstId !== undefined && focus !== null && focus.id < firstId;
  const isGone = focus?.top !== undefined && !mayCome && rowIndexOf(items, focus.id) < 0;
  const isPlacing = seeking !== null || focus?.top !== undefined;
  const [readingActivity, setReadingActivity] = useState(false);
  const [activity] = useState(() => createActivityNavigation(setReadingActivity));
  const { navigate } = activity;
  const cancelSeek = useCallback(() => {
    navigate();
    setSeeking(null);
    onCancelJump?.();
  }, [navigate, onCancelJump]);
  const stick = useStickToBottom({
    lastKey,
    streaming,
    onNavigate: cancelSeek,
    ownCount: pending.length + ownCount,
    canLoadOlder: hasMore && older === undefined && !isPlacing,
    onLoadOlder,
    onLoadNewer,
    resumeOnClamp: !!onReturnToLive,
    startAtTop: opening >= 0,
  });
  const { ref: logRef, contentRef, following, away, disengage, pin, scrollToBottom, loadOlder } = stick;
  useLayoutEffect(() => {
    onFollowingChange?.(following && !onLoadNewer && !focus && seeking === null);
  }, [onFollowingChange, following, onLoadNewer, focus, seeking]);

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
  const seekIndex = useMemo(() => (seeking === null ? -1 : rowIndexOf(items, seeking)), [items, seeking]);
  const list = useRef<HTMLDivElement>(null);
  const { virtualizer, onFocus, onBlur } = useVirtualRows({
    scrollRef: logRef, listRef: list, count, getItemKey, following, seekIndex, headLayoutKey: `${hasMore}`,
    prepending: !!onReturnToLive && older === "loading" && seeking === null, startIndex: opening, direct: true,
  });
  useFocusMessage({
    scrollRef: logRef, virtualizer, virtualFocus: !!onReturnToLive, focus: isGone ? null : focus,
    disengage: () => { navigate(); disengage(); }, onFocusDone, seeking, setSeeking, seekIndex, hasMore, older, loadOlder,
  });
  useEffect(() => {
    if (!isGone) return;
    onFocusDone();
    onReturnToLive?.();
  }, [isGone, onFocusDone, onReturnToLive]);

  // Without a way to ask for more, a log shorter than its view would never reach the top that loads it.
  useEffect(() => {
    const log = logRef.current;
    if (!log || !hasMore || older !== undefined || isPlacing) return;
    if (items.length === 0 || (log.clientHeight > 0 && log.scrollHeight <= log.clientHeight)) loadOlder();
  });
  useLogFocus(logRef, list, onFocus, onBlur);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const enter = ({ target }: FocusEvent) => {
      const current = activity.current;
      if (!current || activity.restoring || !(target instanceof Element)) return;
      if (target.closest('[role="region"]')?.id === current || target.closest("[aria-controls]")?.getAttribute("aria-controls") === current) return;
      navigate();
    };
    const leave = ({ relatedTarget }: FocusEvent) => {
      if (activity.current && relatedTarget instanceof Node && !log.contains(relatedTarget)) navigate();
    };
    // Release the old reader before another activity takes focus in the same log.
    log.addEventListener("focusin", enter, true);
    log.addEventListener("focusout", leave);
    return () => {
      log.removeEventListener("focusin", enter, true);
      log.removeEventListener("focusout", leave);
    };
  }, [logRef, activity, navigate]);
  useLineAcrossScales(logRef, list, virtualizer, following);

  const { containerRef } = virtualizer;
  const listRef = useCallback((node: HTMLDivElement | null) => {
    list.current = node;
    containerRef(node);
  }, [containerRef]);
  const [rowRefs] = useState(() => new Map<number, (node: HTMLDivElement | null) => void>());
  const rowRef = useCallback((index: number) => {
    const known = rowRefs.get(index);
    if (known) return known;
    const ref = (node: HTMLDivElement | null) => {
      if (node) node.dataset.index = String(index);
      virtualizer.measureElement(node);
    };
    rowRefs.set(index, ref);
    return ref;
  }, [rowRefs, virtualizer]);
  const toEnd = () => {
    if (onReturnToLive) {
      navigate();
      onReturnToLive();
    } else scrollToBottom();
    // The button that was pressed goes away.
    logRef.current?.focus({ preventScroll: true });
  };
  const place = useRef<() => LogPlace | null>(() => null);
  useLayoutEffect(() => {
    place.current = () => {
      if (seeking !== null && focus?.top !== undefined) return { id: focus.id, top: focus.top };
      return following || !logRef.current ? null : placeIn(logRef.current);
    };
  });
  /** Takes over the new height of every row before the page is drawn, and stays at the end if the reader is there. */
  const fit = useCallback(() => {
    for (const row of list.current?.querySelectorAll<HTMLElement>(":scope > [data-index]") ?? []) virtualizer.resizeItem(Number(row.dataset.index), row.offsetHeight);
    pin();
  }, [virtualizer, pin]);
  // The virtualizer measures no new row while the log moves, and a log that follows a reply always does.
  useLayoutEffect(() => {
    if (streaming && following) fit();
  }, [count, streaming, following, fit]);
  /** Fits the rows and keeps the given place where it was. */
  const hold = useCallback((held: LogPlace | null) => {
    fit();
    if (held && logRef.current && scrollBackTo(held, logRef.current, virtualizer)) disengage();
  }, [logRef, virtualizer, fit, disengage]);
  return { logRef, contentRef, listRef, rowRef, rows: virtualizer.getVirtualItems(), following, away: !readingActivity && (away || !!onLoadNewer), toEnd, loadOlder, place, fit, hold, disengage, scrollToBottom, activity };
}

function useLogFocus(logRef: RefObject<HTMLDivElement | null>, list: RefObject<HTMLDivElement | null>, onFocus: (event: FocusEvent) => void, onBlur: (event: FocusEvent) => void) {
  useEffect(() => {
    if (logRef.current) logRef.current.tabIndex = 0;
  }, [logRef]);
  useEffect(() => {
    const rows = list.current;
    if (!rows) return;
    rows.addEventListener("focusin", onFocus);
    rows.addEventListener("focusout", onBlur);
    return () => {
      rows.removeEventListener("focusin", onFocus);
      rows.removeEventListener("focusout", onBlur);
    };
  }, [list, onFocus, onBlur]);
}

/** Keeps the line being read when the text size changes. A long reply would otherwise keep its top and lose the line. */
function useLineAcrossScales(logRef: RefObject<HTMLDivElement | null>, list: RefObject<HTMLDivElement | null>, virtualizer: VirtualRows["virtualizer"], following: boolean) {
  useEffect(() => {
    if (following) return;
    return subscribeUiScale(() => {
      const log = logRef.current;
      const rows = [...(list.current?.querySelectorAll<HTMLElement>(":scope > [data-index]") ?? [])];
      // The sizes known here are still those of the old scale.
      const held = log && virtualizer.getVirtualItemForOffset(log.scrollTop);
      const row = held && rows.find((el) => el.dataset.index === String(held.index));
      if (!log || !held || !row) return;
      const part = (log.scrollTop - held.start) / held.size;
      for (const el of rows) virtualizer.resizeItem(Number(el.dataset.index), el.offsetHeight);
      const box = row.getBoundingClientRect();
      log.scrollTop += box.top - log.getBoundingClientRect().top + part * box.height;
      // The scroll event comes too late: rows that are measured before it would put back the offset from before.
      virtualizer.scrollOffset = log.scrollTop;
    });
  }, [logRef, list, virtualizer, following]);
}
