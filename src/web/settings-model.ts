import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  PROVIDER_ACTIVE_POLL_MS,
  normalizeName,
  type AgentVendor,
  type AccountStatusView,
  type BrowserSessionInfo,
  type DeviceId,
  type LoginLinkResponse,
  type ModelCatalog,
  type ProviderCancelJobRequest,
  type ProviderLogoutRequest,
  type ProviderSaveApiKeyRequest,
  type ProviderStartAuthRequest,
  type ProviderStatusItem,
  type ProviderSubmitAuthRequest,
  type ProvidersStatusResponse,
  type VendorAvailability,
  type VendorSyncApplyRequest,
  type VendorSyncApplyResponse,
  type VendorSyncPreviewResponse,
} from "../shared/index.ts";
import {
  ApiError,
  cancelAccountLogin,
  deleteBrowserSession,
  deleteDevice,
  fetchAccount,
  fetchBrowserSessions,
  localClient,
  patchDevice,
  postAccountLogin,
  postAccountLogout,
  postApprovalAnswer,
  postApprovalBegin,
  postLoginLink,
  postLogoutAll,
  putCenterPriority,
  type HubClient,
} from "./client.ts";
import { useCopyFeedback } from "./copy-feedback.tsx";
import { sendForRead, useReadEnded, useReadMutation } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey, type DeviceView } from "./devices.ts";
import { errorText, nameError, webErrorText, type ErrorLike } from "./format.ts";
import { SECOND_TICK_MS, SIGN_IN_UNANSWERED_MS } from "./limits.ts";
import { modelsQueryKey } from "./models.tsx";
import type { NotifySettings } from "./notify.ts";
import { invalidateDeviceCapabilities } from "./capabilities-model.ts";
import { ACCOUNT_QUERY_KEY, SIGN_IN_MUTATION_KEY, accountQueryFn, advanceQueryGeneration, advanceQueryGenerationsWithPrefix, claimAccountTicket, commitAccountStatus, useHubQueryClient } from "./query-client.ts";
import {
  claimProviderAuthFlowAutoOpen,
  cleanupAuthFlow,
  clearCancelledAuthFlow,
  hasActiveProviderWork,
  isProviderAuthFlowActive,
  type AuthStartOwner,
  mergeAuthCancel,
  mergeAuthStart,
  providerGenerationId,
  PROVIDERS_QUERY_KEY,
  providerStatusQuery,
  queueAuthStart,
  staleAuthRevision,
  isProviderAuthFlowCancelled,
  markProviderAuthFlowCancelled,
  mergeAuthFlowResult,
  stripCancelledAuthFlowItem,
} from "./provider-auth-flow.ts";
export {
  defaultProviderAuthMethodId,
  defaultProviderAuthTargetId,
  extractProviderAuthTargets,
  isProviderAuthFlowActive,
  visibleAuthMethodsForTarget,
} from "./provider-auth-flow.ts";
import { refreshProviderData } from "./quota.ts";
import { useSettingsDeviceTarget, type SettingsComputer } from "./settings-device-target.ts";

export { ACCOUNT_QUERY_KEY };
import {
  DEFAULT_UI_SCALE,
  UI_SCALES,
  UI_SCALE_LABELS,
  readUiScale,
  saveUiScale,
  subscribeUiScale,
  type UiScale,
} from "./ui-scale.ts";
import { useNow } from "./useNow.ts";

export { useCopyFeedback };

export interface DeviceSettings {
  devices: readonly DeviceView[];
  onChanged: () => void;
}

export const UI_SCALE_OPTIONS: readonly { value: UiScale; label: string }[] = UI_SCALES.map((value) => ({
  value,
  label: UI_SCALE_LABELS[value],
}));

export function useUiScaleSetting() {
  const scale = useSyncExternalStore(subscribeUiScale, readUiScale, () => DEFAULT_UI_SCALE);
  const setScale = useCallback((next: UiScale) => {
    saveUiScale(next);
  }, []);
  return useMemo(
    () => ({
      scale,
      label: UI_SCALE_LABELS[scale],
      options: UI_SCALE_OPTIONS,
      setScale,
    }),
    [scale, setScale],
  );
}

export const NOTIFY_BLOCKED: Partial<Record<NotifySettings["permission"], string>> = {
  denied: "Blocked by the browser. Allow notifications in site settings",
  unsupported: "This browser doesn't support notifications",
  install: "In Safari, tap Add to Home Screen, then open the app from its icon",
};

export function isNotifyBlocked(notify: Pick<NotifySettings, "permission">): boolean {
  return NOTIFY_BLOCKED[notify.permission] !== undefined;
}

export function describeNotifySummary(notify: Pick<NotifySettings, "enabled" | "permission">): "On" | "Off" {
  return notify.enabled && !isNotifyBlocked(notify) ? "On" : "Off";
}

export type ComputersSummaryInput = { devices: readonly Pick<DeviceView, "info" | "status">[] } | readonly Pick<DeviceView, "info" | "status">[];

const computersSummaryCache = new WeakMap<object, { devices: readonly Pick<DeviceView, "info" | "status">[]; summary: string }>();

function computeComputersSummary(list: readonly Pick<DeviceView, "info" | "status">[]): string {
  const others = list.filter((d) => !d.info.self);
  if (others.length === 0) {
    if (list.some((d) => d.status === "offline" || d.status === "unreachable")) return "Offline";
    if (list.some((d) => d.status === "reconnecting")) return "Attention";
    return "This computer";
  }
  const onlineOthers = others.filter((d) => d.status === "online").length;
  if (onlineOthers > 0) {
    const onlineTotal = list.filter((d) => d.status === "online").length;
    return `${onlineTotal} online`;
  }
  if (others.some((d) => d.status === "reconnecting")) return "Attention";
  if (others.some((d) => d.status === "offline" || d.status === "unreachable")) return "Offline";
  return "This computer";
}

