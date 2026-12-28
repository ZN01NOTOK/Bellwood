import { defaultRangeExtractor, measureElement, observeElementRect, useVirtualizer, type Range, type ReactVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { LOAD_OLDER_DISTANCE_PX } from "./limits.ts";
import { whenSettled } from "./scroll-ends.ts";
import { useRootRemPx } from "./shell-layout.ts";
import type { OlderState } from "./state.ts";
import type { MessageId } from "../shared/index.ts";

const ROW_ESTIMATE_PX = 160;
const OVERSCAN_ROWS = 6;
const UNSIZED_VIEWPORT_ROWS = 200;
const HIGHLIGHT_MS = 2_000;

type RowVirtualizer = ReactVirtualizer<HTMLDivElement, Element>;
/** React and the browser describe a focus change with the same two fields. */
type FocusChange = Pick<FocusEvent, "target" | "relatedTarget">;

export interface VirtualRowsOptions {
  /** The scroller. It is positioned, since the list measures how far it is from the top of it. */
  scrollRef: RefObject<HTMLDivElement | null>;
  following: boolean;
  prepending: boolean;
  seekIndex: number;
  listRef: RefObject<HTMLDivElement | null>;
  count: number;
  getItemKey: (index: number) => string;
  /** Changes whenever content above the list (the load-earlier button) changes height. */
  headLayoutKey: string;
  /** The row to open on instead of the end, with its height still a guess. */
  startIndex?: number;
  /** The virtualizer places the rows and sizes the list itself, for views that write no styles. */
  direct?: boolean;
}

export interface VirtualRows {
  virtualizer: RowVirtualizer;
  onFocus: (event: FocusChange) => void;
  onBlur: (event: FocusChange) => void;
}

const tailRange = (count: number) => {
  const start = Math.max(0, count - UNSIZED_VIEWPORT_ROWS);
  return Array.from({ length: count - start }, (_, i) => start + i);
};

const withPinned = (indexes: number[], pinned: number) => (pinned < 0 || indexes.includes(pinned) ? indexes : [...indexes, pinned].sort((a, b) => a - b));

const isAtBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 1;

const rowOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-index]") : null);

export function useVirtualRows({ scrollRef, listRef, count, getItemKey, following, prepending, seekIndex, headLayoutKey, startIndex = -1, direct = false }: VirtualRowsOptions): VirtualRows {
  const [scrollMargin, setScrollMargin] = useState(0);
  // A scroller without layout (jsdom, display: none) reports a zero viewport; render a bounded tail instead of a single row.
  const [unsized, setUnsized] = useState(false);
  // The row holding keyboard focus stays mounted so a half-typed answer survives scrolling away.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const pinned = useMemo(() => {
    if (focusedKey === null) return -1;
    for (let i = count - 1; i >= 0; i--) if (getItemKey(i) === focusedKey) return i;
    return -1;
  }, [focusedKey, count, getItemKey]);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const visible = unsized ? tailRange(range.count) : defaultRangeExtractor(range);
      return withPinned(withPinned(visible, pinned), seekIndex);
    },
    [unsized, pinned, seekIndex],
  );
  const observeRect = useCallback<typeof observeElementRect>(
    (instance, cb) =>
      observeElementRect(instance, (rect) => {
        setUnsized(rect.height === 0);
        // The virtualizer skips range extraction for a zero viewport, so report one pixel to reach the tail fallback.
        cb(rect.height === 0 ? { width: rect.width, height: 1 } : rect);
      }),
    [],
  );

  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE_PX,
    getItemKey,
    overscan: OVERSCAN_ROWS,
    scrollMargin,
    anchorTo: "end",
    measureElement(node, entry, instance) {
      // Refresh row starts between synchronous ref measurements so resizeItem compares against the already adjusted offset.
      if (prepending && !entry) instance.getTotalSize();
      // Entries come one frame late, and a row that grows in every frame has another height by then.
      return direct && entry ? (node as HTMLElement).offsetHeight : measureElement(node, entry, instance);
    },
    // Footer padding puts the virtual end above the physical bottom of the scroller.
    scrollEndThreshold: following ? undefined : -1,
    initialOffset: startIndex < 0 ? Number.MAX_SAFE_INTEGER : startIndex * ROW_ESTIMATE_PX,
    directDomUpdates: direct,
    // Reply playback resizes rows during layout. Direct positioning already updates their geometry before paint.
    useFlushSync: !direct,
    initialRect: { width: 0, height: typeof window === "undefined" ? 0 : window.innerHeight },
    // A synchronous row resize can change its observed scroll container during the same delivery.
    useAnimationFrameWithResizeObserver: true,
    observeElementRect: observeRect,
    rangeExtractor,
  });

  const remPx = useRootRemPx();
  const marginRef = useRef<number | null>(null);
  const measuredRem = useRef(remPx);
  useLayoutEffect(() => {
    const margin = listRef.current?.offsetTop ?? 0;
    const el = scrollRef.current;
    // Another text size also moves the list, but then the rows change as well and the view keeps its own place.
    const isRescaled = measuredRem.current !== remPx;
    measuredRem.current = remPx;
    // The virtualizer anchors prepended rows but not a change of the content above the list (the load-earlier button unmounting with the last page).
    const moved = marginRef.current === null ? 0 : margin - marginRef.current;
    if (el && !isRescaled && moved !== 0 && !isAtBottom(el)) whenSettled(el, () => { el.scrollTop += moved; });
    marginRef.current = margin;
    setScrollMargin(margin);
  }, [scrollRef, listRef, headLayoutKey, remPx]);

  const onFocus = useCallback(
    (event: FocusChange) => {
      const row = rowOf(event.target);
      if (row) setFocusedKey(getItemKey(Number(row.dataset.index)));
    },
    [getItemKey],
  );
  const onBlur = useCallback((event: FocusChange) => {
    if (rowOf(event.relatedTarget) !== rowOf(event.target)) setFocusedKey(null);
  }, []);

  return { virtualizer, onFocus, onBlur };
}

