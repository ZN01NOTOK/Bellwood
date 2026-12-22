import { useCallback, useEffect, useMemo, useRef } from "react";
import type { Pm, PmId } from "../shared/index.ts";
import { dropRestoredDrafts, registerDraftOwners } from "./auto-reload.ts";
import type { NewPmDevice } from "./components/NewPmDialog.tsx";
import type { HubClient } from "./client.ts";
import { LOCAL_DEVICE, conversationKey, projectDeviceLabel, type DeviceKey, type DeviceView } from "./devices.ts";
import type { ConversationRef } from "./notify.ts";
import type { RailComputerInput } from "./rail-model.ts";
import { cardTarget, onReadScopeRemoved, readDevice, scopeCovers, type ReadTarget } from "./read-scope.ts";
import type { SettingsComputer } from "./settings-device-target.ts";
import type { DeviceSettings } from "./settings-model.ts";
import { conversationPmOf } from "./state-removal.ts";
import type { useDraftStore } from "./upload.ts";

const DRAG_INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [role="button"], [data-no-drag]';

export function useWindowDrag(): void {
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      if (!target || !target.closest("[data-window-drag]")) return;
      if (target.closest(DRAG_INTERACTIVE_SELECTOR)) return;
      window.webkit?.messageHandlers?.windowDrag?.postMessage({ doubleClick: e.detail === 2 });
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, []);
}

interface RetainDeps {
  convs: unknown[];
  listed: boolean;
  pendingCreated: ConversationRef | null;
}

/** Reads a conversationKey back; the Router's own key belongs to this computer and to no conversation. */
function draftTargetOf(key: string): ReadTarget & { readonly device: DeviceKey } {
  const slash = key.indexOf("/");
  const id = Number(key.slice(slash + 1));
  return { device: slash < 0 ? LOCAL_DEVICE : readDevice(key.slice(0, slash)), ...(Number.isInteger(id) ? { conversationId: id } : {}) };
}

export function usePruneStaleDrafts(
  devices: readonly DeviceView[],
  listed: boolean,
  pendingCreated: ConversationRef | null,
  drafts: ReturnType<typeof useDraftStore<string>>,
  routerDraftKey: string,
  staging?: Pick<typeof drafts, "retain">,
): void {
  const prevRef = useRef<RetainDeps | null>(null);
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const ownerOf = useCallback((key: string) => {
    const { device, conversationId } = draftTargetOf(key);
    const state = devicesRef.current.find((d) => d.key === device)?.state;
    return state === undefined || conversationId === undefined ? undefined : conversationPmOf(state, conversationId);
  }, []);
  useEffect(() => registerDraftOwners(ownerOf), [ownerOf]);
  useEffect(
    () =>
      onReadScopeRemoved((scope) => {
        const keep = (key: string) => !scopeCovers(scope, draftTargetOf(key));
        drafts.retain(keep);
        staging?.retain(keep);
        // Stored by an earlier page, so this one may never have seen the conversation. The draft names its project itself.
        dropRestoredDrafts((key, pmId = ownerOf(key)) => {
          const { device, conversationId } = draftTargetOf(key);
          return !scopeCovers(scope, conversationId === undefined ? { device } : cardTarget(device, { pmId, conversationId }));
        });
      }),
    [drafts, staging, ownerOf],
  );
  useEffect(() => {
    const convs = devices.flatMap<unknown>((d) => (d.state.phase === "ready" ? [d.state.conversations, d.state.unlisted] : d.state.phase));
    const prev = prevRef.current;
    if (
      prev !== null &&
      prev.listed === listed &&
      prev.pendingCreated === pendingCreated &&
      prev.convs.length === convs.length &&
      convs.every((c, i) => c === prev.convs[i])
    ) {
      return;
    }
    prevRef.current = { convs, listed, pendingCreated };
    const valid = new Set<string>();
    const pendingDevicePrefixes = new Set<string>();
    let keepLocalAll = false;
    for (const d of devices) {
      if (d.state.phase === "ready") {
        for (const known of [d.state.conversations, d.state.unlisted ?? {}]) for (const id of Object.keys(known)) valid.add(conversationKey(d.key, Number(id)));
      } else if (d.key === LOCAL_DEVICE) {
        keepLocalAll = true;
      } else {
        pendingDevicePrefixes.add(`${d.key}/`);
      }
    }
    if (pendingCreated !== null) valid.add(conversationKey(pendingCreated.device, pendingCreated.id));
    const keep = (k: string) => {
      if (k === routerDraftKey || valid.has(k)) return true;
      const slash = k.indexOf("/");
      if (slash < 0) return keepLocalAll;
      return !listed || pendingDevicePrefixes.has(k.slice(0, slash + 1));
    };
    drafts.retain(keep);
    staging?.retain(keep);
  }, [devices, listed, pendingCreated, drafts, routerDraftKey, staging]);
}