export function describeComputersSummary(input: ComputersSummaryInput): string {
  const list = "devices" in input ? input.devices : input;
  const cached = computersSummaryCache.get(input);
  if (cached !== undefined && cached.devices === list) return cached.summary;
  const summary = computeComputersSummary(list);
  computersSummaryCache.set(input, { devices: list, summary });
  return summary;
}

export function useDeviceRename(device: Pick<DeviceView, "info">, onChanged?: () => void, draft?: { name: string; setName: (name: string) => void }) {
  const [localName, setLocalName] = useState(device.info.name);
  const { name = localName, setName = setLocalName } = draft ?? {};
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorLike | null>(null);
  const prevIdRef = useRef(device.info.id);
  if (prevIdRef.current !== device.info.id) {
    prevIdRef.current = device.info.id;
    setName(device.info.name);
    setBusy(false);
    setError(null);
  }
  const clean = normalizeName(name);
  const problem = nameError(name);
  const save = useCallback(async (): Promise<"saved" | "unchanged" | false> => {
    if (clean === null || busy) return false;
    if (clean === device.info.name) return "unchanged";
    setBusy(true);
    setError(null);
    try {
      await patchDevice(device.info.id, { name: clean });
      setBusy(false);
      onChanged?.();
      return "saved";
    } catch (err) {
      setError(webErrorText(err));
      setBusy(false);
      return false;
    }
  }, [busy, clean, device.info.id, device.info.name, onChanged]);
  return { name, setName, clean, problem, busy, error, save };
}

export function useDeviceRemove(device: Pick<DeviceView, "info">, onChanged?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorLike | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const remove = useCallback(async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await deleteDevice(device.info.id);
      setBusy(false);
      onChanged?.();
      return true;
    } catch (err) {
      setError(webErrorText(err));
      setBusy(false);
      return false;
    }
  }, [busy, device.info.id, onChanged]);
  return { busy, error, remove, clearError };
}

const accountQuery = (qc: QueryClient) => ({ queryKey: ACCOUNT_QUERY_KEY, queryFn: accountQueryFn(qc, fetchAccount), staleTime: Infinity });

/** Only the ticket decides whether an answer is kept: the page that asked may be closed by then. */
async function writeAccount(qc: QueryClient, send: () => Promise<AccountStatusView>): Promise<boolean> {
  const ticket = claimAccountTicket(qc);
  return commitAccountStatus(qc, ticket, await send());
}

/** A sign-in goes on in the daemon without its page, so the window reads every change of the account until it has ended. One that got no answer may still begin. */
function isSignInOpen(qc: QueryClient, account: AccountStatusView | undefined): boolean {
  if (account?.state === "signing_in") return true;
  const requests = qc.getMutationCache().findAll({ mutationKey: SIGN_IN_MUTATION_KEY });
  return requests.some(({ state: { status, error } }) => status === "pending" || (error instanceof ApiError && error.status === 0));
}

