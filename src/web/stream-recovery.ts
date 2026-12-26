import { CHANGE_BUFFER_SIZE, type StateSnapshot } from "../shared/index.ts";
import { changeCursorFromSnapshot, type ChangeCursor } from "../shared/change-stream.ts";
import type { ChangeStreamConnection, RecoveryFrame } from "./connection.ts";
import { applyChange, referencesUnknownConversation, type HubState } from "./state.ts";
import { DEVICE_VERIFY_SPACING_MS } from "./limits.ts";

const RESYNC_RETRY_MS = 3_000;

export interface RecoveryStart {
  buffered: RecoveryFrame[] | null;
  /** Set while the buffer holds every change after this sequence, so state can catch up without being replaced. */
  replayFrom: number | null;
  snapshot?: StateSnapshot | undefined;
}

export interface StreamRecovery extends RecoveryStart {
  received: number;
  connection: ChangeStreamConnection;
  done: Promise<void>;
}

// A failed replay must not publish a prefix before falling back to a snapshot.
export function canReplay(state: HubState, frames: readonly RecoveryFrame[]): boolean {
  if (!frames.some((frame) => frame.type === "message.created")) return true;
  for (const frame of frames) {
    if (frame.type === "session.stream" || frame.seq <= state.seq) continue;
    if (referencesUnknownConversation(state, frame)) return false;
    state = applyChange(state, frame);
  }
  return true;
}

/** Hints that a computer may be gone. Only its answer to a request made after the latest hint settles them. */
export class LossHints {
  private seen = 0;
  private settled = 0;
  private askedAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  get open(): boolean {
    return this.settled < this.seen;
  }

  add(): void {
    this.seen++;
  }

  /** Marks the start of a request. Call the result once the computer has answered it. */
  ask(): () => void {
    const { seen } = this;
    this.askedAt = Date.now();
    return () => {
      this.settled = seen;
    };
  }

  schedule(check: () => void): void {
    if (this.timer !== undefined) return;
    // The upper bound keeps a clock that was set back from postponing the check.
    const wait = Math.min(this.askedAt + DEVICE_VERIFY_SPACING_MS - Date.now(), DEVICE_VERIFY_SPACING_MS);
    if (wait <= 0) return check();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      check();
    }, wait);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Keeps a frame until the snapshot answers. `show` applies kept frames and returns the sequence reached, or null if it cannot. */
export function holdFrame(recovery: StreamRecovery, frame: RecoveryFrame, show: (frames: readonly RecoveryFrame[]) => number | null): void {
  if (recovery.buffered?.length === CHANGE_BUFFER_SIZE) {
    // While nothing is missing, a full buffer can be shown early. Dropping it would make a busy device start over every time.
    const reached = recovery.replayFrom === null ? null : show(recovery.buffered);
    recovery.buffered = reached === null ? null : [];
    recovery.replayFrom = reached;
  }
  recovery.buffered?.push(frame);
}

export function requireCursor(snapshot: StateSnapshot): ChangeCursor {
  const cursor = changeCursorFromSnapshot(snapshot);
  if (cursor === null) throw new Error("Invalid state snapshot cursor");
  return cursor;
}

export function waitForRecoveryRetry(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, RESYNC_RETRY_MS);
    signal.addEventListener("abort", finish, { once: true });
  });
}
