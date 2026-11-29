import { memo } from "react";
import { ChannelsSettings } from "./components/ChannelsSettings.tsx";
import { ProvidersSettings } from "./components/ProvidersSettings.tsx";
import type { SettingsBodies } from "./components/SettingsDialog.tsx";
import { VendorSyncSettings } from "./components/VendorSyncSettings.tsx";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { MobileSettings, type MobileSettingsProps } from "./mobile/settings/MobileSettings.tsx";
import { useHubQueryClient } from "./query-client.ts";
import { useFetchedQuota } from "./quota.ts";
import { useServerInfo } from "./server-info.tsx";
import { useProvidersSetting, useVendorSyncSetting } from "./settings-model.ts";
import { Surface, SurfaceOutlet } from "./shell-surfaces.tsx";

export const settingsBodies = {
  channels: <SurfaceOutlet id="settings:channels" />,
  capabilities: <SurfaceOutlet id="settings:capabilities" />,
  resources: <SurfaceOutlet id="settings:resources" />,
  account: <SurfaceOutlet id="settings:account" />,
  providers: <SurfaceOutlet id="settings:providers" />,
} satisfies SettingsBodies;

type SettingsProps = Omit<MobileSettingsProps, "bodies" | "vendor"> & { defaultProviderDevice: DeviceKey };

export const WorkbenchSettings = memo(function WorkbenchSettings({ mobile, open = true, quotaReady = false, ...props }: SettingsProps & {
  mobile: boolean;
  open?: boolean;
  quotaReady?: boolean;
}) {
  const current = useServerInfo().currentQuota === true;
  const { rows } = useFetchedQuota(useHubQueryClient(), useClient(), {
    enabled: mobile && current && quotaReady && open && props.section === undefined,
    current,
  });
  return open ? <WorkbenchSettingsSurfaces {...props} mobile={mobile} quota={mobile && current ? rows : props.quota} /> : null;
});

function WorkbenchSettingsSurfaces({ mobile, defaultProviderDevice, ...props }: SettingsProps & { mobile: boolean }) {
  const currentDevice = useClient().device ?? LOCAL_DEVICE;
  const vendorSyncPage = props.section === "vendor-sync";
  const showProviders = props.section === "providers" || (!mobile && vendorSyncPage);
  const providers = useProvidersSetting({
    enabled: showProviders,
    devices: props.devices?.devices ?? null,
    defaultDeviceKey: vendorSyncPage ? currentDevice : defaultProviderDevice,
    selectionPage: vendorSyncPage ? "vendor-sync" : "providers",
  });
  const vendor = useVendorSyncSetting(providers.targetClient);
  return (
    <>
      {props.section === "channels" && <Surface id="settings:channels"><ChannelsSettings /></Surface>}
      {showProviders && (
        <Surface id="settings:providers">
          <ProvidersSettings mobile={mobile} model={providers} vendorSync={<VendorSyncSettings vendor={vendor} showScan={!mobile} />} />
        </Surface>
      )}
      {mobile && (
        <Surface id="settings:mobile">
          <MobileSettings {...props} bodies={settingsBodies} vendor={vendor} />
        </Surface>
      )}
    </>
  );
}
