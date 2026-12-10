import { useState } from "react";
import {
  isAgentVendor,
  isSelectable,
  pickableVendorCatalogs,
  vendorLabel,
  type AgentVendor,
  type FallbackChoice,
  type ModelCatalog,
  type Pm,
  type PmFallbackChoice,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, type ErrorLike } from "../format.ts";
import { useModelCatalogs, useServerModelCatalogs, vendorOptionLabel } from "../models.tsx";
import type { ProvidersSettingModel } from "../settings-model.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { SettingsGroup, SettingsRow } from "./SettingsList.tsx";

interface FallbackOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

const NO_CATALOGS: readonly ModelCatalog[] = [];
const OFF_OPTION: FallbackOption<"off"> = { value: "off", label: "Off" };

function vendorOptions(catalogs: readonly ModelCatalog[], selected: string, own?: AgentVendor): FallbackOption<AgentVendor>[] {
  return pickableVendorCatalogs(catalogs, isAgentVendor(selected) ? selected : null)
    .filter((c) => c.vendor !== own || c.vendor === selected).map((c) => ({ value: c.vendor, label: vendorOptionLabel(c), disabled: !isSelectable(c.availability) }));
}

/** Saves on select with the control locked until the save settles; the shown value otherwise always comes from the server. */
function useSavedChoice<T extends string>(value: T, save: (next: T) => Promise<unknown>) {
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

function FallbackRow<T extends string>({
  value,
  options,
  disabled = false,
  error,
  onChange,
  onOpen,
}: {
  value: T;
  options: readonly FallbackOption<T>[];
  disabled?: boolean;
  error: ErrorLike | null;
  onChange: (next: T) => void;
  onOpen?: () => void;
}) {
  return (
    <SettingsRow label="Fallback" error={error}>
      {(id) => (
        <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)} onOpenChange={(open) => open && onOpen?.()}>
          <SelectTrigger id={id} aria-label="Fallback" variant="plain">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </SettingsRow>
  );
}

/** The selected computer's default Fallback; every PM set to Default follows it. */
export function ProvidersFallbackGroup({ model }: { model: ProvidersSettingModel }) {
  // Cached catalogs show at once; fetching waits for the first open so the page load stays one request.
  const [opened, setOpened] = useState(false);
  const catalogs = useServerModelCatalogs({ client: model.targetClient, enabled: opened }) ?? NO_CATALOGS;
  const { shown, busy, change, error } = useSavedChoice<FallbackChoice>(model.fallback, (vendor) => model.targetClient.putFallback({ vendor }));
  const options: FallbackOption<FallbackChoice>[] = [OFF_OPTION, ...vendorOptions(catalogs, shown)];
  return (
    <SettingsGroup label="Fallback">
      <FallbackRow value={shown} options={options} disabled={busy} error={error} onChange={change} onOpen={() => setOpened(true)} />
    </SettingsGroup>
  );
}

export function PmFallbackRow({ pm, defaultFallback, disabled }: { pm: Pm; defaultFallback: FallbackChoice; disabled: boolean }) {
  const client = useClient();
  const catalogs = useModelCatalogs();
  const { shown, busy, change, error } = useSavedChoice<PmFallbackChoice>(pm.fallback ?? "default", (vendor) => client.putPmFallback(pm.id, { vendor }));
  const options: FallbackOption<PmFallbackChoice>[] = [
    { value: "default", label: `Default (${defaultFallback === "off" ? "Off" : vendorLabel(defaultFallback)})` },
    OFF_OPTION,
    ...vendorOptions(catalogs, shown, pm.vendor),
  ];
  return <FallbackRow value={shown} options={options} disabled={disabled || busy} error={error} onChange={change} />;
}
