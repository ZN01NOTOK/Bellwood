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
  const [away, setAway] = useState(false);
  const anchorHeight = useRef<number | null>(null);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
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
    const pinIfFollowing = () => {
      if (!stick.current) return;
      if (el.scrollTop < lastTop.current && el.scrollHeight - el.clientHeight - el.scrollTop > STICK_DISTANCE_PX) {
        stick.current = false;
        setAway(true);
        return;
      }
      scrollToBottom();
    };
    const pin = createCoalescedBottomScroller(pinIfFollowing);
    const observer = new ResizeObserver(() => {
      if (streaming) pin.schedule();
      else pinIfFollowing();
    });
    observer.observe(content);
    observer.observe(el);
    return () => {
      pin.cancel();
      observer.disconnect();
    };
  }, [streaming, scrollToBottom]);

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
    const movedUp = scrollTop < lastTop.current;
    const { nearBottom } = shouldDisengageStick({
      scrollTop,
      prevScrollTop: lastTop.current,
      scrollHeight,
      clientHeight,
      stickDistancePx: STICK_DISTANCE_PX,
      userScrolledUp: movedUp,
    });
    if (nearBottom) stick.current = true;
    else if (movedUp) stick.current = false;
    else if (stick.current) el.scrollTop = scrollHeight;
    lastTop.current = el.scrollTop;
    setAway(!stick.current);
    if (canLoadOlder && el.scrollTop < LOAD_OLDER_DISTANCE_PX) loadOlder();
  }, [canLoadOlder, loadOlder]);

  return { ref, contentRef, away, scrollToBottom, loadOlder, onScroll };
}
