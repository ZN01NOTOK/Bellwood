import { expect, it, onTestFinished, vi } from "vitest";
import { localClient } from "./client.ts";
import { DesktopPins } from "./desktop-pins.ts";
import { DeviceHub } from "./device-hub.ts";
import { placeholderSelf, type DeviceView } from "./devices.ts";
import { changeOf, FakeWebSocket, installFakeWebSocket, makeConvSnapshot, makeMessage, makePm, makeSnapshot, TEST_BOOT_ID } from "./test-utils.ts";

it("keeps Alpha's older page and persona event while Beta's pin receipt leads the stream", async () => {
  vi.useFakeTimers();
  installFakeWebSocket();
  const alpha = makePm({ name: "Alpha" });
  const beta = makePm({ id: 2, name: "Beta", pinnedAt: null });
  const pm = { ...beta, pinnedAt: 20 };
  const base = makeSnapshot({
    pms: [alpha, beta], conversations: [makeConvSnapshot([makeMessage({ id: 8 })], { hasMore: true })],
  });
  const fetchState = vi.fn<typeof localClient.fetchState>().mockResolvedValueOnce(base)
    .mockResolvedValue({ ...base, seq: 12, pms: [alpha, pm] });
  const hub = new DeviceHub("", {
    ...localClient, fetchState,
    fetchOlderMessages: async () => ({ messages: [makeMessage({ id: 7 })], hasMore: false, turns: [] }),
    putPmPin: async () => ({ pm, bootId: TEST_BOOT_ID, seq: 12 }),
  }, () => {});
  const pins = new DesktopPins(() => hub);
  onTestFinished(() => { pins.dispose(); hub.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  const devices = (): DeviceView[] => [{ key: "", info: placeholderSelf("linux"), lastOnlineAt: 1, status: "online", state: hub.state }];
  hub.start();
  await Promise.resolve();
  const ws = FakeWebSocket.last;
  ws.open();
  await hub.loadOlder(1);
  const ids = () => hub.state.conversations[1]?.messages.map(m => m.id);
  expect(ids()).toEqual([7, 8]);
  expect(fetchState).toHaveBeenCalledOnce();
  expect(pins.toggle(devices(), "", 2, true)).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  pins.reconcile(devices());
  await Promise.resolve();
  expect.soft(ids()).toEqual([7, 8]);
  expect.soft(hub.state.olderLoaded?.[1]).toBe(true);
  expect.soft(fetchState).toHaveBeenCalledOnce();
  expect.soft(hub.state.seq).toBe(10);
  ws.push(changeOf(11, "pm.updated", { pm: alpha }));
  expect.soft(hub.state.personaRev[1]).toBe(1);
  ws.push(changeOf(12, "pm.updated", { pm }));
  pins.reconcile(devices());
  expect(hub.state.seq).toBe(12);
  expect(pins.store.getState().pins.size).toBe(0);
  expect(ids()).toEqual([7, 8]);
});
