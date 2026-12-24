import {
  InfiniteQueryObserver,
  notifyManager,
  useInfiniteQuery,
  type InfiniteData,
  type InfiniteQueryObserverOptions,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  ROUTER_STREAM_LIVE_MAX,
  ROUTER_STREAM_MAX_PAGES,
  ROUTER_STREAM_PAGE_SIZE,
  type RouterItemsPage,
  type RouterReportItem,
} from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import type { DeviceKey } from "./devices.ts";
import { useHubQueryClient } from "./query-client.ts";
import {
  briefingEntryOfReport,
  mergeRouterStream,
  turnEntryOfCommand,
  type FleetRouterStream,
  type RouterBriefingEntry,
  type RouterDeviceBriefings,
  type RouterStreamEntry,
  type RouterStreamPos,
  type RouterStreamSource,
  type RouterTurnEntry,
} from "./router-stream.ts";

interface DevicePagerSnapshot {
  key: string;
  data: InfiniteData<RouterItemsPage> | undefined;
  isError: boolean;
  isFetching: boolean;
  hasNextPage: boolean;
}

type BriefingObserver = InfiniteQueryObserver<
  RouterItemsPage,
  Error,
  InfiniteData<RouterItemsPage>,
  readonly unknown[],
  string | null
>;

type BriefingObserverOptions = InfiniteQueryObserverOptions<
  RouterItemsPage,
  Error,
  InfiniteData<RouterItemsPage>,
  readonly unknown[],
  string | null
>;

function makeBriefingOptions(
  deviceKey: string,
  oldestCursor: string | null,
  clientForDevice: (deviceKey: string) => HubClient,
): BriefingObserverOptions {
  return {
    queryKey: ["router-stream", "briefings", deviceKey, oldestCursor] as const,
    initialPageParam: oldestCursor,
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      clientForDevice(deviceKey).fetchRouterItems({
        cursor: pageParam,
        limit: ROUTER_STREAM_PAGE_SIZE,
        kind: "report",
      }),
    getNextPageParam: (lastPage: RouterItemsPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    getPreviousPageParam: () => undefined,
    maxPages: ROUTER_STREAM_MAX_PAGES,
    staleTime: Infinity,
    enabled: false,
    retry: false,
  };
}

function useDeviceBriefingPagers(
  devices: readonly RouterDeviceBriefings[],
  clientForDevice: (deviceKey: string) => HubClient,
  qc: QueryClient,
) {
  const entriesRef = useRef(
    new Map<string, { cursor: string | null; clientForDevice: typeof clientForDevice; observer: BriefingObserver }>(),
  );
  const snapshotRef = useRef<readonly DevicePagerSnapshot[]>([]);

  for (const dev of devices) {
    const existing = entriesRef.current.get(dev.key);
    if (!existing) {
      const opts = makeBriefingOptions(dev.key, dev.oldestCursor, clientForDevice);
      entriesRef.current.set(dev.key, {
        cursor: dev.oldestCursor,
        clientForDevice,
        observer: new InfiniteQueryObserver(qc, opts),
      });
    } else if (existing.cursor !== dev.oldestCursor || existing.clientForDevice !== clientForDevice) {
      existing.cursor = dev.oldestCursor;
      existing.clientForDevice = clientForDevice;
      existing.observer.setOptions(makeBriefingOptions(dev.key, dev.oldestCursor, clientForDevice));
    }
  }

  useEffect(() => {
    const activeKeys = new Set(devices.map((d) => d.key));
    for (const [key] of entriesRef.current) {
      if (!activeKeys.has(key)) {
        entriesRef.current.delete(key);
        qc.removeQueries({ queryKey: ["router-stream", "briefings", key] });
      }
    }
  }, [devices, qc]);

  const deviceKeysSig = devices.map((d) => `${d.key}:${d.oldestCursor ?? ""}`).join("|");

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const batched = notifyManager.batchCalls(onStoreChange);
      const unsubs: Array<() => void> = [];
      for (const dev of devices) {
        const rec = entriesRef.current.get(dev.key);
        if (rec) {
          unsubs.push(rec.observer.subscribe(batched));
          rec.observer.updateResult();
        }
      }
      return () => {
        for (const u of unsubs) u();
      };
    },
    [deviceKeysSig],
  );

  const getSnapshot = useCallback((): readonly DevicePagerSnapshot[] => {
    const next: DevicePagerSnapshot[] = devices.map((dev) => {
      const res = entriesRef.current.get(dev.key)?.observer.getCurrentResult();
      return {
        key: dev.key,
        data: res?.data,
        isError: Boolean(res?.isError),
        isFetching: Boolean(res?.isFetching),
        hasNextPage: Boolean(res?.hasNextPage),
      };
    });
    const prev = snapshotRef.current;
    if (
      prev.length === next.length &&
      next.every((cur, i) => {
        const p = prev[i]!;
        return (
          p.key === cur.key &&
          p.data === cur.data &&
          p.isError === cur.isError &&
          p.isFetching === cur.isFetching &&
          p.hasNextPage === cur.hasNextPage
        );
      })
    ) {
      return prev;
    }
    snapshotRef.current = next;
    return next;
  }, [deviceKeysSig]);

  const snapshots = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const fetchDevicePage = useCallback((deviceKey: string) => {
    const rec = entriesRef.current.get(deviceKey);
    if (!rec) return;
    const cur = rec.observer.getCurrentResult();
    if (cur.data === undefined) void rec.observer.refetch();
    else void rec.observer.fetchNextPage();
  }, []);

  return { snapshots, fetchDevicePage };
}

