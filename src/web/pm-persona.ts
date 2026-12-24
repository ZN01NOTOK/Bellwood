import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CUSTOM_MODEL,
  effortLabel,
  modelLabel,
  splitModelEffort,
  vendorLabel,
  type AgentSetting,
  type ModelCatalog,
  type PersonaChange,
  type PersonaView,
} from "../shared/index.ts";
import { ApiError } from "./client.ts";
import { sendForRead, useReadMutation } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { ACTOR_LABELS, DEFAULT_CHOICE, errorText, formatTime, type ErrorInfo, type ErrorLike } from "./format.ts";
import { useLeaveCheck } from "./leave-checks.ts";
import { useModelCatalog } from "./models.tsx";
import { draftOf, settingOf, type AgentDraft, type AgentRowKey } from "./components/AgentRows.tsx";
import { guardedQueryFn, queryGenerationOf, useHubQueryClient, type QueryGeneration } from "./query-client.ts";
import { retainedRead } from "./read-cache.ts";

export type PersonaLoad = { phase: "loading" } | { phase: "error"; info: ErrorInfo } | { phase: "ready"; persona: PersonaView };

export type AliveRef = React.RefObject<boolean>;

export function useAliveRef(): AliveRef {
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  return aliveRef;
}

export const personaQueryKey = (device: string | null, pmId: number) => ["persona", device ?? "", pmId] as const;

export const personaGenId = (device: string | null, pmId: number) => `persona:${device ?? ""}:${pmId}`;

function advancePersonaGeneration(state: QueryGeneration): void {
  const next = Math.max(state.gen, state.latest) + 1;
  state.gen = next;
  state.latest = next;
}

export function invalidatePersona(qc: QueryClient, device: string | null, pmId: number): Promise<void> {
  advancePersonaGeneration(queryGenerationOf(qc, personaGenId(device, pmId)));
  return qc.invalidateQueries({ queryKey: personaQueryKey(device, pmId) });
}

export function usePersona(pmId: number, rev: number, enabled = true) {
  const client = useClient();
  const qc = useHubQueryClient();
  const genId = personaGenId(client.device, pmId);
  const queryKey = useMemo(() => personaQueryKey(client.device, pmId), [client.device, pmId]);
  const { data: persona, error, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, () => client.fetchPersona(pmId)),
      ...retainedRead(),
      enabled,
    },
    qc,
  );
  const hasPendingSwitch = persona?.switchingToVendor != null;
  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      if (enabled || hasPendingSwitch) void refetch();
    }
  }, [rev, enabled, hasPendingSwitch, refetch]);
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  const set = useCallback(
    (next: PersonaView) => {
      advancePersonaGeneration(queryGenerationOf(qc, genId));
      qc.setQueryData(queryKey, next);
    },
    [qc, genId, queryKey],
  );
  const load: PersonaLoad =
    persona !== undefined
      ? { phase: "ready", persona }
      : error && !isFetching
        ? { phase: "error", info: errorText(error) }
        : { phase: "loading" };
  return { load, retry, set };
}

export function describePersonaChange(change: PersonaChange, catalog: ModelCatalog): string {
  if (change.revertOf !== null) return "undid a change";
  const parts: string[] = [];
  if (change.textBefore !== change.textAfter) parts.push("edited the memory");
  if (change.vendorBefore !== change.vendorAfter) parts.push(`set provider to ${vendorLabel(change.vendorAfter)}`);
  const beforeCatalog = change.vendorBefore === change.vendorAfter ? catalog : null;
  const before = splitModelEffort(change.vendorBefore, change.modelBefore, change.effortBefore, beforeCatalog);
  const after = splitModelEffort(change.vendorAfter, change.modelAfter, change.effortAfter, catalog);
  if (before.model !== after.model) parts.push(`set model to ${after.model === null ? DEFAULT_CHOICE : modelLabel(change.vendorAfter, after.model, catalog)}`);
  if (before.effort !== after.effort) parts.push(`set effort to ${after.effort === null ? DEFAULT_CHOICE : effortLabel(after.effort, change.vendorAfter, catalog)}`);
  return parts.join(", ") || "changed settings";
}

export function formatChangeSummary(change: PersonaChange, catalog: ModelCatalog): { actor: string; summary: string; timestamp: string } {
  return {
    actor: ACTOR_LABELS[change.actor] ?? "You",
    summary: describePersonaChange(change, catalog),
    timestamp: formatTime(change.createdAt),
  };
}

function sameSetting(a: AgentSetting, b: AgentSetting): boolean {
  return a.vendor === b.vendor && a.model === b.model && a.effort === b.effort;
}

