export interface StickScrollInput {
  readonly scrollTop: number;
  readonly prevScrollTop: number;
  readonly prevMaxTop?: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly stickDistancePx: number;
  readonly userScrolledUp?: boolean;
  readonly userScrolledDown?: boolean;
  readonly following?: boolean;
  readonly navigating?: boolean;
  readonly streaming?: boolean;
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
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const gap = maxTop - input.scrollTop;
  const nearBottom = gap <= input.stickDistancePx;
  const prevMax = input.prevMaxTop ?? maxTop;
  // A shrinking scroll range clamps the offset, even if another row grows before the scroll event.
  const clamped = input.prevScrollTop > maxTop && (nearBottom || (input.streaming && maxTop < prevMax));
  const movedUp = input.scrollTop < maxTop && (input.userScrolledUp || (input.scrollTop < input.prevScrollTop && !clamped));
  const returning = nearBottom && input.scrollTop > input.prevScrollTop && (input.userScrolledDown || gap < prevMax - input.prevScrollTop);
  const stick = !input.navigating && ((input.following ?? true) ? !movedUp : returning);
  return { nearBottom, stick };
}

export type ScrollIntent = "up" | "down" | "drag" | null;

export function observeScrollIntent(el: HTMLElement, onInput: (intent: ScrollIntent) => void): () => void {
  const controller = new AbortController();
  const options = { passive: true, signal: controller.signal };
  let touchY: number | undefined;
  const report = (event: Event, up: boolean) => {
    if (event.defaultPrevented) return;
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
  el.addEventListener("pointerdown", (event) => {
    if (event.target === el && event.offsetX >= el.clientWidth) onInput("drag");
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
