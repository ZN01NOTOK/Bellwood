import { memo, useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { ChannelsSettings } from "./components/ChannelsSettings.tsx";
import { ProvidersSettings, type ProvidersHostSession } from "./components/ProvidersSettings.tsx";
import type { SettingsBodies } from "./components/SettingsDialog.tsx";
import { useClient } from "./device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey } from "./devices.ts";
import { MobileSettings, type MobileSettingsProps } from "./mobile/settings/MobileSettings.tsx";
import { useHubQueryClient } from "./query-client.ts";
import { useFetchedQuota } from "./quota.ts";
import { useServerInfo } from "./server-info.tsx";
import { useProviderSheet, type ProviderSheetApi } from "./settings-drafts.ts";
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
  sheet,
  cancelRef,
  onBack,
  onClose,
}: {
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  sheet: ProviderSheetApi;
  cancelRef: RefObject<(() => void) | null>;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const mountedRef = useRef(true);
  const session = useMemo<ProvidersHostSession>(
    () => ({
      isMounted: () => mountedRef.current,
      registerCancel: (cancel) => {
        cancelRef.current = cancel;
      },
    }),
    [cancelRef],
  );

  // Lives outside Surface's Activity so layout switches keep active auth flows while leaving Providers cancels them.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRef.current?.();
      cancelRef.current = null;
    };
  }, [cancelRef]);

  return (
    <Surface id="settings:providers">
      <ProvidersSettings mobile={mobile} model={model} vendor={vendor} sheet={sheet} session={session} onBack={onBack} onClose={onClose} />
    </Surface>
  );
}

function WorkbenchSettingsSurfaces({ mobile, defaultProviderDevice, onClose, ...props }: SettingsProps & { mobile: boolean }) {
  const currentDevice = useClient().device ?? LOCAL_DEVICE;
  const vendorSyncPage = props.section === "vendor-sync";
  const selectionPage = vendorSyncPage ? "vendor-sync" : "providers";
  const showProviders = props.section === "providers" || (!mobile && vendorSyncPage);
  const providerSheet = useProviderSheet();
  const providers = useProvidersSetting({
    enabled: showProviders,
    devices: props.devices?.devices ?? null,
    defaultDeviceKey: vendorSyncPage ? currentDevice : defaultProviderDevice,
    selectionPage,
  });
  const vendor = useVendorSyncSetting(providers.targetClient, selectionPage);
  const cancelActiveSignInRef = useRef<(() => void) | null>(null);
  const closePreviewRef = useRef(vendor.closePreview);
  closePreviewRef.current = vendor.closePreview;
  const wasMobileVendorSyncRef = useRef(mobile && vendorSyncPage);
  const prevPreviewRef = useRef(vendor.preview);

  const closeProviderForVendorSync = useCallback(() => {
    cancelActiveSignInRef.current?.();
    providerSheet.close();
  }, [providerSheet]);

  useEffect(() => {
    if (vendor.preview !== null && vendor.preview !== prevPreviewRef.current) {
      closeProviderForVendorSync();
    }
    prevPreviewRef.current = vendor.preview;
  }, [closeProviderForVendorSync, vendor.preview]);

  const coordinatedVendor = useMemo<VendorSyncModel>(
    () => ({
      ...vendor,
      previewVendorSync: () => {
        closeProviderForVendorSync();
        vendor.previewVendorSync();
      },
    }),
    [closeProviderForVendorSync, vendor],
  );

  useEffect(() => {
    if (mobile && !showProviders) {
      providerSheet.close();
    }
    const onMobileVendorSync = mobile && vendorSyncPage;
    if (wasMobileVendorSyncRef.current && !onMobileVendorSync && mobile) {
      closePreviewRef.current();
    }
    wasMobileVendorSyncRef.current = onMobileVendorSync;
  }, [mobile, providerSheet, showProviders, vendorSyncPage]);

  return (
    <>
      {props.section === "channels" && <Surface id="settings:channels"><ChannelsSettings /></Surface>}
      {showProviders && (
        <ProvidersSurface
          mobile={mobile}
          model={providers}
          vendor={coordinatedVendor}
          sheet={providerSheet}
          cancelRef={cancelActiveSignInRef}
          onBack={props.onBack}
          onClose={onClose}
        />
      )}
      {mobile && (
        <Surface id="settings:mobile">
          <MobileSettings {...props} bodies={settingsBodies} vendor={vendor} />
        </Surface>
      )}
    </>
  );
}
