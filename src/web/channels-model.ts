import { hashKey, useMutation, useMutationState, useQueries, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FeishuBindCodeResponse,
  FeishuChatPolicyRequest,
  FeishuChatView,
  FeishuConnectionState,
  FeishuCredentialsRequest,
  FeishuStatusView,
} from "../shared/feishu.ts";
import { isDeviceId, pickCenter, type AccountStatusView, type DeviceId } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { LOCAL_DEVICE, placeholderSelf, type DeviceKey } from "./devices.ts";
import { FEISHU_SETUP_POLL_MS } from "./limits.ts";
import { DEFAULT_QUERY_GC_TIME_MS, advanceQueryGeneration, claimQueryTicket, commitQueryTicket, guardedQueryFn, invalidateAccount, queryGenerationOf, releaseQueryGeneration, useHubQueryClient } from "./query-client.ts";
import { settingsClientOf, type SettingsComputer } from "./settings-device-target.ts";

export type FeishuNodePhase = "loading" | "ready" | "offline" | "needs_update" | "unavailable" | "error";
export type FeishuNodeSync = "in_sync" | "out_of_sync" | "unconfigured" | "unknown";

export interface FeishuNode {
  readonly key: DeviceKey;
  readonly deviceId: DeviceId | "";
  readonly name: string;
  readonly platform: string;
  readonly self: boolean;
  readonly isHub: boolean;
  readonly phase: FeishuNodePhase;
  readonly status: FeishuStatusView | null;
  readonly sync: FeishuNodeSync;
  readonly groups: readonly FeishuChatView[];
}

export interface FeishuBot {
  readonly status: FeishuStatusView;
  readonly hostKey: DeviceKey | null;
  readonly missing: readonly string[];
  readonly canSetUp: boolean;
  readonly canManageGroups: boolean;
}

export interface HubOrderRow {
  readonly id: DeviceId;
  /** Null while the account is unavailable, so the order is unknown and cannot be changed. */
  readonly rank: number | null;
  readonly name: string;
  readonly platform: string;
  readonly self: boolean;
  readonly isHub: boolean;
  readonly node: FeishuNode | null;
}

export interface FeishuChannelsView {
  readonly multiDevice: boolean;
  readonly nodes: readonly FeishuNode[];
  readonly local: FeishuNode;
  readonly bot: FeishuBot | null;
  readonly hubOrder: readonly HubOrderRow[] | null;
  readonly priority: readonly DeviceId[];
  readonly hasOfflineComputers: boolean;
}

export interface NodeResult {
  readonly data: FeishuStatusView | undefined;
  readonly error: unknown;
  readonly retained?: boolean;
}

const PENDING_STATES: ReadonlySet<FeishuConnectionState> = new Set(["registering", "connecting", "awaiting_owner"]);
const MANAGED_STATES: ReadonlySet<FeishuConnectionState> = new Set(["awaiting_owner", "connected", "needs_permission"]);
const NO_GROUPS: readonly FeishuChatView[] = [];
const NO_PRIORITY: readonly DeviceId[] = [];
const groupsCache = new WeakMap<FeishuStatusView, readonly FeishuChatView[]>();

export const feishuStatusKey = (key: DeviceKey) => ["feishu-status", key] as const;
const FEISHU_GENERATION_PREFIX = "feishu:";

function statusTarget(device: SettingsComputer, account: string | null, keep: boolean) {
  const scope = [...feishuStatusKey(device.key), account, device.info.id, device.info.fingerprint] as const;
  const owner = hashKey(scope);
  const queryKey = [...scope, keep ? "keep" : "legacy"] as const;
  return { key: device.key, scope, owner, generation: FEISHU_GENERATION_PREFIX + owner, queryKey, keep };
}

type StatusTarget = ReturnType<typeof statusTarget>;

export function feishuPending(status: FeishuStatusView | null | undefined): boolean {
  return status !== undefined && status !== null && PENDING_STATES.has(status.state);
}

function projectGroupsOf(status: FeishuStatusView | null): readonly FeishuChatView[] {
  if (status === null) return NO_GROUPS;
  const hit = groupsCache.get(status);
  if (hit !== undefined) return hit;
  const groups = status.chats.filter((chat) => chat.target.kind === "pm" && !chat.archived);
  const result = groups.length === 0 ? NO_GROUPS : groups;
  groupsCache.set(status, result);
  return result;
}

