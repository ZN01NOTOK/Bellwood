import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHANGE_BUFFER_SIZE, DEFAULT_AGENT_VENDOR, WS_STALE_MS, type RouterCommandRecord, type StateSnapshot } from "../shared/index.ts";
import { createClient } from "./client.ts";
import { parseServerMessage, reconnectDelay } from "./connection.ts";
import { startShell } from "./desktop-start.ts";
import { DeviceHub } from "./device-hub.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { forwardReplyOf } from "./forward-reply.ts";
import { REPLAY_TIMEOUT_MS } from "./limits.ts";
import { checkPlaybackGap, isPlaybackReplay, onPlaybackRecovery, playbackEpoch, playbackHidden, PlaybackRecovery, playbackRecovering, replyReplayOf } from "./playback-recovery.ts";
import { ReplyPlayer } from "./reply-play/player.ts";
import { createLiveStreamStore } from "./stream-store.ts";
import { changeOf, FakeWebSocket, makeConvSnapshot, makeMessage, makeSession, makeSnapshot, makeUserMessage, messageChange, OTHER_BOOT_ID, sessionChange } from "./test-utils.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

const REMOTE = "0f0e0d0c-0b0a-4908-8706-050403020100";
const hubs: DeviceHub[] = [];
const probes = new Map<FakeWebSocket, number[]>();

class Socket extends FakeWebSocket {
  static OPEN = 1;
  override send(data = "") {
    const frame = JSON.parse(data);
    if (frame.type === "replay.probe") probes.set(this, [...ids(this), frame.id]);
  }
}

const ids = (socket: FakeWebSocket) => probes.get(socket) ?? [];
const ready = (socket: FakeWebSocket, id = ids(socket).at(-1)) => socket.push(JSON.stringify({ type: "replay.ready", id }));
const message = (seq: number) => messageChange(seq, "message.created", makeMessage({ id: seq }));
const delta = (streamSeq: number, text: string) => ({
  type: "session.stream", sessionId: 1, conversationId: 1, streamSeq, mode: streamSeq === 1 ? "reset" : "append", delta: text,
} as const);

function visible(value: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function open(device: string | null = null, snapshot = makeSnapshot()) {
  let resolve!: (snapshot: StateSnapshot) => void;
  const pending = new Promise<StateSnapshot>((done) => { resolve = done; });
  const client = createClient(device);
  vi.spyOn(client, "fetchState").mockResolvedValueOnce(snapshot).mockReturnValue(pending);
  const hub = new DeviceHub(device ?? LOCAL_DEVICE, client, () => {});
  hubs.push(hub);
  hub.proxyConfirms = () => true;
  hub.start();
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeWebSocket.last;
  socket.open();
  return { hub, socket, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  visible(true);
  startShell();
});

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose();
  FakeWebSocket.reset();
  probes.clear();
  delete document.documentElement.dataset.startShell;
  Reflect.deleteProperty(document, "visibilityState");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps an exact stream prefix across hide, resume, ready and append before the next render", async () => {
  const { hub, socket } = await open();
  const changed = vi.fn();
  const off = onPlaybackRecovery(hub.streams, changed);
  socket.push(delta(1, "A"));
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
  visible(false);
  expect(playbackHidden()).toBe(true);
  expect(hub.streams.getSnapshot(1).replayLength).toBe(1);
  socket.push(delta(2, "🌲"));
  expect(ids(socket)).toEqual([]);
  visible(true);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(ids(socket)).toEqual([1]);
  socket.push(delta(3, "B"));
  ready(socket);
  socket.push(delta(4, "C"));
  socket.push(delta(3, "duplicate"));
  expect(hub.streams.getSnapshot(1)).toMatchObject({ text: "A🌲BC", replayLength: 4 });
  socket.push({ ...delta(5, "D"), mode: "reset" });
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
  off();
  visible(false);
  expect(changed).toHaveBeenCalledTimes(2);
});

