import type { ConversationId, DeviceId, DeviceInfo, MeshLinkKind } from "../shared/index.ts";
import { formatAgo, JUST_NOW } from "./format.ts";
import type { HubState } from "./state.ts";

export type DeviceKey = DeviceId | typeof LOCAL_DEVICE;

export const LOCAL_DEVICE = "";

export const OFFLINE_AFTER_MS = 30_000;

export type DeviceStatus = "connecting" | "online" | "reconnecting" | "offline" | "unreachable";

export interface DeviceView {
  key: DeviceKey;
  info: DeviceInfo;
  state: HubState;
  status: DeviceStatus;
  lastOnlineAt: number | null;
}

export function projectDeviceLabel({ key, info }: DeviceView, devices: readonly DeviceView[], normalize = (name: string) => name): string {
  const peers = devices.filter(d => d.key !== key && normalize(d.info.name) === normalize(info.name));
  if (!peers.length) return info.name;
  if (info.self) return `${info.name} (This computer)`;
  const short = info.id.slice(0, 8);
  const id = peers.some(d => d.info.id.startsWith(short)) ? info.id : short;
  return `${info.name} (${id})`;
}

export function deviceKeyOf(routeDevice: DeviceId | undefined, selfId: DeviceId | null): DeviceKey {
  return routeDevice === undefined || routeDevice === selfId ? LOCAL_DEVICE : routeDevice;
}

export function routeDeviceOf(key: DeviceKey): { device?: DeviceId } {
  return key === LOCAL_DEVICE ? {} : { device: key };
}

export function conversationKey(key: DeviceKey, id: ConversationId): string {
  return key === LOCAL_DEVICE ? String(id) : `${key}/${id}`;
}

export interface LinkHistory {
  lastOnlineAt: number | null;
  disconnectedAt: number | null;
}

export function deviceStatus(state: Pick<HubState, "phase" | "connection">, link: LinkHistory, now: number): DeviceStatus {
  if (state.phase !== "ready") return state.phase === "loading" && link.lastOnlineAt === null ? "connecting" : link.lastOnlineAt === null ? "unreachable" : "offline";
  if (state.connection === "open") return "online";
  if (link.disconnectedAt === null) return state.connection === "connecting" ? "connecting" : "reconnecting";
  return now - link.disconnectedAt < OFFLINE_AFTER_MS ? "reconnecting" : "offline";
}

export type WriteState = Pick<HubState, "phase" | "connection" | "recovering">;

/** The one rule for writing. A computer can be online and still not take writes while it is being checked. */
export function takesWrites(state: WriteState): boolean {
  return state.phase === "ready" && state.connection === "open" && !state.recovering;
}

export function isDeviceWritable(status: DeviceStatus | undefined, state: WriteState): boolean {
  return status === "online" && takesWrites(state);
}

/** What a screen may show and do with one computer. `writable` is isDeviceWritable. */
export interface DeviceRead {
  readonly status: DeviceStatus;
  /** While online this stays at the moment it came online, so live updates do not re-render its readers. */
  readonly lastOnlineAt: number | null;
  readonly writable: boolean;
}

export function isReadOnly(status: DeviceStatus): boolean {
  return status === "offline" || status === "unreachable";
}

function canSend(status: DeviceStatus): boolean {
  return status === "online";
}

export function platformLabel(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return platform;
}

export const LINK_LABELS: Readonly<Record<Exclude<MeshLinkKind, "local">, string>> = {
  lan: "Same network",
  relay: "Via relay",
};

const placeholderSelfCache = new Map<string, DeviceInfo>();

export function placeholderSelf(platform: string): DeviceInfo {
  const cached = placeholderSelfCache.get(platform);
  if (cached !== undefined) return cached;
  const info: DeviceInfo = { id: LOCAL_DEVICE, name: "This computer", platform, self: true, online: true, link: "local", fingerprint: null };
  if (placeholderSelfCache.size >= 8) {
    const oldest = placeholderSelfCache.keys().next().value;
    if (oldest !== undefined) placeholderSelfCache.delete(oldest);
  }
  placeholderSelfCache.set(platform, info);
  return info;
}

export function sameDeviceInfo(a: DeviceInfo, b: DeviceInfo): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.platform === b.platform &&
    a.self === b.self &&
    a.online === b.online &&
    a.link === b.link &&
    a.fingerprint === b.fingerprint
  );
}

/** A computer reinstalled under the same id is another one. No fingerprint says nothing either way. */
export function sameFingerprint(a: string | null | undefined, b: string | null | undefined): boolean {
  return a == null || b == null || a === b;
}

export interface OfflineNotice {
  name: string;
  lastOnlineAt: number | null;
}

export function offlineNoticeText({ name, lastOnlineAt }: OfflineNotice, now: number): string {
  const ago = formatAgo(lastOnlineAt ?? now, now);
  return ago === JUST_NOW ? `${name} is offline. Showing content from when it disconnected` : `${name} is offline. Showing content from ${ago}`;
}

export function deviceNotices(device: Pick<DeviceView, "key" | "info" | "status" | "lastOnlineAt">) {
  if (device.key === LOCAL_DEVICE) return { offline: null, link: null };
  const { name } = device.info;
  const offline: OfflineNotice | null = device.status !== "offline" ? null : { name, lastOnlineAt: device.lastOnlineAt };
  const link = { readOnly: isReadOnly(device.status) ? `${name} is offline. Can't send messages right now` : null, waiting: !canSend(device.status) };
  return { offline, link };
}
