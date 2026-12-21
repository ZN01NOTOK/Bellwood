import { useCallback, useEffect, useRef, useState } from "react";
import type { Pm, PmId } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceHub, useDevices } from "./device-hub.ts";
import { conversationKey, type DeviceKey } from "./devices.ts";

interface Pin {
  hub: DeviceHub;
  id: PmId;
  pinnedAt: number | null;
  saving: boolean;
  pendingEchoes: number;
  unsubscribe: () => void;
}

export type PinView = Pick<Pin, "pinnedAt" | "saving">;
export type DesktopPins = ReadonlyMap<string, PinView>;

function livePm(hub: DeviceHub, id: PmId) {
  const pm = hub.state.pms.find(p => p.id === id);
  return hub.state.phase !== "unauthorized" && pm?.archivedAt == null ? pm : undefined;
}

export function displayedPm(pm: Pm, pin?: PinView): Pm {
  return !pin || pm.archivedAt != null || pm.pinnedAt === pin.pinnedAt ? pm : { ...pm, pinnedAt: pin.pinnedAt };
}

export function usePmPins(
  { devices, hub }: ReturnType<typeof useDevices>,
  writableClient: (key: DeviceKey) => HubClient | null,
  mobile: boolean,
) {
  const pinsRef = useRef(new Map<string, Pin>());
  const [pins, setPins] = useState<DesktopPins>(pinsRef.current);
  const [pinError, setPinError] = useState<{ key: string; text: string } | null>(null);
  const update = useCallback((key: string, pin?: Pin) => {
    const next = new Map(pinsRef.current);
    if (pin) next.set(key, pin);
    else {
      next.get(key)?.unsubscribe();
      next.delete(key);
    }
    pinsRef.current = next;
    setPins(next);
  }, []);

  useEffect(() => {
    for (const [key, pin] of pinsRef.current) {
      if (hub(pin.hub.key) !== pin.hub || !livePm(pin.hub, pin.id)) update(key);
    }
  }, [devices, hub, update]);
  useEffect(() => () => {
    for (const pin of pinsRef.current.values()) pin.unsubscribe();
    pinsRef.current = new Map();
  }, []);

  const togglePin = useCallback((id: PmId, pinned: boolean, device: DeviceKey) => {
    const client = writableClient(device);
    if (!client) return;
    if (mobile) {
      void client.putPmPin(id, { pinned }).catch(() => {});
      return;
    }
    const key = conversationKey(device, id);
    const previous = pinsRef.current.get(key);
    if (previous?.saving) return;
    const target = hub(device);
    if (!livePm(target, id)) return;
    const fallback = previous?.pinnedAt ?? null;
    previous?.unsubscribe();
    let confirmed = false;
    let checking = false;
    let hasFreshSnapshot = target.snapshotCheckpoint();
    const unsubscribe = target.subscribe((state, before) => {
      const snapshot = state.snapshotRev !== before.snapshotRev;
      if (checking && (snapshot || (state.connection === "open" && before.connection !== "open"))) {
        // Let recovery apply its buffered changes before judging the snapshot.
        queueMicrotask(recheck);
      }
      if (!snapshot && state.pms === before.pms) return;
      const active = pinsRef.current.get(key);
      if (active?.unsubscribe !== unsubscribe) return;
      const latest = livePm(target, id);
      if (!latest) return update(key);
      const at = latest.pinnedAt ?? null;
      const prior = before.pms.find(p => p.id === id);
      if (snapshot ? !hasFreshSnapshot() : at === (prior?.pinnedAt ?? null)) return;
      // The ordered stream can lag several acknowledged toggles. Renames don't consume an echo.
      if (!snapshot && active.pendingEchoes > (active.saving ? 0 : 1)) {
        update(key, { ...active, pendingEchoes: active.pendingEchoes - 1 });
        return;
      }
      if (!active.saving) return update(key);
      if (confirmed || !snapshot || (at != null) === pinned) {
        confirmed = true;
        update(key, { ...active, pinnedAt: at, pendingEchoes: 0 });
        if (checking && !snapshot) queueMicrotask(recheck);
      } else if (snapshot && active.pendingEchoes) {
        update(key, { ...active, pendingEchoes: 0 });
      }
    });
    update(key, {
      hub: target, id, pinnedAt: pinned ? Date.now() : null,
      saving: true, pendingEchoes: previous?.pendingEchoes ?? 0, unsubscribe,
    });
    setPinError(error => error?.key === key ? null : error);
    const ownedPin = () => {
      const active = pinsRef.current.get(key);
      return hub(device) === target && active?.unsubscribe === unsubscribe ? active : undefined;
    };
    const settle = (saved?: Pm, rejected = false) => {
      const active = ownedPin();
      if (!active) return;
      const latest = livePm(target, id);
      if (!latest) return update(key);
      if (rejected || (!saved && (!confirmed || (latest.pinnedAt != null) !== pinned))) {
        setPinError({ key, text: `Couldn't ${pinned ? "pin" : "unpin"} ${latest.name}.` });
      }
      const pendingEchoes = active.pendingEchoes + (saved ? 1 : 0);
      if (confirmed || !pendingEchoes) return update(key);
      if (saved) hasFreshSnapshot = target.snapshotCheckpoint();
      const pinnedAt = saved ? saved.pinnedAt ?? null : fallback;
      update(key, { ...active, pinnedAt, saving: false, pendingEchoes });
    };
    const recheck = () => {
      if (!ownedPin()?.saving) return;
      if (confirmed || hasFreshSnapshot()) settle();
      else if (target.state.phase === "ready" && target.state.connection === "open") void target.reload();
    };
    void client.putPmPin(id, { pinned }).then(
      reply => settle(reply?.pm?.id === id ? reply.pm : undefined),
      (error: unknown) => {
        const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500;
        if (rejected || confirmed) return settle(undefined, rejected);
        checking = true;
        hasFreshSnapshot = target.snapshotCheckpoint();
        recheck();
      },
    );
  }, [hub, mobile, update, writableClient]);

  return { pins: mobile ? undefined : pins, togglePin, pinError, dismissPinError: () => setPinError(null) };
}
