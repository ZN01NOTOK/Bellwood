import { useState } from "react";
import {
  isAgentVendor,
  isSelectable,
  pickableVendorCatalogs,
  type AgentVendor,
  type FallbackChoice,
  type ModelCatalog,
} from "../shared/index.ts";
import { errorText, type ErrorLike } from "./format.ts";
import { useServerModelCatalogs, vendorOptionLabel } from "./models.tsx";
import type { ProvidersSettingModel } from "./settings-model.ts";

export interface FallbackOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

const NO_CATALOGS: readonly ModelCatalog[] = [];
const OFF_OPTION: FallbackOption<"off"> = { value: "off", label: "Off" };

export function vendorOptions(catalogs: readonly ModelCatalog[], selected: string, own?: AgentVendor): FallbackOption<AgentVendor>[] {
  return pickableVendorCatalogs(catalogs, isAgentVendor(selected) ? selected : null)
    .filter((c) => c.vendor !== own || c.vendor === selected).map((c) => ({ value: c.vendor, label: vendorOptionLabel(c), disabled: !isSelectable(c.availability) }));
}

/** Saves on select with the control locked until the save settles; the shown value otherwise always comes from the server. */
export function useSavedChoice<T extends string>(value: T, save: (next: T) => Promise<unknown>) {
  const [pending, setPending] = useState<T | null>(null);
  const [error, setError] = useState<ErrorLike | null>(null);
  const change = (next: T) => {
    if (pending !== null || next === value) return;
    setPending(next);
    setError(null);
    void save(next)
      .catch((err: unknown) => setError(errorText(err)))
      .finally(() => setPending(null));
  };
  return { shown: pending ?? value, busy: pending !== null, change, error };
}

export function useProviderFallback(model: ProvidersSettingModel) {
  // Cached catalogs show at once; fetching waits for the first open so the page load stays one request.
  const [opened, setOpened] = useState(false);
  const catalogs = useServerModelCatalogs({ client: model.targetClient, enabled: opened }) ?? NO_CATALOGS;
  const { shown, busy, change, error } = useSavedChoice<FallbackChoice>(model.fallback, (vendor) => model.targetClient.putFallback({ vendor }));
  const options: FallbackOption<FallbackChoice>[] = [OFF_OPTION, ...vendorOptions(catalogs, shown)];
  return { shown, busy, change, error, options, open: () => setOpened(true) };
}
