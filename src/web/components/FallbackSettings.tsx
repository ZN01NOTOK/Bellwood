import {
  vendorLabel,
  type FallbackChoice,
  type Pm,
  type PmFallbackChoice,
} from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { type ErrorLike } from "../format.ts";
import { useModelCatalogs } from "../models.tsx";
import type { ProvidersSettingModel } from "../settings-model.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { SettingsGroup, SettingsRow } from "./SettingsList.tsx";

import { useProviderFallback, useSavedChoice, vendorOptions, type FallbackOption } from "../provider-fallback.ts";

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
  const { shown, busy, change, error, options, open } = useProviderFallback(model);
  return (
    <SettingsGroup label="Fallback">
      <FallbackRow value={shown} options={options} disabled={busy} error={error} onChange={change} onOpen={open} />
    </SettingsGroup>
  );
}

export function PmFallbackRow({ pm, defaultFallback, disabled }: { pm: Pm; defaultFallback: FallbackChoice; disabled: boolean }) {
  const client = useClient();
  const catalogs = useModelCatalogs();
  const { shown, busy, change, error } = useSavedChoice<PmFallbackChoice>(pm.fallback ?? "default", (vendor) => client.putPmFallback(pm.id, { vendor }));
  const options: FallbackOption<PmFallbackChoice>[] = [
    { value: "default", label: `Default (${defaultFallback === "off" ? "Off" : vendorLabel(defaultFallback)})` },
    { value: "off", label: "Off" },
    ...vendorOptions(catalogs, shown, pm.vendor),
  ];
  return <FallbackRow value={shown} options={options} disabled={disabled || busy} error={error} onChange={change} />;
}
