import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createClient, localClient, type HubClient } from "./client.ts";
import { DeviceHub } from "./device-hub.ts";
import { DevicesStore } from "./devices-store.ts";
import { CHANGE_BUFFER_SIZE, CONVERSATION_LOOKUP_MAX_IDS, PRODUCT_NAME, WAITING_SETTLE_MS, WS_BURST_FRAME_LIMIT, WS_FRAME_BUDGET_MS, type DeviceInfo, type StateSnapshot } from "../shared/index.ts";
import { encodeChangeStreamQuery, type ChangeCursor } from "../shared/change-stream.ts";
import { ACCOUNT_QUERY_KEY, completedWorkKey, queryClient } from "./query-client.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { modelsQueryKey } from "./models.tsx";
import { useDeviceReminders } from "./notify.ts";
import { projectTerminalKey } from "./terminal-model.ts";
import {
  FakeApi,
  FakeNotification,
  FakeWebSocket,
  OTHER_BOOT_ID,
  TEST_BOOT_ID,
  changeOf,
  healthChange,
  installFakeNotification,
  installFakeWebSocket,
  makeConvSnapshot,
  makeHealth,
  makeMessage,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeUserMessage,
  makeWorkerConversation,
  makeWorkerLine,
  messageChange,
  sessionChange,
  setForeground,
} from "./test-utils.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

const REMOTE = "0f0e0d0c-0b0a-4908-8706-050403020100";
const BOOT_A = TEST_BOOT_ID;
const BOOT_B = OTHER_BOOT_ID;
const BOOT_C = "00000000-0000-4000-8000-000000000003";

interface PendingState {
  signal: AbortSignal | undefined;
  resolve(snapshot: StateSnapshot): void;
}

/** Each fetchState call stays pending until the test resolves it, and it ignores abort so late responses reach the hub. */
function scriptedClient(device: string | null) {
  const requests: PendingState[] = [];
  const prefix = device === null ? "" : `/d/${device}`;
  const client = {
    device,
    url: (path: string) => `${prefix}${path}`,
    fetchState: (signal?: AbortSignal) => new Promise<StateSnapshot>((resolve) => requests.push({ signal, resolve })),
    changeStreamUrl: (cursor: ChangeCursor) => `ws://localhost${prefix}/api/ws${encodeChangeStreamQuery(cursor)}`,
  } as unknown as HubClient;
  return { client, requests };
}

const socketsFor = (device: string | null) =>
  FakeWebSocket.instances.filter((ws) => new URL(ws.url).pathname.startsWith("/d/") === (device !== null));

async function readyHub(device: string | null, snapshot: StateSnapshot, qc?: QueryClient, confirms = true) {
  const scripted = scriptedClient(device);
  const hub = new DeviceHub(device ?? LOCAL_DEVICE, scripted.client, () => {}, qc);
  hub.proxyConfirms = () => confirms;
  hub.start();
  scripted.requests[0]!.resolve(snapshot);
  await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
  return { hub, ...scripted };
}

/** Reaches a remote device whose own snapshot then confirms the state on screen. */
async function openRemote({ hub, requests }: { hub: DeviceHub; requests: PendingState[] }, snapshot: StateSnapshot): Promise<FakeWebSocket> {
  const socket = socketsFor(REMOTE).at(-1)!;
  const asked = requests.length;
  socket.open();
  await vi.waitFor(() => expect(requests).toHaveLength(asked + 1));
  expect(hub.state.connection).not.toBe("open");
  requests[asked]!.resolve(snapshot);
  await vi.waitFor(() => expect(hub.state.connection).toBe("open"));
  return socket;
}

const pmIds = (hub: DeviceHub) => hub.state.pms.map((pm) => pm.id);

