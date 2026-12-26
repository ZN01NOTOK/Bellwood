import { useRef } from "react";
import type { ReactElement } from "react";
import { SettingsTargetScope } from "../../settings-target-scope.tsx";
import { AreaRoot } from "../../ui/area.tsx";
import { TargetWindow } from "../../ui/dialog.tsx";
import type { SettingsDialogSection } from "../../workbench-nav.ts";
import type { SettingsWindowProps } from "../views.tsx";
import { CapabilitiesPage } from "./CapabilitiesPage.tsx";
import { ChannelsPage } from "./ChannelsPage.tsx";
import { useComputers } from "./computers-model.ts";
import { ComputersPage } from "./ComputersPage.tsx";
import { GeneralPage } from "./GeneralPage.tsx";
import { ProvidersPage } from "./ProvidersPage.tsx";
import { ResourcesPage } from "./ResourcesPage.tsx";
import { sectionsOf } from "./sections.ts";
import { SecurityPage } from "./SecurityPage.tsx";
import { SettingsNav } from "./SettingsNav.tsx";
import { useVersionCheck } from "./version-check.ts";

type WindowProps = Pick<SettingsWindowProps, "open" | "section" | "onSectionChange" | "onClose" | "notify" | "devices" | "rename" | "relayDraft"> & Partial<SettingsWindowProps>;

export function SettingsWindow(context: WindowProps) {
  const { open, section, onSectionChange, onClose, notify, devices, rename, relayDraft } = context;
  const nav = useRef<HTMLDivElement>(null);
  const back = useRef<(() => void) | null>(null);
  const versionCheck = useVersionCheck();
  const managed = devices !== null;
  const current = section !== undefined && sectionsOf(managed).includes(section) ? section : "general";
  const computers = useComputers({ settings: devices, open, shown: open && current === "computers", relayDraft });
  const machines = context.computers ?? devices?.devices ?? [];
  const pages = {
    general: <GeneralPage notify={notify} versionCheck={versionCheck} onClose={onClose} />,
    providers: <ProvidersPage device={context.device ?? ""} computers={machines} escape={back} onClose={onClose} />,
    channels: <ChannelsPage computers={machines} onClose={onClose} />,
    capabilities: <CapabilitiesPage back={back} context={context} onClose={onClose} />,
    resources: <ResourcesPage context={context} onClose={onClose} />,
    computers: devices && <ComputersPage settings={devices} computers={computers} rename={rename} relayDraft={relayDraft} onClose={onClose} />,
    security: <SecurityPage onClose={onClose} />,
  } satisfies Record<Exclude<SettingsDialogSection, "computers">, ReactElement> & { computers: ReactElement | null };
  return (
    <AreaRoot area="settings">
      <TargetWindow
        open={open}
        onClose={onClose}
        label="Settings"
        onEscape={event => { if (back.current) { event.preventDefault(); back.current(); } }}
        width="settings"
        firstFocus={() => nav.current?.querySelector<HTMLElement>("[aria-current]")}
        fallbackFocus={() => document.querySelector<HTMLElement>('button[aria-label="Settings"], button[aria-label="Open projects"]')}
        side={<div ref={nav}><SettingsNav section={current} managed={managed} onSectionChange={onSectionChange} /></div>}
      >
        <SettingsTargetScope computers={machines} device={context.device ?? ""} hold>
          {pages[current]}
        </SettingsTargetScope>
      </TargetWindow>
    </AreaRoot>
  );
}
