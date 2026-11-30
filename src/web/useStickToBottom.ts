import { createCoalescedBottomScroller, shouldDisengageStick } from "./stick-scroll.ts";
import { SHOW_SCROLL_TO_BOTTOM_DISTANCE_PX } from "./limits.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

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
  const [position, setPosition] = useState<"following" | "near" | "away">("following");
  const anchorHeight = useRef<number | null>(null);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    stick.current = true;
    setPosition("following");
  }, []);

  const pinIfFollowing = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { scrollTop, scrollHeight, clientHeight } = el;
    const { stick: following, nearBottom } = shouldDisengageStick({
      scrollTop,
      scrollHeight,
      clientHeight,
      prevScrollTop: lastTop.current,
      following: stick.current,
      stickDistancePx: SHOW_SCROLL_TO_BOTTOM_DISTANCE_PX,
    });
    stick.current = following;
    if (following && scrollTop < scrollHeight - clientHeight) el.scrollTop = scrollHeight;
    lastTop.current = el.scrollTop;
    setPosition(following ? "following" : nearBottom ? "near" : "away");
  }, []);

  useLayoutEffect(() => {
    const own = ownCount > prevOwnCount.current;
    prevOwnCount.current = ownCount;
    if (own) scrollToBottom();
    else pinIfFollowing();
  }, [lastKey, ownCount, pinIfFollowing, scrollToBottom]);

  useEffect(() => {
    const el = ref.current;
    const content = contentRef.current;
    if (!el || !content) return;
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
  }, [streaming, pinIfFollowing]);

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
    pinIfFollowing();
    if (canLoadOlder && el.scrollTop < LOAD_OLDER_DISTANCE_PX) loadOlder();
  }, [canLoadOlder, loadOlder, pinIfFollowing]);

  return { ref, contentRef, following: position === "following", away: position === "away", scrollToBottom, loadOlder, onScroll };
}
