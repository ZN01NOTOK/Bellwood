import { useEffect, useRef, useState } from "react";
import type { CapabilityScope, Pm, PmId } from "../../shared/index.ts";
import { capabilityProjectOptions, capabilityScopeKey, useCustomizedCapabilityPms } from "../capabilities-model.ts";
import type { HubClient } from "../client.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../devices.ts";
import { SettingsNavRow } from "../mobile/settings/SettingsNavRow.tsx";
import type { RouterHost } from "../router-host.ts";
import { settingsClientOf, useSettingsDeviceTarget, type SettingsComputer } from "../settings-device-target.ts";
import { useVendorSyncSetting } from "../settings-model.ts";
import { Loader2 } from "../ui/icons.ts";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { CapabilityScopeSwitch, type CapabilityScopeChoice } from "./CapabilityScopeSwitch.tsx";
import { SettingsComputerRow } from "./SettingsComputerRow.tsx";
import { InfoAction, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { VendorSyncDrawer } from "./VendorSyncSettings.tsx";

const NO_PMS: readonly Pm[] = [];

function routerHostRowLabel(routerHost: RouterHost): string {
  if (routerHost.resolving) return "Connecting…";
  if (!routerHost.self && routerHost.status !== "online") return `Connecting to ${routerHost.name}…`;
  return `Hosted on ${routerHost.name}`;
}

export function CapabilitiesSettings({
  devices = null,
  pms,
  defaultDeviceKey = LOCAL_DEVICE,
  initialScope,
  routerHost,
  clientForDevice,
  onChangeHost,
}: {
  devices?: readonly SettingsComputer[] | null;
  pms?: ReadonlyMap<DeviceKey, readonly Pm[]>;
  defaultDeviceKey?: DeviceKey;
  initialScope?: CapabilityScopeChoice;
  routerHost?: RouterHost;
  clientForDevice?: (deviceKey: DeviceKey) => HubClient;
  onChangeHost?: () => void;
}) {
  const target = useSettingsDeviceTarget(devices, defaultDeviceKey);
  const vendor = useVendorSyncSetting(target.client, "capabilities");
  const projects = capabilityProjectOptions(pms?.get(target.deviceKey) ?? NO_PMS);
  const customized = useCustomizedCapabilityPms(target.client);
  const [choice, setChoice] = useState<CapabilityScopeChoice>(initialScope ?? "default");
  const [picked, setPicked] = useState<{ deviceKey: DeviceKey; pmId: PmId } | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const prevDeviceRef = useRef<DeviceKey>(target.deviceKey);
  const wasApplyingRef = useRef(false);

  useEffect(() => {
    if (initialScope !== undefined) setChoice(initialScope);
  }, [initialScope]);

  useEffect(() => {
    if (choice === "router") setSyncOpen(false);
  }, [choice]);

  useEffect(() => {
    if (prevDeviceRef.current !== target.deviceKey) {
      prevDeviceRef.current = target.deviceKey;
      setSyncOpen(false);
    }
  }, [target.deviceKey]);

  useEffect(() => {
    if (wasApplyingRef.current && !vendor.applying && vendor.preview === null && vendor.applyError === null) {
      setSyncOpen(false);
    }
    wasApplyingRef.current = vendor.applying;
  }, [vendor.applying, vendor.applyError, vendor.preview]);

  const openSyncDrawer = () => {
    setSyncOpen(true);
    if (vendor.preview === null && !vendor.scanning) {
      vendor.previewVendorSync();
    }
  };

  const pmId = picked?.deviceKey === target.deviceKey ? picked.pmId : null;
  const project = projects.find((p) => p.pmId === pmId) ?? projects[0] ?? null;
  const scope: CapabilityScope = choice === "pm" && project !== null ? { kind: "pm", pmId: project.pmId } : { kind: choice === "router" ? "router" : "default" };
  const isRouter = scope.kind === "router";
  const routerHostKey = routerHost?.key ?? LOCAL_DEVICE;
  const routerClient = clientForDevice ? clientForDevice(routerHostKey) : settingsClientOf(routerHostKey);
  const routerLoading = routerHost !== undefined && (routerHost.resolving || (!routerHost.ready && !routerHost.self));

  return (
    <>
      <CapabilityScopeSwitch
        choice={scope.kind}
        project={project}
        projects={projects}
        customized={customized}
        onChoice={setChoice}
        onProject={(next) => setPicked({ deviceKey: target.deviceKey, pmId: next })}
      >
        {isRouter ? (
          <>
            {routerHost?.multiDevice && (
              <SettingsGroup label="Router host">
                <SettingsRow label={routerHostRowLabel(routerHost)}>
                  {() =>
                    onChangeHost !== undefined ? (
                      <InfoAction onClick={onChangeHost}>Change host</InfoAction>
                    ) : null
                  }
                </SettingsRow>
              </SettingsGroup>
            )}
            {routerLoading ? (
              <div role="status" className="flex items-center justify-center gap-2 py-8 text-minor text-muted-foreground">
                <Loader2 className="size-4" aria-hidden="true" />
                <span>{routerHostRowLabel(routerHost)}</span>
              </div>
            ) : (
              <CapabilitiesPanel
                key={`${routerHostKey}:router`}
                scope={scope}
                client={routerClient}
                lead={routerHost?.state.router.settings.vendor ?? null}
              />
            )}
          </>
        ) : (
          <>
            <SettingsComputerRow computers={target.selectableComputers} value={target.deviceKey} onChange={target.selectDevice} />
            <div className="info-sec">
              <div className="info-card">
                <SettingsNavRow
                  label="CLI config sync"
                  summary={vendor.scanning ? "Scanning…" : (vendor.lastSummary ?? undefined)}
                  onClick={openSyncDrawer}
                />
              </div>
            </div>
            <CapabilitiesPanel
              key={`${target.deviceKey}:${capabilityScopeKey(scope)}`}
              scope={scope}
              client={target.client}
              lead={scope.kind === "pm" ? (project?.vendor ?? null) : null}
              onEditDefaults={() => setChoice("default")}
            />
          </>
        )}
      </CapabilityScopeSwitch>
      <VendorSyncDrawer open={syncOpen && !isRouter} vendor={vendor} onClose={() => setSyncOpen(false)} />
    </>
  );
}
