import { createCoalescedBottomScroller, observeScrollIntent, shouldDisengageStick, type ScrollIntent, type ScrollLayout } from "./stick-scroll.ts";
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
  startAtTop?: boolean;
}

export function useStickToBottom({ lastKey, ownCount, headKey, streaming = false, canLoadOlder, onLoadOlder, onNavigate, startAtTop = false }: UseStickToBottomOptions) {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(!startAtTop);
  const lastTop = useRef(0);
  const lastLayout = useRef<ScrollLayout | undefined>(undefined);
  const intent = useRef<ScrollIntent>(null);
  const navigating = useRef(false);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const [position, setPosition] = useState<"following" | "near" | "away">(() => (startAtTop ? "near" : "following"));
  const anchorHeight = useRef<number | null>(null);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    onNavigate?.();
    navigating.current = false;
    intent.current = null;
    if (el) {
      lastLayout.current = layoutOf(el);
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
    const layout = layoutOf(el);
    const { scrollTop } = el;
    const { stick: following, nearBottom } = shouldDisengageStick({
      ...layout,
      scrollTop,
      prevScrollTop: lastTop.current,
      prevLayout: lastLayout.current,
      following: stick.current,
      userScrolledUp: (intent.current === "up" || intent.current === "drag") && scrollTop < lastTop.current,
      userScrolledDown: intent.current === "down" || intent.current === "drag",
      navigating: navigating.current,
      streaming: streamingRef.current,
      stickDistancePx: NEAR_BOTTOM_DISTANCE_PX,
    });
    stick.current = following;
    lastLayout.current = layout;
    if (following && scrollTop !== Math.max(0, layout.scrollHeight - layout.clientHeight)) el.scrollTop = layout.scrollHeight;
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

function layoutOf(el: HTMLElement): ScrollLayout {
  return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, clientWidth: el.clientWidth };
}
