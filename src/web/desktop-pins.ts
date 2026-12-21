import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { createStore, useStore } from "zustand";
import { changeCursorFromSnapshot, type ChangeCursor } from "../shared/change-stream.ts";
import { SLOW_API_REQUEST_TIMEOUT_MS, type PmId, type PmPinResponse } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceHub, SnapshotCheck, useDevices } from "./device-hub.ts";
import { isDeviceWritable, projectDeviceLabel, type DeviceKey, type DeviceView } from "./devices.ts";
import { PIN_SYNC_DELAY_MS } from "./limits.ts";
import type { PinPlacement } from "./project-list.ts";
import { togglePmPin } from "./shell-actions.ts";
import { sidebarOf } from "./sidebar.ts";
import type { HubState } from "./state.ts";

type PinHub = Pick<DeviceHub, "key" | "state" | "client" | "subscribe" | "nextSnapshotRequest" | "ensureSnapshot" | "cancelSnapshotCheck">;
type Lookup = (key: DeviceKey) => PinHub;

interface Saved {
  cursor: ChangeCursor;
  pinnedAt: number | null;
  delayed?: boolean;
}

type Operation =
  | { kind: "saving" }
  | { kind: "saved"; result: Saved; check?: SnapshotCheck }
  | { kind: "checking"; check: SnapshotCheck; uncertain: boolean };

interface Pin {
  id: string;
  pmId: PmId;
  hub: PinHub;
  bootId: string | null;
  label: string;
  placement: PinPlacement;
  operation: Operation;
  unsubscribe: () => void;
}

interface PinState {
  pins: ReadonlyMap<string, Pin>;
  notice: { id: string; text: string; delayed?: boolean } | null;
}

function activePm(state: HubState, id: PmId) {
  return state.pms.find(pm => pm.id === id && pm.archivedAt == null);
}

function valid(pin: Pin, state: HubState) {
  return state.phase !== "unauthorized" && state.bootId === pin.bootId && !!activePm(state, pin.pmId);
}

function caughtUp({ operation }: Pin, state: HubState) {
  if (state.phase !== "ready") return false;
  if (operation.kind === "checking") return state.snapshotRequest >= operation.check.request;
  if (operation.kind !== "saved") return false;
  const { cursor } = operation.result;
  return state.bootId === cursor.bootId && state.seq >= cursor.seq;
}

function failure(pin: Pin) {
  return `Couldn't ${pin.placement.pinned ? "pin" : "unpin"} ${pin.label}.`;
}

export class DesktopPins {
  readonly store = createStore<PinState>(() => ({ pins: new Map(), notice: null }));
  private order = 0;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lookup: Lookup;

  constructor(lookup: Lookup) {
    this.lookup = lookup;
  }

  dismiss = () => this.store.setState({ notice: null });

  dispose = () => {
    for (const pin of this.store.getState().pins.values()) {
      this.cancel(pin);
      pin.unsubscribe();
    }
    this.store.setState({ pins: new Map(), notice: null });
  };

  private owns(pin: Pin) {
    return this.store.getState().pins.get(pin.id) === pin && this.lookup(pin.hub.key) === pin.hub && valid(pin, pin.hub.state);
  }

  private cancel(pin: Pin) {
    clearTimeout(this.timers.get(pin.id));
    this.timers.delete(pin.id);
    if (pin.operation.kind !== "saving" && pin.operation.check) pin.hub.cancelSnapshotCheck(pin.operation.check);
  }

  private replace(pin: Pin, next: Pin | null, error?: string) {
    const state = this.store.getState();
    if (state.pins.get(pin.id) !== pin) return;
    const pins = new Map(state.pins);
    this.cancel(pin);
    if (next) pins.set(pin.id, next);
    else {
      pin.unsubscribe();
      pins.delete(pin.id);
    }
    let notice = state.notice;
    if (notice?.id === pin.id && notice.delayed) notice = null;
    if (error) notice = { id: pin.id, text: error };
    else if (!notice && next?.operation.kind === "saved" && next.operation.result.delayed) {
      notice = { id: pin.id, text: `Pin change saved for ${pin.label}. Waiting for sync.`, delayed: true };
    }
    this.store.setState({ pins, notice });
  }

  toggle(devices: readonly DeviceView[], key: DeviceKey, pmId: PmId, pinned: boolean): boolean {
    const hub = this.lookup(key);
    const device = devices.find(d => d.key === key);
    const pm = activePm(hub.state, pmId);
    if (!pm || !device || hub.key !== key || !isDeviceWritable(device.status, hub.state)) return false;
    const id = `${key}/${pmId}`;
    const { pins, notice } = this.store.getState();
    const prior = pins.get(id);
    if (prior && prior.hub === hub && prior.placement.locked) return false;
    const previous = prior?.hub === hub && prior.operation.kind === "saved" ? prior.operation.result : null;
    if (prior) {
      this.cancel(prior);
      prior.unsubscribe();
    }
    const duplicate = devices.some(d => d.key !== key && d.state.pms.some(other => other.name === pm.name));
    const pin: Pin = {
      id, hub, pmId, bootId: hub.state.bootId,
      label: duplicate ? `${pm.name} (${projectDeviceLabel(device, devices)})` : pm.name,
      placement: { pinned, pinnedAt: null, order: ++this.order, locked: true },
      operation: { kind: "saving" },
      unsubscribe: hub.subscribe((state, before) => {
        if (state.pms === before.pms && state.phase === before.phase && state.bootId === before.bootId) return;
        const current = this.store.getState().pins.get(id);
        if (current && !valid(current, state)) this.replace(current, null);
      }),
    };
    this.store.setState({ pins: new Map(pins).set(id, pin), notice: notice?.id === id ? null : notice });
    void this.write(pin, previous);
    return true;
  }

