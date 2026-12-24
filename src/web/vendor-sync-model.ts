import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { bindingOf, choiceHolds, type VendorSyncApplyRequest, type VendorSyncApplyResponse, type VendorSyncChoice, type VendorSyncConfirmation, type VendorSyncPreviewResponse } from "../shared/index.ts";
import { invalidateDeviceCapabilities } from "./capabilities-model.ts";
import type { HubClient } from "./client.ts";
import { useReadEnded, useReadMutation } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { webErrorText, type ErrorLike } from "./format.ts";
import { advanceQueryGeneration, advanceQueryGenerationsWithPrefix, useHubQueryClient } from "./query-client.ts";
import { retainedRead } from "./read-cache.ts";
import { notSyncedText, syncChangeCount } from "./vendor-sync-view.ts";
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
  /** What the last Sync left out, until the user goes on. */
  readonly notice?: string | null;
  /** The session is what an earlier visit read, so it is still to be read again. */
  readonly isEarlier?: boolean;
}
type VendorSyncApplyVars = VendorSyncScope & { readonly client: HubClient; readonly session: VendorSyncSession | null; remove?: Pick<VendorSyncChoice, "kind" | "key"> };

const VENDOR_SYNC_MUTATION_KEY = (step: "scan" | "apply", device: DeviceKey) => ["vendor-sync", step, device] as const;

const keptPreviewKey = (device: DeviceKey) => ["vendor-sync", "preview", device] as const;

/** Keeps the last preview for the next visit, inside the same budget as other reads. */
function keepPreview(qc: QueryClient, device: DeviceKey, preview: VendorSyncPreviewResponse): void {
  const queryKey = keptPreviewKey(device);
  // Created first, since a write alone would give it the default lifetime instead of the off-screen one.
  qc.getQueryCache().build(qc, qc.defaultQueryOptions({ queryKey, ...retainedRead() }));
  advanceQueryGeneration(qc, queryKey.join(":"));
  qc.setQueryData<VendorSyncPreviewResponse>(queryKey, preview);
}

function sessionOf(scope: VendorSyncScope, preview: VendorSyncPreviewResponse): VendorSyncSession {
  const choices = new Map(preview.choices?.map(item => [item.kind + ":" + item.key, item]));
  const isOn = ({ key, hostBound }: VendorSyncPreviewResponse["mcpServers"][number]) => {
    const kept = choices.get("mcp:" + key);
    return kept && choiceHolds(kept, hostBound) ? kept.choice === "sync" : !hostBound;
  };
  return {
    ...scope,
    preview,
    checkedMcp: new Set(preview.mcpServers.filter(isOn).map((item) => item.key)),
    checkedSkills: new Set(preview.skills.filter(item => choices.get("skill:" + item.key)?.choice !== "skip").map((item) => item.key)),
  };
}

/** A computer that cannot check which connector was confirmed might copy another one, so it is sent none that belongs to an app. */
const outdatedMcpKeys = ({ preview, checkedMcp }: VendorSyncSession): string[] =>
  preview.hostBoundIdentitySupported ? [] : preview.mcpServers.flatMap(({ key, hostBound }) => (hostBound && checkedMcp.has(key) ? [key] : []));

function buildApplyRequest(session: VendorSyncSession, remove?: VendorSyncApplyVars["remove"]): VendorSyncApplyRequest {
  if (remove) return { selectedMcpKeys: [], selectedSkillKeys: [], removeMcpKeys: remove.kind === "mcp" ? [remove.key] : [], removeSkillKeys: remove.kind === "skill" ? [remove.key] : [] };
  const { preview, checkedMcp, checkedSkills } = session;
  const outdated = outdatedMcpKeys(session);
  const selectedMcpKeys: string[] = [];
  const confirmedHostBound: VendorSyncConfirmation[] = [];
  for (const { key, hostBound } of preview.mcpServers) {
    if (checkedMcp.has(key) && !outdated.includes(key)) {
      selectedMcpKeys.push(key);
      if (hostBound) confirmedHostBound.push({ key, boundTo: bindingOf(hostBound) });
    }
  }
  const selectedSkillKeys: string[] = [];
  for (const item of preview.skills) {
    if (checkedSkills.has(item.key)) {
      selectedSkillKeys.push(item.key);
    }
  }
  return {
    selectedMcpKeys,
    removeMcpKeys: [],
    selectedSkillKeys,
    removeSkillKeys: [],
    ...(preview.hostBoundIdentitySupported ? { confirmedHostBound } : preview.hostBoundConfirmSupported ? { confirmedHostBoundMcpKeys: [] } : {}),
  };
}

