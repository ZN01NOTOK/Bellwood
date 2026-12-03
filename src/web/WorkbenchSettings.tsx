import { memo, useEffect, useMemo, useRef } from "react";
import { ChannelsSettings } from "./components/ChannelsSettings.tsx";
import { ProvidersSettings, type ProvidersHostSession } from "./components/ProvidersSettings.tsx";
import type { SettingsBodies } from "./components/SettingsDialog.tsx";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { MobileSettings, type MobileSettingsProps } from "./mobile/settings/MobileSettings.tsx";
import { useHubQueryClient } from "./query-client.ts";
import { useFetchedQuota } from "./quota.ts";
import { useServerInfo } from "./server-info.tsx";
import { useProvidersSetting, useVendorSyncSetting, type ProvidersSettingModel, type VendorSyncModel } from "./settings-model.ts";
import { Surface, SurfaceOutlet } from "./shell-surfaces.tsx";

export const settingsBodies = {
  channels: <SurfaceOutlet id="settings:channels" />,
  capabilities: <SurfaceOutlet id="settings:capabilities" />,
  resources: <SurfaceOutlet id="settings:resources" />,
  account: <SurfaceOutlet id="settings:account" />,
  providers: <SurfaceOutlet id="settings:providers" />,
} satisfies SettingsBodies;

type SettingsProps = Omit<MobileSettingsProps, "bodies" | "vendor"> & { defaultProviderDevice: DeviceKey; onClose?: () => void };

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

function ProvidersSurface({
  mobile,
  model,
  vendor,
  onBack,
  onClose,
}: {
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const mountedRef = useRef(true);
  const cancelRef = useRef<(() => void) | null>(null);
  const session = useMemo<ProvidersHostSession>(
    () => ({
      isMounted: () => mountedRef.current,
      registerCancel: (cancel) => {
        cancelRef.current = cancel;
      },
    }),
    [],
  );

  // Lives outside Surface's Activity so layout switches keep active auth flows while leaving Providers cancels them.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRef.current?.();
    };
  }, []);

  return (
    <Surface id="settings:providers">
      <ProvidersSettings mobile={mobile} model={model} vendor={vendor} session={session} onBack={onBack} onClose={onClose} />
    </Surface>
  );
}

function WorkbenchSettingsSurfaces({ mobile, defaultProviderDevice, onClose, ...props }: SettingsProps & { mobile: boolean }) {
  const currentDevice = useClient().device ?? LOCAL_DEVICE;
  const vendorSyncPage = props.section === "vendor-sync";
  const selectionPage = vendorSyncPage ? "vendor-sync" : "providers";
  const showProviders = props.section === "providers" || (!mobile && vendorSyncPage);
  const providers = useProvidersSetting({
    enabled: showProviders,
    devices: props.devices?.devices ?? null,
    defaultDeviceKey: vendorSyncPage ? currentDevice : defaultProviderDevice,
    selectionPage,
  });
  const vendor = useVendorSyncSetting(providers.targetClient, selectionPage);
  const closePreviewRef = useRef(vendor.closePreview);
  closePreviewRef.current = vendor.closePreview;
  const wasOnProvidersRef = useRef(showProviders && !vendorSyncPage);

  useEffect(() => {
    const onProviders = showProviders && !vendorSyncPage;
    if (wasOnProvidersRef.current && !onProviders && !vendorSyncPage) {
      closePreviewRef.current();
    }
    wasOnProvidersRef.current = onProviders;
  }, [showProviders, vendorSyncPage]);

  return (
    <>
      {props.section === "channels" && <Surface id="settings:channels"><ChannelsSettings /></Surface>}
      {showProviders && (
        <ProvidersSurface mobile={mobile} model={providers} vendor={vendor} onBack={props.onBack} onClose={onClose} />
      )}
      {mobile && (
        <Surface id="settings:mobile">
          <MobileSettings {...props} bodies={settingsBodies} vendor={vendor} />
        </Surface>
      )}
    </>
  );
}
