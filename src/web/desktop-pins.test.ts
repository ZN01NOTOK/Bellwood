import { afterEach, expect, it, vi } from "vitest";
import { SLOW_API_REQUEST_TIMEOUT_MS, type PmPinResponse } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { DesktopPins } from "./desktop-pins.ts";
import { DeviceHub } from "./device-hub.ts";
import { placeholderSelf, type DeviceView } from "./devices.ts";
import { initialState, type HubState } from "./state.ts";
import { makePm, OTHER_BOOT_ID, TEST_BOOT_ID } from "./test-utils.ts";

afterEach(() => { vi.useRealTimers(); });

function setup(pinnedAt: number | null = null) {
  const put = vi.fn<typeof localClient.putPmPin>();
  const hub = new DeviceHub("", { ...localClient, putPmPin: put }, () => {});
  hub.state = { ...initialState, connection: "open", phase: "ready", pms: [makePm({ pinnedAt })], bootId: TEST_BOOT_ID };
  const snapshot = vi.spyOn(hub.client, "fetchState");
  const devices = (state: HubState = hub.state): DeviceView[] => [
    { key: "", info: placeholderSelf("linux"), lastOnlineAt: 0, status: "online", state },
  ];
  const pins = new DesktopPins(() => hub);
  const toggle = (target: boolean) => pins.toggle(devices(), "", 1, target);
  const view = (state = hub.state) => {
    const placement = pins.placements(pins.store.getState().pins, devices(state)).get("")?.get(1);
    pins.reconcile(devices(state));
    return placement?.pinned ?? (state.pms[0]?.pinnedAt != null);
  };
  return { hub, put, snapshot, pins, toggle, view };
}

function response(seq: number, pinnedAt: number | null): PmPinResponse {
  return { bootId: TEST_BOOT_ID, seq, pm: makePm({ pinnedAt }) };
}

function* timelines() {
  for (const pin of [false, true]) {
    for (let count = 0; count <= 2; count++) {
      for (let local = 0; local <= count; local++) {
        for (let mask = 0; mask < 2 ** count; mask++) {
          const writes = Array.from({ length: count }, (_, i) => !!(mask & (1 << i)));
          writes.splice(local, 0, pin);
          const initial = pin ? null : 10;
          let at = initial;
          const events: PmPinResponse[] = [];
          let ack = response(0, at);
          writes.forEach((target, i) => {
            if (target !== (at !== null)) {
              at = target ? 20 + i : null;
              events.push(response(events.length + 1, at));
            }
            if (i === local) ack = response(events.length, at);
          });
          for (let pos = 0; pos <= events.length; pos++) {
            const order: (PmPinResponse | null)[] = [...events];
            order.splice(pos, 0, null);
            yield { initial, pin, ack, order, final: at !== null };
          }
        }
      }
    }
  }
}

it("keeps the intended value through older frames and yields to subsequent writes in all 86 delivery orders", async () => {
  let count = 0;
  for (const { initial, pin, ack, order, final } of timelines()) {
    const { hub, pins, put, toggle, snapshot, view } = setup(initial);
    let resolve!: (response: PmPinResponse) => void;
    const pending = new Promise<PmPinResponse>(done => { resolve = done; });
    put.mockReturnValue(pending);
    expect(toggle(pin)).toBe(true);
    expect(toggle(!pin)).toBe(false);
    expect(put).toHaveBeenCalledOnce();
    expect(view()).toBe(pin);
    let received = false;
    for (const event of order) {
      if (event) hub.state = { ...hub.state, seq: event.seq!, pms: [event.pm] };
      else {
        resolve(ack);
        await pending;
        received = true;
      }
      expect(view()).toBe(received && hub.state.seq > ack.seq! ? hub.state.pms[0]?.pinnedAt != null : pin);
    }
    expect(view()).toBe(final);
    expect(snapshot).not.toHaveBeenCalled();
    expect(pins.store.getState().pins.size).toBe(0);
    pins.dispose();
    count++;
  }
  expect(count).toBe(86);
});

