import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { UI_TARGET } from "../shared/ui-target.ts";
import { useRootRemPx } from "./shell-layout.ts";
import { takeLostFocus, useKeptScroll, type ScrollPosition } from "./use-kept-scroll.ts";

const OVERSCAN_ROWS = 8;

interface ListRowsOptions {
  readonly count: number;
  /** Keep the function itself while the rows are the same. */
  readonly keyOf: (index: number) => string;
  readonly position: ScrollPosition;
  /** The row that opened what covered the list. It takes the keyboard back when nothing else has it. */
  readonly focusKey: string | null;
}

const rowOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>("[data-index]") : null);

/** Rows of one height, scrolling and keyboard focus of a long list, for a view that writes no styles and no attributes of its own. */
export function useListRows({ count, keyOf, position, focusKey }: ListRowsOptions) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const remPx = useRootRemPx();
  const rowPx = UI_TARGET.rhythmRem.row.height * remPx;
  // The row with the keyboard stays mounted, so scrolling it out of view does not drop the focus.
  const [heldKey, setHeldKey] = useState(focusKey);
  const heldIndex = useMemo(() => {
    if (heldKey === null) return -1;
    for (let i = 0; i < count; i++) if (keyOf(i) === heldKey) return i;
    return -1;
  }, [heldKey, count, keyOf]);
  const rangeExtractor = useCallback((range: Range) => {
    const shown = defaultRangeExtractor(range);
    return heldIndex < 0 || shown.includes(heldIndex) ? shown : [...shown, heldIndex].sort((a, b) => a - b);
  }, [heldIndex]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowPx,
    getItemKey: keyOf,
    overscan: OVERSCAN_ROWS,
    initialOffset: position.top,
    initialRect: { width: 0, height: window.innerHeight },
    rangeExtractor,
    directDomUpdates: true,
  });
  useKeptScroll(scrollRef, position, count);

  const lastRowPx = useRef(rowPx);
  useLayoutEffect(() => {
    if (lastRowPx.current === rowPx) return;
    lastRowPx.current = rowPx;
    // Until the rows are measured again, their places here are those of the old size.
    const held = virtualizer.getVirtualItemForOffset(position.top);
    virtualizer.measure();
    const view = scrollRef.current;
    if (!held || !view) return;
    view.scrollTop = (held.index + (position.top - held.start) / held.size) * rowPx;
    // The scroll event comes too late: rows that are measured before it would put back the offset from before.
    virtualizer.scrollOffset = view.scrollTop;
  }, [virtualizer, rowPx, position]);

  const returnTo = useRef(focusKey);
  useLayoutEffect(() => {
    const key = returnTo.current;
    returnTo.current = null;
    if (key === null) return;
    const row = [...(list.current?.querySelectorAll<HTMLElement>(":scope > [data-index]") ?? [])].find((el) => keyOf(Number(el.dataset.index)) === key);
    takeLostFocus(row?.querySelector("button"));
  }, [keyOf]);

  // The line with the keyboard can go away, such as a failed folder that opened after all. The line above it takes over.
  const lastHeldIndex = useRef(-1);
  useLayoutEffect(() => {
    if (heldKey !== null && heldIndex < 0 && lastHeldIndex.current > 0) takeLostFocus(list.current?.querySelector<HTMLElement>(`:scope > [data-index="${lastHeldIndex.current - 1}"] button`));
    lastHeldIndex.current = heldIndex;
  }, [heldKey, heldIndex]);

  useEffect(() => {
    const rows = list.current;
    if (!rows) return;
    const onFocus = (event: FocusEvent) => {
      const row = rowOf(event.target);
      if (row) setHeldKey(keyOf(Number(row.dataset.index)));
    };
    const onBlur = (event: FocusEvent) => {
      if (!rowOf(event.relatedTarget)) setHeldKey(null);
    };
    rows.addEventListener("focusin", onFocus);
    rows.addEventListener("focusout", onBlur);
    return () => {
      rows.removeEventListener("focusin", onFocus);
      rows.removeEventListener("focusout", onBlur);
    };
  }, [keyOf]);

  const { containerRef } = virtualizer;
  const listRef = useCallback((node: HTMLUListElement | null) => {
    list.current = node;
    containerRef(node);
  }, [containerRef]);
  const [rowRefs] = useState(() => new Map<number, (node: HTMLLIElement | null) => void>());
  const rowRef = (index: number) => {
    const known = rowRefs.get(index);
    if (known) return known;
    const ref = (node: HTMLLIElement | null) => {
      if (node) node.dataset.index = String(index);
      virtualizer.measureElement(node);
    };
    rowRefs.set(index, ref);
    return ref;
  };
  return { scrollRef, listRef, rowRef, rows: virtualizer.getVirtualItems() };
}
