import { useQueries, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FeishuBindCodeResponse,
  FeishuChatPolicyRequest,
  FeishuChatView,
  FeishuConnectionState,
  FeishuCredentialsRequest,
  FeishuStatusView,
} from "../shared/feishu.ts";
import type { AccountStatusView, DeviceId } from "../shared/index.ts";
import { ApiError, localClient } from "./client.ts";
import { LOCAL_DEVICE, placeholderSelf, type DeviceKey, type DeviceView } from "./devices.ts";
import { FEISHU_SETUP_POLL_MS } from "./limits.ts";
import { guardedQueryFn, invalidateAccount, queryGenerationOf, useHubQueryClient } from "./query-client.ts";
import { settingsClientOf } from "./settings-device-target.ts";
import { initialState } from "./state.ts";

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
  readonly rank: number;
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
}

const PENDING_STATES: ReadonlySet<FeishuConnectionState> = new Set(["registering", "connecting", "awaiting_owner"]);
const MANAGED_STATES: ReadonlySet<FeishuConnectionState> = new Set(["awaiting_owner", "connected", "needs_permission"]);
const NO_GROUPS: readonly FeishuChatView[] = [];
const NO_PRIORITY: readonly DeviceId[] = [];
const groupsCache = new WeakMap<FeishuStatusView, readonly FeishuChatView[]>();

export const feishuStatusKey = (key: DeviceKey) => ["feishu-status", key] as const;
const generationId = (key: DeviceKey) => `feishu:${key}`;

export function feishuPending(status: FeishuStatusView | undefined): boolean {
  return status !== undefined && PENDING_STATES.has(status.state);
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

function phaseOf(device: DeviceView, result: NodeResult): FeishuNodePhase {
  if (result.data !== undefined) return "ready";
  if (device.key !== LOCAL_DEVICE && device.status !== "online") return device.status === "connecting" ? "loading" : "offline";
  if (result.error === null || result.error === undefined) return "loading";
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

function hostKeyOf(computers: readonly DeviceView[], results: readonly NodeResult[], holder: DeviceId | null | undefined): DeviceKey | null {
  if (holder) return computers.find((c) => c.info.id === holder)?.key ?? null;
  const hosting = computers.findIndex((_, i) => results[i]?.data?.hosting === true);
  if (hosting !== -1) return computers[hosting]!.key;
  const localIndex = computers.findIndex((c) => c.key === LOCAL_DEVICE);
  const local = localIndex === -1 ? undefined : results[localIndex]?.data;
  return local !== undefined && local.hosting === undefined ? LOCAL_DEVICE : null;
}

export function channelsViewOf(computers: readonly DeviceView[], results: readonly NodeResult[], account: AccountStatusView | null): FeishuChannelsView {
  const signedIn = account?.state === "signed_in" ? account : null;
  const hostKey = hostKeyOf(computers, results, signedIn?.feishuHolder);
  const draft = computers.map((device, i) => {
    const result = results[i] ?? { data: undefined, error: null };
    const phase = phaseOf(device, result);
    const status = phase === "ready" ? result.data! : null;
    return { device, phase, status };
  });
  const ready = draft.flatMap((d) => (d.status === null ? [] : [{ key: d.device.key, self: d.device.key === LOCAL_DEVICE, status: d.status }]));
  const primary = primaryOf(ready, hostKey);
  const nodes: FeishuNode[] = draft.map(({ device, phase, status }) => ({
    key: device.key,
    deviceId: device.info.id,
    name: device.info.name,
    platform: device.info.platform,
    self: device.key === LOCAL_DEVICE,
    isHub: device.key === hostKey,
    phase,
    status,
    sync: syncOf(status, primary),
    groups: projectGroupsOf(status),
  }));
  const local = nodes.find((n) => n.self)!;
  const missing = [...new Set(nodes.flatMap((n) => n.status?.missing ?? []))];
  const bot: FeishuBot | null =
    primary === null
      ? null
      : {
          status: primary,
          hostKey,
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
    hubOrder: multiDevice && signedIn !== null ? hubOrderOf(signedIn, nodes) : null,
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
      isHub: id === account.feishuHolder,
      node,
    };
  });
}

function localOnly(): readonly DeviceView[] {
  return [{ key: LOCAL_DEVICE, info: placeholderSelf(""), state: initialState, status: "online", lastOnlineAt: null }];
}

const LOCAL_ONLY = localOnly();

function writeStatus(qc: QueryClient, key: DeviceKey, status: FeishuStatusView): void {
  queryGenerationOf(qc, generationId(key)).gen++;
  qc.setQueryData(feishuStatusKey(key), status);
}

function refreshAll(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: ["feishu-status"] });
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

