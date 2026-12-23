import type { ReactNode } from "react";
import type { ShellContent, ShellModel } from "../components/WorkPanelShell.tsx";
import type { ComputerRenameApi, RelayDraftApi } from "../settings-drafts.ts";
import type { SettingsDialogSection } from "../workbench-nav.ts";
import type { ChatTarget } from "./chat-place.ts";
import { ProjectChat } from "./chat/index.tsx";
import { SettingsWindow } from "./settings/index.tsx";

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
  readonly computers: ShellContent["settingsComputers"];
  readonly computerPms: ShellContent["computerPms"];
  readonly localServer: ShellModel["local"]["state"]["server"];
  readonly routerHost: ShellContent["routerHost"];
  readonly clientForDevice: ShellContent["clientForDevice"];
}

/** The finished screens. What is missing shows Not ready yet, and the outgoing desktop never fills in. */
export interface DesktopViews {
  readonly settings?: (props: SettingsWindowProps) => ReactNode;
  readonly workbench?: (props: { readonly model: ShellModel; readonly content: ShellContent }) => ReactNode;
  /** Stands in for the workbench until it is finished, with the project that the address names. */
  readonly projectChat?: (props: { readonly target: ChatTarget }) => ReactNode;
}

export const desktopViews: DesktopViews = {
  settings: ({ open, section, onSectionChange, onClose, notify, devices, rename, relayDraft }) => (
    <SettingsWindow open={open} section={section} onSectionChange={onSectionChange} onClose={onClose} notify={notify} devices={devices} rename={rename} relayDraft={relayDraft} />
  ),
  projectChat: ({ target }) => <ProjectChat target={target} />,
};