it("finishes chat but holds a playing Router reply through hidden and resumed layout until the card is free", async () => {
  const { hub, socket } = await open();
  const reader = { stream: String, message: () => ["Chat"] };
  const chat = new ReplyPlayer(reader);
  const router = new ReplyPlayer(reader);
  const leave = chat.follow(hub.streams, 1);
  const off = onPlaybackRecovery(null, router.recover);
  try {
    chat.arrive(1, ["Chat"]);
    router.arrive("router:1", ["Router"]);
    const run = router.runOf("router:1")!;
    const outer = document.createElement("div");
    const block = document.createElement("div");
    block.getBoundingClientRect = () => DOMRect.fromRect({ width: 160, height: 40 });
    block.appendChild(document.createElement("img")).getBoundingClientRect = block.getBoundingClientRect;
    router.attach(run, { outer, blocks: () => [block] }, true);
    vi.advanceTimersByTime(32);
    const height = outer.style.height;
    expect(height).not.toBe("0px");
    router.setPace("still");
    visible(false);
    vi.advanceTimersByTime(2_000);
    router.lay(run);
    expect(outer.style.height).toBe(height);
    expect(chat.snapshot().isBusy).toBe(false);
    visible(true);
    ready(socket);
    router.lay(run);
    expect(outer.style.height).toBe(height);
    router.arrive("router:2", ["New"]);
    router.setPace("even");
    expect(outer.style.height).toBe("");
    expect(router.snapshot().message).toBe("router:2");
  } finally {
    off();
    router.dispose();
    leave();
  }
});

const command: RouterCommandRecord = {
  id: 1, clientId: "1", inputText: "Test", vendor: DEFAULT_AGENT_VENDOR, model: null, effort: null, status: "planning",
  plan: null, dispatched: null, error: null, durationMs: 1, createdAt: 1, updatedAt: 1,
};

it("stamps commands, replies and the exact state subscribers see before a batched render", async () => {
  const snapshot = makeSnapshot({ conversations: [makeConvSnapshot([makeMessage({ id: 1 })])] });
  snapshot.router.commands = [command];
  const { hub, socket } = await open(null, snapshot);
  const last = () => hub.state.conversations[1]!.messages.at(-1);
  expect(isPlaybackReplay(last())).toBe(true);
  expect(isPlaybackReplay(hub.state.router.commands[0])).toBe(true);
  const live: boolean[] = [];
  hub.streams.onMessage(1, (_, isLive) => live.push(isLive));
  socket.push(message(11));
  expect(isPlaybackReplay(last())).toBe(false);
  visible(false);
  expect(isPlaybackReplay(last())).toBe(true);
  socket.push(message(12));
  visible(true);
  const seen: boolean[] = [];
  hub.subscribe((state) => seen.push(isPlaybackReplay(state)));
  socket.push(changeOf(13, "router.command.updated", { command: { ...command, status: "answered" } }));
  const answered = hub.state.router.commands[0];
  socket.push(message(14));
  const old = last();
  ready(socket);
  socket.push(message(15));
  expect(isPlaybackReplay(answered)).toBe(true);
  expect(isPlaybackReplay(old)).toBe(true);
  expect(isPlaybackReplay(last())).toBe(false);
  expect(seen).toEqual([true, true, false]);
  expect(live).toEqual([true, false, false, true]);
});

