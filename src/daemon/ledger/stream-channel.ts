import { notifyLedgerListeners } from "./notify-listeners.ts";
import { sanitizeAgentText } from "../../shared/agent-text.ts";
import { MAX_ACTIVE_STREAM_BUFFERS, MAX_STREAMING_TEXT_CHARS, STREAMING_DELTA_COALESCE_MS, STREAMING_DELTA_MAX_CHARS_PER_FRAME } from "../../shared/limits.ts";
import type { SessionStreamDeltaMessage } from "../../shared/api.ts";
import type { ConversationId, SessionId } from "../../shared/domain.ts";
import type { StreamSubscription } from "../../shared/ledger.ts";

export interface StreamDeltaInput {
  readonly sessionId: SessionId;
  readonly conversationId: ConversationId;
  readonly delta: string;
  readonly reset?: boolean;
}

export interface StreamChannelOptions {
  readonly now?: () => number;
  readonly coalesceMs?: number;
  readonly maxTextChars?: number;
  readonly maxFrameChars?: number;
  readonly maxBuffers?: number;
}

export interface StreamChannel {
  push(input: StreamDeltaInput): void;

  clear(sessionId: SessionId, conversationId?: ConversationId): void;

  previewOf(sessionId: SessionId): string | undefined;

  activeCount(): number;

  subscribe(listener: (event: SessionStreamDeltaMessage) => void, replay?: boolean): StreamSubscription;

  close(): void;
}

interface BufferState {
  conversationId: ConversationId;
  text: string;
  chars: number;
  sent: number;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function createStreamChannel(options: StreamChannelOptions = {}): StreamChannel {
  const now = options.now ?? Date.now;
  const windowMs = options.coalesceMs ?? STREAMING_DELTA_COALESCE_MS;
  const limit = options.maxTextChars ?? MAX_STREAMING_TEXT_CHARS;
  const frameSize = options.maxFrameChars ?? STREAMING_DELTA_MAX_CHARS_PER_FRAME;
  const buffers = new Map<SessionId, BufferState>();
  const listeners = new Set<(event: SessionStreamDeltaMessage) => void>();
  let seq = 0;
  let pendingVersion = 0;
  let closed = false;
  function emit(event: SessionStreamDeltaMessage) {
    notifyLedgerListeners(listeners, event);
  }
  function chunks(sessionId: SessionId, conversationId: ConversationId, text: string, reset: boolean, send: typeof emit) {
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i += frameSize) {
      send({ type: "session.stream", sessionId, conversationId, streamSeq: ++seq, mode: reset && i === 0 ? "reset" : "append", delta: chars.slice(i, i + frameSize).join("") });
    }
  }
  function clear(sessionId: SessionId) {
    const buffer = buffers.get(sessionId);
    if (!buffer) return;
    clearTimeout(buffer.timer);
    buffers.delete(sessionId);
    if (buffer.sent > 0) {
      emit({ type: "session.stream", sessionId, conversationId: buffer.conversationId, streamSeq: ++seq, mode: "clear" });
    }
  }
  return {
    push({ sessionId, conversationId, delta, reset }) {
      if (closed) return;
      const clean = sanitizeAgentText(delta);
      if (!clean) {
        if (reset) clear(sessionId);
        return;
      }
      let buffer = buffers.get(sessionId);
      if (!buffer || reset) {
        if (buffer) {
          clearTimeout(buffer.timer);
          if (buffer.sent > 0 && clean.trim() === "") {
            buffers.delete(sessionId);
            emit({ type: "session.stream", sessionId, conversationId: buffer.conversationId, streamSeq: ++seq, mode: "clear" });
          }
        } else if (buffers.size >= (options.maxBuffers ?? MAX_ACTIVE_STREAM_BUFFERS)) {
          clear(buffers.keys().next().value!);
        }
        buffer = { conversationId, text: "", sent: 0, chars: 0, at: -Infinity };
        buffers.set(sessionId, buffer);
      }
      if (buffer.chars >= limit) return;
      const room = limit - buffer.chars;
      const chars = Array.from(clean.slice(0, room * 2)).slice(0, room);
      buffer.text += chars.join("");
      buffer.chars += chars.length;
      if (buffer.sent === 0 && buffer.text.trim() === "") return;
      const state = buffer;
      const flush = () => {
        state.timer = undefined;
        state.at = now();
        const start = state.sent;
        state.sent = state.text.length;
        chunks(sessionId, conversationId, state.text.slice(start), start === 0, emit);
      };
      if (state.timer === undefined) {
        const delay = state.at + windowMs - now();
        if (delay <= 0) return flush();
        state.timer = setTimeout(flush, delay);
      }
      pendingVersion++;
    },
    clear,
    previewOf: (id) => {
      const buffer = buffers.get(id);
      return buffer && buffer.text.trim() !== "" ? buffer.text : undefined;
    },
    activeCount: () => buffers.size,
    subscribe(listener, replay) {
      // Only this subscriber has seen these UTF-16 units of the next shared batch.
      const ahead = new Map<SessionId, number>();
      let version = 0;
      function receive(event: SessionStreamDeltaMessage) {
        if (!ahead.size) return listener(event);
        const { sessionId, mode, delta } = event;
        const skip = ahead.get(sessionId);
        if (!skip) return listener(event);
        if (mode === "append" && delta && skip > delta.length) {
          ahead.set(sessionId, skip - delta.length);
          return;
        }
        ahead.delete(sessionId);
        if (mode !== "append") listener(event);
        else if (delta && skip < delta.length) listener({ ...event, delta: delta.slice(skip) });
      }
      function flushPending() {
        if (version === pendingVersion || !listeners.has(receive)) return;
        version = pendingVersion;
        for (const [id, buffer] of buffers) {
          if (buffer.timer === undefined) continue;
          const start = buffer.sent + (ahead.get(id) ?? 0);
          if (start === buffer.text.length) continue;
          ahead.set(id, buffer.text.length - buffer.sent);
          chunks(id, buffer.conversationId, buffer.text.slice(start), false, listener);
        }
      }
      listeners.add(receive);
      if (replay) for (const [id, buffer] of buffers) if (buffer.sent > 0) chunks(id, buffer.conversationId, buffer.text.slice(0, buffer.sent), true, listener);
      return Object.assign(() => {
        listeners.delete(receive);
        ahead.clear();
      }, { flushPending });
    },
    close() {
      closed = true;
      for (const buffer of buffers.values()) clearTimeout(buffer.timer);
      buffers.clear();
      listeners.clear();
    },
  };
}
