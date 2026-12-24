import type { AgentVendor, FallbackChoice } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { DeviceKey } from "../../devices.ts";
import { errorLine } from "../../format.ts";
import { useProviderFallback } from "../../provider-fallback.ts";
import { isProviderAuthenticated } from "../../provider-sign-in.ts";
import type { SettingsComputer } from "../../settings-device-target.ts";
import type { ProvidersSettingModel } from "../../settings-model.ts";
import { GroupTitle } from "../../ui/row.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { ProviderJob } from "./ProviderJob.tsx";

export function ProviderList({ computers, model, off, onOpen }: {
  computers: readonly SettingsComputer[];
  model: ProvidersSettingModel;
  off: boolean;
  onOpen: (vendor: AgentVendor, signin: boolean) => void;
}) {
  const fallback = useProviderFallback(model);
  const { status, deviceKey } = model;
  const git = status?.gitJob;
  return (
    <>
      <div>
        <TargetSettingsRow label="Computer" control={<TargetSelect label="Computer" value={deviceKey}
          options={computers.map(({ key, info, status }) => ({ value: key, label: info.name || "This computer", disabled: status !== "online" }))}
          disabled={computers.length < 2} onValueChange={key => model.selectDevice(key as DeviceKey)} />} />
        {status && <TargetSettingsRow label="Fallback" error={fallback.error && errorLine(fallback.error)}
          control={<TargetSelect label="Fallback" value={fallback.shown} options={fallback.options} disabled={off || fallback.busy}
            onOpenChange={open => { if (open) fallback.open(); }} onValueChange={v => fallback.change(v as FallbackChoice)} />} />}
        {status && ((!status.gitInstalled && (status.canInstallGit || git?.phase === "failed")) || git?.phase === "running") &&
          <ProviderJob item={null} model={model} off={off} />}
      </div>
      {[true, false].map(installed => {
        const items = status?.providers.filter(p => p.installed === installed);
        if (!items?.length) return null;
        return (
          <div key={String(installed)}>
            <GroupTitle name={installed ? "Installed" : "Not installed"} />
            {items.map(item => {
              const signedOut = !isProviderAuthenticated(item);
              const signin = signedOut && !item.canSignOut && item.authMethods.length > 0;
              return installed && item.job?.phase !== "running"
                ? <TargetSettingsRow key={item.vendor} label={item.label} value={signedOut ? "Signed out" : undefined}
                    onOpen={() => onOpen(item.vendor, signin)} />
                : <ProviderJob key={item.vendor} item={item} model={model} off={off} />;
            })}
          </div>
        );
      })}
    </>
  );
}