export function useAccount({ enabled = true }: { enabled?: boolean } = {}) {
  const qc = useHubQueryClient();
  const query = useQuery({ ...accountQuery(qc), enabled: ({ state }) => enabled || isSignInOpen(qc, state.data) }, qc);
  const [error, setError] = useState<ErrorLike | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const signIn = useMutation({
    mutationKey: SIGN_IN_MUTATION_KEY,
    gcTime: SIGN_IN_UNANSWERED_MS,
    mutationFn: async (relayUrl: string | undefined) => {
      const isNewest = await writeAccount(qc, () => postAccountLogin(relayUrl ? { relayUrl } : {}));
      // The daemon reports a change before it answers whoever asked for it, so the sign-in is known only once that is read.
      if (!isNewest) await qc.fetchQuery(accountQuery(qc));
    },
  }, qc);
  const run = useCallback(
    async (key: string, action: () => Promise<unknown>): Promise<boolean> => {
      if (busy !== null) return false;
      setBusy(key);
      setError(null);
      try {
        await action();
        return true;
      } catch (err) {
        setError(webErrorText(err));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [busy],
  );
  const write = (key: string, send: () => Promise<AccountStatusView>) => run(key, () => writeAccount(qc, send));
  return {
    status: query.data ?? null,
    loadError: query.error ? webErrorText(query.error) : null,
    error,
    busy,
    signIn: (relayUrl?: string) => run("login", () => signIn.mutateAsync(relayUrl)),
    cancelSignIn: () => write("cancel", cancelAccountLogin),
    signOut: () => write("logout", postAccountLogout),
    beginApproval: (requestId: string) => write(`begin:${requestId}`, () => postApprovalBegin(requestId)),
    answerApproval: (requestId: string, match: boolean) => write(`answer:${match ? "match" : "reject"}:${requestId}`, () => postApprovalAnswer(requestId, match)),
    setPriority: (priority: DeviceId[], targetId?: DeviceId) => write(targetId ? `priority:${targetId}` : "priority", () => putCenterPriority(priority)),
  };
}

export function promotePriority(priority: readonly DeviceId[], id: DeviceId): DeviceId[] {
  if (!priority.includes(id) || priority[0] === id) return [...priority];
  return [id, ...priority.filter((item) => item !== id)];
}

export const SESSIONS_POLL_MS = 3000;
export const CONFIRM_TIMEOUT_MS = 5000;

export const BROWSER_SESSIONS_QUERY_KEY = ["browser-sessions"] as const;

const reloadPage = () => location.reload();

export function useSignInLink(sessions?: readonly BrowserSessionInfo[] | null) {
  const qc = useHubQueryClient();
  const { data: cachedSessions } = useQuery(
    {
      queryKey: BROWSER_SESSIONS_QUERY_KEY,
      queryFn: async () => (await fetchBrowserSessions()).sessions,
      enabled: false,
    },
    qc,
  );
  const effectiveSessions = sessions !== undefined ? sessions : (cachedSessions ?? null);
  const sessionsRef = useRef(effectiveSessions);
  sessionsRef.current = effectiveSessions;

  const [link, setLink] = useState<LoginLinkResponse | null>(null);
  const [baseline, setBaseline] = useState<ReadonlySet<string> | null>(null);
  const minUpdateCountRef = useRef(0);
  const now = useNow(SECOND_TICK_MS, link?.expiresAt ?? null);
  const { copied, copy } = useCopyFeedback();

  const expired = link !== null && now >= link.expiresAt;
  const polling = link !== null && !expired;

  const updateCount = qc.getQueryState(BROWSER_SESSIONS_QUERY_KEY)?.dataUpdateCount ?? 0;

  useEffect(() => {
    if (link === null || effectiveSessions === null) return;
    if (baseline === null) {
      if (sessions === undefined && updateCount < minUpdateCountRef.current) return;
      setBaseline(new Set(effectiveSessions.map((s) => s.id)));
      return;
    }
    if (effectiveSessions.some((s) => !baseline.has(s.id))) {
      setLink(null);
    }
  }, [baseline, effectiveSessions, link, sessions, updateCount]);

  const linkMutation = useMutation(
    {
      mutationFn: () => postLoginLink(),
      onMutate: () => {
        if (sessions !== undefined) {
          const current = sessionsRef.current;
          minUpdateCountRef.current = 0;
          setBaseline(current === null ? null : new Set(current.map((s) => s.id)));
          return;
        }
        const query = qc.getQueryCache().find({ queryKey: BROWSER_SESSIONS_QUERY_KEY });
        const hasLiveObserver = query?.observers.some((obs) => obs.options.enabled !== false) ?? false;
        const currentUpdateCount = qc.getQueryState(BROWSER_SESSIONS_QUERY_KEY)?.dataUpdateCount ?? 0;
        if (hasLiveObserver && sessionsRef.current !== null) {
          minUpdateCountRef.current = 0;
          setBaseline(new Set(sessionsRef.current.map((s) => s.id)));
        } else {
          minUpdateCountRef.current = currentUpdateCount + 1;
          setBaseline(null);
        }
      },
      onSuccess: (created) => setLink(created),
    },
    qc,
  );

  const generate = useCallback(() => linkMutation.mutate(), [linkMutation]);
  const hide = useCallback(() => setLink(null), []);
  const copyLink = useCallback(() => {
    if (link !== null) copy(link.url);
  }, [copy, link]);

  return {
    link,
    expired,
    polling,
    remainingMs: link === null ? 0 : link.expiresAt - now,
    busy: linkMutation.isPending,
    error: linkMutation.error ? errorText(linkMutation.error) : null,
    copied,
    generate,
    hide,
    copyLink,
  };
}

export interface UseBrowserSessionsOptions {
  enabled?: boolean;
  pollWhileActive?: boolean;
  onSignedOut?: () => void;
}

export function useBrowserSessions({
  enabled = true,
  pollWhileActive = false,
  onSignedOut = reloadPage,
}: UseBrowserSessionsOptions = {}) {
  const qc = useHubQueryClient();
  const [rowErrors, setRowErrors] = useState<Record<string, ErrorLike>>({});
  const [confirmingSelf, setConfirmingSelf] = useState(false);
  const [confirmingAll, setConfirmingAll] = useState(false);

  const { data: rawSessions, error: queryError } = useQuery(
    {
      queryKey: BROWSER_SESSIONS_QUERY_KEY,
      queryFn: async () => (await fetchBrowserSessions()).sessions,
      enabled,
      staleTime: 0,
      refetchInterval: enabled && pollWhileActive ? SESSIONS_POLL_MS : false,
    },
    qc,
  );

  const sessions = !enabled || rawSessions === undefined ? null : rawSessions;
  const loadError: ErrorLike | null = enabled && queryError ? errorText(queryError) : null;

  useEffect(() => {
    if (!confirmingSelf) return;
    const timer = setTimeout(() => setConfirmingSelf(false), CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [confirmingSelf]);

  useEffect(() => {
    if (!confirmingAll) return;
    const timer = setTimeout(() => setConfirmingAll(false), CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [confirmingAll]);

  const exitMutation = useMutation(
    {
      mutationFn: async (session: BrowserSessionInfo) => {
        try {
          await deleteBrowserSession(session.id);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) throw err;
        }
      },
      onMutate: (session) => {
        setRowErrors(({ [session.id]: _gone, ...rest }) => rest);
      },
      onSuccess: (_data, session) => {
        if (session.current) {
          onSignedOut();
          return;
        }
        qc.setQueryData<BrowserSessionInfo[]>(BROWSER_SESSIONS_QUERY_KEY, (list) => list?.filter((s) => s.id !== session.id));
      },
      onError: (err, session) => {
        setRowErrors((errors) => ({ ...errors, [session.id]: errorText(err) }));
        if (session.current) setConfirmingSelf(false);
      },
    },
    qc,
  );

  const exitAllMutation = useMutation(
    {
      mutationFn: () => postLogoutAll(),
      onSuccess: () => onSignedOut(),
      onError: () => setConfirmingAll(false),
    },
    qc,
  );

  const busy = exitMutation.isPending ? `exit:${exitMutation.variables.id}` : exitAllMutation.isPending ? "all" : null;
  const allError: ErrorLike | null = exitAllMutation.error ? errorText(exitAllMutation.error) : null;

  const signOut = useCallback((session: BrowserSessionInfo) => exitMutation.mutate(session), [exitMutation]);
  const signOutAsync = useCallback((session: BrowserSessionInfo) => exitMutation.mutateAsync(session), [exitMutation]);
  const signOutAll = useCallback(() => exitAllMutation.mutate(), [exitAllMutation]);
  const signOutAllAsync = useCallback(() => exitAllMutation.mutateAsync(), [exitAllMutation]);

  return {
    sessions,
    loadError,
    rowErrors,
    allError,
    busy,
    confirmingSelf,
    setConfirmingSelf,
    confirmingAll,
    setConfirmingAll,
    signOut,
    signOutAsync,
    signOutAll,
    signOutAllAsync,
  };
}

export interface BrowserSessionsSummary {
  count: number | null;
  summary: string | undefined;
}

const EMPTY_BROWSER_SESSIONS_SUMMARY: BrowserSessionsSummary = {
  count: null,
  summary: undefined,
};

export function useCachedBrowserSessionsSummary(): BrowserSessionsSummary {
  const qc = useHubQueryClient();
  const { data } = useQuery(
    {
      queryKey: BROWSER_SESSIONS_QUERY_KEY,
      queryFn: async () => (await fetchBrowserSessions()).sessions,
      enabled: false,
    },
    qc,
  );
  return useMemo(() => {
    if (data === undefined) return EMPTY_BROWSER_SESSIONS_SUMMARY;
    return { count: data.length, summary: String(data.length) };
  }, [data]);
}

import { hasVendorSyncChanges } from "./vendor-sync-view.ts";
export { visibleMcpVendorBadges } from "./vendor-sync-view.ts";

export function formatVendorSyncSummary(result: VendorSyncApplyResponse): string {
  const parts: string[] = [];
  if (result.syncedMcpCount > 0) parts.push(`${result.syncedMcpCount} MCP synced`);
  if (result.removedMcpCount > 0) parts.push(`${result.removedMcpCount} MCP removed`);
  if (result.linkedSkillCount > 0) parts.push(`${result.linkedSkillCount} skills linked`);
  if (result.unlinkedSkillCount > 0) parts.push(`${result.unlinkedSkillCount} skills unlinked`);
  if (result.preservedPrivateSkillCount > 0) parts.push(`${result.preservedPrivateSkillCount} private skills kept`);
  if (parts.length === 0) return "All providers are already up to date";
  return parts.join(", ");
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function toggledSet(prev: ReadonlySet<string>, key: string, nextChecked: boolean): ReadonlySet<string> {
  const next = new Set(prev);
  if (nextChecked) next.add(key);
  else next.delete(key);
  return next;
}

export type VendorSyncEntry = "providers" | "vendor-sync" | "capabilities";
type VendorSyncScope = { readonly device: DeviceKey; readonly entry: VendorSyncEntry };

interface VendorSyncSession extends VendorSyncScope {
  readonly preview: VendorSyncPreviewResponse;
  readonly checkedMcp: ReadonlySet<string>;
  readonly checkedSkills: ReadonlySet<string>;
}

const sameScope = (a: VendorSyncScope | null | undefined, device: DeviceKey, entry: VendorSyncEntry) =>
  a !== null && a !== undefined && a.device === device && a.entry === entry;

interface VendorSyncView {
  readonly device: DeviceKey;
  readonly session: VendorSyncSession | null;
  readonly summary: string | null;
}
type VendorSyncApplyVars = VendorSyncScope & { readonly client: HubClient; readonly session: VendorSyncSession | null };

const VENDOR_SYNC_MUTATION_KEY = (step: "scan" | "apply", device: DeviceKey) => ["vendor-sync", step, device] as const;

function buildApplyRequest(session: VendorSyncSession): VendorSyncApplyRequest {
  const { preview, checkedMcp, checkedSkills } = session;
  const selectedMcpKeys: string[] = [];
  const removeMcpKeys: string[] = [];
  const confirmedHostBoundMcpKeys: string[] = [];
  for (const item of preview.mcpServers) {
    if (checkedMcp.has(item.key)) {
      selectedMcpKeys.push(item.key);
      if (item.hostBound) confirmedHostBoundMcpKeys.push(item.key);
    } else if (!item.hostBound) {
      removeMcpKeys.push(item.key);
    }
  }
  const selectedSkillKeys: string[] = [];
  const removeSkillKeys: string[] = [];
  for (const item of preview.skills) {
    if (checkedSkills.has(item.key)) {
      selectedSkillKeys.push(item.key);
    } else {
      removeSkillKeys.push(item.key);
    }
  }
  return {
    selectedMcpKeys,
    removeMcpKeys,
    selectedSkillKeys,
    removeSkillKeys,
    ...(preview.hostBoundConfirmSupported ? { confirmedHostBoundMcpKeys } : {}),
  };
}

export function useVendorSyncSetting(explicitClient?: HubClient, entry: VendorSyncEntry = "providers") {
  const qc = useHubQueryClient();
  const contextClient = useClient();
  const client = explicitClient ?? contextClient;
  const targetDevice = client.device ?? LOCAL_DEVICE;
  const [view, setView] = useState<VendorSyncView>({ device: targetDevice, session: null, summary: null });
  if (view.device !== targetDevice) setView({ device: targetDevice, session: null, summary: null });
  const session = view.device === targetDevice ? view.session : null;
  const current = sameScope(session, targetDevice, entry) ? session : null;
  const preview = current?.preview ?? null;
  const checkedMcp = current?.checkedMcp ?? EMPTY_STRING_SET;
  const checkedSkills = current?.checkedSkills ?? EMPTY_STRING_SET;
  const lastSummary = view.device === targetDevice ? view.summary : null;

  const previewKey = useMemo(() => VENDOR_SYNC_MUTATION_KEY("scan", targetDevice), [targetDevice]);
  useReadEnded(qc, previewKey, () => setView({ device: targetDevice, session: null, summary: null }));
  const applyMutation = useReadMutation(
    {
      mutationKey: VENDOR_SYNC_MUTATION_KEY("apply", targetDevice),
      reads: () => previewKey,
      onMutate: (vars: VendorSyncApplyVars) => {
        if (vars.session) advanceQueryGenerationsWithPrefix(qc, `capabilities:${vars.device}:`);
      },
      send: async (vars: VendorSyncApplyVars) => {
        if (!vars.session) throw new Error("No preview loaded");
        return vars.client.postVendorSyncApply(buildApplyRequest(vars.session));
      },
      onSuccess: (result, { session: applied }) => {
        if (!applied) return;
        invalidateDeviceCapabilities(qc, applied.device);
        setView((prev) => (prev.device === applied.device && prev.session?.preview === applied.preview ? { device: prev.device, session: null, summary: formatVendorSyncSummary(result) } : prev));
      },
    },
    qc,
  );

  const scanMutation = useReadMutation(
    {
      mutationKey: previewKey,
      reads: () => previewKey,
      rereads: true,
      send: (vars: VendorSyncScope & { readonly client: HubClient; readonly gen: number }) => vars.client.fetchVendorSyncPreview(),
    },
    qc,
  );
  const scanGenRef = useRef(0);
  const { mutate: mutateScan, reset: resetScan } = scanMutation;
  const { mutate: mutateApply, reset: resetApply } = applyMutation;

  const previewVendorSync = useCallback(() => {
    const scope: VendorSyncScope = { device: targetDevice, entry };
    const gen = ++scanGenRef.current;
    mutateScan({ ...scope, client, gen }, {
      onSuccess: (data) => {
        if (scanGenRef.current !== gen) return;
        resetApply();
        const next: VendorSyncSession = {
          ...scope,
          preview: data,
          checkedMcp: new Set(data.mcpServers.filter((item) => !item.hostBound).map((item) => item.key)),
          checkedSkills: new Set(data.skills.map((item) => item.key)),
        };
        setView((prev) => (prev.device === scope.device ? { ...prev, session: next } : prev));
      },
    });
  }, [client, entry, mutateScan, resetApply, targetDevice]);

  const applyVendorSync = useCallback(() => {
    mutateApply({ client, device: targetDevice, entry, session: current });
  }, [client, current, entry, mutateApply, targetDevice]);

  const toggleMcp = useCallback(
    (key: string, nextChecked: boolean) =>
      setView((prev) => (sameScope(prev.session, targetDevice, entry) && prev.session ? { ...prev, session: { ...prev.session, checkedMcp: toggledSet(prev.session.checkedMcp, key, nextChecked) } } : prev)),
    [entry, targetDevice],
  );
  const toggleSkill = useCallback(
    (key: string, nextChecked: boolean) =>
      setView((prev) => (sameScope(prev.session, targetDevice, entry) && prev.session ? { ...prev, session: { ...prev.session, checkedSkills: toggledSet(prev.session.checkedSkills, key, nextChecked) } } : prev)),
    [entry, targetDevice],
  );

  const scanMatches = sameScope(scanMutation.variables, targetDevice, entry) && scanMutation.variables?.gen === scanGenRef.current;
  const applyMatches = sameScope(applyMutation.variables, targetDevice, entry);
  const applying = applyMutation.isPending && applyMatches;
  const closePreview = useCallback(() => {
    if (applying) return;
    scanGenRef.current += 1;
    resetScan();
    setView((prev) => (sameScope(prev.session, targetDevice, entry) ? { ...prev, session: null } : prev));
  }, [applying, entry, resetScan, targetDevice]);

  const scanError: ErrorLike | null = scanMatches && scanMutation.error ? webErrorText(scanMutation.error) : null;
  const applyError: ErrorLike | null = applyMatches && applyMutation.error ? webErrorText(applyMutation.error) : null;
  const hasSyncableItems = preview !== null && (preview.mcpServers.length > 0 || preview.skills.length > 0);
  const hasPendingChanges = hasVendorSyncChanges(preview, checkedMcp, checkedSkills);
  const isEmptyPreview = preview !== null && preview.mcpServers.length === 0 && preview.skills.length === 0 && preview.nonSyncable.length === 0;

  return {
    preview,
    checkedMcp,
    checkedSkills,
    lastSummary,
    scanning: scanMutation.isPending && scanMatches,
    applying,
    scanError,
    applyError,
    hasSyncableItems,
    hasPendingChanges,
    isEmptyPreview,
    previewVendorSync,
    applyVendorSync,
    toggleMcp,
    toggleSkill,
    closePreview,
  };
}

export type VendorSyncModel = ReturnType<typeof useVendorSyncSetting>;

export { PROVIDERS_QUERY_KEY };

export interface ProvidersSummary {
  readonly summary: string | undefined;
  readonly attention: boolean;
}

const EMPTY_PROVIDERS_SUMMARY: ProvidersSummary = {
  summary: undefined,
  attention: false,
};

type ProvidersSummarySourceItem = { readonly availability: VendorAvailability };

const providersSummaryCache = new WeakMap<readonly ProvidersSummarySourceItem[], ProvidersSummary>();

export function describeProvidersSummary(
  items: readonly ProvidersSummarySourceItem[] | null | undefined,
): ProvidersSummary {
  if (!items || items.length === 0) return EMPTY_PROVIDERS_SUMMARY;
  const cached = providersSummaryCache.get(items);
  if (cached !== undefined) return cached;
  const readyCount = items.filter((item) => item.availability === "available").length;
  const computed: ProvidersSummary =
    readyCount === 0
      ? { summary: "Attention", attention: true }
      : { summary: `${readyCount} ready`, attention: false };
  providersSummaryCache.set(items, computed);
  return computed;
}

export function useCachedProvidersSummary(): ProvidersSummary {
  const qc = useHubQueryClient();
  const { data: cachedProviders } = useQuery(
    {
      queryKey: PROVIDERS_QUERY_KEY(LOCAL_DEVICE),
      queryFn: providerStatusQuery(qc, LOCAL_DEVICE, () => localClient.fetchProviders()),
      enabled: false,
    },
    qc,
  );
  const { data: cachedModels } = useQuery(
    {
      queryKey: modelsQueryKey(LOCAL_DEVICE),
      queryFn: () => Promise.resolve<ModelCatalog[]>([]),
      enabled: false,
    },
    qc,
  );
  const providersUpdatedAt = qc.getQueryState(PROVIDERS_QUERY_KEY(LOCAL_DEVICE))?.dataUpdatedAt ?? 0;
  const modelsUpdatedAt = qc.getQueryState(modelsQueryKey(LOCAL_DEVICE))?.dataUpdatedAt ?? 0;

  return useMemo(() => {
    if (cachedProviders !== undefined && cachedProviders.providers.length > 0 && providersUpdatedAt >= modelsUpdatedAt) {
      return describeProvidersSummary(cachedProviders.providers);
    }
    if (cachedModels !== undefined && cachedModels.length > 0) {
      return describeProvidersSummary(cachedModels);
    }
    if (cachedProviders !== undefined && cachedProviders.providers.length > 0) {
      return describeProvidersSummary(cachedProviders.providers);
    }
    return EMPTY_PROVIDERS_SUMMARY;
  }, [cachedModels, cachedProviders, modelsUpdatedAt, providersUpdatedAt]);
}

export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function subscribePageVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function getPageVisibilitySnapshot(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

export interface UseProvidersSettingOptions {
  hold?: boolean;
  enabled?: boolean;
  devices?: readonly SettingsComputer[] | null;
  defaultDeviceKey?: DeviceKey;
}

function useProviderTarget(devices: readonly SettingsComputer[] | null, defaultDeviceKey: DeviceKey, hold: boolean) {
  const target = useSettingsDeviceTarget(devices, defaultDeviceKey, { hold });
  const isRemoteTarget =
    target.deviceKey !== LOCAL_DEVICE || (typeof window !== "undefined" && !isLoopbackHostname(window.location.hostname));
  return { ...target, isRemoteTarget };
}

interface ActiveProviderWork {
  jobs: Set<string>;
  flows: Set<string>;
}

function scanProviderWork(status: ProvidersStatusResponse, previous: ActiveProviderWork) {
  let justSucceeded = false;
  const next: ActiveProviderWork = { jobs: new Set(), flows: new Set() };
  for (const item of status.providers) {
    if (item.job?.phase === "running") next.jobs.add(item.job.jobId);
    else if (item.job?.phase === "succeeded" && previous.jobs.has(item.job.jobId)) justSucceeded = true;
    if (item.authFlow && isProviderAuthFlowActive(item.authFlow.phase)) next.flows.add(item.authFlow.flowId);
    else if (item.authFlow?.phase === "succeeded" && previous.flows.has(item.authFlow.flowId)) justSucceeded = true;
  }
  return { next, justSucceeded };
}

const EMPTY_PROVIDER_ROW_ERRORS: Partial<Record<AgentVendor, ErrorLike>> = {};
type ProviderActionTarget = { readonly deviceKey: DeviceKey; readonly epoch: number };
type ScopedState<T> = ProviderActionTarget & { readonly value: T };
type ProviderActionGuard = {
  readonly current: ProviderActionTarget;
  readonly isCurrent: (target: ProviderActionTarget) => boolean;
  readonly setBusy: (target: ProviderActionTarget, key: string) => void;
  readonly clearBusy: (target: ProviderActionTarget, key: string) => void;
};
const sameActionTarget = (a: ProviderActionTarget, b: ProviderActionTarget) => a.deviceKey === b.deviceKey && a.epoch === b.epoch;

function useScopedTargetState<T>(target: ProviderActionTarget, fallback: T) {
  const [state, setState] = useState<ScopedState<T> | null>(null);
  if (state !== null && !sameActionTarget(state, target)) setState(null);
  return [state !== null && sameActionTarget(state, target) ? state.value : fallback, setState] as const;
}

// Scopes transient action state to (deviceKey, epoch) so cross-tab Computer switches never leak errors or busy flags.
function useProviderActionGuard(deviceKey: DeviceKey): readonly [string | null, ProviderActionGuard] {
  const [trackedDevice, setTrackedDevice] = useState<DeviceKey>(deviceKey);
  const [epoch, setEpoch] = useState(0);
  const activeEpoch = trackedDevice === deviceKey ? epoch : epoch + 1;
  if (trackedDevice !== deviceKey) {
    setTrackedDevice(deviceKey);
    setEpoch(activeEpoch);
  }
  const current = useMemo<ProviderActionTarget>(() => ({ deviceKey, epoch: activeEpoch }), [activeEpoch, deviceKey]);
  const mountedRef = useRef(true);
  const targetRef = useRef<ProviderActionTarget>(current);
  targetRef.current = current;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [busyKey, setBusyState] = useScopedTargetState<string | null>(current, null);
  const guard = useMemo<ProviderActionGuard>(
    () => ({
      current,
      isCurrent: (target) => mountedRef.current && sameActionTarget(targetRef.current, target),
      setBusy: (target, key) => setBusyState({ ...target, value: key }),
      clearBusy: (target, key) => {
        if (mountedRef.current) setBusyState((cur) => (cur !== null && sameActionTarget(cur, target) && cur.value === key ? null : cur));
      },
    }),
    [current, setBusyState],
  );
  return [busyKey, guard] as const;
}

function useRefreshProviderDataWhenWorkFinishes(qc: QueryClient, status: ProvidersStatusResponse | undefined, targetClient: HubClient) {
  const trackedActiveRef = useRef<{ client: HubClient; work: ActiveProviderWork }>({
    client: targetClient,
    work: { jobs: new Set(), flows: new Set() },
  });
  useEffect(() => {
    if (trackedActiveRef.current.client !== targetClient) {
      trackedActiveRef.current = { client: targetClient, work: { jobs: new Set(), flows: new Set() } };
    }
    if (!status) return;
    const { next, justSucceeded } = scanProviderWork(status, trackedActiveRef.current.work);
    trackedActiveRef.current.work = next;
    if (justSucceeded) refreshProviderData(qc, targetClient);
  }, [qc, status, targetClient]);
}

export type CachedProviderItem = ProviderStatusItem & { fromAction?: boolean };

type VendorActionOptions = {
  syncModelsImmediately?: boolean;
  rethrow?: boolean;
  mergeItem?: (existing: ProviderStatusItem, incoming: ProviderStatusItem) => ProviderStatusItem | null;
};
type RunVendorAction = (
  vendor: AgentVendor,
  actionName: string,
  fn: () => Promise<ProviderStatusItem>,
  options?: VendorActionOptions,
) => Promise<ProviderStatusItem | null>;

function useVendorActionRunner(qc: QueryClient, queryKey: readonly unknown[], deviceKey: DeviceKey, targetClient: HubClient, guard: ProviderActionGuard) {
  const [rowErrors, setRowErrorState] = useScopedTargetState(guard.current, EMPTY_PROVIDER_ROW_ERRORS);

  const clearVendorError = useCallback((target: ProviderActionTarget, vendor: AgentVendor) => {
    setRowErrorState((prev) => {
      if (prev === null || !sameActionTarget(prev, target) || prev.value[vendor] === undefined) return prev;
      const { [vendor]: _removed, ...rest } = prev.value;
      return Object.keys(rest).length === 0 ? null : { ...prev, value: rest };
    });
  }, [setRowErrorState]);

  const upsertItem = useCallback(
    (item: ProviderStatusItem, mergeItem?: VendorActionOptions["mergeItem"]) => {
      const sanitized = stripCancelledAuthFlowItem(qc, deviceKey, item);
      const prev = qc.getQueryData<ProvidersStatusResponse>(queryKey);
      const existing = prev?.providers.find((p) => p.vendor === item.vendor);
      if (!prev || !existing) return mergeItem ? null : sanitized;
      if (staleAuthRevision(existing, item)) return null;
      const merged = mergeItem ? mergeItem(existing, sanitized) : sanitized;
      if (!merged || merged === existing) return merged;
      const cached: CachedProviderItem = { ...merged, fromAction: true };
      advanceQueryGeneration(qc, providerGenerationId(deviceKey));
      qc.setQueryData<ProvidersStatusResponse>(queryKey, {
        ...prev,
        providers: prev.providers.map((p) => p === existing ? cached : p),
      });
      return merged;
    },
    [deviceKey, qc, queryKey],
  );

  const run = useCallback<RunVendorAction>(
    async (vendor, actionName, fn, options = {}) => {
      const start = guard.current;
      const token = `${actionName}:${vendor}`;
      guard.setBusy(start, token);
      clearVendorError(start, vendor);
      try {
        const stored: { item: ProviderStatusItem | null } = { item: null };
        await sendForRead(qc, { queryKey }, fn, (answer) => {
          stored.item = upsertItem(answer, options.mergeItem);
        });
        const { item } = stored;
        if (item && (options.syncModelsImmediately || item.authFlow?.phase === "succeeded")) refreshProviderData(qc, targetClient);
        return item;
      } catch (err) {
        if (options.rethrow) throw err;
        if (guard.isCurrent(start)) {
          setRowErrorState((prev) => ({
            ...start,
            value: { ...(prev !== null && sameActionTarget(prev, start) ? prev.value : EMPTY_PROVIDER_ROW_ERRORS), [vendor]: webErrorText(err) },
          }));
        }
        return null;
      } finally {
        guard.clearBusy(start, token);
      }
    },
    [clearVendorError, guard, qc, queryKey, setRowErrorState, targetClient, upsertItem],
  );

  return { rowErrors, run };
}

function useVendorActions(
  run: RunVendorAction,
  client: HubClient,
  qc: QueryClient,
  queryKey: readonly unknown[],
  deviceKey: DeviceKey,
) {
  return useMemo(() => {
    const synced: VendorActionOptions = { syncModelsImmediately: true, rethrow: true };
    const runAuth = async (vendor: AgentVendor, action: string, request: Promise<ProviderStatusItem>, mergeItem: VendorActionOptions["mergeItem"]) => {
      await run(vendor, action, () => request, { rethrow: true, mergeItem });
      return request;
    };
    const cleanupAuth = (vendor: AgentVendor, flowId: string) =>
      cleanupAuthFlow(qc, deviceKey, vendor, flowId, () =>
        runAuth(vendor, "auth-cancel", client.postProviderAuthCancel(vendor, { flowId, onlyIfWaiting: true }),
          (existing, incoming) => mergeAuthCancel(existing, incoming, flowId)));
    return {
      install: (vendor: AgentVendor) => run(vendor, "install", () => client.postProviderInstall(vendor)),
      update: (vendor: AgentVendor) => run(vendor, "update", () => client.postProviderUpdate(vendor)),
      cancelJob: (vendor: AgentVendor, body: ProviderCancelJobRequest) =>
        run(vendor, "cancel-job", () => client.postProviderJobCancel(vendor, body)),
      startAuth: (vendor: AgentVendor, body: ProviderStartAuthRequest, owner: AuthStartOwner) =>
        queueAuthStart(qc, deviceKey, vendor, owner, (source) =>
          runAuth(vendor, "auth-start", client.postProviderAuthStart(vendor, body),
            (existing, incoming) => mergeAuthStart(qc, deviceKey, source, existing, incoming, owner.active())), cleanupAuth),
      submitAuth: (vendor: AgentVendor, body: ProviderSubmitAuthRequest) =>
        run(vendor, "auth-submit", () => client.postProviderAuthSubmit(vendor, body), {
          ...synced,
          mergeItem: (existing, incoming) => mergeAuthFlowResult(existing, incoming, body.flowId),
        }),
      cleanupAuth,
      isAuthFlowCancelled: (vendor: AgentVendor, id: string) => isProviderAuthFlowCancelled(qc, deviceKey, vendor, id),
      claimAuthFlowAutoOpen: (vendor: AgentVendor, id: string) => claimProviderAuthFlowAutoOpen(qc, deviceKey, vendor, id),
      cancelAuth: (vendor: AgentVendor, flowId: string) => {
        markProviderAuthFlowCancelled(qc, deviceKey, vendor, flowId);
        advanceQueryGeneration(qc, providerGenerationId(deviceKey));
        qc.setQueryData<ProvidersStatusResponse>(queryKey, (prev) => clearCancelledAuthFlow(prev, vendor, flowId));
        return run(vendor, "auth-cancel", () => client.postProviderAuthCancel(vendor, { flowId }), {
          mergeItem: (existing, incoming) => mergeAuthFlowResult(existing, incoming, flowId),
        });
      },
      saveApiKey: (vendor: AgentVendor, body: ProviderSaveApiKeyRequest) =>
        run(vendor, "auth-api-key", () => client.postProviderAuthApiKey(vendor, body), synced),
      logout: (vendor: AgentVendor, body: ProviderLogoutRequest = {}) =>
        run(vendor, "auth-logout", () => client.postProviderAuthLogout(vendor, body), synced),
    };
  }, [client, deviceKey, qc, queryKey, run]);
}

function useStatusActions(qc: QueryClient, queryKey: readonly unknown[], deviceKey: DeviceKey, targetClient: HubClient, guard: ProviderActionGuard) {
  const [gitError, setGitErrorState] = useScopedTargetState<ErrorLike | null>(guard.current, null);

  const store = useCallback(
    (next: ProvidersStatusResponse) => {
      advanceQueryGeneration(qc, providerGenerationId(deviceKey));
      qc.setQueryData<ProvidersStatusResponse>(queryKey, next);
    },
    [deviceKey, qc, queryKey],
  );

  const refresh = useCallback(async (report?: (error: ErrorLike | null) => void) => {
    const start = guard.current;
    guard.setBusy(start, "refresh");
    try {
      await sendForRead(qc, { queryKey }, providerStatusQuery(qc, deviceKey, () => targetClient.fetchProviders({ refresh: true })), store, { rereads: true });
      refreshProviderData(qc, targetClient);
      if (guard.isCurrent(start)) report?.(null);
    } catch (error) {
      if (guard.isCurrent(start)) report?.(webErrorText(error));
    } finally {
      guard.clearBusy(start, "refresh");
    }
  }, [deviceKey, guard, qc, queryKey, store, targetClient]);

  const installGit = useCallback(async (): Promise<ProvidersStatusResponse | null> => {
    const start = guard.current;
    guard.setBusy(start, "git");
    setGitErrorState(null);
    try {
      return await sendForRead(qc, { queryKey }, providerStatusQuery(qc, deviceKey, targetClient.postProviderGitInstall), store);
    } catch (err) {
      if (guard.isCurrent(start)) setGitErrorState({ ...start, value: webErrorText(err) });
      return null;
    } finally {
      guard.clearBusy(start, "git");
    }
  }, [deviceKey, guard, qc, queryKey, setGitErrorState, store, targetClient]);

  return { gitError, refresh, installGit };
}

export function useProvidersSetting({
  hold = false,
  enabled = true,
  devices = null,
  defaultDeviceKey = LOCAL_DEVICE,
}: UseProvidersSettingOptions = {}) {
  const qc = useHubQueryClient();
  const {
    selectableComputers, deviceKey: effectiveDeviceKey,
    device, selectDevice,
    client: targetClient,
    isRemoteTarget,
  } = useProviderTarget(devices, defaultDeviceKey, hold);
  const fallback = device?.fallback ?? "off";
  const pageVisible = useSyncExternalStore(subscribePageVisibility, getPageVisibilitySnapshot, () => true);
  const [busyKey, actionGuard] = useProviderActionGuard(effectiveDeviceKey);
  const queryKey = useMemo(() => PROVIDERS_QUERY_KEY(effectiveDeviceKey), [effectiveDeviceKey]);

  const { data: status, error: queryError, isFetching } = useQuery(
    {
      queryKey,
      queryFn: providerStatusQuery(qc, effectiveDeviceKey, () => targetClient.fetchProviders()),
      enabled,
      staleTime: 0,
      refetchInterval: (query) =>
        enabled && pageVisible && hasActiveProviderWork(query.state.data) ? PROVIDER_ACTIVE_POLL_MS : false,
    },
    qc,
  );
  useRefreshProviderDataWhenWorkFinishes(qc, status, targetClient);

  const { rowErrors, run } = useVendorActionRunner(qc, queryKey, effectiveDeviceKey, targetClient, actionGuard);
  const vendorActions = useVendorActions(run, targetClient, qc, queryKey, effectiveDeviceKey);
  const { gitError, refresh, installGit } = useStatusActions(qc, queryKey, effectiveDeviceKey, targetClient, actionGuard);

  const loadError: ErrorLike | null = enabled && queryError && (hold || !status) ? webErrorText(queryError) : null;

  return useMemo(
    () => ({
      status: status ?? null,
      loading: enabled && status === undefined && isFetching,
      refreshing: busyKey === "refresh",
      busyKey,
      loadError,
      rowErrors,
      gitError,
      selectableComputers,
      deviceKey: effectiveDeviceKey,
      fallback,
      selectDevice,
      targetClient,
      isRemoteTarget,
      refresh,
      installGit,
      ...vendorActions,
    }),
    [
      busyKey,
      effectiveDeviceKey,
      enabled,
      fallback,
      gitError,
      installGit,
      isFetching,
      isRemoteTarget,
      loadError,
      refresh,
      rowErrors,
      selectDevice,
      selectableComputers,
      status,
      targetClient,
      vendorActions,
    ],
  );
}

export type ProvidersSettingModel = ReturnType<typeof useProvidersSetting>;
