import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useState } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import type { ConversationId, PmId } from "../shared/index.ts";
import type { DeviceKey, DeviceRead, DeviceStatus, DeviceView } from "./devices.ts";
import { isReadOnly } from "./devices.ts";
import { endsAccess } from "./read-cache.ts";
import { onReadScopeRemoved, readDevice, scopeCovers, type ReadScope, type ReadTarget } from "./read-scope.ts";
import { readTimeOf } from "./read-times.ts";
import type { HubState } from "./state.ts";

export interface ReadError {
  readonly cause: unknown;
  readonly target: ReadTarget;
}

export interface ReadView<T> {
  /** undefined: never read, cleared or evicted. null and an empty list are answers. */
  readonly data: T | undefined;
  readonly updatedAt: number | null;
  readonly status: DeviceStatus;
  readonly firstRead: boolean;
  readonly error: ReadError | null;
  /** null while the computer can't be asked again. */
  readonly retry: (() => void) | null;
}

export interface ReadList<T> extends ReadView<readonly T[]> {
  /** False means more may exist, so no exact total and no "all clear". */
  readonly complete: boolean;
}

/** The part of a query result a view needs; hubSource gives already subscribed live state the same shape. */
export interface ReadSource<T> {
  readonly data: T | undefined;
  readonly dataUpdatedAt: number;
  readonly error: unknown;
  readonly isFetching: boolean;
  readonly refetch?: () => unknown;
}

type Readable<T> = Pick<StoreApi<T>, "getState" | "getInitialState" | "subscribe">;

/** Readable only: the devices store derives it together with its list. */
export interface ReadsStore extends Readable<ReadonlyMap<DeviceKey, DeviceRead>> {
  /** The live content behind those reads, and a way to ask for a conversation that is not in it. */
  readonly live?: Readable<{ readonly devices: readonly DeviceView[] }> & { readonly ensureConversation: (device: DeviceKey, id: ConversationId) => void };
}

const UNKNOWN_DEVICE: DeviceRead = { status: "unreachable", lastOnlineAt: null, writable: false };
const NO_DEVICES: ReadsStore = createStore(() => new Map<DeviceKey, DeviceRead>());

const DeviceReadsContext = createContext(NO_DEVICES);
export const DeviceReadsProvider = DeviceReadsContext.Provider;

export function useDeviceRead(device: string | null): DeviceRead {
  return useStore(useContext(DeviceReadsContext), (reads) => reads.get(readDevice(device)) ?? UNKNOWN_DEVICE);
}

const NO_LIVE: NonNullable<ReadsStore["live"]> = { ...createStore(() => ({ devices: [] })), ensureConversation: () => {} };

/** Reads one value from a computer's live content. `select` must return the same reference while nothing it reads changed. */
export function useLiveRead<T>(device: string | null, select: (state: HubState | undefined) => T): T {
  const { live = NO_LIVE } = useContext(DeviceReadsContext);
  const key = readDevice(device);
  return useStore(live, ({ devices }) => select(devices.find((d) => d.key === key)?.state));
}

export function useEnsureConversation() {
  return (useContext(DeviceReadsContext).live ?? NO_LIVE).ensureConversation;
}

export function hubSource<T>(state: Pick<HubState, "phase" | "loadError" | "readAt">, pmId: PmId | null, data: T, refetch?: () => unknown): ReadSource<T> {
  const updatedAt = readTimeOf(state, pmId);
  return {
    data: updatedAt === null ? undefined : data,
    dataUpdatedAt: updatedAt ?? 0,
    error: state.phase === "error" ? (state.loadError ?? new Error("Snapshot unavailable")) : null,
    isFetching: state.phase === "loading",
    ...(refetch ? { refetch } : {}),
  };
}

/** False for a reading received under an ended authorization, which a parent that has not re-rendered yet may still pass down. */
function useOwnReading(target: ReadTarget, data: unknown, at: number): boolean {
  const [ended, setEnded] = useState<{ data: unknown; at: number } | null>(null);
  const end = useEffectEvent((scope: ReadScope) => {
    if (scopeCovers(scope, target)) setEnded({ data, at });
  });
  useEffect(() => onReadScopeRemoved((scope) => end(scope)), []);
  return ended === null || ended.data !== data || ended.at !== at;
}

export function useReadView<T>(target: ReadTarget, source: ReadSource<T>): ReadView<T> {
  const { pmId, projectId, conversationId } = target;
  const device = readDevice(target.device);
  const { status } = useDeviceRead(device);
  const { dataUpdatedAt, error: cause, isFetching, refetch } = source;
  const own = useOwnReading({ ...target, device }, source.data, dataUpdatedAt);
  const data = own && !endsAccess(cause) ? source.data : undefined;
  const updatedAt = data === undefined ? null : dataUpdatedAt;
  const waiting = isFetching || status === "connecting" || status === "reconnecting";
  const firstRead = data === undefined && cause == null && waiting && !isReadOnly(status);
  const error = useMemo<ReadError | null>(
    () => (cause == null ? null : { cause, target: { device, ...(pmId == null ? {} : { pmId }), ...(projectId === undefined ? {} : { projectId }), ...(conversationId === undefined ? {} : { conversationId }) } }),
    [cause, device, pmId, projectId, conversationId],
  );
  const again = useCallback(() => void refetch?.(), [refetch]);
  const retry = refetch && status === "online" ? again : null;
  return useMemo(() => ({ data, updatedAt, status, firstRead, error, retry }), [data, updatedAt, status, firstRead, error, retry]);
}

export function useReadList<T>(target: ReadTarget, source: ReadSource<readonly T[]>, sourcesComplete: boolean): ReadList<T> {
  const view = useReadView(target, source);
  const complete = sourcesComplete && view.data !== undefined;
  return useMemo(() => ({ ...view, complete }), [view, complete]);
}
