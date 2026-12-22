import { CHANGE_BUFFER_SIZE, type StateSnapshot } from "../shared/index.ts";
import { changeCursorFromSnapshot, type ChangeCursor } from "../shared/change-stream.ts";
import type { ChangeStreamConnection, RecoveryFrame } from "./connection.ts";

const RESYNC_RETRY_MS = 3_000;

export interface RecoveryStart {
  buffered: RecoveryFrame[] | null;
  /** Set while the buffer holds every change after this sequence, so state can catch up without being replaced. */
  replayFrom: number | null;
  snapshot?: StateSnapshot | undefined;
}

export interface StreamRecovery extends RecoveryStart {
  connection: ChangeStreamConnection;
  done: Promise<void>;
}

export function holdFrame(recovery: StreamRecovery, frame: RecoveryFrame): void {
  if (recovery.buffered?.length === CHANGE_BUFFER_SIZE) recovery.buffered = null;
  else recovery.buffered?.push(frame);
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