export function useDeviceSettings(
  managed: boolean,
  devices: readonly DeviceView[],
  onChanged: () => void,
): DeviceSettings | null {
  const ref = useRef<DeviceSettings | null>(null);
  return useMemo<DeviceSettings | null>(() => {
    if (!managed) {
      ref.current = null;
      return null;
    }
    const next: DeviceSettings = { devices, onChanged };
    const prev = ref.current;
    if (
      prev !== null &&
      prev.onChanged === next.onChanged &&
      prev.devices.length === next.devices.length &&
      next.devices.every((d, i) => {
        const o = prev.devices[i]!;
        return d.key === o.key && d.info === o.info && d.status === o.status && (d.status !== "offline" || d.lastOnlineAt === o.lastOnlineAt);
      })
    ) {
      return prev;
    }
    ref.current = next;
    return next;
  }, [managed, devices, onChanged]);
}

export function newPmDevicesOf(
  devices: readonly DeviceView[],
  hubFor: (key: DeviceKey) => { key: DeviceKey; client: HubClient },
  writableClient: (key: DeviceKey) => HubClient | null,
  currentClient: (key: DeviceKey) => HubClient | null,
): NewPmDevice[] {
  return devices.flatMap((d) => {
    const { key, client } = hubFor(d.key);
    return key === d.key ? [{
      key, name: projectDeviceLabel(d, devices), status: d.status, client, server: d.state.server,
      canWrite: () => writableClient(key) === client,
      canReceiveCreated: () => currentClient(key) === client,
    }] : [];
  });
}

export function useStableRailInputs(devices: readonly DeviceView[]): readonly RailComputerInput[] {
  const ref = useRef<readonly RailComputerInput[]>([]);
  const prev = ref.current;
  const same =
    prev.length === devices.length &&
    devices.every((d, i) => {
      const p = prev[i]!;
      return p.key === d.key && p.name === d.info.name && p.platform === d.info.platform && p.status === d.status;
    });
  if (!same) {
    ref.current = devices.map((d) => ({
      key: d.key,
      name: d.info.name,
      platform: d.info.platform,
      status: d.status,
    }));
  }
  return ref.current;
}

const NO_PMS: readonly Pm[] = [];

/** Settings read only who and where each computer is and its Fallback, so a message or Worker pulse keeps the same list and entries. */
export function useStableSettingsComputers(devices: readonly DeviceView[]): readonly SettingsComputer[] {
  const ref = useRef<readonly SettingsComputer[]>([]);
  const prev = ref.current;
  const byKey = new Map(prev.map((c) => [c.key, c]));
  const next = devices.map((d) => {
    const old = byKey.get(d.key);
    const fallback = d.state.fallback ?? "off";
    return old !== undefined && old.info === d.info && old.status === d.status && old.fallback === fallback ? old : { key: d.key, info: d.info, status: d.status, fallback };
  });
  if (next.length !== prev.length || next.some((c, i) => c !== prev[i])) ref.current = next;
  return ref.current;
}

/** Each computer's projects once its state is ready; the map changes only when a project list does. */
export function useStableComputerPms(devices: readonly DeviceView[]): ReadonlyMap<DeviceKey, readonly Pm[]> {
  const ref = useRef<ReadonlyMap<DeviceKey, readonly Pm[]>>(new Map());
  const pmsOf = (d: DeviceView) => (d.state.phase === "ready" ? d.state.pms : NO_PMS);
  const prev = ref.current;
  if (prev.size !== devices.length || devices.some((d) => prev.get(d.key) !== pmsOf(d))) ref.current = new Map(devices.map((d) => [d.key, pmsOf(d)]));
  return ref.current;
}

export function accountSettingsTarget(devices: readonly DeviceView[], managed: boolean): "computers" | "sign-in" {
  if (!managed) return "sign-in";
  return devices.length >= 1 ? "computers" : "sign-in";
}

export function togglePmPin(client: HubClient, pmId: PmId, pinned: boolean): void {
  void client.putPmPin(pmId, { pinned }).catch(() => {});
}

export function railComputerKeyOrFallback(key: DeviceKey, computers: readonly DeviceView[]): DeviceView {
  return computers.find((d) => d.key === key) ?? computers[0]!;
}