const ACKED_BRIEFINGS_MAX = ROUTER_STREAM_LIVE_MAX * 4;
const ackedBriefingsByClient = new WeakMap<QueryClient, Set<string>>();

function getAckedBriefings(qc: QueryClient): Set<string> {
  let set = ackedBriefingsByClient.get(qc);
  if (set === undefined) {
    set = new Set();
    ackedBriefingsByClient.set(qc, set);
  }
  return set;
}

function addAckedBriefing(set: Set<string>, key: string): void {
  if (!set.has(key) && set.size >= ACKED_BRIEFINGS_MAX) {
    const oldest = set.keys().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

/** Which briefing the reader had not seen when Router was opened. It stays the same during the visit. */
function useNewDivider(devices: readonly RouterDeviceBriefings[], qc: QueryClient): string | null {
  const ackedBriefings = getAckedBriefings(qc);
  const newDividerCaptureRef = useRef<{ key: string | null; seenDevices: Set<string> }>({
    key: null,
    seenDevices: new Set(),
  });
  {
    const cap = newDividerCaptureRef.current;
    let earliest: RouterBriefingEntry | null = null;
    for (const dev of devices) {
      if (cap.seenDevices.has(dev.key)) continue;
      if (cap.key === null) {
        for (const b of dev.briefings) {
          if (
            b.report.status === "unread" &&
            !ackedBriefings.has(b.key) &&
            (earliest === null || b.createdAt < earliest.createdAt || (b.createdAt === earliest.createdAt && b.key < earliest.key))
          ) {
            earliest = b;
          }
        }
      }
      cap.seenDevices.add(dev.key);
    }
    if (cap.key === null && earliest !== null) {
      cap.key = earliest.key;
    }
  }
  return newDividerCaptureRef.current.key;
}

/** Reports the briefings on screen as read, once for each set of unread ones. */
function useBriefingsRead(devices: readonly RouterDeviceBriefings[], clientForDevice: (deviceKey: string) => HubClient, qc: QueryClient): void {
  const sentUnreadSigRef = useRef(new Map<string, string>());
  const failedReadRef = useRef(new Set<string>());
  useEffect(() => {
    const flushRead = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const acked = getAckedBriefings(qc);
      const activeDeviceKeys = new Set(devices.map((d) => d.key));
      for (const key of sentUnreadSigRef.current.keys()) {
        if (!activeDeviceKeys.has(key)) {
          sentUnreadSigRef.current.delete(key);
          failedReadRef.current.delete(key);
        }
      }
      for (const dev of devices) {
        if (dev.link === "lost") {
          // Its state is checked again before it reopens, so whatever is still unread then was never recorded.
          sentUnreadSigRef.current.delete(dev.key);
          failedReadRef.current.delete(dev.key);
        }
        if (dev.link !== "writable") continue;
        const unreadIds: number[] = [];
        const unreadKeys: string[] = [];
        for (const b of dev.briefings) {
          if (b.report.status === "archived") {
            acked.delete(b.key);
          } else if (!acked.has(b.key)) {
            unreadIds.push(b.report.id);
            unreadKeys.push(b.key);
          }
        }
        if (unreadIds.length === 0) {
          sentUnreadSigRef.current.delete(dev.key);
          failedReadRef.current.delete(dev.key);
          continue;
        }
        unreadIds.sort((a, b) => a - b);
        const sig = unreadIds.join(",");
        if (sentUnreadSigRef.current.get(dev.key) === sig) continue;
        sentUnreadSigRef.current.set(dev.key, sig);
        failedReadRef.current.delete(dev.key);
        clientForDevice(dev.key)
          .postArchiveAllRouterReports()
          .then(() => {
            for (const k of unreadKeys) addAckedBriefing(acked, k);
          })
          .catch(() => {
            if (sentUnreadSigRef.current.get(dev.key) === sig) failedReadRef.current.add(dev.key);
          });
      }
    };
    flushRead();
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") return;
      for (const key of failedReadRef.current) sentUnreadSigRef.current.delete(key);
      failedReadRef.current.clear();
      flushRead();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [devices, clientForDevice, qc]);
}

export interface RouterEntriesInput {
  stream: FleetRouterStream;
  hostKey: DeviceKey;
  selfId: string | undefined;
  pendingTurns: readonly RouterTurnEntry[];
  clientForDevice: (deviceKey: string) => HubClient;
  onForbiddenPeer?: (() => void) | undefined;
}

export interface RouterEntries {
  entries: readonly RouterStreamEntry[];
  hasMore: boolean;
  anyError: boolean;
  anyFetching: boolean;
  loadEarlier: () => void;
  /** The first briefing that nobody had seen when Router was opened. */
  newDividerKey: string | null;
}

/** The conversation with Router, oldest first, with its earlier pages. Showing it marks its briefings as read. */
export function useRouterEntries({ stream, hostKey, selfId, pendingTurns, clientForDevice, onForbiddenPeer }: RouterEntriesInput): RouterEntries {
  const qc = useHubQueryClient();

  const commandsQuery = useInfiniteQuery(
    {
      queryKey: ["router-stream", "commands", hostKey, stream.oldestCommandCursor] as const,
      initialPageParam: stream.oldestCommandCursor,
      queryFn: ({ pageParam }) =>
        clientForDevice(hostKey).fetchRouterCommands({ cursor: pageParam, limit: ROUTER_STREAM_PAGE_SIZE }),
      getNextPageParam: (lastPage) => (lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined),
      getPreviousPageParam: () => undefined,
      maxPages: ROUTER_STREAM_MAX_PAGES,
      staleTime: Infinity,
      enabled: false,
      retry: false,
    },
    qc,
  );

  useEffect(() => {
    const err = commandsQuery.error;
    if (err instanceof ApiError && err.status === 403 && err.code === "forbidden_peer") {
      onForbiddenPeer?.();
    }
  }, [commandsQuery.error, onForbiddenPeer]);

  const { snapshots: briefingSnapshots, fetchDevicePage } = useDeviceBriefingPagers(
    stream.devices,
    clientForDevice,
    qc,
  );

  const newDividerKey = useNewDivider(stream.devices, qc);
  useBriefingsRead(stream.devices, clientForDevice, qc);

  const { entries, hasMore, anyError, anyFetching, loadTargets } = useMemo(() => {
    const liveCmdIds = new Set<number>();
    const liveClientIds = new Set<string>();
    for (const t of stream.turns) {
      if (t.command) liveCmdIds.add(t.command.id);
      if (t.clientId) liveClientIds.add(t.clientId);
    }
    const olderTurns: RouterTurnEntry[] = [];
    const cmdPages = commandsQuery.data?.pages ?? [];
    let oldestCmd: { createdAt: number; id: number } | null = stream.oldestCommand;
    for (const page of cmdPages) {
      for (const cmd of page.commands) {
        if (oldestCmd === null || cmd.createdAt < oldestCmd.createdAt || (cmd.createdAt === oldestCmd.createdAt && cmd.id < oldestCmd.id)) {
          oldestCmd = cmd;
        }
        if (cmd.status === "cancelled" || liveCmdIds.has(cmd.id)) continue;
        liveCmdIds.add(cmd.id);
        if (cmd.clientId) liveClientIds.add(cmd.clientId);
        olderTurns.push(turnEntryOfCommand(cmd, selfId, false));
      }
    }

    const activePending = pendingTurns.filter((p) => !liveClientIds.has(p.clientId));
    const persistedTurns = olderTurns.length > 0 ? [...olderTurns, ...stream.turns] : stream.turns;
    const allTurns = activePending.length > 0 ? [...persistedTurns, ...activePending] : persistedTurns;

    const cmdNeverFetched = commandsQuery.data === undefined && !commandsQuery.isError;
    const cmdHasMore = cmdNeverFetched
      ? stream.commandsHasMore
      : commandsQuery.isError || (Boolean(commandsQuery.hasNextPage) && cmdPages.length < ROUTER_STREAM_MAX_PAGES);
    const cmdLoadedDownTo: RouterStreamPos | null =
      cmdHasMore && oldestCmd !== null ? { createdAt: oldestCmd.createdAt, kind: "turn", deviceKey: "", id: oldestCmd.id } : null;

    const sources: RouterStreamSource[] = [
      { entries: allTurns, loadedDownTo: cmdLoadedDownTo, hasMore: cmdHasMore },
    ];
    const nextTargets: Array<
      | { kind: "commands"; isError: boolean }
      | { kind: "device"; deviceKey: string; isError: boolean }
    > = [];
    if (cmdHasMore) {
      nextTargets.push({ kind: "commands", isError: commandsQuery.isError });
    }

    let errored = commandsQuery.isError && cmdHasMore;
    let fetching = commandsQuery.isFetching;

    for (let i = 0; i < stream.devices.length; i++) {
      const dev = stream.devices[i]!;
      const snap = briefingSnapshots[i];
      const liveRepIds = new Set<number>();
      for (const b of dev.briefings) liveRepIds.add(b.report.id);

      const olderBriefings: RouterBriefingEntry[] = [];
      const repPages = snap?.data?.pages ?? [];
      let oldestRep: { createdAt: number; id: number } | null = dev.oldestReport;
      for (const page of repPages) {
        for (const item of page.items) {
          if (oldestRep === null || item.createdAt < oldestRep.createdAt || (item.createdAt === oldestRep.createdAt && item.id < oldestRep.id)) {
            oldestRep = item;
          }
          if (item.kind !== "report" || liveRepIds.has(item.id)) continue;
          liveRepIds.add(item.id);
          const entry = briefingEntryOfReport(item as RouterReportItem, {
            deviceKey: dev.key,
            deviceName: dev.name,
            self: dev.self,
            pmById: dev.pmById,
            projectById: dev.projectById,
            live: false,
          });
          if (entry !== null) olderBriefings.push(entry);
        }
      }

      const allBriefings = olderBriefings.length > 0 ? [...olderBriefings, ...dev.briefings] : dev.briefings;
      const repNeverFetched = snap === undefined || (snap.data === undefined && !snap.isError);
      const repHasMore =
        dev.online &&
        (repNeverFetched
          ? dev.hasMore
          : Boolean(snap?.isError) || (Boolean(snap?.hasNextPage) && repPages.length < ROUTER_STREAM_MAX_PAGES));
      const repLoadedDownTo: RouterStreamPos | null =
        repHasMore && oldestRep !== null
          ? { createdAt: oldestRep.createdAt, kind: "briefing", deviceKey: dev.key, id: oldestRep.id }
          : null;

      sources.push({ entries: allBriefings, loadedDownTo: repLoadedDownTo, hasMore: repHasMore });
      if (repHasMore) {
        const devErr = Boolean(snap?.isError);
        if (devErr) errored = true;
        nextTargets.push({ kind: "device", deviceKey: dev.key, isError: devErr });
      }
      if (snap?.isFetching) fetching = true;
    }

    const merged = mergeRouterStream(sources);
    return {
      entries: merged.entries,
      hasMore: merged.hasMore,
      anyError: errored,
      anyFetching: fetching,
      loadTargets: nextTargets,
    };
  }, [
    stream,
    selfId,
    pendingTurns,
    commandsQuery.data,
    commandsQuery.isError,
    commandsQuery.isFetching,
    commandsQuery.hasNextPage,
    briefingSnapshots,
  ]);

  const handleLoadEarlier = useCallback(() => {
    if (anyFetching) return;
    const targets = anyError ? loadTargets.filter((t) => t.isError) : loadTargets;
    for (const target of targets) {
      if (target.kind === "commands") {
        if (commandsQuery.data === undefined) void commandsQuery.refetch();
        else void commandsQuery.fetchNextPage();
      } else {
        fetchDevicePage(target.deviceKey);
      }
    }
  }, [anyFetching, anyError, loadTargets, commandsQuery, fetchDevicePage]);

  return { entries, hasMore, anyError, anyFetching, loadEarlier: handleLoadEarlier, newDividerKey };
}