function revokeStatus(qc: QueryClient, target: StatusTarget, source: "read" | "write" | "removed"): void {
  releaseQueryGeneration(qc, target.owner);
  advanceQueryGeneration(qc, target.generation);
  // Let the denying read report its own error, but stop every sibling read before clearing both lifetimes.
  const sourceHash = source === "read" ? hashKey(target.queryKey) : null;
  void qc.cancelQueries({ queryKey: target.scope, predicate: (query) => query.queryHash !== sourceHash });
  qc.setQueriesData<FeishuStatusView | null>({ queryKey: target.scope }, null);
  if (source === "removed") qc.removeQueries({ queryKey: target.scope, predicate: (q) => !q.getObserversCount() });
}

function accessLost(error: ApiError): boolean {
  return error.status === 401 || (error.status === 404 && error.code === "device_not_found");
}

function statusQuery(qc: QueryClient, target: StatusTarget) {
  return guardedQueryFn<FeishuStatusView | null>(qc, target.generation, target.queryKey, async (signal) => {
    try {
      return await settingsClientOf(target.key).fetchFeishuStatus(signal);
    } catch (error) {
      if (!signal?.aborted && error instanceof ApiError && (accessLost(error) || error.status === 403)) {
        revokeStatus(qc, target, "read");
      }
      throw error;
    }
  });
}

function phaseOf(device: SettingsComputer, result: NodeResult, keep: boolean): FeishuNodePhase {
  if (!keep && result.data !== undefined) return "ready";
  if (device.key !== LOCAL_DEVICE && device.status !== "online") {
    return device.status === "connecting" ? "loading" : "offline";
  }
  if (result.error === null || result.error === undefined) return result.data === undefined || result.retained ? "loading" : "ready";
  if (!(result.error instanceof ApiError)) return "error";
  if (result.error.code === "device_offline") return "offline";
  if (result.error.code === "forbidden_peer") return "needs_update";
  if (result.error.code === "unavailable") return "unavailable";
  return "error";
}

function syncOf(status: FeishuStatusView | null, bot: FeishuStatusView | null): FeishuNodeSync {
  if (status === null || bot === null || bot.appId === null) return "unknown";
  if (status.appId === null) return "unconfigured";
  if (status.appId !== bot.appId || status.ownerOpenId !== bot.ownerOpenId || status.state === "auth_failed") return "out_of_sync";
  return "in_sync";
}

type ReadyNode = { readonly key: DeviceKey; readonly self: boolean; readonly status: FeishuStatusView };

function primaryOf(ready: readonly ReadyNode[], hostKey: DeviceKey | null): FeishuStatusView | null {
  const local = ready.find((n) => n.self)?.status ?? null;
  if (local?.registration) return local;
  const host = ready.find((n) => n.key === hostKey && n.status?.appId)?.status;
  if (host) return host;
  if (local?.appId) return local;
  return ready.find((n) => n.status?.appId)?.status ?? local ?? ready[0]?.status ?? null;
}

function hostKeyOf(computers: readonly SettingsComputer[], ready: readonly ReadyNode[], holder: DeviceId | null | undefined): DeviceKey | null {
  if (holder) return computers.find((c) => c.info.id === holder)?.key ?? null;
  const hosting = ready.find((node) => node.status.hosting);
  if (hosting) return hosting.key;
  const local = ready.find((node) => node.self)?.status;
  return local !== undefined && local.hosting === undefined ? LOCAL_DEVICE : null;
}

function routerCenterHostKey(
  computers: readonly SettingsComputer[],
  draft: readonly { device: SettingsComputer; phase: FeishuNodePhase }[],
  signedIn: Extract<AccountStatusView, { state: "signed_in" }>,
): DeviceKey | null {
  const readyOnlineIds = new Set<DeviceId>();
  for (const { device, phase } of draft) {
    if (phase !== "ready") continue;
    if (device.key !== LOCAL_DEVICE && device.status !== "online") continue;
    if (isDeviceId(device.info.id)) readyOnlineIds.add(device.info.id);
  }
  const picked = pickCenter(signedIn.centerPriority, readyOnlineIds);
  return picked === null ? null : (computers.find((c) => c.info.id === picked)?.key ?? null);
}

