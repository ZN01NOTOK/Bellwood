import { useEffect, type ComponentProps } from "react";
import { serverInfoFor } from "../../shared/index.ts";
import { localClient } from "../client.ts";
import { DeviceScope } from "../device-scope.tsx";
import { LOCAL_DEVICE, type DeviceKey, type DeviceView } from "../devices.ts";
import { useComputerRename, useRelayDraft } from "../settings-drafts.ts";
import { useStableComputerPms, useStableSettingsComputers } from "../shell-actions.ts";
import { SurfaceScope } from "../shell-surfaces.tsx";
import { sectionForDialogTab } from "../workbench-nav.ts";
import { settingsBodies, WorkbenchSettings } from "../WorkbenchSettings.tsx";
import { SettingsDialog } from "./SettingsDialog.tsx";

const LOCAL_SERVER = serverInfoFor("darwin");
const NO_DEVICES: readonly DeviceView[] = [];

export function SettingsDialogFixture({ device = LOCAL_DEVICE, ...props }:
  Omit<ComponentProps<typeof SettingsDialog>, "bodies" | "rename"> & { device?: DeviceKey }) {
  const rename = useComputerRename();
  const relayDraft = useRelayDraft();
  const devices = props.devices ?? null;
  const computers = useStableSettingsComputers(devices?.devices ?? NO_DEVICES);
  const computerPms = useStableComputerPms(devices?.devices ?? NO_DEVICES);
  useEffect(() => {
    if (!props.open) {
      rename.finish();
      relayDraft.reset();
    }
  }, [props.open, rename, relayDraft]);
  return (
    <SurfaceScope>
      <DeviceScope client={localClient} server={LOCAL_SERVER}>
        <SettingsDialog {...props} bodies={settingsBodies} rename={rename} />
      </DeviceScope>
      <WorkbenchSettings
        mobile={false}
        open={props.open}
        section={props.section === undefined ? undefined : sectionForDialogTab(props.section, undefined, devices !== null)}
        notify={props.notify}
        devices={devices}
        device={device}
        computers={computers}
        computerPms={computerPms}
        localServer={LOCAL_SERVER}
        relayDraft={relayDraft}
        rename={rename}
        onOpen={() => {}}
        onBack={() => {}}
        onClose={() => props.onOpenChange(false)}
      />
    </SurfaceScope>
  );
}
