import { useCallback, useEffect, useMemo, useState } from "react";
import { changeCursorFromSnapshot, type ChangeCursor } from "../shared/change-stream.ts";
import type { Pm, PmId, PmPinResponse } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceHub, useDevices } from "./device-hub.ts";
import { conversationKey, type DeviceKey } from "./devices.ts";
import type { HubState } from "./state.ts";

type Fleet = Pick<ReturnType<typeof useDevices>, "devices" | "hub">;
export interface PinView {
  pinnedAt: number | null;
}
export type DesktopPins = ReadonlyMap<string, PinView>;

type Write = PinView & {
  hub: DeviceHub;
  key: string;
  pmId: PmId;
  token: symbol;
  superseded?: boolean;
} & (
  | { status: "saving" }
  | { status: "checking"; afterRead: number }
  | { status: "confirming"; afterRead: number; at: ChangeCursor | null }
);

interface PinState {
  writes: Write[];
  error: { key: string; text: string } | null;
}

function livePm(state: HubState, id: PmId) {
  const pm = state.pms.find(p => p.id === id);
  return state.phase !== "unauthorized" && pm?.archivedAt == null ? pm : undefined;
}

export function displayedPm(pm: Pm, pin?: PinView): Pm {
  return !pin || pm.archivedAt != null || pm.pinnedAt === pin.pinnedAt ? pm : { ...pm, pinnedAt: pin.pinnedAt };
}

function covered(write: Write, state: HubState) {
  if (write.status !== "confirming") return false;
  const { at, afterRead } = write;
  return (at !== null && state.bootId === at.bootId && state.seq >= at.seq) || state.snapshotRead > afterRead;
}

function failure(write: Write, pm: Pm) {
  return { key: write.key, text: `Couldn't ${write.pinnedAt != null ? "pin" : "unpin"} ${pm.name}.` };
}

const NO_PINS: DesktopPins = new Map();

function reconcile(current: PinState, { devices, hub }: Fleet) {
  const pins = new Map<string, PinView>();
  const reload = new Set<DeviceHub>();
  const settled = new Set<string>();
  const writes: Write[] = [];
  let error = current.error;
  // Newest first so an older, slower request cannot resurface after a newer success.
  for (const write of current.writes) {
    const { key, hub: target, pmId } = write;
    const state = devices.find(d => d.key === target.key)?.state;
    if (!state || hub(target.key) !== target) continue;
    const pm = livePm(state, pmId);
    if (!pm) continue;
    if (covered(write, state)) {
      settled.add(key);
      continue;
    }
    const hidden = write.superseded || settled.has(key);
    const at = write.status === "confirming" ? write.at : null;
    if (hidden && !at) continue;
    if (write.status === "checking" && state.snapshotRead > write.afterRead) {
      if ((pm.pinnedAt != null) === (write.pinnedAt != null)) settled.add(key);
      else if (!pins.has(key)) error = failure(write, pm);
      continue;
    }
    if (!hidden && !pins.has(key)) pins.set(key, write);
    writes.push(hidden && !write.superseded ? { ...write, superseded: true } : write);
    if (write.status !== "saving" && at?.bootId !== state.bootId &&
        state.phase === "ready" && state.connection === "open") reload.add(target);
  }
  const next = writes.length === current.writes.length ? current : { writes, error };
  return { next, pins: pins.size ? pins : NO_PINS, reload };
}

function finishWrite(previous: PinState, token: symbol, pm: Pm | undefined, afterRead: number, reply: PmPinResponse | undefined, rejected: boolean): PinState {
  const { writes, error } = previous;
  const index = writes.findIndex(w => w.token === token);
  if (index === -1) return previous;
  const active = writes[index]!;
  if (!pm || rejected) {
    const report = pm && !writes.slice(0, index).some(w => w.key === active.key);
    return { writes: writes.toSpliced(index, 1), error: report ? failure(active, pm) : error };
  }
  if (reply?.pm?.id !== active.pmId) {
    return { writes: writes.with(index, { ...active, status: "checking", afterRead }), error };
  }
  const at = reply.seq === undefined ? null : changeCursorFromSnapshot({ ...reply, seq: reply.seq });
  const confirmed: Write = { ...active, status: "confirming", at, afterRead, pinnedAt: reply.pm.pinnedAt ?? null };
  return { writes: writes.with(index, confirmed), error };
}

export function usePmPins(
  { devices, hub }: Fleet,
  writableClient: (key: DeviceKey) => HubClient | null,
  mobile: boolean,
) {
  const [current, setCurrent] = useState<PinState>({ writes: [], error: null });
  const { next, pins, reload } = useMemo(() => reconcile(current, { devices, hub }), [current, devices, hub]);
  useEffect(() => {
    if (next !== current) setCurrent(previous => previous === current ? next : previous);
    for (const target of reload) void target.reload();
  }, [current, next, reload]);

  const togglePin = useCallback((pmId: PmId, pinned: boolean, device: DeviceKey) => {
    const client = writableClient(device);
    if (!client) return;
    if (mobile) {
      void client.putPmPin(pmId, { pinned }).catch(() => {});
      return;
    }
    const target = hub(device);
    if (!livePm(target.state, pmId)) return;
    const key = conversationKey(device, pmId);
    const token = Symbol();
    const write: Write = { key, hub: target, pmId, token, pinnedAt: pinned ? Date.now() : null, status: "saving" };
    setCurrent(({ writes, error }) => ({ writes: [write, ...writes], error: error?.key === key ? null : error }));

    const finish = (reply?: PmPinResponse, rejected = false) => {
      if (hub(device) !== target) return;
      const pm = livePm(target.state, pmId);
      const afterRead = target.startedSnapshotRead;
      setCurrent(previous => finishWrite(previous, token, pm, afterRead, reply, rejected));
    };
    void client.putPmPin(pmId, { pinned }).then(
      reply => finish(reply),
      (error: unknown) => finish(undefined, error instanceof ApiError && error.status >= 400 && error.status < 500),
    );
  }, [hub, mobile, writableClient]);

  return {
    pins: mobile ? undefined : pins, togglePin, pinError: next.error,
    dismissPinError: () => setCurrent(previous => ({ ...previous, error: null })),
  };
}