export function channelsViewOf(computers: readonly SettingsComputer[], results: readonly NodeResult[], account: AccountStatusView | null, keep = false): FeishuChannelsView {
  const signedIn = account?.state === "signed_in" ? account : null;
  const draft = computers.map((device, i) => {
    const result = results[i] ?? { data: undefined, error: null };
    const phase = phaseOf(device, result, keep);
    const status = phase === "ready" ? result.data! : null;
    const groups = projectGroupsOf(result.data ?? null);
    return { device, phase, status, groups };
  });
  const ready = draft.flatMap((d) => (d.status === null ? [] : [{ key: d.device.key, self: d.device.key === LOCAL_DEVICE, status: d.status }]));
  const feishuHostKey = hostKeyOf(computers, ready, signedIn?.feishuHolder);
  const primary = primaryOf(ready, feishuHostKey);
  const hostKey =
    feishuHostKey !== null
      ? feishuHostKey
      : signedIn !== null && !(keep && signedIn.feishuHolder) && primary?.appId === null
        ? routerCenterHostKey(computers, draft, signedIn)
        : null;
  const nodes: FeishuNode[] = draft.map(({ device, phase, status, groups }) => ({
    key: device.key,
    deviceId: device.info.id,
    name: device.info.name,
    platform: device.info.platform,
    self: device.key === LOCAL_DEVICE,
    isHub: device.key === hostKey,
    phase,
    status,
    sync: syncOf(status, primary),
    groups,
  }));
  const local = nodes.find((n) => n.self)!;
  const missing = [...new Set(nodes.flatMap((n) => n.status?.missing ?? []))];
  const bot: FeishuBot | null =
    primary === null
      ? null
      : {
          status: primary,
          hostKey: !keep || ready.some((node) => node.key === hostKey) ? hostKey : null,
          missing,
          canSetUp: primary.state === "unconfigured" || primary.state === "auth_failed",
          canManageGroups: MANAGED_STATES.has(primary.state),
        };
  const multiDevice = computers.length > 1;
  return {
    multiDevice,
    nodes,
    local,
    bot,
    hubOrder: !multiDevice ? null : signedIn !== null ? hubOrderOf(signedIn, nodes) : unorderedRowsOf(nodes),
    priority: signedIn?.centerPriority ?? NO_PRIORITY,
    hasOfflineComputers: nodes.some((n) => !n.self && n.phase === "offline"),
  };
}

function hubOrderOf(account: Extract<AccountStatusView, { state: "signed_in" }>, nodes: readonly FeishuNode[]): readonly HubOrderRow[] {
  const known = new Map(account.devices.map((d) => [d.id, d]));
  return account.centerPriority.map((id, index) => {
    const node = nodes.find((n) => n.deviceId === id) ?? null;
    const device = known.get(id);
    return {
      id,
      rank: index + 1,
      name: node?.name ?? device?.name ?? id.slice(0, 8),
      platform: node?.platform ?? device?.platform ?? "",
      self: node?.self ?? device?.self ?? false,
      isHub: node?.isHub ?? id === account.feishuHolder,
      node,
    };
  });
}

function unorderedRowsOf(nodes: readonly FeishuNode[]): readonly HubOrderRow[] {
  return nodes.flatMap((node) =>
    node.deviceId === "" ? [] : [{ id: node.deviceId, rank: null, name: node.name, platform: node.platform, self: node.self, isHub: node.isHub, node }],
  );
}

const LOCAL_ONLY: readonly SettingsComputer[] = [{ key: LOCAL_DEVICE, info: placeholderSelf(""), status: "online" }];

function invalidateStatus(qc: QueryClient, target: StatusTarget): void {
  advanceQueryGeneration(qc, target.generation);
  void qc.invalidateQueries({ queryKey: target.scope });
}

