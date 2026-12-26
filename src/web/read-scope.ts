import { DEVICE_PROXY_PREFIX, type ConversationId, type DeviceId, type PmId, type ProjectId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { READ_REMOVALS_MAX } from "./limits.ts";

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
      /** As many as are known. Content that may outlast this list names its project itself. */
      readonly conversationIds: readonly ConversationId[];
    }
  | { readonly kind: "conversation"; readonly device: DeviceKey; readonly pmId: PmId | null; readonly conversationId: ConversationId };

export interface ReadTarget {
  /** null for reads that belong to this browser rather than to a computer. */
  readonly device: DeviceKey | null;
  readonly pmId?: PmId | null;
  readonly projectId?: ProjectId;
  readonly conversationId?: ConversationId;
  /** Holds content of projects the key does not name. */
  readonly mixed?: true;
  /** Local content that also depends on the signed-in account. */
  readonly account?: true;
  /** Cannot be tied to a computer, or to a project of the named one, so every loss that may cover it does. */
  readonly unattributed?: true;
}

/** Whose card it is, from whoever shows it. No project given means unknown, null means that it has none. */
export interface CardOwner {
  readonly pmId?: PmId | null | undefined;
  readonly conversationId?: ConversationId | undefined;
}

/** What is typed into a card goes with its owner, which has to be known here: later the card may be listed nowhere. */
export function cardTarget(device: DeviceKey, { pmId, conversationId }: CardOwner): ReadTarget {
  return { device, ...(pmId === undefined ? { unattributed: true } : { pmId }), ...(conversationId === undefined ? {} : { conversationId }) };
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
  if (target.device === null) {
    if (!target.unattributed) return "none";
    return scope.kind === "account" || scope.kind === "device" ? "owned" : scope.kind === "project" ? "mixed" : "none";
  }
  if (scope.kind === "account") return target.account || target.device !== THIS_COMPUTER ? "owned" : "none";
  if (target.device !== scope.device) return "none";
  if (scope.kind === "device") return "owned";
  if (target.unattributed && (scope.kind === "project" || target.conversationId === undefined)) return "owned";
  const named =
    scope.kind === "conversation"
      ? target.conversationId === scope.conversationId
      : (target.pmId != null && target.pmId === scope.pmId) ||
        (target.projectId !== undefined && scope.projectIds.includes(target.projectId)) ||
        (target.conversationId !== undefined && scope.conversationIds.includes(target.conversationId));
  if (named) return "owned";
  return target.mixed && scope.kind === "project" ? "mixed" : "none";
}

export function scopeCovers(scope: ReadScope, target: ReadTarget): boolean {
  return coverageOf(scope, target) === "owned";
}

interface Epoch {
  readonly since: number;
  /** When each project or conversation of this computer last stopped being readable, the latest at the end. */
  readonly removed: Map<string, number>;
  /** The latest removal no longer listed in `removed`. */
  forgotten: number;
}

let clock = 0;
const epochs = new Map<DeviceKey, Epoch>();
const listeners = new Set<(scope: ReadScope) => void>();

function epochOf(device: DeviceKey): Epoch {
  let epoch = epochs.get(device);
  if (epoch === undefined) {
    epoch = { since: ++clock, removed: new Map(), forgotten: 0 };
    epochs.set(device, epoch);
  }
  return epoch;
}

/** Names the current authorization for a computer. It is never used again once that access ends. */
export const deviceGrant = (device: DeviceKey): number => epochOf(device).since;

function markRemoved(epoch: Epoch, entity: string): void {
  const { removed } = epoch;
  removed.delete(entity);
  removed.set(entity, clock);
  if (removed.size <= READ_REMOVALS_MAX) return;
  const [oldest, at] = removed.entries().next().value!;
  removed.delete(oldest);
  epoch.forgotten = at;
}

/** Captures the authorization a request or an open file starts under; the result turns false for good once that access ends. */
export function holdRead({ device, pmId, projectId, conversationId, unattributed }: ReadTarget): () => boolean {
  const key = device ?? THIS_COMPUTER;
  epochOf(key);
  const started = clock;
  const entities = [...(pmId == null ? [] : [`pm:${pmId}`]), ...(projectId === undefined ? [] : [`project:${projectId}`]), ...(conversationId === undefined ? [] : [`conversation:${conversationId}`])];
  return () => {
    const { since, removed, forgotten } = epochOf(key);
    if (since > started || entities.some((entity) => (removed.get(entity) ?? forgotten) > started)) return false;
    if (!unattributed) return true;
    // As in coverageOf: with no project known, the end of any may be the end of this.
    return forgotten <= started && ![...removed].some(([entity, at]) => at > started && (conversationId === undefined || entity.startsWith("pm:")));
  };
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

function endEpoch(scope: ReadScope): void {
  clock++;
  if (scope.kind === "session") epochs.clear();
  else if (scope.kind === "account") {
    for (const device of epochs.keys()) if (device !== THIS_COMPUTER) epochs.delete(device);
  } else if (scope.kind === "device") epochs.delete(scope.device);
  else {
    const epoch = epochOf(scope.device);
    if (scope.kind === "conversation") markRemoved(epoch, `conversation:${scope.conversationId}`);
    else {
      markRemoved(epoch, `pm:${scope.pmId}`);
      for (const id of scope.projectIds) markRemoved(epoch, `project:${id}`);
      for (const id of scope.conversationIds) markRemoved(epoch, `conversation:${id}`);
    }
  }
}

function tell(scope: ReadScope): void {
  for (const listener of [...listeners]) {
    if (!listeners.has(listener)) continue;
    try {
      listener(scope);
    } catch (err) {
      // Content left behind because another owner failed would stay readable, so the failure is reported on its own.
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

/**
 * Applies one change that ends these authorizations. All of them end first, so nothing started from here on can pass as
 * an old one. `apply` then puts the whole change in place, and only after that the owners of the content are told.
 */
export function revokeReadScopes(scopes: readonly ReadScope[], apply?: () => void): void {
  scopes.forEach(endEpoch);
  try {
    apply?.();
  } finally {
    scopes.forEach(tell);
  }
}

export function revokeReadScope(scope: ReadScope): void {
  revokeReadScopes([scope]);
}
