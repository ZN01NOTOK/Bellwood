// Non-fighting stick-to-bottom scroll logic and rAF-coalesced bottom scroller.
// Invariants: explicit upward user scroll intent disengages stick immediately even if content height grows
// in the same frame, and multiple resize events within one animation frame perform at most one scroll write.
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
  /**
   * Precondition: none.
   * Postcondition: schedules at most one rAF callback to run the bottom-pin callback.
   */
  schedule(): void;

  /**
   * Precondition: none.
   * Postcondition: cancels any pending rAF callback so user scroll-up or unmount is never overwritten.
   */
  cancel(): void;
}

/**
 * Precondition: geometry fields are finite numbers and stickDistancePx >= 0.
 * Postcondition: returns stick: false whenever userScrolledUp is true and the viewport is not at the exact bottom,
 * or whenever scrollTop moved up past the stick threshold; returns stick: true when nearBottom and not scrolling upward.
 */
export function shouldDisengageStick(_input: StickScrollInput): StickScrollState {
  throw new Error("Not implemented");
}

/**
 * Precondition: pinToBottom performs a single bottom scroll alignment.
 * Postcondition: coalesces repeated schedule() calls inside one animation frame into a single pinToBottom() call.
 */
export function createCoalescedBottomScroller(
  _pinToBottom: () => void,
  _requestFrame?: (cb: () => void) => number,
  _cancelFrame?: (id: number) => void,
): CoalescedBottomScroller {
  throw new Error("Not implemented");
}
