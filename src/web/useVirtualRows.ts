import { defaultRangeExtractor, observeElementRect, useVirtualizer, type Range, type Virtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type RefObject } from "react";
import { LOAD_OLDER_DISTANCE_PX } from "./limits.ts";
import type { OlderState } from "./state.ts";
import type { MessageId } from "../shared/index.ts";

const ROW_ESTIMATE_PX = 160;
const OVERSCAN_ROWS = 6;
const UNSIZED_VIEWPORT_ROWS = 200;
const HIGHLIGHT_MS = 2_000;

type RowVirtualizer = Virtualizer<HTMLDivElement, Element>;

export interface VirtualRowsOptions {
  scrollRef: RefObject<HTMLDivElement | null>;
  following: boolean;
  prepending: boolean;
  seekIndex: number;
  listRef: RefObject<HTMLDivElement | null>;
  count: number;
  getItemKey: (index: number) => string;
  /** Changes whenever content above the list (the load-earlier button) changes height. */
  headLayoutKey: string;
}

export interface VirtualRows {
  virtualizer: RowVirtualizer;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
}

const tailRange = (count: number) => {
  const start = Math.max(0, count - UNSIZED_VIEWPORT_ROWS);
  return Array.from({ length: count - start }, (_, i) => start + i);
};

const withPinned = (indexes: number[], pinned: number) => (pinned < 0 || indexes.includes(pinned) ? indexes : [...indexes, pinned].sort((a, b) => a - b));

const isAtBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 1;

const rowOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-index]") : null);

export function useVirtualRows({ scrollRef, listRef, count, getItemKey, following, prepending, seekIndex, headLayoutKey }: VirtualRowsOptions): VirtualRows {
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
    // Footer padding puts the virtual end above the physical bottom of the scroller.
    scrollEndThreshold: following ? undefined : -1,
    initialOffset: Number.MAX_SAFE_INTEGER,
    initialRect: { width: 0, height: typeof window === "undefined" ? 0 : window.innerHeight },
    // A synchronous row resize can change its observed scroll container during the same delivery.
    useAnimationFrameWithResizeObserver: true,
    observeElementRect: observeRect,
    rangeExtractor,
  });

  const prependAnchor = useRef<{ key: string; index: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = prependAnchor.current;
    prependAnchor.current = null;
    if (!el || following || seekIndex >= 0) return;
    if (anchor) {
      // Synchronous measurements during a sliding prepend can leave the estimated offset one row off.
      const row = virtualizer.getVirtualItems().find(item => item.key === anchor.key);
      if (row && row.index > anchor.index) el.scrollTop = row.start - anchor.top;
    }
    if (prepending) {
      const row = virtualizer.getVirtualItems().find(item => item.end > el.scrollTop);
      if (row) prependAnchor.current = { key: getItemKey(row.index), index: row.index, top: row.start - el.scrollTop };
    }
  });

  const marginRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const margin = listRef.current?.offsetTop ?? 0;
    const el = scrollRef.current;
    // The virtualizer anchors prepended rows but not a change of the content above the list (the load-earlier button unmounting with the last page).
    if (el && marginRef.current !== null && margin !== marginRef.current && !isAtBottom(el)) el.scrollTop += margin - marginRef.current;
    marginRef.current = margin;
    setScrollMargin(margin);
  }, [scrollRef, listRef, headLayoutKey]);

  const onFocus = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      const row = rowOf(event.target);
      if (row) setFocusedKey(getItemKey(Number(row.dataset.index)));
    },
    [getItemKey],
  );
  const onBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    if (rowOf(event.relatedTarget) !== rowOf(event.target)) setFocusedKey(null);
  }, []);

  return { virtualizer, onFocus, onBlur };
}

const centerBehavior = (): ScrollBehavior =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

export interface FocusOptions {
  virtualFocus: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  virtualizer: RowVirtualizer;
  hasMore: boolean;
  older: OlderState | undefined;
  loadOlder: () => void;
  focus: { id: MessageId; n: number } | null | undefined;
  disengage: () => void;
  onFocusDone: (() => void) | undefined;
  seeking: MessageId | null;
  setSeeking: (id: MessageId | null) => void;
  seekIndex: number;
}

/** Centers and highlights the focused message, scrolling an unmounted row into the window first. */
export function useFocusMessage({ scrollRef, virtualizer, virtualFocus, focus, disengage, onFocusDone, seeking, setSeeking, seekIndex, hasMore, older, loadOlder }: FocusOptions): MessageId | null {
  const [highlightId, setHighlightId] = useState<MessageId | null>(null);
  const find = useCallback((id: MessageId) => scrollRef.current?.querySelector(`[data-message-id="${id}"]`) ?? null, [scrollRef]);

  const jump = useEffectEvent((id: MessageId) => {
    const el = find(id);
    disengage();
    const log = scrollRef.current;
    const box = el?.getBoundingClientRect();
    const nearHead = log && box && log.scrollTop + box.top - log.getBoundingClientRect().top + (box.height - log.clientHeight) / 2 < LOAD_OLDER_DISTANCE_PX;
    // On a newly mounted history window, initial row measurements can undo a native smooth scroll.
    if (!virtualFocus && el && older !== "loading" && !(hasMore && nearHead)) {
      setSeeking(null);
      el.scrollIntoView({ block: "center", behavior: centerBehavior() });
      setHighlightId(id);
    } else {
      setSeeking(id);
    }
    onFocusDone?.();
  });
  useEffect(() => {
    if (focus) jump(focus.id);
  }, [focus]);

  useLayoutEffect(() => {
    if (seeking === null) return;
    const log = scrollRef.current;
    if (!log) return;
    const el = find(seeking);
    const row = rowOf(el);
    const start = virtualizer.getVirtualItems().find((item) => item.index === seekIndex)?.start;
    if (seekIndex >= 0 && (!el || !row || start === undefined)) return;
    const box = el?.getBoundingClientRect();
    const offset = box && row && start !== undefined
      ? start + box.top - row.getBoundingClientRect().top + (box.height - log.clientHeight) / 2
      : undefined;
    const target = offset === undefined ? undefined : Math.max(0, Math.min(offset, log.scrollHeight - log.clientHeight));
    if (target !== undefined && Math.abs(log.scrollTop - target) > 1) log.scrollTo({ top: target, behavior: "instant" });
    if (older === "loading") return;
    if (hasMore && older !== "error" && (offset === undefined || offset < LOAD_OLDER_DISTANCE_PX)) {
      loadOlder();
      return;
    }
    if (target === undefined) {
      setSeeking(null);
      return;
    }
    setHighlightId(seeking);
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