/** Sends a write that answers with the computer's status, keeping the response only if no newer write or refresh started meanwhile. */
async function writeStatus(qc: QueryClient, target: StatusTarget, send: () => Promise<FeishuStatusView | null>): Promise<FeishuStatusView | null> {
  const ticket = claimQueryTicket(qc, target.generation);
  const status = await send();
  if (status === null) return null;
  if (commitQueryTicket(qc, target.generation, ticket) && !target.keep) {
    qc.setQueriesData({ queryKey: target.queryKey, exact: true }, status);
    void qc.invalidateQueries({ queryKey: [...target.scope, "keep"] });
  } else void qc.invalidateQueries({ queryKey: target.scope });
  return status;
}

function refreshAll(qc: QueryClient, targets: readonly StatusTarget[]): void {
  for (const target of targets) invalidateStatus(qc, target);
  void invalidateAccount(qc);
}

export type ChannelsScope = "bot" | `node:${DeviceKey}`;

export interface ChannelsActions {
  readonly busy: string | null;
  readonly errors: Readonly<Partial<Record<ChannelsScope, unknown>>>;
  readonly refresh: () => void;
  readonly retryNode: (key: DeviceKey) => void;
  readonly startRegistration: () => void;
  readonly cancelRegistration: () => void;
  readonly connect: (input: FeishuCredentialsRequest) => void;
  readonly disconnect: (dissolveChats: boolean) => Promise<boolean>;
  readonly issueBindCode: (hostKey: DeviceKey) => Promise<FeishuBindCodeResponse | null>;
  readonly resync: (keys: readonly DeviceKey[]) => void;
  readonly setPolicy: (key: DeviceKey, policy: FeishuChatPolicyRequest) => void;
}

function withoutScopes(errors: ChannelsActions["errors"], scopes: readonly ChannelsScope[]): ChannelsActions["errors"] {
  if (!scopes.some((scope) => scope in errors)) return errors;
  return Object.fromEntries(Object.entries(errors).filter(([scope]) => !scopes.includes(scope as ChannelsScope)));
}

interface ChannelSave {
  key: string;
  scope: ChannelsScope;
  finished: Promise<void>;
}

function useChannelSave(qc: QueryClient, identity: string) {
  const mutationKey = ["feishu-save", identity] as const;
  const { mutate } = useMutation({
    mutationKey,
    gcTime: DEFAULT_QUERY_GC_TIME_MS,
    networkMode: "always",
    mutationFn: (save: ChannelSave) => save.finished,
  }, qc);
  const saves = useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => {
      const { scope, key } = state.variables as ChannelSave;
      return { scope, key, status: state.status, error: state.error };
    },
  }, qc);
  const errors = useMemo(() => {
    const result: Partial<Record<ChannelsScope, unknown>> = {};
    for (const save of saves) {
      if (save.status === "error") result[save.scope] = save.error;
      else delete result[save.scope];
    }
    return result;
  }, [saves]);
  return { mutate, errors, busy: saves.findLast(save => save.status === "pending")?.key ?? null };
}

