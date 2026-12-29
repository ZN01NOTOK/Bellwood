import { isBouncing, restingTop, scrollRange, whenSettled } from "./scroll-ends.ts";
import { createCoalescedBottomScroller, observeScrollIntent, shouldDisengageStick, type ScrollIntent, type ScrollLayout } from "./stick-scroll.ts";
import { LOAD_OLDER_DISTANCE_PX, NEAR_BOTTOM_DISTANCE_PX } from "./limits.ts";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface UseStickToBottomOptions {
  lastKey: string | number;
  streaming?: boolean;
  ownCount: number;
  /** Omit when the list keeps its own scroll anchor across prepends. */
  headKey?: string | number;
  canLoadOlder: boolean;
  onLoadOlder: () => void;
  onLoadNewer?: (() => void) | undefined;
  resumeOnClamp?: boolean;
  onNavigate?: () => void;
  startAtTop?: boolean;
  topRegionRef?: RefObject<HTMLElement | null>;
}

function isViewingTopRegion(el: HTMLElement, topEl: HTMLElement | null): boolean {
  if (!topEl) return false;
  const height = topEl.offsetHeight;
  if (height > 0) return el.scrollTop < height;
  const section = topEl.querySelector<HTMLElement>("section");
  if (section && section.offsetHeight > 0) return el.scrollTop < section.offsetHeight;
  return el.scrollTop <= 0;
}

export function useStickToBottom({ lastKey, ownCount, headKey, streaming = false, canLoadOlder, onLoadOlder, onLoadNewer, resumeOnClamp = false, onNavigate, startAtTop = false, topRegionRef }: UseStickToBottomOptions) {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(!startAtTop);
  const lastTop = useRef(0);
  const lastLayout = useRef<ScrollLayout | undefined>(undefined);
  const intent = useRef<ScrollIntent>(null);
  const navigating = useRef(false);
  const navigation = useRef(0);
  const bouncing = useRef(false);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const [position, setPosition] = useState<"following" | "near" | "away">(() => (startAtTop ? "near" : "following"));
  const anchorHeight = useRef<number | null>(null);
  const heldBack = useRef(0);
  const prevOwnCount = useRef(ownCount);

  const scrollToBottom = useCallback(() => {
    navigation.current++;
    const el = ref.current;
    onNavigate?.();
    navigating.current = false;
    intent.current = null;
    if (el) {
      lastLayout.current = layoutOf(el);
      // After a bounce the view is at the end already, or its next scroll event takes it there.
      if (!isBouncing(el)) el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    stick.current = true;
    setPosition("following");
  }, [onNavigate]);

  const disengage = useCallback(() => {
    navigating.current = true;
    stick.current = false;
    const el = ref.current;
    if (!el) return;
    const suppressAway = isViewingTopRegion(el, topRegionRef?.current ?? null);
    setPosition(!suppressAway && scrollRange(el) - restingTop(el) > NEAR_BOTTOM_DISTANCE_PX ? "away" : "near");
  }, [topRegionRef]);

  const pinIfFollowing = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const layout = layoutOf(el);
    const { scrollTop } = el;
    bouncing.current ||= isBouncing(el);
    const { stick: following, nearBottom } = shouldDisengageStick({
      ...layout,
      scrollTop,
      prevScrollTop: lastTop.current,
      prevLayout: lastLayout.current,
      following: stick.current,
      userScrolledUp: (intent.current === "up" || intent.current === "drag") && scrollTop < lastTop.current,
      userScrolledDown: intent.current === "down" || intent.current === "drag",
      navigating: navigating.current || !!onLoadNewer,
      resumeOnClamp,
      streaming: streamingRef.current,
      bouncing: bouncing.current,
      stickDistancePx: NEAR_BOTTOM_DISTANCE_PX,
    });
    stick.current = following;
    lastLayout.current = layout;
    if (following && scrollTop >= 0 && scrollTop < scrollRange(layout)) el.scrollTop = layout.scrollHeight;
    lastTop.current = el.scrollTop;
    const suppressAway = isViewingTopRegion(el, topRegionRef?.current ?? null);
    setPosition(following ? "following" : nearBottom || suppressAway ? "near" : "away");
  }, [topRegionRef, onLoadNewer, resumeOnClamp]);

  useLayoutEffect(() => {
    const own = ownCount > prevOwnCount.current;
    prevOwnCount.current = ownCount;
    if (own) scrollToBottom();
    else pinIfFollowing();
  }, [lastKey, ownCount, pinIfFollowing, scrollToBottom]);

  const advanceAtEnd = useEffectEvent((el: HTMLElement) => {
    if (onLoadNewer && el.scrollHeight - el.scrollTop - el.clientHeight < el.clientHeight) onLoadNewer();
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return observeScrollIntent(el, (direction) => {
      if (direction) {
        navigation.current++;
        onNavigate?.();
      }
      intent.current = direction;
      // Only the reader ends it: a write also ends in scrollend, and a wheel keeps turning down while the view already comes back.
      if (direction === "up" || direction === "drag") bouncing.current = false;
      if (direction === "down") advanceAtEnd(el);
      if (direction === "up" && el.scrollTop > 0 && !isBouncing(el)) disengage();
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
    const topEl = topRegionRef?.current ?? null;
    if (topEl) observer.observe(topEl);
    return () => {
      pin.cancel();
      observer.disconnect();
    };
  }, [streaming, pinIfFollowing, topRegionRef]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || anchorHeight.current === null) return;
    const added = el.scrollHeight - anchorHeight.current;
    anchorHeight.current = null;
    const show = (px: number) => {
      heldBack.current = px;
      contentRef.current?.style.setProperty("translate", px === 0 ? "" : `0 ${-px}px`);
    };
    // The line being read stays in its place until the position can follow.
    if (isBouncing(el)) show(heldBack.current + added);
    whenSettled(el, () => {
      show(0);
      el.scrollTop += added;
    });
  }, [headKey]);

  const anchorsHead = headKey !== undefined;
  const loadOlder = useCallback(() => {
    if (anchorsHead) anchorHeight.current = ref.current?.scrollHeight ?? null;
    onLoadOlder();
  }, [anchorsHead, onLoadOlder]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      pinIfFollowing();
      // A page that came during a bounce moves the view only after it, so until then the top asks for no other one.
      if (canLoadOlder && heldBack.current === 0 && el.scrollTop >= 0 && el.scrollTop < LOAD_OLDER_DISTANCE_PX) loadOlder();
      if (onLoadNewer && !navigating.current && el.scrollHeight - el.scrollTop - el.clientHeight < el.clientHeight) onLoadNewer();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [canLoadOlder, loadOlder, onLoadNewer, pinIfFollowing]);

  return { ref, contentRef, navigation, following: position === "following", away: position === "away", disengage, pin: pinIfFollowing, scrollToBottom, loadOlder };
}

function layoutOf(el: HTMLElement): ScrollLayout {
  return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, clientWidth: el.clientWidth };
}