it("keeps per-device wire order and replay marks through a delayed remote snapshot", async () => {
  const local = await open();
  const { hub, socket, resolve } = await open(REMOTE);
  const live: boolean[] = [];
  hub.streams.onMessage(1, (_, isLive) => live.push(isLive));
  visible(false);
  visible(true);
  ready(local.socket);
  expect(playbackRecovering(local.hub.store)).toBe(false);
  expect(playbackRecovering(hub.store)).toBe(true);
  socket.push(message(11));
  ready(socket);
  socket.push(message(12));
  socket.push(delta(1, "prefix"));
  visible(false);
  visible(true);
  socket.push(delta(2, " old"));
  ready(socket);
  socket.push(delta(3, " new"));
  expect(live).toEqual([]);
  resolve(makeSnapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(live).toEqual([false, false]);
  expect(hub.streams.getSnapshot(1)).toMatchObject({ text: "prefix old new", replayLength: 10 });
});

it("keeps the first post-confirmation message live even when the remote buffer drains later", async () => {
  const { hub, socket, resolve } = await open(REMOTE);
  visible(false);
  visible(true);
  const live: boolean[] = [];
  hub.streams.onMessage(1, (_, isLive) => live.push(isLive));
  socket.push(message(11));
  ready(socket);
  socket.push(message(12));
  resolve(makeSnapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(live).toEqual([false, true]);
});

it("keeps observed live answers when a full snapshot covers them without dispatching their changes again", async () => {
  const { hub, socket, resolve } = await open();
  const remote = await open(REMOTE);
  const answer: RouterCommandRecord = { ...command, status: "answered", plan: { intent: "answer", reply: "Done", actions: [] } };
  const request = makeUserMessage({ id: 9, meta: { replyId: 12 } });
  const snapshot = makeSnapshot({ seq: 14, conversations: [makeConvSnapshot([request, makeMessage({ id: 11 }), makeMessage({ id: 12 })])] });
  snapshot.router.commands = [answer, { ...answer, id: 2, clientId: "2" }];
  const seen: number[] = [];
  const live: number[] = [];
  hub.subscribe((state, before) => { if (state.seq !== before.seq) seen.push(state.seq); });
  hub.streams.onMessage(1, (reply, isLive) => { if (isLive) live.push(reply.id); });
  socket.push({ type: "resync" });
  socket.push(message(11));
  ready(socket);
  socket.push(message(12));
  socket.push(messageChange(13, "message.updated", request));
  socket.push(changeOf(14, "router.command.updated", { command: answer }));
  socket.push(message(15));
  resolve(structuredClone(snapshot));
  remote.resolve(structuredClone(snapshot));
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.router.commands.map(isPlaybackReplay)).toEqual([false, true]);
  expect(remote.hub.state.router.commands.map(isPlaybackReplay)).toEqual([true, true]);
  const view = hub.state.conversations[1]!;
  const forwarded = forwardReplyOf(view, 9);
  expect(forwarded?.kind === "replied" && !isPlaybackReplay(forwarded.reply)).toBe(true);
  expect(view.messages.slice(1).map(isPlaybackReplay)).toEqual([true, false, false]);
  expect(isPlaybackReplay(remote.hub.state.conversations[1]!.messages.at(-1))).toBe(true);
  expect(live).toEqual([12, 15]);
  expect(seen).toEqual([14, 15]);
});

it.each(["partial replay", "lost buffer", "stream first"])("keeps live answers through %s and announces each once", async (path) => {
  const initial = makeSnapshot();
  initial.router.commands = [command];
  const { hub, socket, resolve } = await open(REMOTE, initial);
  const answer: RouterCommandRecord = { ...command, status: "answered", plan: { intent: "answer", reply: "Done", actions: [] } };
  const announced: number[] = [];
  hub.streams.onMessage(1, (reply, live) => { if (live) announced.push(reply.id); });
  if (path !== "partial replay") socket.push({ type: "resync" });
  ready(socket);
  const unrelated = { ...delta(1, "other"), conversationId: 3 };
  if (path === "stream first") socket.push(unrelated);
  socket.push(changeOf(11, "router.command.updated", { command: answer }));
  socket.push(message(12));
  socket.push(messageChange(13, "message.created", makeMessage({ id: 13, conversationId: 2 })));
  if (path === "lost buffer") socket.push(unrelated);
  const other = makeConvSnapshot([makeMessage({ id: 13, conversationId: 2 })], { conversation: { id: 2 } });
  const snapshot = makeSnapshot({ seq: 13, conversations: [makeConvSnapshot([makeMessage({ id: 12 })]), other] });
  snapshot.router.commands = [answer];
  resolve(structuredClone(snapshot));
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.seq).toBe(13);
  expect(hub.state.router.commands.map(isPlaybackReplay)).toEqual([false]);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([false]);
  expect(hub.state.conversations[2]!.messages.map(isPlaybackReplay)).toEqual([false]);
  expect(announced).toEqual([12]);
});

