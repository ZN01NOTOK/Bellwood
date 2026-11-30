export interface StickScrollInput {
  readonly scrollTop: number;
  readonly prevScrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly stickDistancePx: number;
  readonly userScrolledUp: boolean;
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
  const nearBottom = input.scrollHeight - input.clientHeight - input.scrollTop <= input.stickDistancePx;
  return { nearBottom, stick: nearBottom && !input.userScrolledUp };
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
