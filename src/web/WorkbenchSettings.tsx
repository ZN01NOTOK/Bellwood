import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import type { Pm, ServerInfo } from "../shared/index.ts";
import { localClient, type HubClient } from "./client.ts";
import { AccountSettings } from "./components/AccountSettings.tsx";
import { CapabilitiesSettings } from "./components/CapabilitiesSettings.tsx";
import type { CapabilityScopeChoice } from "./components/CapabilityScopeSwitch.tsx";
import { ChannelsSettings } from "./components/ChannelsSettings.tsx";
import { ProvidersSettings, type ProvidersHostSession } from "./components/ProvidersSettings.tsx";
import { ResourcesSettings } from "./components/ResourcesSettings.tsx";
import type { SettingsBodies } from "./components/SettingsDialog.tsx";
import { DeviceScope } from "./device-scope.tsx";
import type { DeviceKey } from "./devices.ts";
import { MobileSettings, type MobileSettingsProps } from "./mobile/settings/MobileSettings.tsx";
import { useHubQueryClient } from "./query-client.ts";
import { useFetchedQuota } from "./quota.ts";
import type { RouterHost } from "./router-host.ts";
import { SettingsDeviceTargetProvider, useSettingsDeviceTarget, type SettingsComputer } from "./settings-device-target.ts";
import { useProviderSheet, type ProviderSheetApi, type RelayDraftApi } from "./settings-drafts.ts";
import { useProvidersSetting, useVendorSyncSetting, type ProvidersSettingModel, type VendorSyncModel } from "./settings-model.ts";
import { Surface, SurfaceOutlet } from "./shell-surfaces.tsx";
import { settingsSurfacesOf } from "./surface-set.ts";

export const settingsBodies = {
  channels: <SurfaceOutlet id="settings:channels" />,
  capabilities: <SurfaceOutlet id="settings:capabilities" />,
  resources: <SurfaceOutlet id="settings:resources" />,
  account: <SurfaceOutlet id="settings:account" />,
  providers: <SurfaceOutlet id="settings:providers" />,
} satisfies SettingsBodies;

type SettingsProps = Omit<MobileSettingsProps, "bodies" | "vendor"> & {
  /** The computer a contextual link opened Settings for; general entries pass this computer. */
  device: DeviceKey;
  capabilityScope?: CapabilityScopeChoice;
  routerHost?: RouterHost;
  clientForDevice?: (deviceKey: DeviceKey) => HubClient;
  /** Every known computer, this one first, including when no account links them. */
  computers: readonly SettingsComputer[];
  /** Each computer's projects, for project-level Capabilities. */
  computerPms: ReadonlyMap<DeviceKey, readonly Pm[]>;
  localServer: ServerInfo;
  /** Whether this computer's state has loaded, which gates the phone usage refresh. */
  quotaReady?: boolean;
  relayDraft?: RelayDraftApi;
  onClose?: () => void;
};

function SettingsTargetScope({
  computers,
  device,
  children,
}: {
  computers: readonly SettingsComputer[];
  device: DeviceKey;
  children: ReactNode;
}) {
  const target = useSettingsDeviceTarget(computers, device);
  return <SettingsDeviceTargetProvider value={target}>{children}</SettingsDeviceTargetProvider>;
}

export const WorkbenchSettings = memo(function WorkbenchSettings({ mobile, open = true, quotaReady = false, localServer, ...props }: SettingsProps & {
  mobile: boolean;
  open?: boolean;
}) {
  // Keep this computer's usage query subscribed while phone Settings are closed so reopening keeps the cached reading.
  const current = localServer.currentQuota === true;
  const { rows } = useFetchedQuota(useHubQueryClient(), localClient, {
    enabled: mobile && current && quotaReady && open && props.section === undefined,
    current,
  });
  if (!open) return null;
  // Account-level pages query this computer via DeviceScope; per-computer tabs share one picked Computer via SettingsTargetScope.
  return (
    <DeviceScope client={localClient} server={localServer}>
      <SettingsTargetScope computers={props.computers} device={props.device}>
        <WorkbenchSettingsSurfaces {...props} mobile={mobile} quota={mobile && current ? rows : props.quota} />
      </SettingsTargetScope>
    </DeviceScope>
  );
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

function WorkbenchSettingsSurfaces({ mobile, device, capabilityScope, routerHost, clientForDevice, computers, computerPms, relayDraft, onClose, ...props }: Omit<SettingsProps, "localServer" | "quotaReady"> & { mobile: boolean }) {
  const vendorSyncPage = props.section === "vendor-sync";
  const selectionPage = vendorSyncPage ? "vendor-sync" : "providers";
  const showProviders = props.section === "providers" || (!mobile && vendorSyncPage);
  const surfaces = settingsSurfacesOf(props.section, props.devices !== null);
  const providerSheet = useProviderSheet();
  const providers = useProvidersSetting({
    enabled: showProviders,
    devices: computers,
    defaultDeviceKey: device,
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
      {surfaces.includes("channels") && <Surface id="settings:channels"><ChannelsSettings devices={computers} /></Surface>}
      {surfaces.includes("capabilities") && (
        <Surface id="settings:capabilities">
          <CapabilitiesSettings
            devices={computers}
            pms={computerPms}
            defaultDeviceKey={device}
            initialScope={capabilityScope}
            routerHost={routerHost}
            clientForDevice={clientForDevice}
            onChangeHost={() => props.onOpen("channels")}
          />
        </Surface>
      )}
      {surfaces.includes("resources") && <Surface id="settings:resources"><ResourcesSettings mobile={mobile} devices={computers} defaultDeviceKey={device} /></Surface>}
      {surfaces.includes("account") && <Surface id="settings:account"><AccountSettings draft={relayDraft} /></Surface>}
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
