import { HandoverSetting } from "./HandoverSetting.tsx";
import { AGENT_VENDORS, vendorLabel } from "../../../shared/index.ts";
import type { AgentVendor, FallbackChoice, ProviderStatusItem } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { ComputerSelect } from "./ComputerSelect.tsx";
import { errorLine } from "../../format.ts";
import { useProviderFallback } from "../../provider-fallback.ts";
import { isProviderAuthenticated } from "../../provider-sign-in.ts";
import type { SettingsComputer } from "../../settings-device-target.ts";
import type { ProvidersSettingModel } from "../../settings-model.ts";
import { TargetSelect } from "../../ui/select.tsx";
import { ProviderJob } from "./ProviderJob.tsx";

/** The app knows every provider by itself. They keep this order, so that no row moves when the state of each one comes. */
function inOrder(providers: readonly ProviderStatusItem[]): readonly ProviderStatusItem[] {
  const place = ({ vendor }: ProviderStatusItem) => (AGENT_VENDORS.indexOf(vendor) + AGENT_VENDORS.length + 1) % (AGENT_VENDORS.length + 1);
  return providers.toSorted((a, b) => place(a) - place(b));
}

export function ProviderList({ computers, model, unknown, off, onOpen, restoreFocus }: {
  computers: readonly SettingsComputer[];
  model: ProvidersSettingModel;
  /** Why there is no state of the providers. */
  unknown: "loading" | "failed" | undefined;
  off: boolean;
  onOpen: (vendor: AgentVendor, signin: boolean) => void;
  restoreFocus: (vendor: AgentVendor, button: HTMLButtonElement) => void;
}) {
  const fallback = useProviderFallback(model);
  const { status, deviceKey } = model;
  const device = computers.find(d => d.key === deviceKey);
  const git = status?.gitJob;
  return (
    <>
      <div>
        <ComputerSelect target={{ deviceKey, device: device ?? null, selectableComputers: computers, selectDevice: model.selectDevice }} />
        <TargetSettingsRow label="Fallback" unknown={unknown} error={fallback.error && errorLine(fallback.error)}
          control={<TargetSelect label="Fallback" value={fallback.shown} options={fallback.options} disabled={off || fallback.busy}
            onOpenChange={open => { if (open) fallback.open(); }} onValueChange={v => fallback.change(v as FallbackChoice)} />} />
        {device?.handoverThreshold !== undefined && <HandoverSetting key={deviceKey} tokens={device.handoverThreshold} off={off} client={model.targetClient} />}
        {status && ((!status.gitInstalled && (status.canInstallGit || git?.phase === "failed")) || git?.phase === "running") &&
          <ProviderJob item={null} model={model} off={off} />}
      </div>
      <div>
        {!status && AGENT_VENDORS.map(vendor => <TargetSettingsRow key={vendor} label={vendorLabel(vendor)} unknown={unknown} />)}
        {status && inOrder(status.providers).map(item => {
          const signedOut = !isProviderAuthenticated(item);
          const signin = signedOut && !item.canSignOut && item.authMethods.length > 0;
          return item.installed && item.job?.phase !== "running"
            ? <TargetSettingsRow key={item.vendor} label={item.label} value={signedOut ? "Signed out" : undefined}
                ref={button => { if (button) restoreFocus(item.vendor, button); }}
                onOpen={() => onOpen(item.vendor, signin)} />
            : <ProviderJob key={item.vendor} item={item} model={model} off={off} />;
        })}
      </div>
    </>
  );
}
