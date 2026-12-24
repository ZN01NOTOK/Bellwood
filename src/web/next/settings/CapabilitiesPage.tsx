import type { RefObject } from "react";
import { useState } from "react";
import type { CapabilityScope } from "../../../shared/index.ts";
import { capabilityProjectOptions, capabilityScopeKey } from "../../capabilities-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useDeviceRead } from "../../data-view.ts";
import { LOCAL_DEVICE } from "../../devices.ts";
import { settingsClientOf, useSettingsDeviceTarget } from "../../settings-device-target.ts";
import { TargetSelect } from "../../ui/select.tsx";
import type { SettingsWindowProps } from "../views.tsx";
import { CapabilityPanel } from "./CapabilityPanel.tsx";
import { ComputerSelect } from "./ComputerSelect.tsx";

const scopes = [{ value: "default", label: "Project defaults" }, { value: "router", label: "Router" }, { value: "pm", label: "Project" }];

export function CapabilitiesPage({ context, onClose, back }: { back?: RefObject<(() => void) | null>; context: Partial<SettingsWindowProps>; onClose: () => void }) {
  const target = useSettingsDeviceTarget(context.computers, context.device, { hold: true });
  const [choice, choose] = useState(context.capabilityScope ?? "default");
  const [picked, pick] = useState(context.currentProject ?? null);
  const projects = capabilityProjectOptions(context.computerPms?.get(target.deviceKey) ?? []);
  const project = projects.find(p => picked?.device === target.deviceKey && picked.pmId === p.pmId) ?? projects[0];
  const router = choice === "router";
  const host = context.routerHost;
  const key = router ? host?.key ?? LOCAL_DEVICE : target.deviceKey;
  const { writable } = useDeviceRead(key);
  const scope: CapabilityScope = choice === "pm" && project ? { kind: "pm", pmId: project.pmId } : { kind: router ? "router" : "default" };
  const client = router ? settingsClientOf(key) : target.client;
  const ready = writable && (!router || !host || (host.ready && !host.resolving));
  return (
    <CapabilityPanel back={back} key={key + ":" + capabilityScopeKey(scope)} scope={scope} client={client} writable={ready} onClose={onClose}
      lead={router ? host?.vendor ?? null : scope.kind === "pm" ? project?.vendor ?? null : null}
      computer={router ? host?.name ?? "Router" : target.device?.info.name ?? "this computer"}
    >
      <TargetSettingsRow label="Applies to" control={
        <TargetSelect label="Applies to" options={project ? scopes : scopes.slice(0, 2)} value={scope.kind}
          onValueChange={next => choose(next as CapabilityScope["kind"])} />
      } />
      {scope.kind === "default" && <ComputerSelect target={target} />}
      {scope.kind === "pm" && <TargetSettingsRow label="Project" control={
        <TargetSelect label="Project" value={String(scope.pmId)} options={projects.map(p => ({ label: p.label, value: String(p.pmId) }))}
          onValueChange={id => pick({ device: target.deviceKey, pmId: Number(id) })} />
      } />}
      {router && host?.multiDevice && <TargetSettingsRow label="Hosted on" value={host.name}
        {...(context.devices && context.onSectionChange ? { onOpen: () => context.onSectionChange?.("computers") } : {})} />}
    </CapabilityPanel>
  );
}
