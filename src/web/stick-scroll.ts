export interface StickScrollInput {
  readonly scrollTop: number;
  readonly prevScrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly stickDistancePx: number;
  readonly userScrolledUp?: boolean;
  readonly following?: boolean;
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
  const gap = input.scrollHeight - input.clientHeight - input.scrollTop;
  const movedUp = input.userScrolledUp || input.scrollTop < input.prevScrollTop;
  const reachedBottom = gap <= 0 || (gap < 1 && input.scrollTop > input.prevScrollTop);
  return { nearBottom: gap <= input.stickDistancePx, stick: reachedBottom || (!movedUp && (input.following ?? true)) };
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
