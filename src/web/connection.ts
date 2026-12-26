import {
  CHANGE_TYPES,
  WS_CHECK_SILENCE_MS,
  WS_HEARTBEAT_TEXT,
  WS_STALE_MS,
  WS_UPSTREAM_OPEN_TEXT,
  type Change,
  type ReplayProbeMessage,
  type ReplayReadyMessage,
  type SessionStreamDeltaMessage,
  type WsClientMessage,
  type WsServerMessage,
} from "../shared/index.ts";
import { isChangeSequence, type ChangeCursor } from "../shared/change-stream.ts";
import { REMOTE_FAST_RETRY, WAKE_COALESCE_MS } from "./limits.ts";
import { startPresence } from "./presence.ts";
import { checkPlaybackGap } from "./playback-recovery.ts";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

/** Identifies a socket attempt. Its signal aborts when the transport retires that socket. */
export interface ChangeStreamConnection {
  readonly requestedCursor: ChangeCursor;
  readonly signal: AbortSignal;
  probeReplay(id: number): void;
  /** Records proof that this socket reaches its device. Returns true only for the first proof on a live socket. */
  confirm(): boolean;
}

export type RecoveryFrame = Change | SessionStreamDeltaMessage;

export type SnapshotRecovery =
  | { kind: "ignore" }
  | { kind: "reconnect" }
  | { kind: "resume" }
  | { kind: "apply"; covered: readonly Change[]; changes: readonly Change[] };

const isStreamFrame = (frame: RecoveryFrame): frame is SessionStreamDeltaMessage => frame.type === "session.stream";

/**
 * Takes a snapshot cursor and the ordered buffer from the connection that requested it. Null means the buffer overflowed.
 * Ignores retired connections, requires a new connection for a different boot or a lost buffer, and otherwise returns changes after the snapshot.
 * A buffer known to hold every change after replayFrom resumes without replacing state once it reaches the snapshot.
 */
export function planSnapshotRecovery(
  connection: Pick<ChangeStreamConnection, "requestedCursor" | "signal">,
  snapshot: ChangeCursor,
  buffered: readonly RecoveryFrame[] | null,
  replayFrom: number | null = null,
): SnapshotRecovery {
  if (connection.signal.aborted) return { kind: "ignore" };
  if (snapshot.bootId !== connection.requestedCursor.bootId || buffered === null) return { kind: "reconnect" };
  const changes = buffered.filter((frame): frame is Change => !isStreamFrame(frame));
  if (replayFrom !== null && (changes.at(-1)?.seq ?? replayFrom) >= snapshot.seq) return { kind: "resume" };
  if (changes.length !== buffered.length) return { kind: "reconnect" };
  return {
    kind: "apply",
    covered: changes.filter((change) => change.seq <= snapshot.seq),
    changes: changes.filter((change) => change.seq > snapshot.seq),
  };
}

export interface ChangeStreamHandlers {
  url(cursor: ChangeCursor): string;
  getCursor(): ChangeCursor;
  onMessage(message: WsServerMessage, connection: ChangeStreamConnection): void;
  onReplayReady?(id: number): void;
  /** "open" means the device itself is confirmed, which for a remote device is later than the socket opening. */
  onStatus(status: ConnectionStatus, connection: ChangeStreamConnection | null): void;
  /** Set for a remote device, whose socket opens at this computer's proxy before the device is reached. */
  onUnconfirmed?: (connection: ChangeStreamConnection) => void;
  reportPresence?: boolean;
}

export interface ChangeStream {
  close(): void;
  /** Reconnects now unless the device is already confirmed. */
  retryNow(): void;
}

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 10_000;

export function reconnectDelay(attempt: number): number {
  return Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
}

