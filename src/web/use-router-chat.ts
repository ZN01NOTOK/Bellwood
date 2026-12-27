import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { isDeviceId, type Attachment, type PostRouterCommandTarget } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { ComposerSource, MenuItem } from "./composer-suggest.ts";
import type { DeviceScopeLookup } from "./device-scope.tsx";
import { LOCAL_DEVICE, isDeviceWritable, isReadOnly, type DeviceView } from "./devices.ts";
import { holdRead } from "./read-scope.ts";
import { targetUnavailable, useRouterCommands, type RouterCommandsState } from "./router-commands.ts";
import { routerHostStateOf, type RouterHost } from "./router-host.ts";
import { fleetRouterStream, type FleetRouterStream, type RouterStreamDeviceInput } from "./router-stream.ts";
import type { FleetRouterView, RouterTargetCandidate } from "./selectors.ts";
import type { HubState } from "./state.ts";
import { uploadThenSend, type DraftSlot, type StagedFiles } from "./upload.ts";

const routerHostChanged = () => new Error("Router host changed while uploading files. Send again to retry.");

function fallbackRouterHostOf(devices: readonly DeviceView[], selfId: string | null): RouterHost {
  const local = devices.find((d) => d.key === LOCAL_DEVICE) ?? devices[0]!;
  return {
    key: LOCAL_DEVICE,
    deviceId: selfId !== null && isDeviceId(selfId) ? selfId : isDeviceId(local.info.id) ? local.info.id : null,
    name: local.info.name,
    self: true,
    multiDevice: devices.length > 1,
    resolving: false,
    ready: local.state.phase === "ready",
    status: local.status,
    vendor: local.state.router.settings.vendor,
  };
}

export function isForbiddenPeerError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403 && err.code === "forbidden_peer";
}

/** Sending the same words again could never work. */
export const isRefusedCommand = (err: unknown): boolean => (err instanceof ApiError && err.status === 400) || isForbiddenPeerError(err);

/** A draft kept across a reload can name a project that is not loaded, or not known to be the same one, yet. */
function unloadedTarget(targetKey: string, devices: readonly DeviceView[]) {
  const device = devices.find((d) => targetKey.startsWith(`${d.key || "local"}:`));
  return { label: "Selected project", deviceName: device?.info.name ?? null, self: device?.key === LOCAL_DEVICE };
}

function targetRows({ targets, multiDevice }: Pick<FleetRouterView, "targets" | "multiDevice">, rawQuery: string, names?: ReadonlyMap<string, string>): MenuItem[] {
  const q = rawQuery.trim().toLowerCase();
  return targets
    .filter(
      (t) =>
        q === "" ||
        t.label.toLowerCase().includes(q) ||
        t.pmName.toLowerCase().includes(q) ||
        (t.projectName?.toLowerCase().includes(q) ?? false) ||
        t.deviceName.toLowerCase().includes(q),
    )
    .map((t) => {
      const detailParts: string[] = [];
      if (t.projectName !== null && t.projectName !== t.pmName) detailParts.push(t.pmName);
      if (multiDevice || !t.self) detailParts.push(t.deviceName);
      if (!t.online) detailParts.push("Offline");
      return {
        id: names ? `target:${t.key}:${t.pmId}:${t.projectId}` : `target:${t.key}`,
        label: names?.get(t.key) ?? t.label,
        detail: detailParts.join(" "),
        insert: `@${t.label}`,
        disabled: !t.online,
        look: t.look,
        targetKey: t.key,
      };
    });
}

export interface RouterChatInput {
  names?: ReadonlyMap<string, string>;
  devices: readonly DeviceView[];
  routerHost: RouterHost | undefined;
  selfId: string | null;
  view: Pick<FleetRouterView, "targets" | "multiDevice">;
  draft: DraftSlot;
  staging: StagedFiles;
  clientForDevice: (deviceKey: string) => HubClient;
}

export interface RouterChat {
  /** The computer that Router runs on. */
  host: RouterHost;
  hostClient: HubClient;
  hostState: HubState;
  hostNeedsUpdate: boolean;
  markForbiddenPeer: () => void;
  stream: FleetRouterStream;
  commands: RouterCommandsState;
  /** The project that the next message goes to, or null when Router picks. */
  target: { label: string; deviceName: string | null; unavailable?: boolean } | null;
  /** The projects that `@` offers. */
  source: ComposerSource;
  selectTarget: (targetKey: string | null) => void;
  send: (text: string, files: File[]) => void | Promise<void>;
  scopeOf: DeviceScopeLookup;
}

