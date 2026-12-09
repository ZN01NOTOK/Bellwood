import { useState } from "react";
import type { CapabilityScope, Pm, PmId } from "../../shared/index.ts";
import { capabilityProjectOptions, capabilityScopeKey, useCustomizedCapabilityPms } from "../capabilities-model.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../devices.ts";
import { useSettingsDeviceTarget, type SettingsComputer } from "../settings-device-target.ts";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { CapabilityScopeSwitch, type CapabilityScopeChoice } from "./CapabilityScopeSwitch.tsx";
import { SettingsComputerRow } from "./SettingsComputerRow.tsx";

const NO_PMS: readonly Pm[] = [];

export function CapabilitiesSettings({
  devices = null,
  pms,
  defaultDeviceKey = LOCAL_DEVICE,
}: {
  devices?: readonly SettingsComputer[] | null;
  pms?: ReadonlyMap<DeviceKey, readonly Pm[]>;
  defaultDeviceKey?: DeviceKey;
}) {
  const target = useSettingsDeviceTarget(devices, defaultDeviceKey);
  const projects = capabilityProjectOptions(pms?.get(target.deviceKey) ?? NO_PMS);
  const customized = useCustomizedCapabilityPms(target.client);
  const [choice, setChoice] = useState<CapabilityScopeChoice>("default");
  const [picked, setPicked] = useState<{ deviceKey: DeviceKey; pmId: PmId } | null>(null);
  const pmId = picked?.deviceKey === target.deviceKey ? picked.pmId : null;
  const project = projects.find((p) => p.pmId === pmId) ?? projects[0] ?? null;
  const scope: CapabilityScope = choice === "pm" && project !== null ? { kind: "pm", pmId: project.pmId } : { kind: choice === "router" ? "router" : "default" };
  return (
    <>
      <SettingsComputerRow computers={target.selectableComputers} value={target.deviceKey} onChange={target.selectDevice} />
      <CapabilityScopeSwitch
        choice={scope.kind}
        project={project}
        projects={projects}
        customized={customized}
        onChoice={setChoice}
        onProject={(next) => setPicked({ deviceKey: target.deviceKey, pmId: next })}
      >
        <CapabilitiesPanel
          key={`${target.deviceKey}:${capabilityScopeKey(scope)}`}
          scope={scope}
          client={target.client}
          lead={scope.kind === "pm" ? (project?.vendor ?? null) : null}
          onEditDefaults={() => setChoice("default")}
        />
      </CapabilityScopeSwitch>
    </>
  );
}
