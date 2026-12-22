import { DEVICE_PROXY_PREFIX, type ConversationId, type DeviceId, type PmId, type ProjectId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";

/** What stopped being readable. Losing the connection is not one of these. */
export type ReadScope =
  | { readonly kind: "session" }
  | { readonly kind: "account" }
  | {
      readonly kind: "device";
      readonly device: DeviceKey;
      /** Set when the computer itself refused us, so open pages can say why they are empty. */
      readonly refusal?: Error;
    }
  | {
      readonly kind: "project";
      readonly device: DeviceKey;
      readonly pmId: PmId;
      readonly projectIds: readonly ProjectId[];
      readonly conversationIds: readonly ConversationId[];
      /** Cards that go with it: `ask:<message>`, `gate:<graph>` and `item:<router item>`. */
      readonly cards: readonly string[];
    }
  | { readonly kind: "conversation"; readonly device: DeviceKey; readonly pmId: PmId | null; readonly conversationId: ConversationId; readonly cards: readonly string[] };

export interface ReadTarget {
  /** null for reads that belong to this browser rather than to a computer. */
  readonly device: DeviceKey | null;
  readonly pmId?: PmId | null;
  readonly projectId?: ProjectId;
  readonly conversationId?: ConversationId;
  /** The card it answers, named as in a scope's `cards`. */
  readonly card?: string;
  /** Holds content of projects the key does not name. */
  readonly mixed?: true;
  /** Local content that also depends on the signed-in account. */
  readonly account?: true;
  /** Cannot be tied to a computer, so every loss of access covers it. */
  readonly unattributed?: true;
}

export type Coverage = "owned" | "mixed" | "none";

const THIS_COMPUTER: DeviceKey = "";

let selfDevice: DeviceId | null = null;

export function bindSelfDevice(id: DeviceId | null): void {
  selfDevice = id;
}

export function readDevice(raw: string | null | undefined): DeviceKey {
  return raw === null || raw === undefined || raw === selfDevice ? THIS_COMPUTER : raw;
}

export function coverageOf(scope: ReadScope, target: ReadTarget): Coverage {
  if (scope.kind === "session") return "owned";
  if (target.unattributed) return scope.kind === "account" || scope.kind === "device" ? "owned" : scope.kind === "project" ? "mixed" : "none";
  if (target.device === null) return "none";
  if (scope.kind === "account") return target.account || target.device !== THIS_COMPUTER ? "owned" : "none";
  if (target.device !== scope.device) return "none";
  if (scope.kind === "device") return "owned";
  const named =
    (target.card !== undefined && scope.cards.includes(target.card)) ||
    (scope.kind === "conversation"
      ? target.conversationId === scope.conversationId
      : (target.pmId != null && target.pmId === scope.pmId) ||
        (target.projectId !== undefined && scope.projectIds.includes(target.projectId)) ||
        (target.conversationId !== undefined && scope.conversationIds.includes(target.conversationId)));
  if (named) return "owned";
  return target.mixed && scope.kind === "project" ? "mixed" : "none";
}

export function scopeCovers(scope: ReadScope, target: ReadTarget): boolean {
  return coverageOf(scope, target) === "owned";
}

interface Epoch {
  readonly id: number;
  /** When each project or conversation of this computer last stopped being readable. */
  readonly removed: Map<string, number>;
}

let clock = 0;
const epochs = new Map<DeviceKey, Epoch>();
const listeners = new Set<(scope: ReadScope) => void>();

function epochOf(device: DeviceKey): Epoch {
  let epoch = epochs.get(device);
  if (epoch === undefined) {
    epoch = { id: ++clock, removed: new Map() };
    epochs.set(device, epoch);
  }
  return epoch;
}

/** Names the current authorization of a target. A value is never reused, even when the same ids come back. */
export function readOwnerId({ device, pmId, projectId, conversationId }: ReadTarget): string {
  const { id, removed } = epochOf(device ?? THIS_COMPUTER);
  return [id, removed.get(`pm:${pmId}`) ?? 0, removed.get(`project:${projectId}`) ?? 0, removed.get(`conversation:${conversationId}`) ?? 0].join(".");
}

/** Captures the authorization a request starts under; the result turns false for good once that access ends. */
export function holdRead(target: ReadTarget): () => boolean {
  const started = readOwnerId(target);
  return () => readOwnerId(target) === started;
}

const DEVICE_PATH = new RegExp(`^${DEVICE_PROXY_PREFIX}/([^/]+)(?=/)`);
const PATH_ENTITY = /^\/api\/(pms\/|memory\/pm:|projects\/|conversations\/)(\d+)(?=[/?]|$)/;

/** Every request of this app is built from the shared path table, so its path names whose content it asks for. */
export function readTargetOfPath(path: string): ReadTarget {
  const proxied = DEVICE_PATH.exec(path);
  const device = readDevice(proxied?.[1]);
  const entity = PATH_ENTITY.exec(proxied ? path.slice(proxied[0].length) : path);
  if (entity === null) return { device };
  const id = Number(entity[2]);
  if (entity[1] === "projects/") return { device, projectId: id };
  return entity[1] === "conversations/" ? { device, conversationId: id } : { device, pmId: id };
}

export function onReadScopeRemoved(listener: (scope: ReadScope) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Ends an authorization first and tells the owners of its content second, so nothing they start can pass as the old one. */
export function revokeReadScope(scope: ReadScope): void {
  clock++;
  if (scope.kind === "session") epochs.clear();
  else if (scope.kind === "account") {
    for (const device of epochs.keys()) if (device !== THIS_COMPUTER) epochs.delete(device);
  } else if (scope.kind === "device") epochs.delete(scope.device);
  else {
    const { removed } = epochOf(scope.device);
    if (scope.kind === "conversation") removed.set(`conversation:${scope.conversationId}`, clock);
    else {
      removed.set(`pm:${scope.pmId}`, clock);
      for (const id of scope.projectIds) removed.set(`project:${id}`, clock);
      for (const id of scope.conversationIds) removed.set(`conversation:${id}`, clock);
    }
  }
  for (const listener of [...listeners]) listener(scope);
}