/** When something was left out, the answer comes with a new scan, so that the page shows what is there now. */
async function sendApply({ client, session, remove }: VendorSyncApplyVars) {
  if (!session) throw new Error("No preview loaded");
  const result = await client.postVendorSyncApply(buildApplyRequest(session, remove));
  const outdated = remove ? [] : outdatedMcpKeys(session);
  const notice = notSyncedText(result.unconfirmedMcpKeys ?? [], outdated);
  // Sync itself is done, so a scan that fails only leaves the earlier preview, which is checked again when it is sent.
  const fresh = notice === null ? null : await client.fetchVendorSyncPreview().catch(() => null);
  return { result, notice, fresh };
}

/** With keep, it starts from what the last visit read. The caller reads again while isEarlier is true. */
export function useVendorSyncSetting(explicitClient?: HubClient, entry: VendorSyncEntry = "providers", { keep = false }: { keep?: boolean } = {}) {
  const qc = useHubQueryClient();
  const contextClient = useClient();
  const client = explicitClient ?? contextClient;
  const targetDevice = client.device ?? LOCAL_DEVICE;
  const start = (): VendorSyncView => {
    const kept = keep ? qc.getQueryData<VendorSyncPreviewResponse>(keptPreviewKey(targetDevice)) : undefined;
    return { device: targetDevice, session: kept ? sessionOf({ device: targetDevice, entry }, kept) : null, summary: null, isEarlier: kept !== undefined };
  };
  const [view, setView] = useState<VendorSyncView>(start);
  if (view.device !== targetDevice) setView(start());
  const session = view.device === targetDevice ? view.session : null;
  const current = sameScope(session, targetDevice, entry) ? session : null;
  const preview = current?.preview ?? null;
  const checkedMcp = current?.checkedMcp ?? EMPTY_STRING_SET;
  const checkedSkills = current?.checkedSkills ?? EMPTY_STRING_SET;
  const lastSummary = view.device === targetDevice ? view.summary : null;
  const notice = (current && view.notice) ?? null;

  const previewKey = useMemo(() => VENDOR_SYNC_MUTATION_KEY("scan", targetDevice), [targetDevice]);
  useReadEnded(qc, previewKey, () => setView({ device: targetDevice, session: null, summary: null }));
  const applyMutation = useReadMutation(
    {
      mutationKey: VENDOR_SYNC_MUTATION_KEY("apply", targetDevice),
      reads: () => previewKey,
      onMutate: (vars: VendorSyncApplyVars) => {
        if (vars.session) advanceQueryGenerationsWithPrefix(qc, `capabilities:${vars.device}:`);
      },
      send: sendApply,
      onSuccess: ({ result, notice: left, fresh }, { session: applied }) => {
        if (!applied) return;
        invalidateDeviceCapabilities(qc, applied.device);
        qc.removeQueries({ queryKey: keptPreviewKey(applied.device) });
        setView((prev) => {
          if (prev.device !== applied.device || prev.session?.preview !== applied.preview) return prev;
          if (left === null) return { device: prev.device, session: null, summary: formatVendorSyncSummary(result) };
          return { device: prev.device, session: fresh ? sessionOf(applied, fresh) : prev.session, summary: null, notice: left };
        });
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

  const choiceMutation = useReadMutation({
    reads: () => previewKey,
    send: (item: VendorSyncChoice) => client.putVendorSyncChoice(item),
  }, qc);
  const { mutate: save, reset: resetChoice } = choiceMutation;

  const previewVendorSync = useCallback(() => {
    const scope: VendorSyncScope = { device: targetDevice, entry };
    const gen = ++scanGenRef.current;
    mutateScan({ ...scope, client, gen }, {
      onSuccess: (data) => {
        if (scanGenRef.current !== gen) return;
        resetApply();
        resetChoice();
        if (keep) keepPreview(qc, scope.device, data);
        const next = sessionOf(scope, data);
        setView((prev) => (prev.device === scope.device ? { ...prev, session: next, isEarlier: false } : prev));
      },
    });
  }, [client, entry, keep, mutateScan, qc, resetApply, resetChoice, targetDevice]);

  const clearNotice = useCallback(() => setView((prev) => (prev.notice ? { ...prev, notice: null } : prev)), []);

  const applyVendorSync = useCallback(() => {
    clearNotice();
    mutateApply({ client, device: targetDevice, entry, session: current });
  }, [clearNotice, client, current, entry, mutateApply, targetDevice]);

  const choose = (kind: VendorSyncChoice["kind"], key: string, on: boolean) => {
    if (!current || choiceMutation.isPending || scanMutation.isPending || applyMutation.isPending) return;
    const update = () => setView(prev => {
      if (prev.session !== current) return prev;
      const field = kind === "mcp" ? "checkedMcp" : "checkedSkills";
      return { ...prev, session: { ...current, [field]: toggledSet(current[field], key, on) } };
    });
    resetApply();
    clearNotice();
    const hostBound = kind === "mcp" && on ? current.preview.mcpServers.find(item => item.key === key)?.hostBound : undefined;
    if (!current.preview.choices) update();
    else save({ kind, key, choice: on ? "sync" : "skip", ...(hostBound && { boundTo: bindingOf(hostBound) }) }, { onSuccess: () => {
      // What was kept still holds the choice from before this one.
      qc.removeQueries({ queryKey: keptPreviewKey(targetDevice) });
      update();
    } });
  };
  const toggleMcp = (key: string, on: boolean) => choose("mcp", key, on);
  const toggleSkill = (key: string, on: boolean) => choose("skill", key, on);
  const removeItem = (remove: NonNullable<VendorSyncApplyVars["remove"]>) => {
    if (current && !choiceMutation.isPending && !applyMutation.isPending && !scanMutation.isPending)
      mutateApply({ client, device: targetDevice, entry, session: current, remove });
  };

  const scanMatches = sameScope(scanMutation.variables, targetDevice, entry) && scanMutation.variables?.gen === scanGenRef.current;
  const applyMatches = sameScope(applyMutation.variables, targetDevice, entry);
  const applying = applyMutation.isPending && applyMatches;
  const closePreview = useCallback(() => {
    if (applying) return;
    scanGenRef.current += 1;
    resetScan();
    setView((prev) => (sameScope(prev.session, targetDevice, entry) ? { ...prev, session: null, notice: null } : prev));
  }, [applying, entry, resetScan, targetDevice]);

  const scanError: ErrorLike | null = scanMatches && scanMutation.error ? webErrorText(scanMutation.error) : null;
  // Shown where a failed Sync is, since a part of it did fail.
  const applyError: ErrorLike | null = applyMatches && applyMutation.error ? webErrorText(applyMutation.error) : notice;
  const hasSyncableItems = preview !== null && (preview.mcpServers.length > 0 || preview.skills.length > 0);
  const changes = syncChangeCount(preview, checkedMcp, checkedSkills);
  const isEmptyPreview = preview !== null && preview.mcpServers.length === 0 && preview.skills.length === 0 && preview.nonSyncable.length === 0;

  return {
    preview,
    isEarlier: current !== null && view.isEarlier === true,
    checkedMcp,
    checkedSkills,
    lastSummary,
    scanning: scanMutation.isPending && scanMatches,
    applying,
    scanError,
    applyError,
    notice,
    hasSyncableItems,
    hasPendingChanges: changes > 0,
    changes,
    retryChoice: () => {
      const item = choiceMutation.variables;
      if (item) choose(item.kind, item.key, item.choice === "sync");
    },
    saving: choiceMutation.isPending,
    choiceError: choiceMutation.error ? webErrorText(choiceMutation.error) : null,
    removeItem,
    removing: applyMatches && !!applyMutation.variables?.remove,
    isEmptyPreview,
    previewVendorSync,
    applyVendorSync,
    toggleMcp,
    toggleSkill,
    closePreview,
  };
}

export type VendorSyncModel = ReturnType<typeof useVendorSyncSetting>;
