import { LRUCache } from "lru-cache";
import { CHANGE_BUFFER_SIZE } from "../shared/limits.ts";
import type { Change, Message, RouterCommandRecord, SessionState, SessionStreamDeltaMessage } from "../shared/index.ts";
import { useDesktopStart } from "./desktop-start.ts";
import { REPLY_PLAY, REPLAY_TIMEOUT_MS, SNAPSHOT_ARRIVAL_MAX_CHARS } from "./limits.ts";
import type { HubAction, HubState } from "./state.ts";
import type { LiveStreamEntry, LiveStreamStore } from "./stream-store.ts";

type Listener = () => void;
type Stamp = { replay: boolean };

class Boundary {
  readonly listeners = new Set<Listener>();
  stamp = { replay: false };
  observed: SnapshotArrivals | undefined;
  epoch = 0;
  recovering = false;

  reset(): void {
    this.observed = undefined;
    this.stamp.replay = true;
    this.stamp = { replay: false };
    this.epoch++;
  }

  advance(): void {
    this.reset();
    for (const notify of [...this.listeners]) notify();
  }
}

const page = new Boundary();
const devices = new WeakMap<object, Boundary>();
// Buffered frames and their eventual state share a stamp even when rendering skips over the acknowledgement.
const arrivals = new WeakMap<object, Stamp>();
const replayStamp = { replay: true };

function boundaryOf(source: object | null): Boundary {
  if (!source) return page;
  let boundary = devices.get(source);
  if (!boundary) devices.set(source, boundary = new Boundary());
  return boundary;
}

export function onPlaybackRecovery(source: object | null, fn: Listener): () => void {
  const { listeners } = boundaryOf(source);
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const playbackEpoch = (source: object | null): number => boundaryOf(source).epoch;
export const playbackRecovering = (source: object | null): boolean => boundaryOf(source).recovering;
export const playbackHidden = (): boolean => page.recovering;

export function isPlaybackReplay(value: object | null | undefined): boolean {
  const stamp = value && arrivals.get(value);
  return !!stamp && stamp.replay;
}

let stop: Listener | undefined;
let lastTick = 0;
let lastWall = 0;
let lastResume = -Infinity;

function sample(): boolean {
  const tick = performance.now();
  const wall = Date.now();
  const delayed = tick - lastTick > REPLY_PLAY.awayMs || wall - lastWall > REPLY_PLAY.awayMs;
  lastTick = tick;
  lastWall = wall;
  return delayed;
}

function resume(): void {
  sample();
  lastResume = lastTick;
  page.recovering = false;
  page.advance();
}

export function checkPlaybackGap(): void {
  if (stop && !page.recovering && sample()) resume();
}

function watchPage(): Listener {
  sample();
  page.recovering = document.visibilityState === "hidden";
  const suspend = () => {
    if (page.recovering) return;
    page.recovering = true;
    page.advance();
  };
  const visible = () => {
    if (document.visibilityState === "hidden") suspend();
    else if (page.recovering) resume();
  };
  const restore = () => {
    if (document.visibilityState !== "hidden" && (page.recovering || performance.now() - lastResume > REPLY_PLAY.awayMs)) resume();
  };
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) restore();
  };
  const timer = setInterval(checkPlaybackGap, REPLY_PLAY.awayMs / 2);
  document.addEventListener("visibilitychange", visible);
  document.addEventListener("freeze", suspend);
  document.addEventListener("resume", restore);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", show);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", visible);
    document.removeEventListener("freeze", suspend);
    document.removeEventListener("resume", restore);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", show);
    page.recovering = false;
    lastResume = -Infinity;
  };
}

type ReplyIdentity = Pick<Message, "conversationId" | "sessionId" | "dedupeKey" | "text">;

function sameReply(seen: ReplyIdentity, message: Message): boolean {
  return message.kind === "text" && message.sender === "agent" && seen.conversationId === message.conversationId
    && seen.sessionId === message.sessionId && seen.dedupeKey === message.dedupeKey && seen.text === message.text;
}

export function replyReplayOf(store: object, seen: Message | undefined, reply: Message, first: Message | undefined): boolean | undefined {
  const boundary = boundaryOf(store);
  if (!seen) {
    if (boundary.observed?.matches(reply)) return false;
    return first && arrivals.has(first) && reply.id < first.id ? true : undefined;
  }
  if (seen.id !== reply.id || !sameReply(seen, reply)) return undefined;
  const stamp = arrivals.get(seen);
  return stamp && stamp !== boundary.stamp;
}

