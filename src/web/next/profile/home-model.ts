import { useEffect, useEffectEvent } from "react";
import { AVAILABILITY_LABELS, isAgentVendor, isSelectable, pickableVendorCatalogs, vendorLabel } from "../../../shared/index.ts";
import type { AgentSetting, FallbackChoice, PersonaView, Pm, PmFallbackChoice, PmId } from "../../../shared/index.ts";
import { useReadMutation } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { webErrorText } from "../../format.ts";
import { useModelCatalogs } from "../../models.tsx";
import { personaQueryKey } from "../../pm-persona.ts";
import { useHubQueryClient } from "../../query-client.ts";

export const failure = (what: string, error: unknown): string => `${what}: ${webErrorText(error).text}`;

/** Saves what the picker holds. A failure rejects with the sentence that the picker shows. */
export function useModelSave(pmId: PmId, store: (persona: PersonaView) => void) {
  const client = useClient();
  const { mutateAsync } = useReadMutation(
    {
      reads: () => personaQueryKey(client.device, pmId),
      store: () => store,
      send: async (setting: AgentSetting) => (await client.putPersona(pmId, setting)).persona,
    },
    useHubQueryClient(),
  );
  return async (setting: AgentSetting | null): Promise<void> => {
    if (setting === null) return;
    try {
      await mutateAsync(setting);
    } catch (error) {
      throw new Error(failure("Not saved", error), { cause: error });
    }
  };
}

/** Saves on select. Picks go out one after another, so the last one is what stays. */
export function useFallback(pm: Pm, defaultFallback: FallbackChoice) {
  const client = useClient();
  const catalogs = useModelCatalogs();
  const { mutate, isPending, variables, error } = useReadMutation(
    {
      scope: { id: `pm-fallback:${client.device ?? ""}:${pm.id}` },
      reads: () => personaQueryKey(client.device, pm.id),
      send: (vendor: PmFallbackChoice) => client.putPmFallback(pm.id, { vendor }),
    },
    useHubQueryClient(),
  );
  const value = isPending ? variables : (pm.fallback ?? "default");
  const providers = pickableVendorCatalogs(catalogs, isAgentVendor(value) ? value : null).filter(({ vendor }) => vendor !== pm.vendor || vendor === value);
  return {
    value,
    options: [
      { value: "default", label: `Default (${defaultFallback === "off" ? "Off" : vendorLabel(defaultFallback)})` },
      { value: "off", label: "Off" },
      ...providers.map(({ vendor, label, availability }) => {
        const end = AVAILABILITY_LABELS[availability];
        return { value: vendor, label, disabled: !isSelectable(availability), ...(end === null ? {} : { end }) };
      }),
    ],
    error: error === null ? null : failure("Not saved", error),
    change: (next: string) => {
      if (next !== value) mutate(next as PmFallbackChoice);
    },
  };
}

/** One request behind a confirmation. `onDone` belongs to the screen that asked, so it does not run once that screen is gone. */
export function useConfirmed(pmId: PmId, what: string, send: () => Promise<unknown>) {
  const { device } = useClient();
  const { mutate, isPending, error, reset } = useReadMutation({ reads: () => personaQueryKey(device, pmId), send }, useHubQueryClient());
  return {
    busy: isPending,
    error: error === null ? null : failure(what, error),
    run: (onDone: () => void) => mutate(undefined, { onSuccess: onDone }),
    reset,
  };
}

/** Archives a project. The ledger can say that it is archived before the request is answered, and either one ends it. */
export function useArchive(pm: Pm, onArchived: () => void) {
  const client = useClient();
  const archive = useConfirmed(pm.id, "Not archived", () => client.postArchivePm(pm.id));
  const isDone = archive.busy && pm.archivedAt != null;
  const finish = useEffectEvent(() => {
    archive.reset();
    onArchived();
  });
  useEffect(() => {
    if (isDone) finish();
  }, [isDone]);
  return archive;
}
