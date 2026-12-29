import { SCROLL_ROUNDING_PX } from "./limits.ts";
import { restingTop, scrollRange } from "./scroll-ends.ts";

export interface ScrollLayout {
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly clientWidth?: number;
}

export interface StickScrollInput extends ScrollLayout {
  readonly scrollTop: number;
  readonly prevScrollTop: number;
  /** Layout at the previous observation; omitted means unchanged. */
  readonly prevLayout?: ScrollLayout;
  readonly stickDistancePx: number;
  readonly userScrolledUp?: boolean;
  readonly userScrolledDown?: boolean;
  readonly following?: boolean;
  readonly navigating?: boolean;
  readonly resumeOnClamp?: boolean;
  /** While a reply streams, any unexplained upward drift is the reader leaving; otherwise only a jump beyond the stick distance is. */
  readonly streaming?: boolean;
  /** The view comes back from a bounce, which may end a little before an end that has moved on. */
  readonly bouncing?: boolean;
}

export interface StickScrollState {
  readonly stick: boolean;
  readonly nearBottom: boolean;
}

export interface CoalescedBottomScroller {
  schedule(): void;

  cancel(): void;
}

export function shouldDisengageStick(input: StickScrollInput): StickScrollState {
  const maxTop = scrollRange(input);
  // A bounce past either end is no move of the reader, so only resting positions are compared.
  const top = restingTop(input);
  const gap = maxTop - top;
  const nearBottom = gap <= input.stickDistancePx;
  const prev = input.prevLayout ?? input;
  const prevMax = scrollRange(prev);
  const prevTop = restingTop({ ...prev, scrollTop: input.prevScrollTop });
  // When the scroller or its content changes size the browser moves the offset itself (clamping, scroll anchoring), so only reader input counts as leaving.
  const layoutStable = prev.scrollHeight === input.scrollHeight && prev.clientHeight === input.clientHeight && prev.clientWidth === input.clientWidth;
  // Engines snap fractional offsets to device pixels, so a pinned offset can read 1px lower with nothing moved.
  const drifted = layoutStable && top < prevTop - SCROLL_ROUNDING_PX;
  const movedUp = top < maxTop && ((input.userScrolledUp && top < prevTop) || (drifted && ((input.streaming === true && !input.bouncing) || !nearBottom)));
  const pulledPastEnd = input.userScrolledDown && input.scrollTop > maxTop + SCROLL_ROUNDING_PX;
  const returning = pulledPastEnd || (nearBottom && top > prevTop && (input.userScrolledDown || gap < prevMax - prevTop));
  // WebKit may finish a downward scroll by shrinking measured rows and clamping the offset backwards.
  const clamped = input.resumeOnClamp === true && !input.userScrolledUp && maxTop < prevMax && Math.abs(gap) <= SCROLL_ROUNDING_PX;
  const stick = !input.navigating && ((input.following ?? true) ? !movedUp : returning || clamped);
  return { nearBottom, stick };
}

export type ScrollIntent = "up" | "down" | "drag" | null;

export function observeScrollIntent(el: HTMLElement, onInput: (intent: ScrollIntent) => void): () => void {
  const controller = new AbortController();
  const options = { passive: true, signal: controller.signal };
  let touchY: number | undefined;
  const report = (event: Event, up: boolean) => {
    if (event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest('[data-scrolls][role="region"]')?.parentElement?.closest("[data-scrolls]") === el) return;
    for (let target = event.target; target instanceof HTMLElement && target !== el; target = target.parentElement) {
      if (up && target.scrollTop > 0) return;
    }
    onInput(up ? "up" : "down");
  };

  el.addEventListener("wheel", (event) => {
    if (event.deltaY && !event.ctrlKey) report(event, event.deltaY < 0);
  }, options);
  el.addEventListener("touchstart", (event) => {
    touchY = event.touches[0]?.clientY;
  }, options);
  el.addEventListener("touchmove", (event) => {
    const y = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
    if (touchY !== undefined && y !== undefined && y !== touchY) report(event, y > touchY);
    touchY = y;
  }, options);
  el.addEventListener("keydown", (event) => {
    if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
    if (["ArrowUp", "PageUp", "Home"].includes(event.key)) report(event, true);
    else if (["ArrowDown", "PageDown", "End"].includes(event.key)) report(event, false);
    else if (event.key === " " && !(event.target instanceof Element && event.target.closest("button"))) report(event, event.shiftKey);
  }, options);
  let dragging = false;
  // Content fills the scroller, so a press on the scroller itself is its scrollbar, including overlay scrollbars that take no width.
  el.addEventListener("pointerdown", (event) => {
    dragging = event.target === el;
    if (dragging) onInput("drag");
  }, options);
  el.ownerDocument.addEventListener("pointerup", () => {
    if (dragging) onInput(null);
    dragging = false;
  }, options);
  el.addEventListener("scrollend", () => onInput(null), options);
  return () => controller.abort();
}

export function createCoalescedBottomScroller(pin: () => void, request: (cb: () => void) => number = requestAnimationFrame, cancel = cancelAnimationFrame): CoalescedBottomScroller {
  let frame: number | undefined;
  return {
    schedule() {
      frame ??= request(() => { frame = undefined; pin(); });
    },
    cancel() {
      if (frame !== undefined) cancel(frame);
      frame = undefined;
    },
  };
}
