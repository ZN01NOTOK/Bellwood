import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ChatHost } from "../chat-host.tsx";
import { localClient } from "../client.ts";
import type { ShellContent, ShellModel } from "../components/WorkPanelShell.tsx";
import { useNativeWindowMinSizeSync } from "../desktop-window-bridge.ts";
import { DeviceScope, FleetLooks } from "../device-scope.tsx";
import { useComputersDrafts } from "../settings-drafts.ts";
import type { ShellGate } from "../shell-gate.ts";
import { nativeWindowMinSizePx, useDesktopShellFloor } from "../shell-layout.ts";
import { Confirm } from "../ui/confirm.tsx";
import { Empty, LoadFailed } from "../ui/empty.tsx";
import { Loader } from "../ui/loader.tsx";
import { useUnsavedGuard } from "../unsaved-guard.tsx";
import type { DiscardQuestion } from "../unsaved-guard.tsx";
import { dialogTabOf, sectionForDialogTab } from "../workbench-nav.ts";
import { chatPlaceOf } from "./chat-place.ts";
import { Frame } from "./frame.tsx";
import { desktopViews } from "./views.tsx";
import type { DesktopViews } from "./views.tsx";

export function DesktopDiscard({ open, onKeep, onDiscard }: DiscardQuestion) {
  return <Confirm id="unsaved" open={open} verb="Discard" out="Keep editing" onConfirm={onDiscard} onClose={onKeep}>Discard your changes?</Confirm>;
}

/** What the new desktop shows before there is a workbench to show. */
export function DesktopGate({ gate }: { gate: ShellGate }) {
  return (
    <Frame>
      <main className="min-h-0 flex-1">
        {gate.kind === "loading" && <Loader size="page" />}
        {gate.kind === "signed-out" && <Empty>Not signed in{gate.lines.map((line) => <p key={line}>{line}</p>)}</Empty>}
        {gate.kind === "failed" && <LoadFailed onRetry={gate.retry}><span title={gate.tip}>{gate.text}</span>{gate.hint && <p>{gate.hint}</p>}</LoadFailed>}
      </main>
    </Frame>
  );
}

/** Every way out of Settings, Back in the browser included, asks first about what is typed there. */
function useSettingsClose({ closeSettings, holdSettings }: ShellModel["navigation"], isUnsaved: boolean): () => void {
  const { register, guard } = useUnsavedGuard();
  const close = useCallback(() => {
    if (!isUnsaved) return closeSettings();
    // Only this way out asks about it, so the main window keeps its own questions.
    const release = register(() => true);
    guard(closeSettings);
    release();
  }, [isUnsaved, closeSettings, register, guard]);
  useLayoutEffect(() => {
    if (!isUnsaved) return;
    holdSettings(close);
    return () => holdSettings(null);
  }, [isUnsaved, close, holdSettings]);
  return close;
}

/** The one tree of the new desktop. The main window stays mounted under Settings. */
export function DesktopHost({ model, content, views = desktopViews }: { model: ShellModel; content: ShellContent; views?: DesktopViews }) {
  const { navigation, local } = model;
  const { settings } = navigation.nav;
  const open = settings !== null;
  const managed = content.deviceSettings !== null;
  const { rename, relayDraft, isUnsaved } = useComputersDrafts(open ? content.deviceSettings : null);
  const closeSettings = useSettingsClose(navigation, isUnsaved);
  const { remPx } = useDesktopShellFloor("chat-panel");
  useNativeWindowMinSizeSync(nativeWindowMinSizePx(remPx));

  const { openSettings } = content;
  // Only where the window starts: closing Settings later must leave it closed.
  const startsInSettings = useRef(views.settings !== undefined && !views.workbench && !open);
  useEffect(() => {
    if (!startsInSettings.current) return;
    startsInSettings.current = false;
    openSettings();
  }, [openSettings]);

  const isUnfinished = open && !views.settings;
  return (
    <ChatHost content={content} streams={model.hub.streams} hub={model.hub} computer={model.current.info.name}>
      <Frame onSettings={views.settings && openSettings}>
        <main hidden={isUnfinished} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {views.workbench ? views.workbench({ model, content, place: chatPlaceOf(model, content) }) : <Empty>Not ready yet</Empty>}
        </main>
        {isUnfinished && (
          <section aria-label="Settings" className="min-h-0 flex-1">
            <Empty action={{ label: "Close", onClick: navigation.closeSettings }}>Not ready yet</Empty>
          </section>
        )}
        {views.settings && (
          <DeviceScope client={localClient} server={local.state.server}>
            <FleetLooks lookOf={content.routerView.lookOf}>
              {views.settings({
                open,
                section: dialogTabOf(settings?.section, managed),
                onSectionChange: (next) => navigation.showSettingsSection(sectionForDialogTab(next, settings?.section, managed)),
                onClose: closeSettings,
                notify: content.reminders.notify,
                devices: content.deviceSettings,
                rename,
                relayDraft,
                device: content.settingsDevice,
                capabilityScope: content.settingsCapabilityScope,
                currentProject: content.active?.pm ? { device: model.current.key, pmId: content.active.pm.id } : null,
                computers: content.settingsComputers,
                computerPms: content.computerPms,
                localServer: local.state.server,
                routerHost: content.routerHost,
                clientForDevice: content.clientForDevice,
              })}
            </FleetLooks>
          </DeviceScope>
        )}
      </Frame>
    </ChatHost>
  );
}