it("does not promote repeated replies or a replaced message when the socket becomes ready", async () => {
  const { hub, socket, resolve } = await open();
  const answer: RouterCommandRecord = { ...command, status: "answered", plan: { intent: "answer", reply: "Done", actions: [] } };
  socket.push({ type: "resync" });
  socket.push(changeOf(11, "router.command.updated", { command: answer }));
  socket.push(message(12));
  ready(socket);
  socket.push(message(12));
  socket.push(changeOf(13, "router.command.updated", { command: { ...answer, updatedAt: 2 } }));
  socket.push(message(14));
  socket.push(message(15));
  const messages = [makeMessage({ id: 12 }), makeMessage({ id: 14, dedupeKey: "replacement" }), makeMessage({ id: 15 })];
  const snapshot = makeSnapshot({ seq: 15, conversations: [makeConvSnapshot(messages)] });
  snapshot.router.commands = [answer];
  resolve(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.router.commands.map(isPlaybackReplay)).toEqual([true]);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([true, true, false]);
});

it("bounds arrival evidence even after dispatch overflows and drops the buffer", async () => {
  const { hub, socket, resolve } = await open();
  socket.push({ type: "resync" });
  ready(socket);
  const last = CHANGE_BUFFER_SIZE + 11;
  for (let seq = 11; seq <= last; seq++) socket.push(message(seq));
  resolve(makeSnapshot({ seq: last, conversations: [makeConvSnapshot([makeMessage({ id: 11 }), makeMessage({ id: last })])] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([true, false]);
});

it.each(["drop", "replace", "dispose", "purge", "remove project"])("limits a trimmed answer to its device and current recovery (%s)", async (end) => {
  const { hub, socket, resolve } = await open();
  const remote = await open(REMOTE);
  const reply = makeMessage({ id: 11 });
  const snapshot = makeSnapshot({ seq: 12, conversations: [makeConvSnapshot([makeMessage({ id: 12 })], { hasMore: true })] });
  socket.push({ type: "resync" });
  ready(socket);
  socket.push(message(11));
  resolve(snapshot);
  remote.resolve(structuredClone(snapshot));
  await vi.advanceTimersByTimeAsync(0);
  const replay = (device: DeviceHub) => replyReplayOf(device.store, undefined, reply, device.state.conversations[1]?.messages[0]);
  expect(replay(hub)).toBe(false);
  expect(replay(remote.hub)).toBe(true);
  if (end === "drop") socket.drop();
  if (end === "replace") await hub.reload();
  if (end === "dispose") hub.dispose();
  if (end === "purge") socket.push(changeOf(13, "conversation.purged", { conversationId: 1, purgedAt: 100 }));
  if (end === "remove project") socket.push(changeOf(13, "pm.removed", { pmId: 1 }));
  if (end === "purge" || end === "remove project") expect(replay(hub)).toBeUndefined();
  else expect(replay(hub)).toBe(true);
});

it.each(["new boot", "another interruption"])("retires buffered live messages on %s", async (reason) => {
  const { hub, socket, resolve } = await open();
  socket.push({ type: "resync" });
  ready(socket);
  socket.push(message(11));
  if (reason === "another interruption") {
    visible(false);
    visible(true);
    ready(socket);
    socket.push(message(11));
  }
  const snapshot = makeSnapshot({ seq: 11, conversations: [makeConvSnapshot([makeMessage({ id: 11 })])] });
  if (reason === "new boot") snapshot.bootId = OTHER_BOOT_ID;
  resolve(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  expect(isPlaybackReplay(hub.state.conversations[1]!.messages[0])).toBe(true);
});

it("retires stale probes on freeze, reconnect and timeout and ignores old sockets", async () => {
  const { hub, socket } = await open();
  document.dispatchEvent(new Event("freeze"));
  document.dispatchEvent(new Event("resume"));
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  expect(ids(socket)).toEqual([1]);
  visible(false);
  visible(true);
  ready(socket, 1);
  expect(playbackRecovering(hub.store)).toBe(true);
  const retired = socket.onmessage!;
  socket.push(delta(1, "Old socket"));
  expect(hub.streams.getSnapshot(1).replayLength).toBe(10);
  socket.drop();
  vi.advanceTimersByTime(reconnectDelay(0));
  const next = FakeWebSocket.last;
  next.open();
  expect(ids(next)).toEqual([3]);
  retired({ data: JSON.stringify({ type: "replay.ready", id: 3 }) });
  retired({ data: JSON.stringify(delta(2, "Stale")) });
  expect(hub.streams.getSnapshot(1).active).toBe(false);
  ready(next, 2);
  next.push(message(11));
  expect(isPlaybackReplay(hub.state)).toBe(true);
  vi.advanceTimersByTime(REPLAY_TIMEOUT_MS);
  expect(playbackRecovering(hub.store)).toBe(false);
  next.push(message(12));
  expect(isPlaybackReplay(hub.state)).toBe(false);
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  ready(next, 3);
  expect(playbackRecovering(hub.store)).toBe(true);
  ready(next);
  expect(playbackRecovering(hub.store)).toBe(false);
  next.push(delta(1, "Fresh"));
  expect(hub.streams.getSnapshot(1).text).toBe("Fresh");
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
});

it("detects an idle pause on receipt or paint and coalesces the same jump across devices", async () => {
  const { hub, socket } = await open();
  const remote = await open(REMOTE);
  window.dispatchEvent(new Event("blur"));
  vi.advanceTimersByTime(3_000);
  expect(ids(socket)).toEqual([]);
  vi.setSystemTime(Date.now() + 4_000);
  socket.push(message(11));
  checkPlaybackGap();
  expect(isPlaybackReplay(hub.state)).toBe(true);
  expect(ids(socket)).toEqual([1]);
  expect(ids(remote.socket)).toEqual([1, 2]);
  ready(socket);
  vi.setSystemTime(Date.now() - 8_000);
  checkPlaybackGap();
  socket.push(message(12));
  expect(isPlaybackReplay(hub.state)).toBe(false);
  expect(FakeWebSocket.instances).toHaveLength(2);
  expect(ids(socket)).toEqual([1]);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 2_000);
  checkPlaybackGap();
  expect(ids(socket)).toEqual([1, 2]);
  expect(playbackEpoch(hub.store)).toBe(2);
});

it("never proves an upstream or extends a quiet socket with a replay control frame", async () => {
  for (const id of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    expect(parseServerMessage(JSON.stringify({ type: "replay.ready", id }))).toBeNull();
  }
  const { hub, socket } = await open(REMOTE);
  socket.drop();
  vi.advanceTimersByTime(reconnectDelay(0));
  const proxy = FakeWebSocket.last;
  proxy.accept();
  ready(proxy, 1);
  expect(ids(proxy)).toEqual([]);
  expect(hub.state.connection).not.toBe("open");
  proxy.open();
  expect(ids(proxy)).toEqual([2]);
  vi.advanceTimersByTime(WS_STALE_MS - 1);
  ready(proxy, 1);
  vi.advanceTimersByTime(1);
  expect(proxy.closedByClient).toBe(true);
});

it("stops probing a disposed device and keeps the phone shell through a resize", async () => {
  const { hub, socket } = await open();
  visible(false);
  visible(true);
  expect(ids(socket)).toEqual([1]);
  hub.dispose();
  expect(playbackRecovering(hub.store)).toBe(false);
  let narrow = true;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query === MOBILE_SHELL_QUERY }));
  startShell();
  narrow = false;
  const mobile = await open(REMOTE);
  visible(false);
  visible(true);
  expect(ids(socket)).toEqual([1]);
  expect(ids(mobile.socket)).toEqual([]);
  mobile.hub.dispose();
  startShell();
  narrow = true;
  const active = await open(REMOTE);
  expect(ids(active.socket)).toEqual([1]);
  active.hub.dispose();
  visible(false);
  expect(playbackHidden()).toBe(false);
});

