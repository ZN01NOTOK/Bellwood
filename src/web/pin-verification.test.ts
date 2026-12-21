import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { SLOW_API_REQUEST_TIMEOUT_MS, WS_HEARTBEAT_TEXT, type StateSnapshot } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { DesktopPins } from "./desktop-pins.ts";
import { DeviceHub } from "./device-hub.ts";
import { placeholderSelf, type DeviceView } from "./devices.ts";
import { PIN_SYNC_DELAY_MS } from "./limits.ts";
import { changeOf, FakeWebSocket, installFakeWebSocket, makePm, makeSnapshot, OTHER_BOOT_ID, TEST_BOOT_ID } from "./test-utils.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function pendingRead() {
  let resolve!: (snapshot: StateSnapshot) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<StateSnapshot>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function fixture(kind: string) {
  vi.useFakeTimers();
  installFakeWebSocket();
  const base = makeSnapshot({ pms: [makePm({ pinnedAt: null }), makePm({ id: 2 })] });
  const read = pendingRead();
  const fetchState = vi.fn<typeof localClient.fetchState>().mockResolvedValueOnce(base).mockReturnValue(read.promise);
  const putPmPin = vi.fn<typeof localClient.putPmPin>();
  const pm = makePm({ pinnedAt: 20 });
  if (kind === "unknown") putPmPin.mockRejectedValueOnce(new Error("lost"));
  else putPmPin.mockResolvedValueOnce(kind === "legacy" ? { pm } : { pm, seq: 12, bootId: TEST_BOOT_ID });
  const hub = new DeviceHub("", { ...localClient, fetchState, putPmPin }, () => {});
  let current = hub;
  const pins = new DesktopPins(() => current);
  const replace = (device: DeviceHub) => { current = device; };
  onTestFinished(() => { pins.dispose(); hub.dispose(); });
  const devices = (): DeviceView[] => [{ key: "", info: placeholderSelf("linux"), lastOnlineAt: 1, status: "online", state: current.state }];
  const reconcile = () => pins.reconcile(devices());
  hub.start();
  await Promise.resolve();
  const ws = FakeWebSocket.last;
  ws.open();
  expect(pins.toggle(devices(), "", 1, true)).toBe(true);
  await Promise.resolve();
  vi.advanceTimersByTime(PIN_SYNC_DELAY_MS);
  reconcile();
  await Promise.resolve();
  expect(fetchState).toHaveBeenCalledTimes(2);
  return { hub, pins, ws, read, base, fetchState, putPmPin, reconcile, devices, replace };
}

for (const kind of ["lag", "legacy", "unknown"]) {
  it.each(["failed", "pending"])("keeps live writes and events during %s verification of " + kind, async outcome => {
    const { hub, pins, ws, read, fetchState, putPmPin, reconcile, devices } = await fixture(kind);
    if (outcome === "failed") read.reject(new Error("unavailable"));
    await Promise.resolve();
    expect(hub.state.connection).toBe("open");
    const other = makePm({ id: 2, name: "Renamed" });
    ws.push(changeOf(11, "pm.updated", { pm: other }));
    expect(hub.state.pms[1]?.name).toBe("Renamed");
    putPmPin.mockReturnValueOnce(new Promise(() => {}));
    expect(pins.toggle(devices(), "", 2, true)).toBe(true);
    expect(putPmPin).toHaveBeenCalledTimes(2);
    reconcile();
    for (let i = 0; i < 6; i++) {
      ws.push(WS_HEARTBEAT_TEXT);
      await vi.advanceTimersByTimeAsync(SLOW_API_REQUEST_TIMEOUT_MS / 2);
      reconcile();
    }
    expect(fetchState).toHaveBeenCalledTimes(2);
    if (outcome === "pending") expect(fetchState.mock.calls[1]![0]?.aborted).toBe(true);
    ws.push(changeOf(12, "pm.updated", { pm: makePm({ pinnedAt: 20 }) }));
    reconcile();
    expect(hub.state.seq).toBe(12);
    expect(pins.store.getState().pins.has("/1")).toBe(false);
    expect(pins.toggle(devices(), "", 1, false)).toBe(true);
  });
}

