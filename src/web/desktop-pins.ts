import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { createStore, useStore } from "zustand";
import { changeCursorFromSnapshot, type ChangeCursor } from "../shared/change-stream.ts";
import type { PmId, PmPinResponse } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceHub, useDevices } from "./device-hub.ts";
import { isDeviceWritable, projectDeviceLabel, type DeviceKey, type DeviceView } from "./devices.ts";
import type { PinPlacement } from "./project-list.ts";
import { togglePmPin } from "./shell-actions.ts";
import { sidebarOf } from "./sidebar.ts";
import type { HubState } from "./state.ts";

type PinHub = Pick<DeviceHub, "key" | "state" | "client" | "subscribe">;
type Lookup = (key: DeviceKey) => PinHub;

interface Pin {
  id: string;
  pmId: PmId;
  hub: PinHub;
  bootId: string | null;
  label: string;
  placement: PinPlacement;
  cursor: ChangeCursor | null;
  unsubscribe: () => void;
}

interface PinState {
  pins: ReadonlyMap<string, Pin>;
  notice: { id: string; text: string; waiting?: Pick<Pin, "hub" | "bootId" | "pmId" | "placement"> } | null;
}

function activePm(state: HubState, id: PmId) {
  return state.pms.find(pm => pm.id === id && pm.archivedAt == null);
}

function valid(pin: Pick<Pin, "bootId" | "pmId">, state: HubState) {
  return state.phase !== "unauthorized" && state.bootId === pin.bootId && !!activePm(state, pin.pmId);
}

function caughtUp({ cursor }: Pin, state: HubState) {
  return cursor && state.phase === "ready" && state.bootId === cursor.bootId && state.seq >= cursor.seq;
}

function failure(pin: Pin) {
  return `Couldn't ${pin.placement.pinned ? "pin" : "unpin"} ${pin.label}.`;
}

export class DesktopPins {
  readonly store = createStore<PinState>(() => ({ pins: new Map(), notice: null }));
  private order = 0;
  private readonly lookup: Lookup;

  constructor(lookup: Lookup) {
    this.lookup = lookup;
  }

  dismiss = () => this.store.setState({ notice: null });

  dispose = () => {
    for (const pin of this.store.getState().pins.values()) pin.unsubscribe();
    this.store.setState({ pins: new Map(), notice: null });
  };

  private owns(pin: Pin) {
    return this.store.getState().pins.get(pin.id) === pin && this.lookup(pin.hub.key) === pin.hub && valid(pin, pin.hub.state);
  }

  private replace(pin: Pin, next: Pin | null, notice?: PinState["notice"]) {
    const state = this.store.getState();
    if (state.pins.get(pin.id) !== pin) return;
    const pins = new Map(state.pins);
    if (next) pins.set(pin.id, next);
    else {
      pin.unsubscribe();
      pins.delete(pin.id);
    }
    this.store.setState({ pins, notice: notice ?? state.notice });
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
    const previous = prior?.hub === hub && prior.cursor && valid(prior, hub.state) ? prior : null;
    prior?.unsubscribe();
    const duplicate = devices.some(d => d.key !== key && d.state.pms.some(other => other.name === pm.name));
    const pin: Pin = {
      id, hub, pmId, bootId: hub.state.bootId,
      label: duplicate ? `${pm.name} (${projectDeviceLabel(device, devices)})` : pm.name,
      placement: { pinned, pinnedAt: null, order: ++this.order, locked: true },
      cursor: null,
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

  private async write(pin: Pin, previous: Pin | null) {
    const { hub, pmId, placement: { pinned } } = pin;
    const rollback = (text = `Couldn't confirm the pin change for ${pin.label}.`) => {
      if (!this.owns(pin)) return;
      this.replace(pin, previous && { ...pin, cursor: previous.cursor, placement: previous.placement }, { id: pin.id, text });
    };
    let response: PmPinResponse;
    try {
      response = await hub.client.putPmPin(pmId, { pinned });
    } catch (error) {
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      return rollback(rejected ? failure(pin) : undefined);
    }
    if (!this.owns(pin)) return;
    const at = response?.pm?.pinnedAt;
    if (response?.pm?.id !== pmId || !(pinned ? Number.isFinite(at) : at === null)) return rollback();
    if (response.bootId === undefined && response.seq === undefined) {
      const reflected = (activePm(hub.state, pmId)?.pinnedAt != null) === pinned;
      this.replace(pin, null, reflected ? undefined : {
        id: pin.id, text: `Pin change saved for ${pin.label}. Waiting for sync.`,
        waiting: { hub, pmId, bootId: pin.bootId, placement: pin.placement },
      });
      return;
    }
    const cursor = changeCursorFromSnapshot({ bootId: response.bootId, seq: response.seq ?? -1 });
    if (!cursor || cursor.bootId !== pin.bootId) return rollback();
    this.replace(pin, { ...pin, cursor, placement: { pinned, pinnedAt: at ?? null, order: 0, locked: false } });
  }

  reconcile(devices: readonly DeviceView[]) {
    for (const pin of this.store.getState().pins.values()) {
      const state = devices.find(d => d.key === pin.hub.key)?.state;
      if (!state || !this.owns(pin) || !valid(pin, state) || caughtUp(pin, state)) this.replace(pin, null);
    }
    const waiting = this.store.getState().notice?.waiting;
    if (waiting) {
      const { hub, pmId, placement } = waiting;
      const state = devices.find(d => d.key === hub.key)?.state;
      if (!state || this.lookup(hub.key) !== hub || !valid(waiting, state) ||
        (activePm(state, pmId)?.pinnedAt != null) === placement.pinned) this.dismiss();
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