type Answer = { seq: number; replay: boolean } & ((ReplyIdentity & { id: number }) | { clientId: string; text: string });

class SnapshotArrivals {
  private readonly answers = new LRUCache<string, Answer>({
    max: CHANGE_BUFFER_SIZE,
    maxSize: SNAPSHOT_ARRIVAL_MAX_CHARS,
    sizeCalculation: (answer) => 1 + answer.text.length + ("clientId" in answer ? answer.clientId : answer.dedupeKey).length,
  });

  // The replacement subscription can repeat the original delivery on either side of its own ready frame.
  classify(change: Change, replay: boolean, buffering: boolean): boolean {
    const { seq, data } = change;
    if ("command" in data && data.command.plan?.reply) {
      const { id, clientId, plan } = data.command;
      const key = `command:${id}`;
      const seen = this.answers.peek(key);
      if (seen && "clientId" in seen && seen.clientId === clientId && seen.text === plan.reply) {
        if (!buffering) this.answers.delete(key);
        return seen.replay;
      }
      if (buffering) this.answers.set(key, { seq, replay, clientId, text: plan.reply });
    } else if (change.type === "message.created") {
      const { message } = change.data;
      if (message.sender !== "agent" || message.kind !== "text") return replay;
      const { id, conversationId, sessionId, dedupeKey, text } = message;
      const key = `message:${id}`;
      const seen = this.answers.peek(key);
      if (!buffering) this.answers.delete(key);
      if (seen?.seq === seq && "conversationId" in seen && sameReply(seen, message)) return seen.replay;
      if (buffering) this.answers.set(key, { seq, replay, id, conversationId, sessionId, dedupeKey, text });
    }
    return replay;
  }

  private covered(key: string, seq: number): Answer | undefined {
    const seen = this.answers.peek(key);
    return seen && !seen.replay && seen.seq <= seq ? seen : undefined;
  }

  hasCommand(command: RouterCommandRecord, seq: number): boolean {
    const seen = this.covered(`command:${command.id}`, seq);
    return !!seen && "clientId" in seen && seen.clientId === command.clientId && seen.text === command.plan?.reply;
  }

  replySequence(message: Message, seq: number): number | undefined {
    const seen = this.covered(`message:${message.id}`, seq);
    return seen && "conversationId" in seen && sameReply(seen, message) ? seen.seq : undefined;
  }

  // A forward lookup can outlive any number of snapshots, including one that still contains the reply.
  settle(state: HubState, snapshot = false): SnapshotArrivals | undefined {
    for (const [key, seen] of [...this.answers]) {
      if (seen.seq > state.seq) continue;
      if (!seen.replay && "conversationId" in seen) {
        const view = state.conversations[seen.conversationId];
        if (!snapshot && view && view.conversation.purgedAt === undefined) continue;
        if (view?.hasMore && view.messages[0] && seen.id < view.messages[0].id) continue;
        if (view?.messages.some((message) => message.id === seen.id && sameReply(seen, message))) continue;
      }
      this.answers.delete(key);
    }
    return this.answers.size ? this : undefined;
  }

  matches(reply: Message): boolean {
    const seen = this.answers.peek(`message:${reply.id}`);
    return !!seen && !seen.replay && "conversationId" in seen && sameReply(seen, reply);
  }
}

let activeDevices = 0;

export class PlaybackRecovery {
  private readonly boundary: Boundary;
  private readonly streams: LiveStreamStore;
  private readonly initialOffsets = new WeakMap<LiveStreamEntry, number>();
  private send: ((id: number) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: Listener | undefined;
  private id = 0;

  constructor(store: object, streams: LiveStreamStore) {
    this.streams = streams;
    this.boundary = boundaryOf(store);
    devices.set(streams, this.boundary);
  }

  get enabled(): boolean {
    return this.unsubscribe !== undefined;
  }

  start(): void {
    const { look, mobile } = useDesktopStart.getState();
    if (look !== "new" || mobile !== false || this.enabled) return;
    stop ??= watchPage();
    activeDevices++;
    this.boundary.recovering = playbackHidden();
    const off = onPlaybackRecovery(null, this.interrupt);
    const leave = useDesktopStart.subscribe((start) => {
      if (start.look !== "new" || start.mobile !== false) this.dispose();
    });
    this.unsubscribe = () => {
      off();
      leave();
    };
  }

  private interrupt = (): void => {
    this.boundary.recovering = true;
    this.probe();
    this.boundary.advance();
    this.streams.markReplay();
  };

  private probe(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.send || playbackHidden()) return;
    const id = ++this.id;
    this.timer = setTimeout(() => this.ready(id), REPLAY_TIMEOUT_MS);
    this.send(id);
  }

