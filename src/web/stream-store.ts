import { MAX_STREAMING_TEXT_CHARS } from "../shared/limits.ts";
import { STREAM_STORE_MAX_CONVERSATIONS } from "./limits.ts";
import type { SessionStreamDeltaMessage } from "../shared/api.ts";
import type { ConversationId, Message, SessionId, SessionState } from "../shared/domain.ts";

export interface LiveStreamEntry {
  readonly sessionId: SessionId | null;
  readonly streamSeq: number;
  readonly text: string;
  readonly active: boolean;
}

export interface LiveStreamStoreOptions {
  readonly maxConversations?: number;
  readonly maxTextChars?: number;
}

export interface LiveStreamStore {
  applyStreamEvent(event: SessionStreamDeltaMessage): void;

  hydrateFromSnapshot(sessions: readonly SessionState[]): void;

  applyLegacySessionStatus(session: SessionState): void;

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
  function put(id: ConversationId, sessionId: SessionId, streamSeq: number, text: string) {
    const previous = entries.get(id);
    if (previous?.sessionId === sessionId && previous.streamSeq === streamSeq && previous.text === text) return;
    if (!previous && entries.size >= (options.maxConversations ?? STREAM_STORE_MAX_CONVERSATIONS)) {
      const oldest = [...entries].find(([, entry]) => !entry.active)?.[0] ?? entries.keys().next().value!;
      entries.delete(oldest);
      notify(oldest);
    }
    if (text.length > maxChars) text = Array.from(text).slice(0, maxChars).join("");
    entries.delete(id);
    entries.set(id, { sessionId, streamSeq, text, active: text !== "" });
    notify(id);
  }
  function legacy(session: SessionState) {
    const id = session.conversationId;
    if (id === null) return;
    const prev = entries.get(id);
    if (prev?.sessionId != null && prev.sessionId > session.sessionId) return;
    if (prev?.sessionId === session.sessionId && prev.streamSeq > 0) {
      if (session.status !== "running" || session.activity === "idle") put(id, session.sessionId, prev.streamSeq, "");
      return;
    }
    if (session.streamingText || prev) put(id, session.sessionId, 0, session.streamingText ?? "");
  }
  return {
    applyStreamEvent({ conversationId: id, sessionId, streamSeq, delta, mode }) {
      const prev = entries.get(id);
      if (prev?.sessionId != null && (prev.sessionId > sessionId || (prev.sessionId === sessionId && streamSeq <= prev.streamSeq))) return;
      if (mode === "append" && (!prev?.active || prev.sessionId !== sessionId)) return;
      put(id, sessionId, streamSeq, mode === "clear" ? "" : (mode === "append" ? prev!.text : "") + (delta ?? ""));
    },
    hydrateFromSnapshot: (sessions) => sessions.forEach(legacy),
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