function useChannelsActions(qc: QueryClient): ChannelsActions {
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
    setBusy(busyKey);
    setErrors((prev) => withoutScopes(prev, [scope]));
    try {
      return await op();
    } catch (err) {
      if (mounted.current) setErrors((prev) => ({ ...prev, [scope]: err }));
      return null;
    } finally {
      if (mounted.current) setBusy((cur) => (cur === busyKey ? null : cur));
    }
  }, []);
  const local = useCallback(
    (busyKey: string, op: () => Promise<FeishuStatusView>) =>
      run(busyKey, "bot", async () => {
        try {
          const status = await op();
          writeStatus(qc, LOCAL_DEVICE, status);
          return status;
        } finally {
          refreshAll(qc);
        }
      }),
    [qc, run],
  );
  return useMemo<ChannelsActions>(
    () => ({
      busy,
      errors,
      refresh: () => refreshAll(qc),
      retryNode: (key) => void qc.invalidateQueries({ queryKey: feishuStatusKey(key) }),
      startRegistration: () => void local("register", () => localClient.postFeishuRegistration()),
      cancelRegistration: () => void local("cancel", () => localClient.deleteFeishuRegistration()),
      connect: (input) => void local("connect", () => localClient.putFeishuCredentials(input)),
      disconnect: async (dissolveChats) => (await local("disconnect", () => localClient.postFeishuDisconnect(dissolveChats))) !== null,
      issueBindCode: (hostKey) => run("bind", "bot", () => settingsClientOf(hostKey).postFeishuBindCode()),
      resync: (keys) => {
        const busyKey = keys.length === 1 ? `resync:${keys[0]}` : "resync:all";
        void run(busyKey, "bot", async () => {
          const settled = await Promise.allSettled(
            keys.map(async (key) => {
              const status = await settingsClientOf(key).postFeishuResync();
              writeStatus(qc, key, status);
            }),
          );
          void invalidateAccount(qc);
          if (!mounted.current) return;
          const failed = keys.flatMap((key, i) => (settled[i]!.status === "rejected" ? [[`node:${key}`, (settled[i] as PromiseRejectedResult).reason] as const] : []));
          setErrors((prev) => ({ ...withoutScopes(prev, keys.map((key) => `node:${key}` as const)), ...Object.fromEntries(failed) }));
        });
      },
      setPolicy: (key, policy) =>
        void run(`policy:${key}:${policy.pmId}`, `node:${key}`, async () => {
          try {
            await settingsClientOf(key).putFeishuChatPolicy(policy);
          } finally {
            queryGenerationOf(qc, generationId(key)).gen++;
            void qc.invalidateQueries({ queryKey: feishuStatusKey(key) });
          }
        }),
    }),
    [busy, errors, local, qc, run],
  );
}

type QueryLike = { data: FeishuStatusView | undefined; error: unknown; isFetching: boolean };

/** Reuses the previous array while every computer's data and error are unchanged, so the view only rebuilds on real changes. */
function createCombine() {
  let previous: readonly NodeResult[] = [];
  return (queries: readonly QueryLike[]) => {
    const same = previous.length === queries.length && queries.every((q, i) => q.data === previous[i]!.data && q.error === previous[i]!.error);
    if (!same) previous = queries.map(({ data, error }) => ({ data, error }));
    return { results: previous, fetching: queries.some((q) => q.isFetching) };
  };
}

export function useFeishuChannels(devices: readonly DeviceView[] | null, account: AccountStatusView | null) {
  const qc = useHubQueryClient();
  const computers = devices === null || devices.length === 0 ? LOCAL_ONLY : devices;
  const [combine] = useState(createCombine);
  const { results, fetching } = useQueries(
    {
      queries: computers.map((device) => {
        const queryKey = feishuStatusKey(device.key);
        return {
          queryKey,
          queryFn: guardedQueryFn(qc, generationId(device.key), queryKey, (signal) => settingsClientOf(device.key).fetchFeishuStatus(signal)),
          enabled: device.key === LOCAL_DEVICE || device.status === "online",
          retry: false,
          gcTime: 0,
          refetchInterval: ({ state }: { state: { data: FeishuStatusView | undefined; error: unknown } }) =>
            state.error === null && feishuPending(state.data) ? FEISHU_SETUP_POLL_MS : false,
        };
      }),
      combine,
    },
    qc,
  );
  const pending = results.some((r) => feishuPending(r.data));
  const wasPending = useRef(pending);
  useEffect(() => {
    if (wasPending.current && !pending) refreshAll(qc);
    wasPending.current = pending;
  }, [pending, qc]);
  const view = useMemo(() => channelsViewOf(computers, results, account), [computers, results, account]);
  return { view, fetching, actions: useChannelsActions(qc) };
}