it("checks the shell at start, survives a missing document and ignores a probe from before restart", () => {
  delete document.documentElement.dataset.startShell;
  const store = {};
  const recovery = new PlaybackRecovery(store, createLiveStreamStore());
  try {
    vi.stubGlobal("document", undefined);
    recovery.start();
    expect(recovery.enabled).toBe(false);
    vi.unstubAllGlobals();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === MOBILE_SHELL_QUERY }));
    recovery.start();
    expect(recovery.enabled).toBe(false);
    vi.unstubAllGlobals();
    startShell();
    const send = vi.fn();
    recovery.start();
    recovery.start();
    recovery.connected(send, true);
    expect(send.mock.calls).toEqual([[1]]);
    recovery.dispose();
    recovery.start();
    recovery.connected(send, true);
    expect(send.mock.calls).toEqual([[1], [2]]);
    recovery.ready(1);
    expect(playbackRecovering(store)).toBe(true);
    recovery.ready(2);
    expect(playbackRecovering(store)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    recovery.dispose();
  }
});

it("keeps the initial local snapshot visible through a split reset and plays only the unseen suffix", async () => {
  const session = makeSession({ sessionId: 1, conversationId: 1, streamingText: "A🌲BC" });
  const { hub, socket } = await open(null, makeSnapshot({ sessions: [session] }));
  const read = () => hub.streams.getSnapshot(1);
  const shown: string[] = [];
  hub.streams.subscribe(1, () => shown.push(read().text));
  socket.push(delta(1, "A"));
  socket.push(delta(2, "🌲B"));
  socket.push(delta(2, "duplicate"));
  socket.push(delta(3, "C fresh"));
  expect(shown.every((text) => text.startsWith("A🌲BC"))).toBe(true);
  expect(read()).toMatchObject({ text: "A🌲BC fresh", replayLength: 5, streamSeq: 3 });
  socket.push({ ...delta(4, "A"), mode: "reset" });
  expect(read().text).toBe("A");
  expect(read().replayLength).toBeUndefined();
});