it.each([true, false])("reverses before the first frame arrives (second request rejected %s)", async rejected => {
  const { hub, pins, put, toggle, view } = setup();
  put.mockResolvedValueOnce(response(1, 20));
  toggle(true);
  await Promise.resolve();
  const stale = hub.state;
  expect(view()).toBe(true);
  if (rejected) put.mockRejectedValueOnce(new ApiError(409, { code: "conflict", text: "", raw: "" }));
  else put.mockResolvedValueOnce(response(2, null));
  expect(toggle(false)).toBe(true);
  expect(view()).toBe(false);
  await Promise.resolve();
  hub.state = { ...hub.state, seq: 1, pms: [makePm({ pinnedAt: 20 })] };
  expect(view(stale)).toBe(rejected);
  expect(view()).toBe(rejected);
  if (!rejected) hub.state = { ...hub.state, seq: 2, pms: [makePm({ pinnedAt: null })] };
  expect(view()).toBe(rejected);
  expect(!!pins.store.getState().notice).toBe(rejected);
  expect(pins.store.getState().pins.size).toBe(0);
});

it.each(["restart", "archive", "delete", "unauthorized", "dispose"])("ignores a late PUT after %s", async kind => {
  const { hub, put, toggle, view, pins } = setup();
  const before = hub.state;
  put.mockResolvedValue(response(12, 20));
  toggle(true);
  if (kind === "restart") hub.state = { ...before, bootId: OTHER_BOOT_ID };
  if (kind === "archive") hub.state = { ...before, pms: [makePm({ archivedAt: 1 })] };
  if (kind === "delete") hub.state = { ...before, pms: [] };
  if (kind === "unauthorized") hub.state = { ...before, phase: "unauthorized" };
  if (kind === "dispose") pins.dispose();
  if (kind !== "restart") hub.state = before;
  await Promise.resolve();
  expect(view()).toBe(false);
  expect(pins.store.getState().pins.size).toBe(0);
});

it("never sends a removed peer request to the local fallback or applies a reply to a replacement hub", async () => {
  const put = vi.fn<typeof localClient.putPmPin>().mockResolvedValue(response(11, 30));
  const create = (key: string) => {
    const hub = new DeviceHub(key, { ...localClient, putPmPin: put }, () => {});
    hub.state = { ...initialState, phase: "ready", connection: "open", bootId: TEST_BOOT_ID, pms: [makePm()] };
    return hub;
  };
  let target = create("peer");
  const pins = new DesktopPins(() => target);
  const device: DeviceView = { key: "peer", info: placeholderSelf("linux"), state: target.state, status: "online", lastOnlineAt: 0 };
  expect(pins.toggle([device], "peer", 1, true)).toBe(true);
  target = create("");
  expect(pins.toggle([device], "peer", 1, true)).toBe(false);
  target = create("peer");
  await Promise.resolve();
  expect(put).toHaveBeenCalledOnce();
  expect(pins.placements(pins.store.getState().pins, [device]).size).toBe(0);
  pins.reconcile([device]);
  expect(pins.store.getState().pins.size).toBe(0);
  pins.dispose();
});

it.each([11, 12])("retains ACK 11 without a timer until displayed sequence %i", async seq => {
  vi.useFakeTimers();
  const { hub, put, toggle, view, snapshot, pins } = setup();
  hub.state = { ...hub.state, seq: 10 };
  put.mockResolvedValueOnce(response(11, 20));
  expect(toggle(true)).toBe(true);
  await Promise.resolve();
  expect(view()).toBe(true);
  expect(snapshot).not.toHaveBeenCalled();
  vi.advanceTimersByTime(SLOW_API_REQUEST_TIMEOUT_MS);
  expect(view()).toBe(true);
  expect(pins.store.getState().notice).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(snapshot).not.toHaveBeenCalled();
  hub.state = { ...hub.state, seq, pms: [makePm({ pinnedAt: seq === 11 ? 20 : null })] };
  expect(view()).toBe(seq === 11);
  expect(pins.store.getState().notice).toBeNull();
  expect(pins.store.getState().pins.size).toBe(0);
});