function useChannelsActions(qc: QueryClient, view: FeishuChannelsView, targets: readonly StatusTarget[]): ChannelsActions {
  const identity = useMemo(() => hashKey(targets.map((target) => target.queryKey)), [targets]);
  const latest = useRef({ view, identity });
  latest.current = { view, identity };
  const keep = targets[0]!.keep;
  const targetFor = useCallback((key: DeviceKey) => targets.find((target) => target.key === key), [targets]);
  const { mutate, errors: savedErrors, busy: saving } = useChannelSave(qc, identity);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<ChannelsActions["errors"]>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(async <T,>(busyKey: string, scope: ChannelsScope, op: () => Promise<T>): Promise<T | null> => {
    if (!keep) {
      setBusy(busyKey);
      setErrors((prev) => withoutScopes(prev, [scope]));
    }
    try {
      const request = op();
      // Track completion across pages without retaining credentials or binding codes in mutation variables.
      if (keep) mutate({ key: busyKey, scope, finished: request.then(() => {}) });
      return await request;
    } catch (err) {
      if (!keep && mounted.current) setErrors((prev) => ({ ...prev, [scope]: err }));
      return null;
    } finally {
      if (!keep && mounted.current) setBusy((cur) => (cur === busyKey ? null : cur));
    }
  }, [keep, mutate]);
  const writable = useCallback((key: DeviceKey) => {
    if (latest.current.identity !== identity) return false;
    return !keep || (mounted.current && latest.current.view.nodes.some((node) => node.key === key && node.phase === "ready"));
  }, [identity, keep]);
  const send = useCallback(async <T,>(target: StatusTarget, op: () => Promise<T>, refresh: "caller" | "on-denial"): Promise<T | null> => {
    if (!writable(target.key)) return null;
    const cache = qc.getQueryCache();
    const query = cache.find({ queryKey: target.queryKey });
    if (!query?.state.data || (target.keep && query.state.error)) return null;
    // The same key can be authorized again before an earlier operation completes.
    const owner = queryGenerationOf(qc, target.owner);
    const readers = cache.findAll({ queryKey: target.scope });
    const current = () => queryGenerationOf(qc, target.owner) === owner;
    try {
      const value = await op();
      return current() && cache.get(query.queryHash) === query ? value : null;
    } catch (error) {
      if (!current() || !readers.some((reader) => cache.get(reader.queryHash) === reader)) return null;
      if (error instanceof ApiError && (accessLost(error) || error.status === 403)) {
        if (accessLost(error)) revokeStatus(qc, target, "write");
        if (refresh === "on-denial") invalidateStatus(qc, target);
      }
      throw error;
    }
  }, [qc, writable]);
  const local = useCallback(
    async (busyKey: string, op: () => Promise<FeishuStatusView>) => {
      const target = targetFor(LOCAL_DEVICE);
      if (!target || !writable(LOCAL_DEVICE)) return null;
      return run(busyKey, "bot", async () => {
        try {
          return await writeStatus(qc, target, () => send(target, op, "caller"));
        } finally {
          refreshAll(qc, targets);
        }
      });
    },
    [qc, run, send, targetFor, targets, writable],
  );
  return useMemo<ChannelsActions>(
    () => ({
      busy: keep ? saving : busy,
      errors: keep ? savedErrors : errors,
      refresh: () => refreshAll(qc, targets),
      retryNode: (key) => {
        const target = targetFor(key);
        if (target) invalidateStatus(qc, target);
      },
      startRegistration: () => void local("register", () => localClient.postFeishuRegistration()),
      cancelRegistration: () => void local("cancel", () => localClient.deleteFeishuRegistration()),
      connect: (input) => void local("connect", () => localClient.putFeishuCredentials(input)),
      disconnect: async (dissolveChats) => (await local("disconnect", () => localClient.postFeishuDisconnect(dissolveChats))) !== null,
      issueBindCode: async (hostKey) => {
        const canBind = () => {
          const bot = latest.current.view.bot;
          return writable(hostKey) && (!keep || (bot?.hostKey === hostKey && bot.status.state === "awaiting_owner"));
        };
        const target = targetFor(hostKey);
        if (!target || !canBind()) return null;
        const code = await run("bind", "bot", () => send(target, () => settingsClientOf(hostKey).postFeishuBindCode(), "on-denial"));
        return canBind() ? code : null;
      },
      resync: (requested) => {
        const selected = targets.filter((target) => requested.includes(target.key) && writable(target.key));
        const keys = selected.map((target) => target.key);
        if (!keys.length) return;
        const busyKey = keys.length === 1 ? `resync:${keys[0]}` : "resync:all";
        const resync = (target: StatusTarget) => writeStatus(qc, target, () => send(target, () => settingsClientOf(target.key).postFeishuResync(), "on-denial"));
        if (keep) {
          void Promise.all(selected.map(target => run(busyKey, `node:${target.key}`, () => resync(target)))).then(() => invalidateAccount(qc));
          return;
        }
        void run(busyKey, "bot", async () => {
          const settled = await Promise.allSettled(selected.map(resync));
          void invalidateAccount(qc);
          if (!mounted.current) return;
          const failed = keys.flatMap((key, i) => (settled[i]!.status === "rejected" ? [[`node:${key}`, (settled[i] as PromiseRejectedResult).reason] as const] : []));
          setErrors((prev) => ({ ...withoutScopes(prev, keys.map((key) => `node:${key}` as const)), ...Object.fromEntries(failed) }));
        });
      },
      setPolicy: (key, policy) => {
        const target = targetFor(key);
        if (!target || !writable(key)) return;
        void run(`policy:${key}:${policy.pmId}`, `node:${key}`, async () => {
          try {
            await send(target, () => settingsClientOf(key).putFeishuChatPolicy(policy), "caller");
          } finally {
            invalidateStatus(qc, target);
          }
        });
      },
    }),
    [busy, errors, keep, local, qc, run, savedErrors, saving, send, targetFor, targets, writable],
  );
}

