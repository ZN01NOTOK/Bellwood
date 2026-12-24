import { useCallback, useMemo, useRef, useState } from "react";
import type { VendorSyncApplyRequest, VendorSyncApplyResponse, VendorSyncChoice, VendorSyncPreviewResponse } from "../shared/index.ts";
import { invalidateDeviceCapabilities } from "./capabilities-model.ts";
import type { HubClient } from "./client.ts";
import { useReadEnded, useReadMutation } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { webErrorText, type ErrorLike } from "./format.ts";
import { advanceQueryGenerationsWithPrefix, useHubQueryClient } from "./query-client.ts";
import { syncChangeCount } from "./vendor-sync-view.ts";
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
type VendorSyncApplyVars = VendorSyncScope & { readonly client: HubClient; readonly session: VendorSyncSession | null; remove?: Pick<VendorSyncChoice, "kind" | "key"> };

const VENDOR_SYNC_MUTATION_KEY = (step: "scan" | "apply", device: DeviceKey) => ["vendor-sync", step, device] as const;

function buildApplyRequest(session: VendorSyncSession, remove?: VendorSyncApplyVars["remove"]): VendorSyncApplyRequest {
  if (remove) return { selectedMcpKeys: [], selectedSkillKeys: [], removeMcpKeys: remove.kind === "mcp" ? [remove.key] : [], removeSkillKeys: remove.kind === "skill" ? [remove.key] : [] };
  const { preview, checkedMcp, checkedSkills } = session;
  const selectedMcpKeys: string[] = [];
  const confirmedHostBoundMcpKeys: string[] = [];
  for (const item of preview.mcpServers) {
    if (checkedMcp.has(item.key)) {
      selectedMcpKeys.push(item.key);
      if (item.hostBound) confirmedHostBoundMcpKeys.push(item.key);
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
        return vars.client.postVendorSyncApply(buildApplyRequest(vars.session, vars.remove));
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
        const choices = new Map(data.choices?.map(item => [item.kind + ":" + item.key, item.choice]));
        const next: VendorSyncSession = {
          ...scope,
          preview: data,
          checkedMcp: new Set(data.mcpServers.filter(item => (choices.get("mcp:" + item.key) ?? (item.hostBound ? "skip" : "sync")) === "sync").map((item) => item.key)),
          checkedSkills: new Set(data.skills.filter(item => choices.get("skill:" + item.key) !== "skip").map((item) => item.key)),
        };
        setView((prev) => (prev.device === scope.device ? { ...prev, session: next } : prev));
      },
    });
  }, [client, entry, mutateScan, resetApply, resetChoice, targetDevice]);

  const applyVendorSync = useCallback(() => {
    mutateApply({ client, device: targetDevice, entry, session: current });
  }, [client, current, entry, mutateApply, targetDevice]);

  const choose = (kind: VendorSyncChoice["kind"], key: string, on: boolean) => {
    if (!current || choiceMutation.isPending || scanMutation.isPending || applyMutation.isPending) return;
    const update = () => setView(prev => {
      if (prev.session !== current) return prev;
      const field = kind === "mcp" ? "checkedMcp" : "checkedSkills";
      return { ...prev, session: { ...current, [field]: toggledSet(current[field], key, on) } };
    });
    resetApply();
    if (!current.preview.choices) update();
    else save({ kind, key, choice: on ? "sync" : "skip" }, { onSuccess: update });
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
    setView((prev) => (sameScope(prev.session, targetDevice, entry) ? { ...prev, session: null } : prev));
  }, [applying, entry, resetScan, targetDevice]);

  const scanError: ErrorLike | null = scanMatches && scanMutation.error ? webErrorText(scanMutation.error) : null;
  const applyError: ErrorLike | null = applyMatches && applyMutation.error ? webErrorText(applyMutation.error) : null;
  const hasSyncableItems = preview !== null && (preview.mcpServers.length > 0 || preview.skills.length > 0);
  const changes = syncChangeCount(preview, checkedMcp, checkedSkills);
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