it("keeps only the snapshot part of a longer first reset without waiting for an acknowledgement", async () => {
  const session = makeSession({ sessionId: 1, conversationId: 1, streamingText: "ABC" });
  const { hub, socket } = await open(null, makeSnapshot({ sessions: [session] }));
  socket.push(delta(1, "ABC fresh"));
  expect(ids(socket)).toEqual([]);
  expect(hub.streams.getSnapshot(1)).toMatchObject({ text: "ABC fresh", replayLength: 3 });
});

it("does not carry the first prefix into replacement text or another session", async () => {
  const session = makeSession({ sessionId: 1, conversationId: 1, streamingText: "ABC" });
  const { hub, socket } = await open(null, makeSnapshot({ sessions: [session] }));
  socket.push(delta(1, "A"));
  socket.push(delta(2, " different"));
  expect(hub.streams.getSnapshot(1).text).toBe("A different");
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
  socket.push({ ...delta(1, "ABC"), sessionId: 2 });
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
});

it("keeps the replay prefix in legacy status updates only while the same session continues it", async () => {
  const session = makeSession({ sessionId: 1, conversationId: 1, streamingText: "first" });
  const { hub, socket } = await open(null, makeSnapshot({ sessions: [session] }));
  expect(hub.streams.getSnapshot(1).replayLength).toBe(5);
  visible(false);
  socket.push(sessionChange(11, { ...session, streamingText: "first two" }));
  visible(true);
  ready(socket);
  socket.push(sessionChange(12, { ...session, streamingText: "first two three" }));
  expect(hub.streams.getSnapshot(1).replayLength).toBe(9);
  socket.push(sessionChange(13, { ...session, sessionId: 2, streamingText: "first two three" }));
  expect(hub.streams.getSnapshot(1).replayLength).toBeUndefined();
});