describe("DeviceHub change stream recovery", () => {
  it("resumes local and remote streams with the boot and sequence from each device", async () => {
    installFakeWebSocket();
    const local = await readyHub(null, makeSnapshot({ seq: 7, bootId: BOOT_A }));
    const remote = await readyHub(REMOTE, makeSnapshot({ seq: 7, bootId: BOOT_B }));
    expect(socketsFor(null).at(-1)!.since).toBe(`${BOOT_A}:7`);
    expect(socketsFor(REMOTE).at(-1)!.since).toBe(`${BOOT_B}:7`);
    socketsFor(null).at(-1)!.open();
    await openRemote(remote, makeSnapshot({ seq: 7, bootId: BOOT_B }));
    socketsFor(null).at(-1)!.push(healthChange(8, makeHealth()));
    socketsFor(REMOTE).at(-1)!.push(healthChange(11, makeHealth()));
    window.dispatchEvent(new Event("online"));
    expect(socketsFor(null).at(-1)!.since).toBe(`${BOOT_A}:8`);
    expect(socketsFor(REMOTE).at(-1)!.since).toBe(`${BOOT_B}:11`);
    local.hub.dispose();
    remote.hub.dispose();
  });

  it("invalidates cached project-terminal queries on terminal.changed and resync for both local and remote hubs", async () => {
    installFakeWebSocket();
    for (const device of [null, REMOTE] as const) {
      const qc = new QueryClient();
      qc.setQueryData(projectTerminalKey(device, 9), { terminals: [] });
      const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
      const { hub } = await readyHub(device, makeSnapshot({ seq: 1, bootId: BOOT_A }), qc);
      onTestFinished(() => hub.dispose());
      const ws = socketsFor(device).at(-1)!;
      ws.open();
      ws.push({ type: "terminal.changed", pmId: 9 });
      await vi.waitFor(() =>
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: projectTerminalKey(device, 9), exact: true }),
      );
      invalidateSpy.mockClear();
      ws.push({ type: "resync" });
      await vi.waitFor(() =>
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: projectTerminalKey(device, 9), exact: true }),
      );
    }
  });

  it("refreshes cached model catalogs when models.updated arrives over WebSocket", async () => {
    installFakeWebSocket();
    const qc = new QueryClient();
    const key = modelsQueryKey(LOCAL_DEVICE);
    qc.setQueryData(key, []);
    const fetchSpy = vi.spyOn(qc, "fetchQuery");
    const { hub } = await readyHub(null, makeSnapshot({ seq: 1, bootId: BOOT_A }), qc);
    onTestFinished(() => hub.dispose());
    const ws = socketsFor(null).at(-1)!;
    ws.open();
    ws.push({ type: "models.updated" });
    await vi.waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: key, staleTime: 0 })),
    );
  });

  it("fetches a full remote snapshot after resync and reconnects with its new boot even when its sequence is lower", async () => {
    installFakeWebSocket();
    const shown = makeSnapshot({ seq: 50, bootId: BOOT_A, pms: [makePm({ id: 1 })] });
    const remote = await readyHub(REMOTE, shown);
    const { hub, requests } = remote;
    await openRemote(remote, shown);
    window.dispatchEvent(new Event("online"));
    const resumed = socketsFor(REMOTE).at(-1)!;
    expect(resumed.since).toBe(`${BOOT_A}:50`);
    resumed.open();
    resumed.push({ type: "resync" });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[2]!.resolve(makeSnapshot({ seq: 3, bootId: BOOT_B, pms: [makePm({ id: 1 }), makePm({ id: 2, name: "missed" })] }));
    await vi.waitFor(() => expect(pmIds(hub)).toEqual([1, 2]));
    expect(resumed.closedByClient).toBe(true);
    const next = socketsFor(REMOTE).at(-1)!;
    expect(next).not.toBe(resumed);
    expect(next.since).toBe(`${BOOT_B}:3`);
    await openRemote(remote, makeSnapshot({ seq: 3, bootId: BOOT_B, pms: [makePm({ id: 1 }), makePm({ id: 2, name: "missed" })] }));
    next.push(healthChange(4, makeHealth()));
    expect(hub.state.seq).toBe(4);
    hub.dispose();
  });

  it.each(["return", "silent end", "clean-up"] as const)("refreshes completed history on the %s of a side chat", async mode => {
    installFakeWebSocket();
    const qc = new QueryClient();
    const key = completedWorkKey(LOCAL_DEVICE, 1);
    qc.setQueryData(key, []);
    const sideChat = { ...makeConvSnapshot([], { conversation: makeWorkerConversation() }), workerKind: "side_chat" as const };
    const { hub } = await readyHub(null, makeSnapshot({ seq: 10, conversations: [makeConvSnapshot([]), sideChat] }), qc);
    try {
      const socket = socketsFor(null).at(-1)!;
      socket.open();
      const returned = (id: number, endAfterSend: boolean) => messageChange(id, "message.created", makeWorkerLine({
        id, conversationId: 1, line: { event: "side_chat_returned", workerKind: "side_chat", endAfterSend },
      }));
      socket.push(returned(11, false));
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      socket.push(mode === "return" ? returned(12, true) : mode === "clean-up" ? changeOf(12, "conversation.purged", { conversationId: 30, purgedAt: 1 }) : sessionChange(12, makeSession({ conversationId: 30, status: "ended" })));
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      hub.dispose();
      qc.clear();
    }
  });

  it("checks a project's lists of work when its work changes, and every list of the computer after a new snapshot", async () => {
    installFakeWebSocket();
    const qc = new QueryClient();
    const keys = [[LOCAL_DEVICE, 1, { window: "recent" }], [LOCAL_DEVICE, 1, { window: "completed" }], [LOCAL_DEVICE, 2, { window: "recent" }], [REMOTE, 1, { window: "recent" }]].map((key) => ["work", ...key]);
    for (const key of keys) qc.setQueryData(key, []);
    const stale = () => keys.map((key) => qc.getQueryState(key)?.isInvalidated);
    const worker = makeConvSnapshot([], { workerId: 77, conversation: makeWorkerConversation({ id: 30, pmId: 1 }) });
    const snapshot = (seq: number) => makeSnapshot({ seq, pms: [makePm({ id: 1 }), makePm({ id: 2 })], conversations: [makeConvSnapshot([]), worker] });
    const { hub, requests } = await readyHub(null, snapshot(10), qc);
    try {
      const socket = socketsFor(null).at(-1)!;
      socket.open();
      expect(stale()).toEqual([false, false, false, false]);
      socket.push(changeOf(11, "worker.ended", { conversationId: 30, workerId: 77, pmId: 1, endedAt: 50_000 }));
      expect(stale()).toEqual([true, true, false, false]);
      socket.push({ type: "resync" });
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      requests[1]!.resolve(snapshot(12));
      await vi.waitFor(() => expect(stale()).toEqual([true, true, true, false]));
    } finally {
      hub.dispose();
      qc.clear();
    }
  });

  it("marks side chat workerEnded, clears stream, and invalidates completed history immediately on worker.ended without redundant invalidation when session.status ends later", async () => {
    installFakeWebSocket();
    const qc = new QueryClient();
    const key = completedWorkKey(LOCAL_DEVICE, 1);
    qc.setQueryData(key, []);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const sideChat = {
      ...makeConvSnapshot([], { workerId: 77, conversation: makeWorkerConversation({ id: 30, pmId: 1 }) }),
      workerKind: "side_chat" as const,
    };
    const liveSession = makeSession({ sessionId: 300, conversationId: 30, pmId: 1, status: "running", activity: "working" });
    const { hub } = await readyHub(null, makeSnapshot({ seq: 10, conversations: [makeConvSnapshot([]), sideChat], sessions: [liveSession] }), qc);
    try {
      const socket = socketsFor(null).at(-1)!;
      socket.open();
      socket.push({ type: "session.stream", sessionId: 300, conversationId: 30, streamSeq: 1, mode: "reset", delta: "正在回答…" });
      expect(hub.streams.getSnapshot(30).text).toBe("正在回答…");

      // Push worker.ended while session.end has not finished yet (session still running).
      socket.push(changeOf(11, "worker.ended", { conversationId: 30, workerId: 77, pmId: 1, endedAt: 50_000 }));
      expect(hub.state.conversations[30]?.workerEnded).toBe(true);
      expect(hub.streams.getSnapshot(30).text).toBe("");
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);

      // When session.end finishes 5-10s later and pushes session.status ended, no redundant refetch occurs.
      socket.push(sessionChange(12, { ...liveSession, status: "ended", activity: "idle" }));
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
      hub.dispose();
      qc.clear();
    }
  });

  it("does not double-invalidate completed history when side_chat_returned (endAfterSend) is followed by worker.ended", async () => {
    installFakeWebSocket();
    const qc = new QueryClient();
    const key = completedWorkKey(LOCAL_DEVICE, 1);
    qc.setQueryData(key, []);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const sideChat = {
      ...makeConvSnapshot([], { workerId: 77, conversation: makeWorkerConversation({ id: 30, pmId: 1 }) }),
      workerKind: "side_chat" as const,
    };
    const { hub } = await readyHub(null, makeSnapshot({ seq: 10, conversations: [makeConvSnapshot([]), sideChat] }), qc);
    try {
      const socket = socketsFor(null).at(-1)!;
      socket.open();
      socket.push(
        messageChange(
          11,
          "message.created",
          makeWorkerLine({ id: 11, conversationId: 1, line: { event: "side_chat_returned", workerKind: "side_chat", endAfterSend: true } }),
        ),
      );
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      socket.push(changeOf(12, "worker.ended", { conversationId: 30, workerId: 77, pmId: 1, endedAt: 50_000 }));
      expect(hub.state.conversations[30]?.workerEnded).toBe(true);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
      hub.dispose();
      qc.clear();
    }
  });

  it("refreshes a pending history read and invalidates cached history only for the resynced device", async () => {
    installFakeWebSocket();
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const remoteHistory = completedWorkKey(REMOTE, 1);
    const cachedHistory = completedWorkKey(REMOTE, 2);
    const localHistory = completedWorkKey(LOCAL_DEVICE, 1);
    for (const key of [cachedHistory, localHistory]) qc.setQueryData(key, []);

    const { hub, requests } = await readyHub(REMOTE, makeSnapshot({ seq: 10, bootId: BOOT_A }), qc);
    const queryFn = vi.fn<({ signal }: { signal: AbortSignal }) => Promise<number[]>>()
      .mockImplementationOnce(({ signal }) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve([7]), { once: true });
      }))
      .mockResolvedValue([8]);
    const observer = new QueryObserver(qc, { queryKey: remoteHistory, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      expect(observer.getCurrentResult().isLoading).toBe(true);
      expect(qc.getQueryState(cachedHistory)?.isInvalidated).toBe(false);
      const socket = socketsFor(REMOTE).at(-1)!;
      socket.open();
      socket.push({ type: "resync" });
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      requests[1]!.resolve(makeSnapshot({ seq: 20, bootId: BOOT_A }));

      await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual([8]));
      expect(qc.getQueryState(cachedHistory)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(localHistory)?.isInvalidated).toBe(false);
    } finally {
      unsubscribe();
      hub.dispose();
      qc.clear();
    }
  });

  it("discards old socket frames and a late snapshot when a second restart races a resync", async () => {
    installFakeWebSocket();
    const { hub, requests } = await readyHub(REMOTE, makeSnapshot({ seq: 20, bootId: BOOT_A, pms: [makePm({ id: 1 })] }));
    const first = socketsFor(REMOTE).at(-1)!;
    first.open();
    first.push({ type: "resync" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const lateFrame = first.onmessage!;
    window.dispatchEvent(new Event("online"));
    expect(requests[1]!.signal?.aborted).toBe(true);
    lateFrame({ data: JSON.stringify(healthChange(21, makeHealth())) });
    const second = socketsFor(REMOTE).at(-1)!;
    expect(second.since).toBe(`${BOOT_A}:20`);
    second.open();
    second.push({ type: "resync" });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[1]!.resolve(makeSnapshot({ seq: 2, bootId: BOOT_B, pms: [makePm({ id: 1 }), makePm({ id: 2 })] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pmIds(hub)).toEqual([1]);
    expect(hub.state.seq).toBe(20);
    expect(socketsFor(REMOTE)).toHaveLength(2);
    requests[2]!.resolve(makeSnapshot({ seq: 5, bootId: BOOT_C, pms: [makePm({ id: 1 }), makePm({ id: 2 }), makePm({ id: 3 })] }));
    await vi.waitFor(() => expect(pmIds(hub)).toEqual([1, 2, 3]));
    expect(socketsFor(REMOTE).at(-1)!.since).toBe(`${BOOT_C}:5`);
    hub.dispose();
  });

  it("replays same-boot live changes once when a same-boot resync succeeds", async () => {
    installFakeWebSocket();
    const conversation = (ids: number[]) => [makeConvSnapshot(ids.map((id) => makeMessage({ id, conversationId: 1, text: `m${id}` })))];
    const { hub, requests } = await readyHub(null, makeSnapshot({ seq: 10, bootId: BOOT_A, conversations: conversation([1]) }));
    const socket = FakeWebSocket.last;
    socket.open();
    socket.push({ type: "resync" });
    for (const id of [2, 3, 4]) socket.push(messageChange(9 + id, "message.created", makeMessage({ id, conversationId: 1, text: `m${id}` })));
    expect(hub.state.conversations[1]?.messages.map((m) => m.id)).toEqual([1]);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.resolve(makeSnapshot({ seq: 12, bootId: BOOT_A, conversations: conversation([1, 2, 3]) }));
    await vi.waitFor(() => expect(hub.state.seq).toBe(13));
    expect(hub.state.conversations[1]?.messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(hub.state.connection).toBe("open");
    expect(FakeWebSocket.instances).toHaveLength(1);
    socket.push(messageChange(14, "message.created", makeMessage({ id: 5, conversationId: 1, text: "m5" })));
    expect(hub.state.conversations[1]?.messages.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
    hub.dispose();
  });

  it.each([false, true])("resumes from the fresh snapshot after the recovery buffer fills (live draft: %s)", async (streaming) => {
    installFakeWebSocket();
    const remote = await readyHub(REMOTE, makeSnapshot({ seq: 1, bootId: BOOT_A }));
    const { hub, requests } = remote;
    const socket = await openRemote(remote, makeSnapshot({ seq: 1, bootId: BOOT_A }));
    if (streaming) socket.push({ type: "session.stream", mode: "reset", conversationId: 1, sessionId: 1, streamSeq: 1, delta: "missed commit" });
    expect(hub.streams.getSnapshot(1).active).toBe(streaming);
    socket.push({ type: "resync" });
    for (let seq = 2; seq <= CHANGE_BUFFER_SIZE + 2; seq++) socket.push(healthChange(seq, makeHealth()));
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[2]!.resolve(makeSnapshot({ seq: 600, bootId: BOOT_A }));
    await vi.waitFor(() => expect(socketsFor(REMOTE)).toHaveLength(2));
    expect(hub.streams.getSnapshot(1).active).toBe(false);
    expect(socket.closedByClient).toBe(true);
    expect(hub.state.seq).toBe(600);
    expect(socketsFor(REMOTE).at(-1)!.since).toBe(`${BOOT_A}:600`);
    hub.dispose();
  });

  it("announces a reply before its draft is cleared, and says which ones a recovery brought", async () => {
    installFakeWebSocket();
    const { hub, requests } = await readyHub(null, makeSnapshot({ seq: 10, bootId: BOOT_A, conversations: [makeConvSnapshot([])] }));
    onTestFinished(() => hub.dispose());
    const socket = FakeWebSocket.last;
    socket.open();
    const heard: [number, boolean, string][] = [];
    hub.streams.onMessage(1, (message, isLive) => heard.push([message.id, isLive, hub.streams.getSnapshot(1).text]));
    socket.push({ type: "session.stream", mode: "reset", conversationId: 1, sessionId: 1, streamSeq: 1, delta: "reply" });
    socket.push(messageChange(11, "message.created", makeMessage({ id: 2, text: "reply" })));
    socket.push(messageChange(12, "message.created", makeUserMessage({ id: 3 })));
    socket.push({ type: "resync" });
    socket.push(messageChange(13, "message.created", makeMessage({ id: 4, text: "missed" })));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.resolve(makeSnapshot({ seq: 12, bootId: BOOT_A, conversations: [makeConvSnapshot([])] }));
    await vi.waitFor(() => expect(hub.state.seq).toBe(13));
    expect(heard).toEqual([[2, true, "reply"], [4, false, ""]]);
  });

  it.each(["commit", "idle", "ended", "broken", "turn end"] as const)("drops the live draft after %s without a clear frame", async (end) => {
    installFakeWebSocket();
    const { hub } = await readyHub(null, makeSnapshot({ seq: 1, conversations: [makeConvSnapshot([])] }));
    onTestFinished(() => hub.dispose());
    const socket = FakeWebSocket.last;
    socket.open();
    socket.push({ type: "session.stream", mode: "reset", conversationId: 1, sessionId: 1, streamSeq: 4, delta: "reply" });
    socket.push(sessionChange(2, makeSession({ status: "running", activity: "working" })));
    expect(hub.streams.getSnapshot(1).text).toBe("reply");
    if (end === "commit") socket.push(messageChange(3, "message.created", makeMessage({ id: 2, text: "reply" })));
    else socket.push(sessionChange(3, makeSession({ status: end === "turn end" ? "running" : end, activity: "idle" })));
    expect(hub.streams.getSnapshot(1)).toMatchObject({ text: "", active: false, streamSeq: 4 });
  });

  it("uses the legacy peer resync frame on reconnect and applies only changes proven to follow the snapshot", async () => {
    installFakeWebSocket();
    const { hub, requests } = await readyHub(REMOTE, makeSnapshot({ seq: 100, bootId: BOOT_A, pms: [makePm({ id: 1 })] }));
    const legacy = socketsFor(REMOTE).at(-1)!;
    legacy.open();
    legacy.push({ type: "resync" });
    legacy.push(healthChange(101, makeHealth({ lastError: "before snapshot" })));
    legacy.push(healthChange(103, makeHealth({ lastError: "after snapshot" })));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.resolve(makeSnapshot({ seq: 102, bootId: BOOT_A, pms: [makePm({ id: 1 })] }));
    await vi.waitFor(() => expect(hub.state.seq).toBe(103));
    expect(socketsFor(REMOTE)).toHaveLength(1);

    window.dispatchEvent(new Event("online"));
    const restarted = socketsFor(REMOTE).at(-1)!;
    restarted.open();
    restarted.push({ type: "resync" });
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[2]!.resolve(makeSnapshot({ seq: 900, bootId: BOOT_B, pms: [makePm({ id: 1 }), makePm({ id: 2 })] }));
    await vi.waitFor(() => expect(socketsFor(REMOTE)).toHaveLength(3));
    const rebound = socketsFor(REMOTE).at(-1)!;
    expect(rebound.since).toBe(`${BOOT_B}:900`);
    rebound.open();
    rebound.push({ type: "resync" });
    rebound.push(healthChange(901, makeHealth()));
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    requests[3]!.resolve(makeSnapshot({ seq: 900, bootId: BOOT_B, pms: [makePm({ id: 1 }), makePm({ id: 2 })] }));
    await vi.waitFor(() => expect(hub.state.seq).toBe(901));
    expect(pmIds(hub)).toEqual([1, 2]);
    expect(socketsFor(REMOTE)).toHaveLength(3);
    hub.dispose();
  });

  it("does not open an unscoped browser subscription when the snapshot is missing a valid cursor", async () => {
    installFakeWebSocket();
    const scripted = scriptedClient(null);
    const hub = new DeviceHub(LOCAL_DEVICE, scripted.client, () => {});
    hub.start();
    const { bootId: _bootId, ...unscoped } = makeSnapshot({ seq: 5 });
    scripted.requests[0]!.resolve(unscoped);
    await vi.waitFor(() => expect(hub.state.phase).toBe("error"));
    expect(FakeWebSocket.instances).toHaveLength(0);
    hub.dispose();

    const { hub: ready, requests } = await readyHub(null, makeSnapshot({ seq: 5, bootId: BOOT_A, pms: [makePm({ id: 1 })] }));
    FakeWebSocket.last.open();
    FakeWebSocket.last.push({ type: "resync" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.resolve(makeSnapshot({ seq: 6, bootId: "not-a-boot", pms: [makePm({ id: 1 }), makePm({ id: 2 })] }));
    await vi.waitFor(() => expect(ready.state.connection).toBe("reconnecting"));
    expect(pmIds(ready)).toEqual([1]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    ready.dispose();
  });
});

describe("DeviceHub（zustand store 驱动）", () => {
  it("初始化为 loading，start 拉取快照后更新 store 状态并通知订阅者，收到 WebSocket 消息实时演进状态", async () => {
    const snap = makeSnapshot({
      seq: 5,
      pms: [makePm({ id: 1, name: "小林" })],
      conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "你好" })], { hasMore: true })],
    });
    const api = new FakeApi(snap);
    api.install();
    installFakeWebSocket();

    const onChange = vi.fn();
    const hub = new DeviceHub(LOCAL_DEVICE, localClient, onChange);
    expect(hub.state.phase).toBe("loading");
    expect(hub.store.getState()).toBe(hub.state);

    const storeEvents: string[] = [];
    const unsub = hub.subscribe((s) => storeEvents.push(s.phase));

    hub.start();
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
    expect(hub.store.getState().seq).toBe(5);
    expect(storeEvents).toContain("ready");
    expect(onChange).toHaveBeenCalled();

    FakeWebSocket.last.open();
    FakeWebSocket.last.push(messageChange(6, "message.created", makeMessage({ id: 2, conversationId: 1, text: "收到" })));
    expect(hub.state.conversations[1]?.messages.map((m) => m.text)).toEqual(["你好", "收到"]);

    // 收到 resync 时重拉快照并保持最终状态一致
    api.state = () => ({
      status: 200,
      body: makeSnapshot({
        seq: 10,
        pms: [makePm({ id: 1, name: "小林" })],
        conversations: [makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, text: "你好" }), makeMessage({ id: 3, conversationId: 1, text: "重同步后" })])],
      }),
    });
    FakeWebSocket.last.push({ type: "resync" });
    await vi.waitFor(() => expect(hub.state.conversations[1]?.messages.map((m) => m.text)).toEqual(["你好", "重同步后"]));

    unsub();
    hub.dispose();
  });

  it("loadOlder 按需加载历史消息并防止并发重复请求", async () => {
    const snap = makeSnapshot({
      seq: 2,
      conversations: [makeConvSnapshot([makeUserMessage({ id: 10, conversationId: 1, text: "较新" })], { hasMore: true })],
    });
    const api = new FakeApi(snap);
    api.older = () => ({
      status: 200,
      body: { messages: [makeUserMessage({ id: 5, conversationId: 1, text: "更早" })], hasMore: false },
    });
    api.install();
    installFakeWebSocket();

    const hub = new DeviceHub(LOCAL_DEVICE, localClient, () => {});
    hub.start();
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));

    await Promise.all([hub.loadOlder(1), hub.loadOlder(1)]);
    const olderCalls = api.callsTo("GET", /\/messages$/);
    expect(olderCalls).toHaveLength(1);
    expect(olderCalls[0]?.query.get("before")).toBe("10");
    expect(hub.state.conversations[1]?.messages.map((m) => m.text)).toEqual(["更早", "较新"]);
    expect(hub.state.conversations[1]?.hasMore).toBe(false);

    hub.dispose();
  });
});

