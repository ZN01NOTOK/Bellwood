import { useCallback, useEffect, useRef, useState } from "react";
import type { Pm, PmId } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceHub, useDevices } from "./device-hub.ts";
import { conversationKey, type DeviceKey } from "./devices.ts";

interface PendingEchoes {
  count: number;
  pinnedAt: number | null;
  read: number;
  beforeRead: number;
}

function acknowledge(prior: PendingEchoes | undefined, pinnedAt: number | null, read: number): PendingEchoes {
  const count = prior?.count ?? 0;
  // Only the latest read can still install. Earlier reads were installed or retired.
  return { count: count + 1, pinnedAt, read, beforeRead: prior?.read === read ? prior.beforeRead : count };
}

function afterSnapshot(echoes: PendingEchoes, installed: number, at: number | null): PendingEchoes | undefined {
  if (installed > echoes.read) return undefined;
  if (installed < echoes.read) return echoes;
  const count = echoes.count - echoes.beforeRead;
  if (count === 1 && echoes.pinnedAt === at) return undefined;
  return { ...echoes, count, beforeRead: 0 };
}

interface Pin {
  hub: DeviceHub;
  id: PmId;
  pinnedAt: number | null;
  saving: boolean;
  echoes?: PendingEchoes;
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
    previous?.unsubscribe();
    const started = target.startedSnapshotRead;
    let observed: number | null | undefined;
    let checkAfter: number | undefined;
    const unsubscribe = target.subscribe((state, before) => {
      const snapshot = state.snapshotRev !== before.snapshotRev;
      if (checkAfter !== undefined && (snapshot || (state.connection === "open" && before.connection !== "open"))) {
        // Let recovery apply its buffered changes before judging the snapshot.
        queueMicrotask(recheck);
      }
      if (!snapshot && state.pms === before.pms) return;
      const active = pinsRef.current.get(key);
      if (active?.unsubscribe !== unsubscribe) return;
      const latest = livePm(target, id);
      if (!latest) return update(key);
      const at = latest.pinnedAt ?? null;
      let echoes = active.echoes;
      if (snapshot) {
        if (echoes) echoes = afterSnapshot(echoes, target.installedSnapshotRead, at);
      } else {
        if (at === (before.pms.find(p => p.id === id)?.pinnedAt ?? null)) return;
        if (echoes) {
          if (echoes.count === 1 && at !== echoes.pinnedAt) return;
          echoes = echoes.count === 1 ? undefined : {
            ...echoes, count: echoes.count - 1, beforeRead: Math.max(0, echoes.beforeRead - 1),
          };
        }
      }
      if (echoes !== active.echoes) {
        if (!active.saving && !echoes) return update(key);
        update(key, { ...active, echoes });
      }
      if (!active.saving || echoes || checkAfter !== undefined) return;
      if (snapshot && target.installedSnapshotRead <= started) return;
      if ((at != null) === pinned) observed = at;
    });
    update(key, {
      hub: target, id, pinnedAt: pinned ? Date.now() : null,
      saving: true, echoes: previous?.echoes, unsubscribe,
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
      if (rejected || (!saved && (latest.pinnedAt != null) !== pinned)) {
        setPinError({ key, text: `Couldn't ${pinned ? "pin" : "unpin"} ${latest.name}.` });
      }
      const at = saved?.pinnedAt ?? null;
      if (saved && (observed === at || (!active.echoes && (latest.pinnedAt ?? null) === at))) return update(key);
      const echoes = saved ? acknowledge(active.echoes, at, target.startedSnapshotRead) : active.echoes;
      if (!echoes) return update(key);
      update(key, { ...active, pinnedAt: echoes.pinnedAt, saving: false, echoes });
    };
    const recheck = () => {
      if (checkAfter === undefined || !ownedPin()?.saving) return;
      if (target.installedSnapshotRead > checkAfter) settle();
      else if (target.state.phase === "ready" && target.state.connection === "open") void target.reload();
    };
    const checkWrite = () => {
      // PM updates have no mutation ID. Another tab may have changed the pin before our write.
      checkAfter = target.startedSnapshotRead;
      recheck();
    };
    void client.putPmPin(id, { pinned }).then(
      reply => reply?.pm?.id === id ? settle(reply.pm) : checkWrite(),
      (error: unknown) => {
        const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500;
        if (rejected) settle(undefined, true);
        else checkWrite();
      },
    );
  }, [hub, mobile, update, writableClient]);

  return { pins: mobile ? undefined : pins, togglePin, pinError, dismissPinError: () => setPinError(null) };
}