it("marks snapshot replacements and pre-ack frames but leaves later changes live on the same socket", async () => {
  const { hub, socket, resolve } = await open();
  const live: boolean[] = [];
  hub.streams.onMessage(1, (_, isLive) => live.push(isLive));
  socket.push({ type: "resync" });
  socket.push(message(11));
  ready(socket);
  socket.push(message(12));
  resolve(makeSnapshot({ conversations: [makeConvSnapshot([makeMessage({ id: 10 })])] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([true, true, false]);
  expect(live).toEqual([false, true]);
});

it.each([10, 11, 12, 13])("publishes no speculative prefix when an unknown conversation forces snapshot %i", async (seq) => {
  const { hub, socket, resolve } = await open(REMOTE);
  const notices: [number, boolean][] = [];
  const installed: number[] = [];
  hub.subscribe((state, before) => { if (state.seq !== before.seq) installed.push(state.seq); });
  hub.streams.onMessage(1, (reply, live) => notices.push([reply.id, live]));
  const other = makeMessage({ id: 12, conversationId: 2 });
  ready(socket);
  socket.push(message(11));
  socket.push(messageChange(12, "message.created", other));
  resolve(makeSnapshot({ seq, conversations: [
    makeConvSnapshot(seq >= 11 ? [makeMessage({ id: 11 })] : []),
    makeConvSnapshot(seq >= 12 ? [other] : [], { conversation: { id: 2 } }),
  ] }));
  await vi.advanceTimersByTimeAsync(0);
  socket.push(message(11));
  expect(installed).toEqual(seq < 12 ? [11, 12] : [seq]);
  expect(notices).toEqual([[11, true]]);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([false]);
  expect(hub.state.conversations[2]!.messages.map((m) => m.id)).toEqual([12]);
  expect(hub.state.seq).toBe(Math.max(12, seq));
});

it("never rolls back an already committed full buffer on a later replay failure", async () => {
  const { hub, socket, resolve } = await open(REMOTE);
  const notices: number[] = [];
  hub.streams.onMessage(1, (reply) => notices.push(reply.id));
  ready(socket);
  socket.push(message(11));
  for (let i = 1; i < CHANGE_BUFFER_SIZE; i++) socket.push(sessionChange(11 + i, makeSession()));
  socket.push(messageChange(11 + CHANGE_BUFFER_SIZE, "message.created", makeMessage({ id: 12, conversationId: 2 })));
  expect(notices).toEqual([11]);
  resolve(makeSnapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.seq).toBe(11 + CHANGE_BUFFER_SIZE);
  expect(hub.state.conversations[1]!.messages.map((m) => m.id)).toEqual([11]);
  expect(notices).toEqual([11]);
});

it.each([
  ["live before stream", true, false, false],
  ["live after stream", true, true, false],
  ["backlog before stream", false, false, false],
  ["backlog repeated after ready", false, true, true],
] as const)("keeps first arrival on same-boot resubscription (%s)", async (_, live, streamFirst, readyFirst) => {
  const { hub, socket, resolve } = await open(REMOTE);
  const notices: [number, boolean][] = [];
  hub.streams.onMessage(1, (reply, flag) => notices.push([reply.id, flag]));
  const answer = changeOf(12, "router.command.updated", { command: {
    ...command, status: "answered", plan: { intent: "answer", reply: "Done", actions: [] },
  } });
  const stream = { ...delta(1, "other"), conversationId: 3 };
  socket.push({ type: "resync" });
  if (live) ready(socket);
  if (streamFirst) socket.push(stream);
  socket.push(message(11));
  socket.push(answer);
  if (!streamFirst) socket.push(stream);
  const snapshot = makeSnapshot();
  snapshot.router.commands = [command];
  resolve(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  const next = FakeWebSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  if (readyFirst) ready(next);
  next.push(message(11));
  next.push(structuredClone(answer));
  ready(next);
  next.push(message(11));
  next.push(message(13));
  await vi.advanceTimersByTimeAsync(0);
  expect(notices).toEqual([[11, live], [13, true]]);
  expect(hub.state.seq).toBe(13);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([!live, false]);
  expect(hub.state.router.commands.map(isPlaybackReplay)).toEqual([!live]);
});

it.each(["same", "hidden", "restart", "replacement", "other device"])("limits pending arrivals to the same identity (%s)", async (path) => {
  const { hub, socket, resolve } = await open();
  socket.push({ type: "resync" });
  ready(socket);
  socket.push(message(11));
  socket.push({ ...delta(1, "other"), conversationId: 3 });
  resolve(makeSnapshot(path === "restart" ? { bootId: OTHER_BOOT_ID } : {}));
  await vi.advanceTimersByTimeAsync(0);
  const next = FakeWebSocket.last;
  next.open();
  if (path === "hidden") {
    visible(false);
    visible(true);
  }
  const other = path === "other device" ? await open(REMOTE) : undefined;
  const target = other?.hub ?? hub;
  const notices: boolean[] = [];
  target.streams.onMessage(1, (_, live) => notices.push(live));
  const reply = makeMessage(path === "replacement" ? { id: 11, sessionId: 2 } : { id: 11 });
  (other?.socket ?? next).push(messageChange(11, "message.created", reply));
  other?.resolve(makeSnapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(notices).toEqual([path === "same"]);
  expect(target.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([path !== "same"]);
});

it.each([true, false])("uses the next verification snapshot even before redelivery (same boot %s)", async (sameBoot) => {
  const { hub, socket, resolve } = await open(REMOTE);
  const notices: number[] = [];
  hub.streams.onMessage(1, (reply, live) => { if (live) notices.push(reply.id); });
  socket.push({ type: "resync" });
  ready(socket);
  socket.push(message(11));
  socket.push({ ...delta(1, "other"), conversationId: 3 });
  resolve(makeSnapshot());
  await vi.advanceTimersByTimeAsync(0);
  const snapshot = makeSnapshot({ seq: 11, conversations: [makeConvSnapshot([makeMessage({ id: 11 })])] });
  if (!sameBoot) snapshot.bootId = OTHER_BOOT_ID;
  vi.mocked(hub.client.fetchState).mockResolvedValueOnce(snapshot);
  const next = FakeWebSocket.last;
  next.open();
  await vi.advanceTimersByTimeAsync(0);
  next.push(message(11));
  expect(hub.state.seq).toBe(11);
  expect(notices).toEqual(sameBoot ? [11] : []);
  expect(hub.state.conversations[1]!.messages.map(isPlaybackReplay)).toEqual([!sameBoot]);
});

it.each(["trimmed", "in window", "backlog", "replaced", "another boot", "hidden"])("keeps the first delivery through automatic verification (%s)", async (path) => {
  const { hub, socket, resolve } = await open(REMOTE);
  const reply = makeMessage({ id: 11 });
  const notices: number[] = [];
  hub.streams.onMessage(1, (message, live) => { if (live) notices.push(message.id); });
  socket.push({ type: "resync" });
  if (path !== "backlog") ready(socket);
  socket.push(message(11));
  socket.push({ ...delta(1, "other"), conversationId: 3 });
  const messages = [makeMessage({ id: 12 })];
  if (path === "in window") messages.unshift(reply);
  if (path === "replaced") messages.unshift({ ...reply, sessionId: 2 });
  resolve(makeSnapshot({ seq: 12, conversations: [makeConvSnapshot(messages, { hasMore: true })] }));
  await vi.advanceTimersByTimeAsync(0);
  if (path === "hidden") visible(false);
  let previous = socket;
  for (const seq of [13, 14, 15]) {
    const next = FakeWebSocket.last;
    expect(next).not.toBe(previous);
    const snapshot = makeSnapshot({ seq, conversations: [makeConvSnapshot([makeMessage({ id: seq })], { hasMore: true })] });
    if (path === "another boot") snapshot.bootId = OTHER_BOOT_ID;
    vi.mocked(hub.client.fetchState).mockResolvedValueOnce(snapshot);
    next.open();
    ready(next);
    if (seq < 15) next.push({ ...delta(1, "other"), conversationId: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.state.seq).toBe(seq);
    previous = next;
  }
  expect(notices).toEqual(path === "in window" ? [11] : []);
  expect(replyReplayOf(hub.store, undefined, reply, hub.state.conversations[1]!.messages[0])).toBe(!["trimmed", "in window"].includes(path));
});