it.each([11, 12])("uses live sequence 12 to cover a post-write snapshot at %i without replacing it", async seq => {
  const { ws, hub, pins, base, read, reconcile, fetchState } = await fixture("legacy");
  const rev = hub.state.snapshotRev;
  ws.push(changeOf(11, "pm.updated", { pm: makePm({ pinnedAt: 20 }) }));
  ws.push(changeOf(12, "pm.updated", { pm: makePm({ name: "Remote", pinnedAt: null }) }));
  reconcile();
  expect(pins.store.getState().pins.size).toBe(1);
  read.resolve({ ...base, seq, pms: [makePm({ pinnedAt: 20 })] });
  await Promise.resolve();
  reconcile();
  expect(hub.state.seq).toBe(12);
  expect(hub.state.snapshotRev).toBe(rev);
  expect(hub.state.pms[0]).toMatchObject({ name: "Remote", pinnedAt: null });
  expect(pins.store.getState().pins.size).toBe(0);
  expect(fetchState).toHaveBeenCalledTimes(2);
});

it("hands an interrupted check to a real resync, keeping its buffer and retry independent", async () => {
  const { ws, hub, pins, base, read, reconcile, fetchState } = await fixture("unknown");
  const recovery = pendingRead();
  fetchState.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(recovery.promise);
  ws.push({ type: "resync" });
  ws.push(changeOf(13, "pm.updated", { pm: makePm({ name: "Buffered" }) }));
  expect(fetchState.mock.calls[1]![0]?.aborted).toBe(true);
  read.resolve({ ...base, seq: 99 });
  await vi.advanceTimersByTimeAsync(0);
  expect(hub.state.connection).toBe("reconnecting");
  expect(hub.state.seq).toBe(10);
  ws.push(WS_HEARTBEAT_TEXT);
  await vi.advanceTimersByTimeAsync(SLOW_API_REQUEST_TIMEOUT_MS / 2);
  ws.push(WS_HEARTBEAT_TEXT);
  await vi.advanceTimersByTimeAsync(SLOW_API_REQUEST_TIMEOUT_MS / 2);
  expect(pins.store.getState().pins.size).toBe(0);
  expect(fetchState).toHaveBeenCalledTimes(4);
  expect(fetchState.mock.calls[3]![0]?.aborted).toBe(false);
  recovery.resolve({ ...base, seq: 12 });
  await Promise.resolve();
  reconcile();
  expect(hub.state.connection).toBe("open");
  expect(hub.state.seq).toBe(13);
  expect(hub.state.pms[0]?.name).toBe("Buffered");
});

it("checks again after a socket drop and ignores the retired request across a reboot", async () => {
  const { ws, hub, pins, base, read, reconcile, fetchState } = await fixture("legacy");
  const next = pendingRead();
  fetchState.mockReturnValueOnce(next.promise);
  ws.drop();
  expect(fetchState.mock.calls[1]![0]?.aborted).toBe(true);
  expect(hub.state.connection).toBe("reconnecting");
  vi.advanceTimersByTime(1000);
  FakeWebSocket.last.open();
  reconcile();
  expect(fetchState).toHaveBeenCalledTimes(3);
  next.resolve({ ...base, seq: 0, bootId: OTHER_BOOT_ID });
  await Promise.resolve();
  expect(FakeWebSocket.last.since).toBe(`${OTHER_BOOT_ID}:0`);
  FakeWebSocket.last.open();
  read.resolve({ ...base, seq: 12 });
  await Promise.resolve();
  reconcile();
  expect(hub.state.bootId).toBe(OTHER_BOOT_ID);
  expect(hub.state.seq).toBe(0);
  expect(pins.store.getState().pins.size).toBe(0);
  expect(fetchState).toHaveBeenCalledTimes(3);
});

