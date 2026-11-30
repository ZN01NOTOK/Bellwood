import { createCoalescedBottomScroller, shouldDisengageStick } from "./stick-scroll.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const STICK_DISTANCE_PX = 80;
const LOAD_OLDER_DISTANCE_PX = 40;

export interface UseStickToBottomOptions {
  lastKey: string | number;
  streaming?: boolean;
  ownCount: number;
  /** Omit when the list keeps its own scroll anchor across prepends. */
  headKey?: string | number;
  canLoadOlder: boolean;
  onLoadOlder: () => void;
}

export function useStickToBottom({ lastKey, ownCount, headKey, streaming = false, canLoadOlder, onLoadOlder }: UseStickToBottomOptions) {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  const [away, setAway] = useState(false);
  const anchorHeight = useRef<number | null>(null);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
    stick.current = true;
    setAway(false);
  }, []);

  useLayoutEffect(() => {
    const own = ownCount > prevOwnCount.current;
    prevOwnCount.current = ownCount;
    if (stick.current || own) scrollToBottom();
    else setAway(true);
  }, [lastKey, ownCount, scrollToBottom]);

  useEffect(() => {
    const el = ref.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const pin = createCoalescedBottomScroller(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    const observer = new ResizeObserver(() => {
      if (!stick.current) return;
      if (streaming) pin.schedule();
      else el.scrollTop = el.scrollHeight;
    });
    const disengage = () => { stick.current = false; pin.cancel(); setAway(true); };
    const wheel = (e: WheelEvent) => { if (e.deltaY < 0) disengage(); };
    let touchY = 0;
    const touchStart = (e: TouchEvent) => { touchY = e.touches[0]?.clientY ?? 0; };
    const touchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchY;
      if (y > touchY) disengage();
      touchY = y;
    };
    el.addEventListener("wheel", wheel, { passive: true });
    el.addEventListener("touchstart", touchStart, { passive: true });
    el.addEventListener("touchmove", touchMove, { passive: true });
    observer.observe(content);
    observer.observe(el);
    return () => {
      pin.cancel(); observer.disconnect();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("touchstart", touchStart);
      el.removeEventListener("touchmove", touchMove);
    };
  }, [streaming]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && anchorHeight.current !== null) {
      el.scrollTop += el.scrollHeight - anchorHeight.current;
      anchorHeight.current = null;
    }
  }, [headKey]);

  const anchorsHead = headKey !== undefined;
  const loadOlder = useCallback(() => {
    if (anchorsHead) anchorHeight.current = ref.current?.scrollHeight ?? null;
    onLoadOlder();
  }, [anchorsHead, onLoadOlder]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { scrollTop, scrollHeight, clientHeight } = el;
    const movedUp = scrollTop < lastTop.current - 1;
    const { nearBottom } = shouldDisengageStick({
      scrollTop,
      prevScrollTop: lastTop.current,
      scrollHeight,
      clientHeight,
      stickDistancePx: STICK_DISTANCE_PX,
      userScrolledUp: movedUp,
    });
    if (movedUp && !nearBottom && lastHeight.current === scrollHeight) stick.current = false;
    else if (nearBottom && scrollTop > lastTop.current) stick.current = true;
    else if (stick.current && !nearBottom) el.scrollTop = scrollHeight;
    lastTop.current = scrollTop;
    lastHeight.current = scrollHeight;
    setAway(!stick.current);
    if (canLoadOlder && el.scrollTop < LOAD_OLDER_DISTANCE_PX) loadOlder();
  }, [canLoadOlder, loadOlder]);

  return { ref, contentRef, away, scrollToBottom, loadOlder, onScroll };
}