it("reads earlier messages again when one of them ended on the way, so it is not shown as still open", async () => {
  const request = (meta: object = {}) => makeMessage({ id: 5, conversationId: 1, text: "Send it?", meta: { needsUser: true, options: ["Yes"], ...meta } });
  const api = new FakeApi(makeSnapshot({ seq: 2, conversations: [makeConvSnapshot([makeUserMessage({ id: 10, conversationId: 1, text: "Later" })], { hasMore: true })] }));
  const pages: ((messages: ReturnType<typeof makeMessage>[]) => void)[] = [];
  api.older = () => new Promise((resolve) => pages.push((messages) => resolve({ status: 200, body: { messages, hasMore: false } })));
  api.install();
  installFakeWebSocket();
  const hub = new DeviceHub(LOCAL_DEVICE, localClient, () => {});
  onTestFinished(() => hub.dispose());
  hub.start();
  await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
  FakeWebSocket.last.open();
  const loading = hub.loadOlder(1);
  await vi.waitFor(() => expect(pages).toHaveLength(1));
  FakeWebSocket.last.push(messageChange(3, "message.updated", request({ answered: true })));
  pages[0]!([request()]);
  await vi.waitFor(() => expect(pages).toHaveLength(2));
  expect(hub.state.conversations[1]!.messages.map(({ id }) => id)).toEqual([10]);
  pages[1]!([request({ answered: true })]);
  await loading;
  expect(hub.state.conversations[1]!.messages.map(({ id, meta }) => [id, meta?.answered])).toEqual([[5, true], [10, undefined]]);
  expect(pages).toHaveLength(2);
});

