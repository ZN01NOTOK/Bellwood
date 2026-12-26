import type { ReactNode } from "react";
import type { PmId } from "../../shared/index.ts";
import type { ShellContent, ShellModel } from "../components/WorkPanelShell.tsx";
import type { DeviceKey } from "../devices.ts";
import type { ComputerRenameApi, RelayDraftApi } from "../settings-drafts.ts";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import type { ChatPlace } from "./chat-place.ts";
import { SettingsWindow } from "./settings/index.tsx";
import { Workbench } from "./workbench/index.tsx";

export interface SettingsWindowProps {
  readonly open: boolean;
  readonly section: SettingsDialogSection | undefined;
  readonly onSectionChange: (section: SettingsDialogSection) => void;
  readonly onClose: () => void;
  readonly notify: ShellContent["reminders"]["notify"];
  readonly devices: ShellContent["deviceSettings"];
  readonly rename: ComputerRenameApi;
  readonly relayDraft: RelayDraftApi;
  readonly device: ShellContent["settingsDevice"];
  readonly capabilityScope: ShellContent["settingsCapabilityScope"];
  /** The project behind Settings, which Capabilities starts on. */
  readonly currentProject: { readonly device: DeviceKey; readonly pmId: PmId } | null;
  readonly computers: ShellContent["settingsComputers"];
  readonly computerPms: ShellContent["computerPms"];
  readonly localServer: ShellModel["local"]["state"]["server"];
  readonly routerHost: ShellContent["routerHost"];
  readonly clientForDevice: ShellContent["clientForDevice"];
}

export interface WorkbenchProps {
  readonly model: ShellModel;
  readonly content: ShellContent;
  /** The project conversation that the address names. */
  readonly place: ChatPlace;
}

/** The two parts of the new desktop. Only Settings leads back to the current one, so neither may be missing. */
export interface DesktopViews {
  readonly settings: (props: SettingsWindowProps) => ReactNode;
  readonly workbench: (props: WorkbenchProps) => ReactNode;
}

export const desktopViews: DesktopViews = {
  settings: props => (
    <SettingsWindow
      open={props.open} section={props.section} onSectionChange={props.onSectionChange} onClose={props.onClose}
      notify={props.notify} devices={props.devices} rename={props.rename} relayDraft={props.relayDraft}
      device={props.device} computers={props.computers} computerPms={props.computerPms} capabilityScope={props.capabilityScope}
      currentProject={props.currentProject} localServer={props.localServer} routerHost={props.routerHost} clientForDevice={props.clientForDevice}
    />
  ),
  workbench: ({ model, content, place }) => <Workbench model={model} content={content} place={place} />,
};
