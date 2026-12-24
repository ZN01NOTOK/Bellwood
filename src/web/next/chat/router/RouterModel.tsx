import { memo, useState } from "react";
import { bundledModelCatalog, defaultRouterSettings, resolveExplicitRouterChoice, resolveRouterModelPreview } from "../../../../shared/index.ts";
import type { AgentSetting, RouterSettings } from "../../../../shared/index.ts";
import { TargetModelButton } from "../../../components/Composer.tsx";
import { ModelPicker } from "../../../components/ModelPicker.tsx";
import { useClient } from "../../../device-scope.tsx";
import { webErrorText } from "../../../format.ts";
import { useModelCatalogs } from "../../../models.tsx";
import { useRouterModel } from "../../../use-router-model.ts";
import { workerPickLabels } from "../../../worker-pick.ts";

const AUTO = { vendor: null, model: null, effort: null };
const DEFAULTS = defaultRouterSettings();

/** The model of Router and the picker that changes it. Auto takes the first provider that can be used. */
export const RouterModel = memo(function RouterModel({ live = DEFAULTS, disabled, onManageProviders }: {
  live: RouterSettings | undefined;
  disabled: boolean;
  onManageProviders: () => void;
}) {
  const { device } = useClient();
  const [open, setOpen] = useState(false);
  const catalogs = useModelCatalogs(open);
  const { settings, save } = useRouterModel(live);
  const { vendor } = settings;
  const value: AgentSetting | null = vendor === null ? null
    : { vendor, ...resolveExplicitRouterChoice(vendor, settings, catalogs.find((one) => one.vendor === vendor) ?? bundledModelCatalog(vendor)) };
  const inUse = resolveRouterModelPreview(settings, catalogs);
  const named = inUse.ok ? workerPickLabels(inUse, catalogs).join(" ") : undefined;
  const [provider, ...rest] = value === null ? ["Auto"] : workerPickLabels(value, catalogs);
  const onSave = async (next: AgentSetting | null): Promise<void> => {
    try {
      await save(next === null ? AUTO : { vendor: next.vendor, model: next.model, effort: next.effort });
    } catch (reason) {
      throw new Error(webErrorText(reason).text, { cause: reason });
    }
  };
  return (
    <ModelPicker
      id={`${device ?? ""}:router`}
      auto
      open={open}
      onOpenChange={setOpen}
      trigger={<TargetModelButton aria-label={`Model: ${[provider, ...rest].join(" ")}`} title={named && value === null ? `Auto: ${named}` : named} disabled={disabled}>{value === null ? "Auto" : rest.join(" ")}</TargetModelButton>}
      value={value}
      catalogs={catalogs}
      onSave={onSave}
      onManageProviders={onManageProviders}
      onSignIn={onManageProviders}
    />
  );
});