type QueryLike = { data: FeishuStatusView | null | undefined; error: unknown; isFetching: boolean; isFetchedAfterMount: boolean; isEnabled: boolean };

/** Reuses the previous array while every computer's data and error are unchanged, so the view only rebuilds on real changes. */
function createCombine() {
  let previous: readonly NodeResult[] = [];
  const revoked = new Error("Channel access revoked");
  return (queries: readonly QueryLike[]) => {
    const next = queries.map((q, i) => {
      const last = previous[i];
      const retained = !q.isEnabled || !q.isFetchedAfterMount || (q.isFetching && last?.retained === true);
      const data = q.data ?? undefined;
      const error = q.error ?? (q.data === null ? revoked : null);
      if (last && last.data === data && last.error === error && last.retained === retained) return last;
      return { data, error, retained };
    });
    if (previous.length !== next.length || next.some((item, i) => item !== previous[i])) previous = next;
    return { results: previous, fetching: queries.some((q) => q.isFetching) };
  };
}

export function useFeishuChannels(devices: readonly SettingsComputer[] | null, account: AccountStatusView | null, { keep = false }: { keep?: boolean } = {}) {
  const qc = useHubQueryClient();
  const computers = devices === null || devices.length === 0 ? LOCAL_ONLY : devices;
  const accountKey = account?.state === "signed_in" ? account.accountId : account?.state ?? null;
  const targets = useMemo(() => computers.map((device) => statusTarget(device, accountKey, keep)), [computers, keep, accountKey]);
  const [combine] = useState(createCombine);
  const { results, fetching } = useQueries(
    {
      queries: computers.map((device, i) => {
        const target = targets[i]!;
        return {
          queryKey: target.queryKey,
          queryFn: statusQuery(qc, target),
          enabled: device.key === LOCAL_DEVICE || device.status === "online",
          retry: false,
          ...(keep ? { staleTime: 0 } : { gcTime: 0 }),
          refetchInterval: ({ state }: { state: { data: FeishuStatusView | null | undefined; error: unknown } }) =>
            state.error === null && feishuPending(state.data) ? FEISHU_SETUP_POLL_MS : false,
        };
      }),
      combine,
    },
    qc,
  );
  const previousTargets = useRef(targets);
  useEffect(() => {
    const active = new Set(targets.map((target) => target.owner));
    for (const old of previousTargets.current) {
      if (!active.has(old.owner)) revokeStatus(qc, old, "removed");
    }
    previousTargets.current = targets;
    if (!keep) return;
    return () => {
      for (const target of targets) {
        qc.removeQueries({ queryKey: target.queryKey, exact: true, predicate: (q) => !q.getObserversCount() && q.state.data === null });
      }
    };
  }, [keep, qc, targets]);
  const view = useMemo(() => channelsViewOf(computers, results, account, keep), [computers, results, account, keep]);
  const previous = useRef(view.nodes);
  useEffect(() => {
    const pending = (node: FeishuNode) => feishuPending(node.status ?? undefined);
    if (!view.nodes.some(pending) && previous.current.some((old) =>
      pending(old) && view.nodes.some((node) => node.key === old.key && node.phase === "ready")
    )) refreshAll(qc, targets);
    previous.current = view.nodes;
  }, [view.nodes, qc, targets]);
  // An earlier answer is shown as it was while it is checked, but only `view` says what can be changed now.
  const shown = useMemo(
    () => (results.some((result) => result.retained) ? channelsViewOf(computers, results.map((result) => ({ ...result, retained: false })), account, keep) : view),
    [computers, results, account, keep, view],
  );
  const display = keep ? results.find((result, index) => computers[index]?.key === LOCAL_DEVICE && result.data?.registration)?.data ??
    results.find(result => result.data?.appId)?.data : undefined;
  return { view, shown, display, fetching, actions: useChannelsActions(qc, view, targets) };
}
