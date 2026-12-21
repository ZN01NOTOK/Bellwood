// Invariant: exclusive handover leases yield any idle process and wait for exit before returning, preventing dual processes on one vendor session.
import type { BaseBatch, BaseProc, BaseSessionState, SoftCloseReason } from "./driver-helpers.ts";

export interface SessionExclusiveCallbacks<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
> {
  isShuttingDown(): boolean;
  isBusy(st: TState): boolean;
  hasPendingTurn(st: TState): boolean;
  clearIdleTimer(st: TState): void;
  closeStdin(st: TState, proc: TProc, reason: SoftCloseReason): void;
  settled(st: TState): void;
  pumpAfterRelease(st: TState): void;
}

export async function acquireDriverSessionExclusive<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(
  st: TState,
  callbacks: SessionExclusiveCallbacks<TProc, TBatch, TState>,
): Promise<(() => void) | null> {
  if (
    callbacks.isShuttingDown() ||
    st.ended ||
    st.exclusiveHeld ||
    st.starting || st.stopRequested ||
    st.deliveringCount > 0 ||
    callbacks.isBusy(st) ||
    st.background.active ||
    callbacks.hasPendingTurn(st)
  ) {
    return null;
  }
  st.exclusiveHeld = true;
  callbacks.clearIdleTimer(st);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    st.exclusiveHeld = false;
    callbacks.settled(st);
    if (!callbacks.isShuttingDown() && !st.ended && callbacks.hasPendingTurn(st)) {
      callbacks.pumpAfterRelease(st);
    }
  };

  try {
    const proc = st.proc;
    if (proc) {
      if (!proc.closing) callbacks.closeStdin(st, proc, "idle");
      await proc.exited;
    }
    if (!callbacks.isShuttingDown() && !st.ended && st.proc === null) return release;
    release();
    return null;
  } catch (error) {
    release();
    throw error;
  }
}
