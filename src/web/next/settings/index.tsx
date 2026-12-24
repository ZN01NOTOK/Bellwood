import { useRef } from "react";
import type { NotifySettings } from "../../notify.ts";
import type { ComputerRenameApi, RelayDraftApi } from "../../settings-drafts.ts";
import type { DeviceSettings } from "../../settings-model.ts";
import { AreaRoot } from "../../ui/area.tsx";
import { TargetWindow } from "../../ui/dialog.tsx";
import { Empty } from "../../ui/empty.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import type { SettingsDialogSection } from "../../workbench-nav.ts";
import { useComputers } from "./computers-model.ts";
import { CapabilitiesPage } from "./CapabilitiesPage.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { GeneralPage } from "./GeneralPage.tsx";
import { SECTION_LABELS, sectionsOf } from "./sections.ts";
import type { SettingsWindowProps } from "../views.tsx";
import { ResourcesPage } from "./ResourcesPage.tsx";
import { SecurityPage } from "./SecurityPage.tsx";
import { SettingsNav } from "./SettingsNav.tsx";
import { useVersionCheck } from "./version-check.ts";

/** Settings over the main window, which stays mounted and keeps its place. */
export function SettingsWindow({ open, section, onSectionChange, onClose, notify, devices, rename, relayDraft, context = {} }: {
  context?: Partial<SettingsWindowProps>;
  open: boolean;
  section: SettingsDialogSection | undefined;
  onSectionChange: (section: SettingsDialogSection) => void;
  onClose: () => void;
  notify: NotifySettings;
  /** Null when this computer does not link others. */
  devices: DeviceSettings | null;
  /** What is typed on Computers. It outlasts the page but not the window. */
  rename: ComputerRenameApi;
  relayDraft: RelayDraftApi;
}) {
  const nav = useRef<HTMLDivElement>(null);
  const syncBack = useRef<(() => void) | null>(null);
  // Kept here so that a check goes on, and tells how it ended, while another page is open.
  const versionCheck = useVersionCheck();
  const managed = devices !== null;
  const current = section !== undefined && sectionsOf(managed).includes(section) ? section : "general";
  const computers = useComputers({ settings: devices, open, shown: open && current === "computers", relayDraft });
  return (
    <AreaRoot area="settings">
      <TargetWindow
        open={open}
        onClose={onClose}
        label="Settings"
        onEscape={event => { if (current === "capabilities" && syncBack.current) { event.preventDefault(); syncBack.current(); } }}
        width="settings"
        firstFocus={() => nav.current?.querySelector<HTMLElement>("[aria-current]")}
        side={<div ref={nav}><SettingsNav section={current} managed={managed} onSectionChange={onSectionChange} /></div>}
      >
        {current === "general" ? (
          <GeneralPage notify={notify} versionCheck={versionCheck} onClose={onClose} />
        ) : current === "capabilities" ? (
          <CapabilitiesPage back={syncBack} context={context} onClose={onClose} />
        ) : current === "resources" ? (
          <ResourcesPage context={context} onClose={onClose} />
        ) : current === "security" ? (
          <SecurityPage onClose={onClose} />
        ) : current === "computers" && devices !== null ? (
          <ComputersPage settings={devices} computers={computers} rename={rename} relayDraft={relayDraft} onClose={onClose} />
        ) : (
          <TargetPanel key={current} place="settings" mode="fill" title={SECTION_LABELS[current]} onClose={onClose}>
            <Empty>Not ready yet</Empty>
          </TargetPanel>
        )}
      </TargetWindow>
    </AreaRoot>
  );
}
