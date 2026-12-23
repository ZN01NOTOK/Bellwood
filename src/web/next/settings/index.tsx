import "./layout.css";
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
import { ComputersPage } from "./ComputersPage.tsx";
import { GeneralPage } from "./GeneralPage.tsx";
import { SECTION_LABELS, sectionsOf } from "./sections.ts";
import { SettingsNav } from "./SettingsNav.tsx";
import { useVersionCheck } from "./version-check.ts";

/** Settings over the main window, which stays mounted and keeps its place. */
export function SettingsWindow({ open, section, onSectionChange, onClose, notify, devices, rename, relayDraft }: {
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
        width="settings"
        onEscape={(event) => {
          // Elsewhere on the page Escape closes the window, which asks about the name first.
          if (!(event.target instanceof Element && event.target.closest(".ns-line-edit"))) return;
          event.preventDefault();
          if (!event.isComposing) rename.finish();
        }}
        firstFocus={() => nav.current?.querySelector<HTMLElement>("[aria-current]")}
        side={<div ref={nav}><SettingsNav section={current} managed={managed} onSectionChange={onSectionChange} /></div>}
      >
        {current === "general" ? (
          <GeneralPage notify={notify} versionCheck={versionCheck} onClose={onClose} />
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