export function parseServerMessage(data: unknown): WsServerMessage | ReplayReadyMessage | null {
  if (typeof data !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { type, seq } = value as { type?: unknown; seq?: unknown };
  if (type === "resync") return { type: "resync" };
  if (type === "replay.ready") {
    const id = (value as { id?: unknown }).id;
    return isChangeSequence(id) && id > 0 ? { type, id } : null;
  }
  if (type === "account.updated") return { type: "account.updated" };
  if (type === "terminal.changed") {
    const pmId = (value as { pmId?: unknown }).pmId;
    return isChangeSequence(pmId) && pmId >= 1 ? { type: "terminal.changed", pmId } : null;
  }
  if (type === "models.updated") return { type: "models.updated" };
  if (type === "session.stream") {
    const frame = value as Partial<Extract<WsServerMessage, { type: "session.stream" }>>;
    if (!isChangeSequence(frame.sessionId) || !isChangeSequence(frame.conversationId) || !isChangeSequence(frame.streamSeq)) return null;
    if (frame.mode !== "clear" && !((frame.mode === "reset" || frame.mode === "append") && typeof frame.delta === "string")) return null;
    return frame as Extract<WsServerMessage, { type: "session.stream" }>;
  }
  if (!isChangeSequence(seq) || !(CHANGE_TYPES as readonly unknown[]).includes(type)) return null;
  return value as WsServerMessage;
}

const checks = new Set<() => void>();

export function checkConnections(): void {
  for (const check of checks) check();
}

export function openChangeStream(handlers: ChangeStreamHandlers): ChangeStream {
  const { onUnconfirmed } = handlers;
  let socket: WebSocket | null = null;
  let scope: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let lastSeenAt = 0;
  let lostAt = Date.now();
  let wokeAt = Number.NEGATIVE_INFINITY;
  let attempt = 0;
  let confirmed = false;
  let closed = false;
  let stopPresence: (() => void) | undefined;

  const nextDelay = () => {
    const n = attempt++;
    const fast = onUnconfirmed !== undefined && document.visibilityState === "visible" && Date.now() - lostAt < REMOTE_FAST_RETRY.windowMs;
    if (!fast) return reconnectDelay(n);
    return n === 0 ? REMOTE_FAST_RETRY.firstMs : REMOTE_FAST_RETRY.nextMs;
  };

  const armWatchdog = (delay: number) => {
    watchdog = setTimeout(() => {
      const idle = Date.now() - lastSeenAt;
      if (idle >= WS_STALE_MS) reconnect();
      else armWatchdog(WS_STALE_MS - idle);
    }, delay);
  };

  const retire = () => {
    clearTimeout(timer);
    clearTimeout(watchdog);
    stopPresence?.();
    stopPresence = undefined;
    if (confirmed) lostAt = Date.now();
    confirmed = false;
    const ws = socket;
    socket = null;
    scope?.abort();
    scope = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    }
    return ws !== null;
  };

  const reconnect = (now = false) => {
    if (retire()) handlers.onStatus("reconnecting", null);
    if (closed) return;
    if (now) connect();
    else timer = setTimeout(connect, nextDelay());
  };

  const connect = () => {
    timer = undefined;
    const requestedCursor = handlers.getCursor();
    const ws = new WebSocket(handlers.url(requestedCursor));
    scope = new AbortController();
    const { signal } = scope;
    const connection: ChangeStreamConnection = {
      requestedCursor,
      signal,
      probeReplay: (id) => {
        if (!signal.aborted && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "replay.probe", id } satisfies ReplayProbeMessage));
      },
      confirm: () => {
        if (signal.aborted || confirmed) return false;
        confirmed = true;
        attempt = 0;
        return true;
      },
    };
    socket = ws;
    lastSeenAt = Date.now();
    armWatchdog(WS_STALE_MS);
    ws.onopen = () => {
      if (signal.aborted) return;
      lastSeenAt = Date.now();
      if (handlers.reportPresence) {
        stopPresence?.();
        stopPresence = startPresence((message) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message satisfies WsClientMessage));
        });
      }
      if (onUnconfirmed) onUnconfirmed(connection);
      else if (connection.confirm()) handlers.onStatus("open", connection);
    };
    ws.onmessage = (ev) => {
      if (signal.aborted) return;
      checkPlaybackGap();
      if (signal.aborted) return;
      const proof = ev.data === WS_UPSTREAM_OPEN_TEXT;
      const message = proof || ev.data === WS_HEARTBEAT_TEXT ? null : parseServerMessage(ev.data);
      if (message?.type === "replay.ready") {
        if (confirmed) handlers.onReplayReady?.(message.id);
        return;
      }
      // The proxy sends its own heartbeats while the device is still unreached, so they must not prolong an unconfirmed socket.
      if (!confirmed && !proof && message === null) return;
      lastSeenAt = Date.now();
      if (connection.confirm()) handlers.onStatus("open", connection);
      if (message) handlers.onMessage(message, connection);
    };
    ws.onclose = () => {
      if (closed || socket !== ws) return;
      reconnect();
    };
  };

  const wake = () => {
    if (closed || (socket !== null && Math.abs(Date.now() - wokeAt) < WAKE_COALESCE_MS)) return;
    wokeAt = Date.now();
    reconnect(true);
  };
  const check = () => {
    if (socket === null || Date.now() - lastSeenAt > WS_CHECK_SILENCE_MS) wake();
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") check();
  };
  checks.add(check);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", onVisible);
  window.addEventListener("online", wake);

  handlers.onStatus("connecting", null);
  connect();

  return {
    close() {
      closed = true;
      checks.delete(check);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("online", wake);
      retire();
    },
    retryNow() {
      if (!confirmed) wake();
    },
  };
}