const centerBehavior = (): ScrollBehavior =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

export interface FocusTarget {
  readonly id: MessageId;
  readonly n: number;
  /** How far below the top of the view the message goes, for a place the reader comes back to. Without it the message is centered and highlighted. */
  readonly top?: number;
}

export interface FocusOptions {
  virtualFocus: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualizer: RowVirtualizer;
  hasMore: boolean;
  older: OlderState | undefined;
  loadOlder: () => void;
  focus: FocusTarget | null | undefined;
  disengage: () => void;
  onFocusDone: (() => void) | undefined;
  seeking: MessageId | null;
  setSeeking: (id: MessageId | null) => void;
  seekIndex: number;
}

/** Centers and highlights the focused message, or puts it back at its own height, scrolling an unmounted row into the window first. */
export function useFocusMessage({ scrollRef, virtualizer, virtualFocus, focus, disengage, onFocusDone, seeking, setSeeking, seekIndex, hasMore, older, loadOlder }: FocusOptions): MessageId | null {
  const [highlightId, setHighlightId] = useState<MessageId | null>(null);
  const returnTop = useRef(focus?.top);
  const find = useCallback((id: MessageId) => scrollRef.current?.querySelector(`[data-message-id="${id}"]`) ?? null, [scrollRef]);

  const jump = useEffectEvent(({ id, top }: FocusTarget) => {
    const el = find(id);
    returnTop.current = top;
    disengage();
    const log = scrollRef.current;
    const box = el?.getBoundingClientRect();
    const nearHead = log && box && log.scrollTop + box.top - log.getBoundingClientRect().top + (box.height - log.clientHeight) / 2 < LOAD_OLDER_DISTANCE_PX;
    // On a newly mounted history window, initial row measurements can undo a native smooth scroll.
    if (!virtualFocus && top === undefined && el && older !== "loading" && !(hasMore && nearHead)) {
      setSeeking(null);
      el.scrollIntoView({ block: "center", behavior: centerBehavior() });
      setHighlightId(id);
    } else {
      setSeeking(id);
    }
    onFocusDone?.();
  });
  useLayoutEffect(() => {
    if (focus?.top !== undefined) jump(focus);
  }, [focus]);
  useEffect(() => {
    if (focus && focus.top === undefined) jump(focus);
  }, [focus]);

  useLayoutEffect(() => {
    if (seeking === null) return;
    const log = scrollRef.current;
    if (!log) return;
    const top = returnTop.current;
    const el = find(seeking);
    const row = rowOf(el);
    const start = virtualizer.getVirtualItems().find((item) => item.index === seekIndex)?.start;
    if (seekIndex >= 0 && (!el || !row || start === undefined)) return;
    const box = el?.getBoundingClientRect();
    const offset = box && row && start !== undefined
      ? start + box.top - row.getBoundingClientRect().top + (top === undefined ? (box.height - log.clientHeight) / 2 : -top)
      : undefined;
    const target = offset === undefined ? undefined : Math.max(0, Math.min(offset, log.scrollHeight - log.clientHeight));
    if (target !== undefined && Math.abs(log.scrollTop - target) > 1) log.scrollTo({ top: target, behavior: "instant" });
    if (older === "loading") return;
    if (hasMore && older !== "error" && (offset === undefined || (top === undefined && offset < LOAD_OLDER_DISTANCE_PX))) {
      loadOlder();
      return;
    }
    if (target === undefined) {
      setSeeking(null);
      return;
    }
    if (top === undefined) setHighlightId(seeking);
    // Wait for the virtualizer to observe the destination and measure its neighbors before releasing the row.
    if (!virtualizer.isScrolling && Math.abs((virtualizer.scrollOffset ?? 0) - target) <= 1) setSeeking(null);
  });

  useEffect(() => {
    if (highlightId === null) return;
    const timer = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightId]);

  return highlightId;
}