  private async write(pin: Pin, previous: Saved | null) {
    const { hub, pmId, placement: { pinned } } = pin;
    let response: PmPinResponse;
    try {
      response = await hub.client.putPmPin(pmId, { pinned });
    } catch (error) {
      if (!this.owns(pin)) return;
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        if (previous) this.saved(pin, previous, failure(pin));
        else this.replace(pin, null, failure(pin));
      } else this.check(pin, true, null, previous);
      return;
    }
    if (!this.owns(pin)) return;
    const at = response?.pm?.pinnedAt;
    if (response?.pm?.id !== pmId || !(pinned ? Number.isFinite(at) : at === null)) {
      this.check(pin, true, null, previous);
      return;
    }
    const cursor = changeCursorFromSnapshot({ bootId: response.bootId, seq: response.seq ?? -1 });
    if (cursor && cursor.bootId === pin.bootId) this.saved(pin, { cursor, pinnedAt: at ?? null });
    else this.check(pin, false, at ?? null, previous);
  }

  private saved(pin: Pin, result: Saved, error?: string) {
    const { pinnedAt } = result;
    const next: Pin = {
      ...pin, operation: { kind: "saved", result },
      placement: { pinned: pinnedAt != null, pinnedAt, order: 0, locked: false },
    };
    this.replace(pin, next, error);
    if (result.delayed) return;
    this.timers.set(pin.id, setTimeout(() => {
      if (this.owns(next) && !caughtUp(next, next.hub.state)) this.check(next, false, pinnedAt);
    }, PIN_SYNC_DELAY_MS));
  }

  private check(pin: Pin, uncertain: boolean, pinnedAt: number | null, previous: Saved | null = null) {
    const check = { request: pin.hub.nextSnapshotRequest };
    const next: Pin = {
      ...pin, placement: { ...pin.placement, pinnedAt },
      operation: pin.operation.kind === "saved" ? { ...pin.operation, check } : { kind: "checking", check, uncertain },
    };
    this.replace(pin, next);
    this.timers.set(pin.id, setTimeout(() => {
      if (!this.owns(next) || caughtUp(next, next.hub.state)) return;
      if (next.operation.kind === "saved") this.saved(next, { ...next.operation.result, delayed: true });
      else {
        const error = `Couldn't confirm the pin change for ${pin.label}.`;
        if (previous) this.saved(next, { ...previous, delayed: true }, error);
        else this.replace(next, null, error);
      }
    }, SLOW_API_REQUEST_TIMEOUT_MS));
  }

  reconcile(devices: readonly DeviceView[]) {
    for (const pin of this.store.getState().pins.values()) {
      const state = devices.find(d => d.key === pin.hub.key)?.state;
      if (!state || !this.owns(pin) || !valid(pin, state)) this.replace(pin, null);
      else if (caughtUp(pin, state)) {
        const { operation } = pin;
        const mismatch = operation.kind === "checking" && operation.uncertain &&
          (activePm(state, pin.pmId)?.pinnedAt != null) !== pin.placement.pinned;
        this.replace(pin, null, mismatch ? failure(pin) : undefined);
      } else if (pin.operation.kind !== "saving" && pin.operation.check) {
        pin.hub.ensureSnapshot(pin.operation.check);
      }
    }
  }

  // The hub can be ahead of the PM rows until its next animation frame.
  placements(pins: PinState["pins"], devices: readonly DeviceView[]) {
    const result = new Map<DeviceKey, Map<PmId, PinPlacement>>();
    for (const pin of pins.values()) {
      const { key } = pin.hub;
      const state = devices.find(d => d.key === key)?.state;
      if (!state || this.lookup(key) !== pin.hub || !valid(pin, state) || caughtUp(pin, state)) continue;
      const group = result.get(key) ?? new Map<PmId, PinPlacement>();
      group.set(pin.pmId, pin.placement);
      result.set(key, group);
    }
    return result;
  }
}

export function useDesktopPins(
  { devices, hub }: ReturnType<typeof useDevices>,
  devicesRef: { current: readonly DeviceView[] },
  mobile: boolean,
  writableClient: (key: DeviceKey) => HubClient | null,
) {
  const [controller] = useState(() => new DesktopPins(hub));
  const { pins, notice } = useStore(controller.store);
  useLayoutEffect(() => controller.dispose, [controller]);
  useLayoutEffect(() => controller.reconcile(devices), [controller, devices, pins]);
  const placements = useMemo(() => mobile ? undefined : controller.placements(pins, devices), [controller, devices, mobile, pins]);
  const sidebar = useMemo(() => mobile ? null : sidebarOf(devices, placements), [devices, mobile, placements]);
  const togglePin = useCallback((pmId: PmId, pinned: boolean, key: DeviceKey) => {
    if (!mobile) return controller.toggle(devicesRef.current, key, pmId, pinned);
    const client = writableClient(key);
    if (client) togglePmPin(client, pmId, pinned);
    return !!client;
  }, [controller, devicesRef, mobile, writableClient]);
  return { placements, sidebar, togglePin, notice: mobile ? null : notice, dismiss: controller.dismiss };
}