  connected(send: (id: number) => void, remote: boolean): void {
    if (!this.enabled) return;
    this.send = send;
    if (remote || this.boundary.recovering) {
      this.boundary.recovering = true;
      this.probe();
    }
  }

  resync(): void {
    if (this.enabled && !this.boundary.recovering) this.interrupt();
  }

  replace(): void {
    if (this.enabled) this.boundary.reset();
  }

  disconnected(resubscribing = false): void {
    if (!this.enabled) return;
    this.send = undefined;
    if (!resubscribing) return this.interrupt();
    // A planned subscription needs a fresh probe but does not age in-flight or cached replies.
    this.boundary.recovering = true;
    this.probe();
  }

  ready(id: number): void {
    if (id !== this.id || this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.boundary.recovering = false;
  }

  record(value: object, replay = this.boundary.recovering): void {
    if (this.enabled) arrivals.set(value, replay ? replayStamp : this.boundary.stamp);
  }

  committed(state: HubState): void {
    this.boundary.observed = this.boundary.observed?.settle(state);
  }

  recordChange(change: Change, buffering: boolean): void {
    if (!this.enabled) return;
    if (buffering) this.boundary.observed ??= new SnapshotArrivals();
    this.record(change, this.boundary.observed?.classify(change, this.boundary.recovering, buffering));
  }

  hydrate(sessions: readonly SessionState[], firstLocal: boolean): void {
    this.streams.hydrateFromSnapshot(sessions, this.enabled);
    if (!firstLocal || !this.enabled) return;
    for (const { conversationId, sessionId } of sessions) {
      if (conversationId === null) continue;
      const entry = this.streams.getSnapshot(conversationId);
      if (entry.active && entry.sessionId === sessionId) this.initialOffsets.set(entry, 0);
    }
  }

  applyStreamEvent(frame: SessionStreamDeltaMessage): void {
    const { conversationId, sessionId, streamSeq, mode, delta } = frame;
    const replay = isPlaybackReplay(frame);
    const entry = this.streams.getSnapshot(conversationId);
    const offset = this.enabled && entry.sessionId === sessionId ? this.initialOffsets.get(entry) : undefined;
    if (offset === undefined || !delta || mode !== (offset === 0 ? "reset" : "append") || streamSeq <= entry.streamSeq) {
      return this.streams.applyStreamEvent(frame, replay);
    }
    // The first subscription can repeat the visible snapshot across several frames.
    const remaining = entry.text.slice(offset);
    if (!remaining.startsWith(delta) && !delta.startsWith(remaining)) {
      return this.streams.applyStreamEvent({ ...frame, mode: "reset", delta: entry.text.slice(0, offset) + delta }, replay);
    }
    this.streams.applyStreamEvent({ ...frame, mode: "append", delta: delta.slice(remaining.length) }, replay);
    if (delta.length < remaining.length) this.initialOffsets.set(this.streams.getSnapshot(conversationId), offset + delta.length);
  }

  private recordSnapshot(next: HubState, applied: number): void {
    const observed = this.boundary.observed;
    for (const command of next.router.commands) this.record(command, !observed?.hasCommand(command, next.seq));
    for (const view of Object.values(next.conversations)) {
      for (const message of view.messages) {
        const seq = observed?.replySequence(message, next.seq);
        this.record(message, seq === undefined);
        if (seq !== undefined && seq > applied) this.streams.announce(message, true);
      }
    }
    this.boundary.observed = observed?.settle(next, true);
    this.record(next, true);
  }

  recordState(next: HubState, action: HubAction, applied: number): void {
    if (!this.enabled) return;
    if (action.type === "change") {
      if (action.change.type === "conversation.purged" || action.change.type === "pm.removed") this.committed(next);
      const replay = isPlaybackReplay(action.change);
      const { data } = action.change;
      if ("command" in data) this.record(data.command, replay);
      if ("message" in data) this.record(data.message, replay);
      this.record(next, replay);
    } else if (action.type === "loaded") this.recordSnapshot(next, applied);
    else this.record(next);
  }

  dispose(): void {
    if (!this.unsubscribe) return;
    this.unsubscribe();
    this.unsubscribe = undefined;
    this.boundary.reset();
    this.send = undefined;
    this.ready(this.id);
    this.boundary.recovering = false;
    if (--activeDevices === 0) {
      stop?.();
      stop = undefined;
    }
  }
}