describe("DeviceHub 按需拉取", () => {
  const bootHub = async (over: Parameters<typeof makeSnapshot>[0] = {}) => {
    const api = new FakeApi(makeSnapshot({ seq: 1, pms: [makePm({ id: 1 })], ...over }));
    api.install();
    installFakeWebSocket();
    const hub = new DeviceHub(LOCAL_DEVICE, localClient, () => {});
    hub.start();
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
    return { api, hub };
  };

  it("reconciles delayed lookups across group changes and invalidates only this project's history", async () => {
    const row = { ...makeConvSnapshot([], { conversation: makeWorkerConversation(), workerId: 3 }), workerGroup: "Docs" };
    const { hub } = await bootHub({ conversations: [row] });
    onTestFinished(() => hub.dispose());
    const key = completedWorkKey(LOCAL_DEVICE, 1);
    const other = completedWorkKey(LOCAL_DEVICE, 2);
    for (const query of [key, other]) queryClient.setQueryData(query, []);
    onTestFinished(() => queryClient.clear());
    const socket = socketsFor(null).at(-1)!;
    socket.open();
    const current = { id: 8, name: "New" };
    const updated = { ...row, workerGroup: undefined, taskGroup: current };
    let finish!: () => void;
    vi.spyOn(hub.client, "fetchConversationsLookup")
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ conversations: [row], sessions: [] }); }))
      .mockResolvedValue({ conversations: [updated], sessions: [] });
    const pending = hub.ensureWorkers([3]);
    const taskGroupsChanged = { revision: 2, workerIds: [3], groupIds: [8], current };
    socket.push(changeOf(2, "project.updated", { project: makeProject({ pmId: 1 }), taskGroupsChanged }));
    finish();
    await pending;
    expect(hub.state.conversations[30]).not.toHaveProperty("workerGroup");
    expect(hub.state.conversations[30]).toMatchObject({ taskGroup: current });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
  });

  it("does not merge a conversation lookup from before snapshot replacement", async () => {
    const { api, hub } = await bootHub();
    onTestFinished(() => hub.dispose());
    const lookup = { conversations: [makeConvSnapshot([], { conversation: makeWorkerConversation() })], sessions: [] };
    let finish!: (value: typeof lookup) => void;
    const first = vi.spyOn(hub.client, "fetchConversationsLookup").mockImplementationOnce(() =>
      new Promise(resolve => { finish = resolve; }),
    );
    hub.ensureConversation(30);
    expect(first).toHaveBeenCalledOnce();
    expect(hub.state.lookups[30]).toBe("loading");

    api.state = () => ({ status: 200, body: makeSnapshot({ seq: 2 }) });
    await hub.reload();
    expect(hub.state.lookups[30]).toBeUndefined();
    await act(async () => finish(lookup));
    expect(hub.state.conversations[30]).toBeUndefined();
    expect(hub.state.lookups[30]).toBeUndefined();
  });

  it("ensureWorkers 超过接口单次上限的 Worker 编号分批拉：每批不超过上限，合起来一个不漏、不重复", async () => {
    const { api, hub } = await bootHub();
    const ids = Array.from({ length: CONVERSATION_LOOKUP_MAX_IDS + 5 }, (_, i) => 1000 + i);
    void hub.ensureWorkers(ids);
    await vi.waitFor(() => expect(api.calls.filter((c) => c.path === "/api/conversations/lookup")).toHaveLength(2));
    const batches = api.calls.filter((c) => c.path === "/api/conversations/lookup").map((c) => (c.query.get("workerIds") ?? "").split(",").map(Number));
    expect(batches.map((b) => b.length)).toEqual([CONVERSATION_LOOKUP_MAX_IDS, 5]);
    expect(batches.flat()).toEqual(ids);
    void hub.ensureWorkers(ids);
    expect(api.calls.filter((c) => c.path === "/api/conversations/lookup")).toHaveLength(2);
    hub.dispose();
  });
});

