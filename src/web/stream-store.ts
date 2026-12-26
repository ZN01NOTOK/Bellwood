import { MAX_STREAMING_TEXT_CHARS } from "../shared/limits.ts";
import { STREAM_STORE_MAX_CONVERSATIONS } from "./limits.ts";
import type { SessionStreamDeltaMessage } from "../shared/api.ts";
import type { ConversationId, Message, SessionId, SessionState } from "../shared/domain.ts";

export interface LiveStreamEntry {
  readonly sessionId: SessionId | null;
  readonly streamSeq: number;
  readonly text: string;
  readonly active: boolean;
  readonly replayLength?: number;
}

export interface LiveStreamStoreOptions {
  readonly maxConversations?: number;
  readonly maxTextChars?: number;
}

export interface LiveStreamStore {
  applyStreamEvent(event: SessionStreamDeltaMessage, replay?: boolean): void;

  markReplay(): void;

  hydrateFromSnapshot(sessions: readonly SessionState[], replay?: boolean): void;

  applyLegacySessionStatus(session: SessionState, replay?: boolean): void;

  clearConversation(conversationId: ConversationId, sessionId?: SessionId | null): void;

  getSnapshot(conversationId: ConversationId): LiveStreamEntry;

  subscribe(conversationId: ConversationId, listener: () => void): () => void;

  /** Says that a message of the agent was kept, before it is on the page and before the stream that it ends is cleared. A message is not live when a recovery brings it late. */
  announce(message: Message, isLive: boolean): void;

  onMessage(conversationId: ConversationId, listener: (message: Message, isLive: boolean) => void): () => void;

  hasActiveDeltaStream(): boolean;

  size(): number;

  clearAll(): void;
}

const empty: LiveStreamEntry = { sessionId: null, streamSeq: 0, text: "", active: false };

export function createLiveStreamStore(options: LiveStreamStoreOptions = {}): LiveStreamStore {
  const entries = new Map<ConversationId, LiveStreamEntry>();
  const listeners = new Map<ConversationId, Set<() => void>>();
  const messageListeners = new Map<ConversationId, Set<(message: Message, isLive: boolean) => void>>();
  const maxChars = options.maxTextChars ?? MAX_STREAMING_TEXT_CHARS;
  function notify(id: ConversationId) {
    listeners.get(id)?.forEach((fn) => fn());
  }
  function listen<T>(groups: Map<ConversationId, Set<T>>, id: ConversationId, fn: T) {
    const group = groups.get(id) ?? new Set();
    groups.set(id, group);
    group.add(fn);
    return () => {
      group.delete(fn);
      if (!group.size) groups.delete(id);
    };
  }
  function put(id: ConversationId, sessionId: SessionId, streamSeq: number, text: string, replayLength = 0) {
    const previous = entries.get(id);
    if (previous?.sessionId === sessionId && previous.streamSeq === streamSeq && previous.text === text && (previous.replayLength ?? 0) === replayLength) return;
    if (!previous && entries.size >= (options.maxConversations ?? STREAM_STORE_MAX_CONVERSATIONS)) {
      const oldest = [...entries].find(([, entry]) => !entry.active)?.[0] ?? entries.keys().next().value!;
      entries.delete(oldest);
      notify(oldest);
    }
    if (text.length > maxChars) text = Array.from(text).slice(0, maxChars).join("");
    entries.delete(id);
    replayLength = Math.min(replayLength, text.length);
    entries.set(id, { sessionId, streamSeq, text, active: text !== "", ...(replayLength && { replayLength }) });
    notify(id);
  }
  function legacy(session: SessionState, replay = false) {
    const id = session.conversationId;
    if (id === null) return;
    const prev = entries.get(id);
    if (prev?.sessionId != null && prev.sessionId > session.sessionId) return;
    if (prev?.sessionId === session.sessionId && prev.streamSeq > 0) {
      if (session.status !== "running" || session.activity === "idle") put(id, session.sessionId, prev.streamSeq, "");
      return;
    }
    const text = session.streamingText ?? "";
    if (!text && !prev) return;
    const prefix = prev?.sessionId === session.sessionId && prev.replayLength ? prev.text.slice(0, prev.replayLength) : "";
    put(id, session.sessionId, 0, text, replay ? text.length : text.startsWith(prefix) ? prefix.length : 0);
  }
  return {
    markReplay() {
      for (const [id, entry] of [...entries]) {
        if (!entry.active || entry.replayLength === entry.text.length) continue;
        entries.set(id, { ...entry, replayLength: entry.text.length });
        notify(id);
      }
    },
    applyStreamEvent({ conversationId: id, sessionId, streamSeq, delta, mode }, replay) {
      const prev = entries.get(id);
      if (prev?.sessionId != null && (prev.sessionId > sessionId || (prev.sessionId === sessionId && streamSeq <= prev.streamSeq))) return;
      if (mode === "append" && (!prev?.active || prev.sessionId !== sessionId)) return;
      const text = mode === "clear" ? "" : (mode === "append" ? prev!.text : "") + (delta ?? "");
      put(id, sessionId, streamSeq, text, replay ? text.length : mode === "append" ? prev?.replayLength : 0);
    },
    hydrateFromSnapshot: (sessions, replay) => sessions.forEach((session) => legacy(session, replay)),
    applyLegacySessionStatus: legacy,
    clearConversation(id, sessionId) {
      const entry = entries.get(id);
      if (entry?.active && entry.sessionId !== null && (sessionId == null || entry.sessionId === sessionId)) put(id, entry.sessionId, entry.streamSeq, "");
    },
    getSnapshot: (id) => entries.get(id) ?? empty,
    subscribe: (id, fn) => listen(listeners, id, fn),
    announce: (message, isLive) => messageListeners.get(message.conversationId)?.forEach((fn) => fn(message, isLive)),
    onMessage: (id, fn) => listen(messageListeners, id, fn),
    hasActiveDeltaStream() {
      for (const entry of entries.values()) if (entry.streamSeq > 0 && entry.active) return true;
      return false;
    },
    size: () => entries.size,
    clearAll() {
      const ids = [...entries.keys()];
      entries.clear();
      ids.forEach(notify);
    },
  };
}
