import { createCoalescedBottomScroller, observeScrollIntent, shouldDisengageStick, type ScrollIntent } from "./stick-scroll.ts";
import { LOAD_OLDER_DISTANCE_PX, NEAR_BOTTOM_DISTANCE_PX } from "./limits.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface UseStickToBottomOptions {
  lastKey: string | number;
  streaming?: boolean;
  ownCount: number;
  /** Omit when the list keeps its own scroll anchor across prepends. */
  headKey?: string | number;
  canLoadOlder: boolean;
  onLoadOlder: () => void;
  onNavigate?: () => void;
}

export function useStickToBottom({ lastKey, ownCount, headKey, streaming = false, canLoadOlder, onLoadOlder, onNavigate }: UseStickToBottomOptions) {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const lastMax = useRef(0);
  const intent = useRef<ScrollIntent>(null);
  const navigating = useRef(false);
  const [position, setPosition] = useState<"following" | "near" | "away">("following");
  const anchorHeight = useRef<number | null>(null);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    onNavigate?.();
    navigating.current = false;
    intent.current = null;
    if (el) {
      lastMax.current = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    stick.current = true;
    setPosition("following");
  }, [onNavigate]);

  const disengage = useCallback(() => {
    navigating.current = true;
    stick.current = false;
    const el = ref.current;
    if (el) setPosition(el.scrollHeight - el.clientHeight - el.scrollTop > NEAR_BOTTOM_DISTANCE_PX ? "away" : "near");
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
      prevMaxTop: lastMax.current,
      following: stick.current,
      userScrolledUp: (intent.current === "up" || intent.current === "drag") && scrollTop < lastTop.current,
      userScrolledDown: intent.current === "down" || intent.current === "drag",
      navigating: navigating.current,
      streaming,
      stickDistancePx: NEAR_BOTTOM_DISTANCE_PX,
    });
    stick.current = following;
    lastMax.current = Math.max(0, scrollHeight - clientHeight);
    if (following && scrollTop !== lastMax.current) el.scrollTop = scrollHeight;
    lastTop.current = el.scrollTop;
    setPosition(following ? "following" : nearBottom ? "near" : "away");
  }, [streaming]);

  useLayoutEffect(() => {
    const own = ownCount > prevOwnCount.current;
    prevOwnCount.current = ownCount;
    if (own) scrollToBottom();
    else pinIfFollowing();
  }, [lastKey, ownCount, pinIfFollowing, scrollToBottom]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return observeScrollIntent(el, (direction) => {
      if (direction) onNavigate?.();
      intent.current = direction;
      if (direction === "up" && el.scrollTop > 0 && el.scrollHeight > el.clientHeight) disengage();
      else if (direction === "down" || direction === "drag") navigating.current = false;
    });
  }, [disengage, onNavigate]);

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

  return { ref, contentRef, following: position === "following", away: position === "away", disengage, scrollToBottom, loadOlder, onScroll };
}