it("queues a later legacy write behind an older read and cancels the final read on disposal", async () => {
  const { hub, pins, base, read, reconcile, fetchState, putPmPin, devices } = await fixture("legacy");
  const next = pendingRead();
  fetchState.mockReturnValueOnce(next.promise);
  putPmPin.mockResolvedValueOnce({ pm: makePm({ id: 2, pinnedAt: 25 }) });
  expect(pins.toggle(devices(), "", 2, true)).toBe(true);
  await Promise.resolve();
  reconcile();
  expect(fetchState).toHaveBeenCalledTimes(2);
  read.resolve({ ...base, seq: 11 });
  await Promise.resolve();
  reconcile();
  expect([...pins.store.getState().pins.keys()]).toEqual(["/2"]);
  expect(fetchState).toHaveBeenCalledTimes(3);
  pins.dispose();
  expect(fetchState.mock.calls[2]![0]?.aborted).toBe(true);
  next.resolve({ ...base, seq: 15 });
  await Promise.resolve();
  expect(hub.state.seq).toBe(11);
});

it("still invalidates the device when verification loses authorization", async () => {
  const { hub, pins, read } = await fixture("lag");
  read.reject(new ApiError(401, { code: "unauthorized", text: "", raw: "" }));
  await Promise.resolve();
  expect(hub.state.phase).toBe("unauthorized");
  expect(pins.store.getState().pins.size).toBe(0);
});

it("retires a stalled read once its ACK arrives and starts the queued project's own read", async () => {
  const { ws, hub, pins, base, read, reconcile, fetchState, putPmPin, devices } = await fixture("lag");
  const next = pendingRead();
  fetchState.mockReturnValueOnce(next.promise);
  putPmPin.mockResolvedValueOnce({ pm: makePm({ id: 2, pinnedAt: 25 }) });
  expect(pins.toggle(devices(), "", 2, true)).toBe(true);
  await Promise.resolve();
  reconcile();
  expect(fetchState).toHaveBeenCalledTimes(2);
  ws.push(changeOf(12, "pm.updated", { pm: makePm({ pinnedAt: 20 }) }));
  reconcile();
  expect(fetchState.mock.calls[1]![0]?.aborted).toBe(true);
  expect(fetchState).toHaveBeenCalledTimes(3);
  read.resolve({ ...base, seq: 99 });
  next.resolve({ ...base, seq: 13 });
  await Promise.resolve();
  reconcile();
  expect(hub.state.seq).toBe(13);
  expect(pins.store.getState().pins.size).toBe(0);
});

it("ignores a verification returned after device removal even if the replacement has the same boot and key", async () => {
  const { hub, pins, read, base, fetchState, devices, replace, reconcile } = await fixture("unknown");
  const replacement = new DeviceHub(hub.key, localClient, () => {});
  replacement.state = hub.state;
  expect(pins.placements(pins.store.getState().pins, devices()).size).toBe(1);
  replace(replacement);
  expect(pins.placements(pins.store.getState().pins, devices()).size).toBe(0);
  reconcile();
  hub.dispose();
  expect(fetchState.mock.calls[1]![0]?.aborted).toBe(true);
  read.resolve({ ...base, seq: 42 });
  await Promise.resolve();
  expect(hub.state.seq).toBe(10);
  expect(pins.store.getState().pins.size).toBe(0);
  expect(pins.store.getState().notice).toBeNull();
});

it("replays unsequenced stream text on a fresh subscription when verification advances the ledger", async () => {
  const { ws, hub, read, base } = await fixture("lag");
  ws.push({ type: "session.stream", conversationId: 1, sessionId: 1, streamSeq: 1, mode: "reset", delta: "live" });
  expect(hub.streams.getSnapshot(1).text).toBe("live");
  read.resolve({ ...base, seq: 12 });
  await Promise.resolve();
  expect(ws.closedByClient).toBe(true);
  expect(FakeWebSocket.last.since).toBe(`${TEST_BOOT_ID}:12`);
  FakeWebSocket.last.open();
  FakeWebSocket.last.push({ type: "session.stream", conversationId: 1, sessionId: 1, streamSeq: 2, mode: "reset", delta: "live text" });
  expect(hub.streams.getSnapshot(1).text).toBe("live text");
});