it.each(["rejected", "unknown"])("falls back to a saved receipt after a %s reversal and clears the error on retry", async kind => {
  vi.useFakeTimers();
  const { hub, put, toggle, view, snapshot, pins } = setup();
  hub.state = { ...hub.state, seq: 10 };
  put.mockResolvedValueOnce(response(11, 20));
  expect(toggle(true)).toBe(true);
  await Promise.resolve();
  vi.advanceTimersByTime(SLOW_API_REQUEST_TIMEOUT_MS);
  expect(view()).toBe(true);
  put.mockRejectedValueOnce(kind === "unknown" ? new Error("lost") : new ApiError(409, { code: "conflict", text: "", raw: "" }));
  expect(toggle(false)).toBe(true);
  expect(pins.store.getState().notice).toBeNull();
  expect(view()).toBe(false);
  await Promise.resolve();
  expect(view()).toBe(true);
  expect(pins.store.getState().notice?.text).toContain(kind === "unknown" ? "confirm" : "unpin");
  expect(vi.getTimerCount()).toBe(0);
  expect(snapshot).not.toHaveBeenCalled();
  put.mockResolvedValueOnce(response(12, null));
  expect(toggle(false)).toBe(true);
  expect(pins.store.getState().notice).toBeNull();
  await Promise.resolve();
  hub.state = { ...hub.state, seq: 11, pms: [makePm({ pinnedAt: 20 })] };
  expect(view()).toBe(false);
  hub.state = { ...hub.state, seq: 12, pms: [makePm({ pinnedAt: null })] };
  expect(view()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(pins.store.getState().pins.size).toBe(0);
});

it.each(["network", "timeout", "server", "malformed", "partial", "boot"])("unlocks after %s without retrying or reading state", async kind => {
  vi.useFakeTimers();
  const { put, toggle, view, snapshot, pins } = setup();
  const pm = makePm({ pinnedAt: 10 });
  if (kind === "network") put.mockRejectedValue(new Error("lost"));
  else if (kind === "server" || kind === "timeout") {
    put.mockRejectedValue(new ApiError(kind === "server" ? 503 : 408, { code: null, text: "", raw: "" }));
  } else if (kind === "malformed") put.mockResolvedValue({ pm: makePm({ id: 2 }) });
  else if (kind === "partial") put.mockResolvedValue({ pm, seq: 1 });
  else put.mockResolvedValue({ pm, seq: 1, bootId: OTHER_BOOT_ID });
  expect(toggle(true)).toBe(true);
  await Promise.resolve();
  expect(view()).toBe(false);
  expect(pins.store.getState().notice?.text).toContain("confirm");
  expect(pins.store.getState().pins.size).toBe(0);
  vi.advanceTimersByTime(SLOW_API_REQUEST_TIMEOUT_MS);
  expect(snapshot).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledOnce();
  expect(toggle(true)).toBe(true);
  pins.dispose();
});

it.each(["delayed", "reflected", "superseded"])("uses live placement for a %s legacy pin", async scenario => {
  const { hub, put, toggle, view, snapshot, pins } = setup();
  const pm = makePm({ pinnedAt: 10 });
  put.mockResolvedValue({ pm });
  toggle(true);
  const frame = (seq: number, pinnedAt: number | null) => {
    hub.state = { ...hub.state, seq, pms: [makePm({ pinnedAt })] };
    return view();
  };
  if (scenario !== "delayed") expect(frame(1, 10)).toBe(true);
  if (scenario === "superseded") expect(frame(2, null)).toBe(true);
  await Promise.resolve();
  expect(view()).toBe(scenario === "reflected");
  expect(pins.store.getState().pins.size).toBe(0);
  const saved = scenario === "reflected" ? null : { id: "/1", severity: "info", text: `Pin change saved for ${pm.name}.` };
  expect(pins.store.getState().notice).toEqual(saved);
  if (scenario === "delayed") expect(frame(1, 10)).toBe(true);
  expect(frame(hub.state.seq + 1, null)).toBe(false);
  expect(pins.store.getState().notice).toEqual(saved);
  pins.dismiss();
  expect(pins.store.getState().notice).toBeNull();
  expect(snapshot).not.toHaveBeenCalled();
});

it.each([409, 503])("prefers a newer live change over the previous receipt on %i", async status => {
  const { hub, put, toggle, view, pins } = setup();
  put.mockResolvedValueOnce(response(11, 20));
  toggle(true);
  await Promise.resolve();
  expect(view()).toBe(true);
  put.mockRejectedValueOnce(new ApiError(status, { code: null, text: "", raw: "" }));
  expect(toggle(false)).toBe(true);
  hub.state = { ...hub.state, seq: 12, pms: [makePm({ pinnedAt: null })] };
  await Promise.resolve();
  expect(view()).toBe(false);
  expect(pins.store.getState().pins.size).toBe(0);
  expect(pins.store.getState().notice?.text).toContain(status === 409 ? "unpin" : "confirm");
});