/** The conversation with Router: where it runs, what was said, and sending to it or straight to a project. */
export function useRouterChat({ names, devices, routerHost, selfId, view, draft, staging, clientForDevice }: RouterChatInput): RouterChat {
  const resolvedSelfId = selfId ?? undefined;
  const host = useMemo(() => routerHost ?? fallbackRouterHostOf(devices, selfId), [routerHost, devices, selfId]);
  const hostRef = useRef(host);
  hostRef.current = host;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [forbiddenHostKey, setForbiddenHostKey] = useState<string | null>(null);
  const markForbiddenPeer = useCallback(() => setForbiddenHostKey(hostRef.current.key), []);

  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const scopeOf = useCallback<DeviceScopeLookup>(
    (deviceKey) => {
      const device = devicesRef.current.find((d) => d.key === deviceKey);
      return device === undefined ? null : { client: clientForDevice(deviceKey), server: device.state.server };
    },
    [clientForDevice],
  );

  const stream = useMemo<FleetRouterStream>(() => {
    const inputs: RouterStreamDeviceInput[] = devices.map((d) => ({
      key: d.key,
      name: d.info.name,
      self: d.key === LOCAL_DEVICE,
      online: d.key === LOCAL_DEVICE || !isReadOnly(d.status),
      link: d.key === LOCAL_DEVICE || isDeviceWritable(d.status, d.state) ? "writable" : d.status === "online" ? "checking" : "lost",
      state: d.state,
    }));
    return fleetRouterStream(inputs, resolvedSelfId, host.key);
  }, [devices, resolvedSelfId, host.key]);
  const commands = useRouterCommands(stream.turns, resolvedSelfId, host.key, clientForDevice);
  const { send: sendCommand } = commands;

  const targetKey = useStore(draft.target);
  const targetHeld = useStore(draft.heldTarget) !== null;
  const { targets, multiDevice } = view;
  const candidate = useMemo<RouterTargetCandidate | null>(
    () => (targetKey === null || targetHeld ? null : (targets.find((t) => t.key === targetKey) ?? null)),
    [targetKey, targetHeld, targets],
  );
  const picked = useRef<RouterTargetCandidate | null>(null);
  if (picked.current?.key !== targetKey) picked.current = candidate;
  const original = picked.current;
  const selected = names && original && (candidate?.pmId !== original.pmId || candidate.deviceId !== original.deviceId ||
    (original.projectId !== null && candidate.projectId !== original.projectId)) ? null : candidate;
  const target = useMemo(() => {
    if (targetKey === null) return null;
    if (names && selected) return { label: names.get(selected.key) ?? selected.label, deviceName: null, unavailable: !selected.online };
    const { label, deviceName, self } = selected ?? unloadedTarget(targetKey, devices);
    return { label, deviceName: multiDevice || !self ? deviceName : null, unavailable: !selected };
  }, [targetKey, selected, devices, multiDevice, names]);
  const source = useMemo<ComposerSource>(
    () => ({
      commands: async () => [],
      files: async () => ({ entries: [], truncated: false }),
      targets: (query: string) => targetRows({ targets, multiDevice }, query, names),
    }),
    [targets, multiDevice, names],
  );
  const selectTarget = useCallback((key: string | null) => {
    picked.current = targets.find(t => t.key === key) ?? null;
    draft.setTarget(key);
  }, [draft, targets]);

  const send = useCallback(
    (text: string, files: File[]): void | Promise<void> => {
      const trimmed = text.trim();
      if ((trimmed === "" && files.length === 0) || hostRef.current.resolving) return;

      const submitHostKey = hostRef.current.key;
      if (submitHostKey !== host.key) return Promise.reject(routerHostChanged());
      const submitClient = clientForDevice(submitHostKey);
      if (targetKey !== draft.target.getState() || (targetKey !== null && !selected?.online)) return Promise.reject(targetUnavailable());
      let targetPayload: PostRouterCommandTarget | undefined;
      let targetStays: (() => boolean) | undefined;
      if (selected !== null) {
        if (!isDeviceId(selected.deviceId) && !(selected.self && hostRef.current.self)) return Promise.reject(targetUnavailable());
        targetStays = holdRead({ device: selected.deviceKey, pmId: selected.pmId, conversationId: selected.conversationId, ...(selected.projectId !== null && { projectId: selected.projectId }) });
        targetPayload = {
          ...(isDeviceId(selected.deviceId) ? { deviceId: selected.deviceId } : {}),
          pmId: selected.pmId,
          ...(selected.projectId !== null ? { projectId: selected.projectId } : {}),
        };
      }

      const dispatchCommand = (uploaded: Attachment[]) => {
        sendCommand({ text: trimmed, attachments: uploaded, ...(targetPayload !== undefined ? { target: targetPayload } : {}), ...(targetStays !== undefined ? { targetStays } : {}) });
      };

      if (files.length === 0) {
        draft.set("");
        draft.clearTargetIfMatch(targetKey);
        dispatchCommand([]);
        return;
      }

      const hostStays = holdRead({ device: submitHostKey });
      const held = () => hostStays() && draft.target.getState() === targetKey && targetStays?.() !== false;
      const ended = () => (hostStays() ? targetUnavailable() : routerHostChanged());
      return uploadThenSend(files, { client: submitClient, held, ended }, (uploaded) => {
        // Never drop draft/staging or send old-host attachmentIds if the Router Host switched mid-upload.
        if (!mountedRef.current || hostRef.current.key !== submitHostKey) throw routerHostChanged();
        draft.clearIfMatch(trimmed);
        draft.clearTargetIfMatch(targetKey);
        staging.removeSent(files);
        dispatchCommand(uploaded);
      });
    },
    [host.key, targetKey, selected, draft, staging, sendCommand, clientForDevice],
  );

  return {
    host,
    hostClient: clientForDevice(host.key),
    hostState: routerHostStateOf(host, devices),
    hostNeedsUpdate: !host.self && (forbiddenHostKey === host.key || commands.pendingTurns.some((t) => isForbiddenPeerError(t.unsentError))),
    markForbiddenPeer,
    stream,
    commands,
    target,
    source,
    selectTarget,
    send,
    scopeOf,
  };
}