describe("DevicesStore（zustand store 驱动）", () => {
  it.each(["routed", "discovered"] as const)("invalidates only the updated project on a %s device", async (source) => {
    const remote: DeviceInfo = { id: REMOTE, name: "Remote", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };
    installFakeWebSocket();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input) === "/api/devices" ? { devices: [remote] } : makeSnapshot({ seq: 10 })),
    ));
    const qc = new QueryClient();
    const remoteHistory = completedWorkKey(REMOTE, 1);
    const otherProject = completedWorkKey(REMOTE, 2);
    const localHistory = completedWorkKey(LOCAL_DEVICE, 1);
    for (const key of [remoteHistory, otherProject, localHistory]) qc.setQueryData(key, { graphs: [], hasMore: false });

    const store = new DevicesStore(undefined, source === "routed" ? REMOTE : undefined, undefined, qc);
    try {
      store.start();
      await vi.waitFor(() => expect(socketsFor(REMOTE)).toHaveLength(1));
      const socket = socketsFor(REMOTE)[0]!;
      socket.open();
      socket.push({
        seq: 11,
        type: "task_graph.updated",
        data: {
          graph: {
            id: 7, projectId: 1, pmId: 1, conversationId: 1, title: "Release", status: "completed",
            nodes: [], edges: [], originMsgId: null, createdAt: 1, updatedAt: 3, completedAt: 2, readySince: null,
          },
        },
      });
      await vi.waitFor(() => expect(qc.getQueryState(remoteHistory)?.isInvalidated).toBe(true));
      expect(qc.getQueryState(otherProject)?.isInvalidated).toBe(false);
      expect(qc.getQueryState(localHistory)?.isInvalidated).toBe(false);
    } finally {
      store.dispose();
      qc.clear();
    }
  });

  it("管理本机与远端设备列表，setDevices 增删远端 DeviceHub 并通过 zustand store 推送快照", () => {
    const store = new DevicesStore((key) => (key === LOCAL_DEVICE ? localClient : createClient(key)));
    const snapshots: number[] = [];
    const unsub = store.subscribe((snap) => snapshots.push(snap.devices.length));

    expect(store.getSnapshot().devices).toHaveLength(1);
    expect(store.store.getState()).toBe(store.getSnapshot());

    const remoteId = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
    store.setDevices([
      { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null },
      { id: remoteId, name: "东京", platform: "linux", self: false, online: true, link: "relay", fingerprint: null },
    ]);

    expect(store.getSnapshot().devices).toHaveLength(2);
    expect(store.hub(remoteId).key).toBe(remoteId);
    expect(snapshots).toEqual([2]);

    store.setDevices([{ id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null }]);
    expect(store.getSnapshot().devices).toHaveLength(1);
    expect(snapshots).toEqual([2, 1]);

    unsub();
    store.dispose();
  });

  it("网址里带了设备编号：这台的快照和设备清单一起拉，不等清单回来；清单里有它就接着用，没有就关掉", async () => {
    const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";
    const OTHER = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const mac = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
    const tokyo = { id: TOKYO, name: "东京", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };
    installFakeWebSocket();
    const paths: string[] = [];
    let releaseList: (devices: unknown[]) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input), "http://127.0.0.1:1").pathname;
        paths.push(path);
        if (path === "/api/devices") return new Promise<Response>((resolve) => (releaseList = (devices) => resolve(Response.json({ devices }))));
        if (path.endsWith("/api/state")) return Response.json(makeSnapshot());
        return Response.json({ error: "not found" }, { status: 404 });
      }),
    );

    const store = new DevicesStore(undefined, TOKYO);
    store.start();
    await vi.waitFor(() => expect(paths).toContain(`/d/${TOKYO}/api/state`));
    expect(paths).toContain("/api/devices");
    // 清单还没回来：界面里还只有本机
    expect(store.getSnapshot().listed).toBe(false);
    expect(store.getSnapshot().devices.map((d) => d.key)).toEqual([LOCAL_DEVICE]);

    releaseList([mac, tokyo]);
    await vi.waitFor(() => expect(store.getSnapshot().devices.map((d) => d.key)).toEqual([LOCAL_DEVICE, TOKYO]));
    expect(store.getSnapshot().devices[1]!.state.phase).toBe("ready");
    expect(paths.filter((p) => p === `/d/${TOKYO}/api/state`)).toHaveLength(1);
    store.dispose();

    // 网址里的设备不在清单里（已经移除了）：清单回来就关掉，不留在表里
    paths.length = 0;
    const gone = new DevicesStore(undefined, OTHER);
    gone.start();
    await vi.waitFor(() => expect(paths).toContain(`/d/${OTHER}/api/state`));
    releaseList([mac, tokyo]);
    await vi.waitFor(() => expect(gone.getSnapshot().listed).toBe(true));
    expect(gone.getSnapshot().devices.map((d) => d.key)).toEqual([LOCAL_DEVICE, TOKYO]);
    expect(gone.hub(OTHER).key).toBe(LOCAL_DEVICE);
    gone.dispose();
  });

  it("DevicesStore 引用稳定：online、link 没变时不换 DeviceInfo、DeviceView 和 devices 数组引用", () => {
    installFakeWebSocket();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeSnapshot())));
    const store = new DevicesStore();
    const mac = () => ({ id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Mac", platform: "darwin", self: true, online: true, link: "local" as const, fingerprint: null });
    const tokyo = (link: "lan" | "relay" = "relay", online = true) => ({
      id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f",
      name: "东京",
      platform: "linux",
      self: false,
      online,
      link,
      fingerprint: null,
    });

    store.setDevices([mac(), tokyo("relay", true)]);
    const first = store.getSnapshot();

    store.setDevices([mac(), tokyo("relay", true)]);
    const second = store.getSnapshot();
    expect(second.devices).toBe(first.devices);
    expect(second.devices[0]).toBe(first.devices[0]);
    expect(second.devices[1]).toBe(first.devices[1]);
    expect(second.devices[1]!.info).toBe(first.devices[1]!.info);

    store.setDevices([mac(), tokyo("lan", true)]);
    const third = store.getSnapshot();
    expect(third.devices).not.toBe(second.devices);
    expect(third.devices[0]).toBe(second.devices[0]);
    expect(third.devices[1]).not.toBe(second.devices[1]);
    expect(third.devices[1]!.info.link).toBe("lan");

    store.dispose();
  });

  it("account.updated 穿过 parseServerMessage 刷新本地账号查询与 DevicesStore 设备清单，并丢弃乱序的旧列表响应", async () => {
    installFakeWebSocket();
    const mac: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
    const tokyo: DeviceInfo = { id: REMOTE, name: "东京", platform: "linux", self: false, online: true, link: "relay", fingerprint: null };
    let devicesList: DeviceInfo[] = [mac];
    let pendingList: ((devices: typeof devicesList) => void) | null = null;
    let holdNextDevices = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input), "http://127.0.0.1:1").pathname;
        if (path === "/api/devices") {
          if (holdNextDevices) {
            holdNextDevices = false;
            return new Promise<Response>((resolve) => {
              pendingList = (devices) => resolve(Response.json({ devices }));
            });
          }
          return Response.json({ devices: devicesList });
        }
        if (path.endsWith("/api/state")) return Response.json(makeSnapshot({ seq: 5, bootId: BOOT_A }));
        return Response.json({ error: "not found" }, { status: 404 });
      }),
    );

    queryClient.setQueryData(ACCOUNT_QUERY_KEY, { state: "signed_out", lastError: null });
    const store = new DevicesStore();
    store.start();
    await vi.waitFor(() => expect(store.getSnapshot().listed).toBe(true));
    await vi.waitFor(() => expect(socketsFor(null)).toHaveLength(1));
    socketsFor(null).at(-1)!.open();

    // 1) Hold an older refresh in flight, then push account.updated so a newer refresh starts and wins.
    holdNextDevices = true;
    const staleRefresh = store.refresh();
    await vi.waitFor(() => expect(pendingList).not.toBeNull());
    devicesList = [mac, tokyo];
    socketsFor(null).at(-1)!.push({ type: "account.updated" });
    await vi.waitFor(() => expect(store.getSnapshot().devices.map((d) => d.key)).toEqual([LOCAL_DEVICE, REMOTE]));
    expect(queryClient.getQueryState(ACCOUNT_QUERY_KEY)?.isInvalidated).toBe(true);

    // Resolving the older in-flight /api/devices response must not revert the newer device list.
    pendingList!([mac]);
    await staleRefresh;
    expect(store.getSnapshot().devices.map((d) => d.key)).toEqual([LOCAL_DEVICE, REMOTE]);

    // 2) Reconnecting the local stream also invalidates account and refreshes devices in case an account.updated frame was missed while offline.
    await vi.waitFor(() => expect(socketsFor(REMOTE)).toHaveLength(1));
    socketsFor(REMOTE).at(-1)!.open();
    queryClient.setQueryData(ACCOUNT_QUERY_KEY, { state: "signed_out", lastError: null });
    devicesList = [mac, { ...tokyo, name: "东京新机" }];
    socketsFor(null).at(-1)!.drop();
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(socketsFor(null)).toHaveLength(2));
    socketsFor(null).at(-1)!.open();
    await vi.waitFor(() => expect(store.getSnapshot().devices[1]?.info.name).toBe("东京新机"));
    expect(queryClient.getQueryState(ACCOUNT_QUERY_KEY)?.isInvalidated).toBe(true);

    store.dispose();
  });

  it("DeviceHub 按帧合并 WebSocket 突发变更：单帧超过次数/预算后延后到下一 rAF 一次通知", async () => {
    installFakeWebSocket();
    const rafQueue: Array<() => void> = [];
    let rafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafId++;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const scripted = scriptedClient(null);
    const onChange = vi.fn();
    const hub = new DeviceHub(LOCAL_DEVICE, scripted.client, onChange);
    hub.start();
    scripted.requests[0]!.resolve(makeSnapshot({ seq: 1, bootId: BOOT_A }));
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
    socketsFor(null).at(-1)!.open();

    // Flush frameResetRaf queued by start/snapshot if any before counting burst calls
    while (rafQueue.length > 0) rafQueue.shift()!();
    onChange.mockClear();

    const ws = socketsFor(null).at(-1)!;
    const total = WS_BURST_FRAME_LIMIT + 6;
    for (let i = 1; i <= total; i++) {
      ws.push(healthChange(1 + i, makeHealth({ lastError: `err-${i}` })));
    }
    expect(onChange.mock.calls.length).toBeLessThanOrEqual(WS_BURST_FRAME_LIMIT);
    expect(hub.state.health.at(-1)?.lastError).toBe(`err-${total}`);

    const beforeFlush = onChange.mock.calls.length;
    while (rafQueue.length > 0) rafQueue.shift()!();
    expect(onChange.mock.calls.length).toBeGreaterThan(beforeFlush);

    // Budget exceeded on first commit coalesces remaining changes within the frame
    let nowStep = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowStep);
    onChange.mockImplementation(() => {
      nowStep += WS_FRAME_BUDGET_MS + 2;
    });
    onChange.mockClear();
    ws.push(healthChange(100, makeHealth({ lastError: "budget-1" })));
    ws.push(healthChange(101, makeHealth({ lastError: "budget-2" })));
    ws.push(healthChange(102, makeHealth({ lastError: "budget-3" })));
    expect(onChange).toHaveBeenCalledTimes(1);
    while (rafQueue.length > 0) rafQueue.shift()!();
    expect(onChange).toHaveBeenCalledTimes(2);

    nowSpy.mockRestore();
    hub.dispose();
  });

  it("隐藏页面（visibilityState === 'hidden'）rAF 挂起时，连续推送超过 WS_BURST_FRAME_LIMIT 条变更仍正常触发 onChange 与后台通知", async () => {
    const T0 = 1_000_000;
    installFakeWebSocket();
    installFakeNotification("granted");
    localStorage.clear();
    document.title = PRODUCT_NAME;
    setForeground(false);

    const rafQueue: Array<() => void> = [];
    let rafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafId++;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const scripted = scriptedClient(null);
    let onChangeCalls = 0;
    let rerenderReminders: ((props: { state: DeviceHub["state"] }) => void) | null = null;
    const hub = new DeviceHub(LOCAL_DEVICE, scripted.client, () => {
      onChangeCalls++;
      rerenderReminders?.({ state: hub.state });
    });
    hub.start();
    scripted.requests[0]!.resolve(
      makeSnapshot({
        seq: 1,
        bootId: BOOT_A,
        pms: [makePm({ id: 1, name: "小林" })],
        conversations: [
          makeConvSnapshot([makeUserMessage({ id: 1, conversationId: 1, createdAt: T0 - 5_000 })], {
            conversation: { id: 1, pmId: 1, title: "小林" },
          }),
          makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30 }) }),
        ],
        sessions: [
          makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "working" }),
          makeSession({ sessionId: 3, conversationId: 30, activity: "working" }),
        ],
      }),
    );
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
    socketsFor(null).at(-1)!.open();

    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { rerender } = renderHook(
      ({ state }) => useDeviceReminders([{ key: LOCAL_DEVICE, name: "本机", state }], null, () => {}),
      { initialProps: { state: hub.state } },
    );
    rerenderReminders = rerender;

    onChangeCalls = 0;
    const ws = socketsFor(null).at(-1)!;
    const burstCount = WS_BURST_FRAME_LIMIT + 3;
    let seq = 1;
    for (let i = 1; i <= burstCount; i++) {
      ws.push(
        sessionChange(
          ++seq,
          makeSession({ sessionId: 3, conversationId: 30, activity: "working", currentTool: `tool-${i}`, lastEventAt: T0 + i }),
        ),
      );
    }
    ws.push(messageChange(++seq, "message.created", makeMessage({ id: 2, conversationId: 1, text: "已处理完", createdAt: T0 + 100 })));
    ws.push(sessionChange(++seq, makeSession({ sessionId: 3, conversationId: 30, activity: "idle", lastEventAt: T0 + 101 })));
    ws.push(sessionChange(++seq, makeSession({ sessionId: 1, conversationId: 1, pmId: 1, activity: "idle", lastEventAt: T0 + 102 })));

    expect(rafQueue).toHaveLength(0);
    expect(onChangeCalls).toBe(burstCount + 3);

    act(() => {
      vi.advanceTimersByTime(WAITING_SETTLE_MS);
    });
    expect(FakeNotification.instances).toHaveLength(1);
    expect(document.title).toBe(`(1) ${PRODUCT_NAME}`);

    hub.dispose();
  });

  it("可见态突发排队 notifyRaf 后切到隐藏态，visibilitychange 立即冲刷挂起通知并继续即时通知", async () => {
    installFakeWebSocket();
    setForeground(true);

    const rafQueue: Array<() => void> = [];
    let rafId = 1;
    const cancelled = new Set<number>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = rafId++;
      rafQueue.push(() => {
        if (!cancelled.has(id)) cb(0);
      });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      cancelled.add(id);
    });

    const scripted = scriptedClient(null);
    const onChange = vi.fn();
    const hub = new DeviceHub(LOCAL_DEVICE, scripted.client, onChange);
    hub.start();
    scripted.requests[0]!.resolve(makeSnapshot({ seq: 1, bootId: BOOT_A }));
    await vi.waitFor(() => expect(hub.state.phase).toBe("ready"));
    socketsFor(null).at(-1)!.open();

    while (rafQueue.length > 0) rafQueue.shift()!();
    onChange.mockClear();

    const ws = socketsFor(null).at(-1)!;
    for (let i = 1; i <= WS_BURST_FRAME_LIMIT + 2; i++) {
      ws.push(healthChange(1 + i, makeHealth({ lastError: `visible-${i}` })));
    }
    expect(onChange).toHaveBeenCalledTimes(WS_BURST_FRAME_LIMIT);
    expect(rafQueue.length).toBeGreaterThan(0);

    setForeground(false);
    expect(onChange).toHaveBeenCalledTimes(WS_BURST_FRAME_LIMIT + 1);

    ws.push(healthChange(100, makeHealth({ lastError: "hidden-after" })));
    expect(onChange).toHaveBeenCalledTimes(WS_BURST_FRAME_LIMIT + 2);
    expect(hub.state.health.at(-1)?.lastError).toBe("hidden-after");

    hub.dispose();
  });
});