export function useAgentEditor(pmId: number, persona: PersonaView, onUpdate: (p: PersonaView) => void, aliveRef: AliveRef) {
  const client = useClient();
  const qc = useHubQueryClient();
  const savedCatalog = useModelCatalog(persona.vendor);
  const saved: AgentSetting = { vendor: persona.vendor, ...splitModelEffort(persona.vendor, persona.model, persona.effort, savedCatalog) };
  const [trackedPmId, setTrackedPmId] = useState(persona.pmId);
  const [editedAgent, setEditedAgent] = useState<AgentDraft | null>(null);
  useLeaveCheck("unsaved", editedAgent !== null);
  const draftCatalog = useModelCatalog(editedAgent?.vendor ?? persona.vendor);
  const [agentError, setAgentError] = useState<ErrorInfo | null>(null);
  const [agentSaving, setAgentSaving] = useState(false);
  const agentSavingRef = useRef(false);
  const agentSeq = useRef(0);

  if (trackedPmId !== persona.pmId) {
    setTrackedPmId(persona.pmId);
    setEditedAgent(null);
    setAgentError(null);
    setAgentSaving(false);
  }

  const draft: AgentDraft = editedAgent ?? draftOf(saved, savedCatalog);
  const agentResult = settingOf(draft, draftCatalog);
  const agentChanged = !agentResult.ok || !sameSetting(agentResult.setting, saved);
  if (!agentSaving && editedAgent !== null && editedAgent.modelChoice !== CUSTOM_MODEL && !agentChanged) {
    setEditedAgent(null);
    setAgentError(null);
  }
  const canSave = agentChanged && agentResult.ok && !agentSaving;

  const change = (next: AgentDraft, row: AgentRowKey) => {
    const updated = row === "vendor" ? draftOf({ vendor: next.vendor, model: null, effort: null }) : next;
    const result = settingOf(updated, row === "vendor" ? null : draftCatalog);
    setAgentError(null);
    setEditedAgent(updated.modelChoice !== CUSTOM_MODEL && result.ok && sameSetting(result.setting, saved) ? null : updated);
  };

  const cancel = () => {
    setEditedAgent(null);
    setAgentError(null);
  };

  const reset = () => {
    agentSeq.current++;
    agentSavingRef.current = false;
    setAgentSaving(false);
    setEditedAgent(null);
    setAgentError(null);
  };

  const save = async (): Promise<boolean> => {
    if (agentSavingRef.current || !canSave || !agentResult.ok) return false;
    agentSavingRef.current = true;
    setAgentSaving(true);
    setAgentError(null);
    const mine = ++agentSeq.current;
    const { vendor, model, effort } = agentResult.setting;
    try {
      await sendForRead(qc, { queryKey: personaQueryKey(client.device, pmId) }, () => client.putPersona(pmId, { vendor, model, effort }), (res) => {
        if (aliveRef.current && mine === agentSeq.current) onUpdate(res.persona);
      });
      if (!aliveRef.current || mine !== agentSeq.current) return false;
      setEditedAgent(null);
      setAgentError(null);
      return true;
    } catch (err) {
      if (!aliveRef.current || mine !== agentSeq.current) return false;
      setAgentError(errorText(err));
      return false;
    } finally {
      if (aliveRef.current && mine === agentSeq.current) {
        agentSavingRef.current = false;
        setAgentSaving(false);
      }
    }
  };

  return { draft, edited: editedAgent !== null, error: agentError, saving: agentSaving, canSave, change, cancel, reset, save };
}

export function usePersonaText({
  pmId,
  persona,
  onUpdate,
  onReverted,
  aliveRef,
}: {
  pmId: number;
  persona: PersonaView;
  onUpdate: (p: PersonaView) => void;
  onReverted: () => void;
  aliveRef: AliveRef;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [syncSeq, setSyncSeq] = useState(0);

  const reads = () => personaQueryKey(client.device, pmId);
  const store = () => (next: PersonaView) => {
    if (aliveRef.current) onUpdate(next);
  };
  const textMutation = useReadMutation(
    {
      reads,
      store,
      send: async (text: string) => (await client.putPersona(pmId, { text })).persona,
      onSuccess: () => {
        if (aliveRef.current) setSyncSeq((n) => n + 1);
      },
    },
    qc,
  );
  const revertMutation = useReadMutation(
    {
      reads,
      store,
      send: async (changeId: number) => (await client.postRevertPersonaChange(changeId)).persona,
      onSuccess: () => {
        if (!aliveRef.current) return;
        onReverted();
        setSyncSeq((n) => n + 1);
      },
    },
    qc,
  );
  const busy = textMutation.isPending ? ("text" as const) : revertMutation.isPending ? ("revert" as const) : null;
  const textError: ErrorLike | undefined = textMutation.error ? errorText(textMutation.error) : undefined;
  const revertError: ErrorLike | undefined = revertMutation.error
    ? revertMutation.error instanceof ApiError && revertMutation.error.status === 409
      ? "Only the latest change can be undone"
      : errorText(revertMutation.error)
    : undefined;
  const { mutate: mutateText } = textMutation;
  const { mutate: mutateRevert } = revertMutation;
  const save = useCallback((nextText: string) => mutateText(nextText), [mutateText]);
  const revert = useCallback((changeId: number) => mutateRevert(changeId), [mutateRevert]);
  return {
    savedText: persona.text,
    syncKey: `${persona.pmId}:${syncSeq}`,
    busy,
    textError,
    revertError,
    save,
    revert,
  };
}
